/**
 * Prefix matching for dsh-ai-voice-preset.
 *
 * The interception decision hinges on one question: is this request the import
 * turn for the armed task? Three outcomes:
 *
 * - `match`: the expected preset prefix is present and nothing but runtime
 *   context follows it. Replace this stream.
 * - `mismatch`: the request carries this pair's user line but the surrounding
 *   history does not line up. Fail the turn closed instead of calling the model.
 * - `not-ours`: some other request on the same session (session-title
 *   generation, compaction, a hand-built call). Leave it to `next()`.
 *
 * Real-loop notes (measured on DSH 0.2.2-rc.5): the loop-built request carries
 * the runtime context reminder as a trailing `user` message after the real user
 * line, so the expected block is not always the last message. Only messages
 * that look like that runtime reminder may trail it.
 *
 * @module dsh-ai-voice-preset/match
 */

import { normalizeMessageText } from './parse.js'

/** Flatten a request message's content to comparable text. */
export function textOf(value) {
  if (value === null || typeof value !== 'object') return ''
  const source = /** @type {Record<string, any>} */ (value)
  if (source.message !== undefined && source.text === undefined && source.content === undefined) {
    return textOf(source.message)
  }
  if (typeof source.text === 'string' && source.content === undefined) return source.text
  const content = source.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('')
}

/**
 * Shapes the Harness uses for context it injects around a step. Measured on
 * 0.2.2-rc.5 in a UI-created session (a bare agent sees fewer of them):
 *
 * - `<system-reminder>…` — workspace instructions, session info, skill catalog;
 *   committed as real `user/message` rows.
 * - `Time sampled while preparing turn N, step M: …` — plain text, no wrapper.
 * - `system` / `developer` rows — prompt-level context.
 *
 * These text shapes are only a fallback for old fixtures/projections that carry
 * no `source.kind`. Conversation roles are classified by role/source instead:
 * assistant and tool content is never dropped for looking like a reminder, and
 * a user-side projection is runtime exactly when its `source.kind` is not
 * `'user'` (a real user line keeps its text even when it starts with a prefix).
 */
const RUNTIME_PREFIXES = ['<system-reminder', 'Time sampled while preparing turn ']

/** String `source.kind` of a message, or undefined when the projection has none. */
function sourceKindOf(message) {
  if (message === null || typeof message !== 'object') return undefined
  const source = /** @type {any} */ (message).source
  if (source === null || typeof source !== 'object') return undefined
  return typeof source.kind === 'string' ? source.kind : undefined
}

/** True when a message carries Harness context rather than a conversation line. */
export function isRuntimeContext(message) {
  const role = roleOf(message)
  if (role === 'system' || role === 'developer') return true
  if (role === 'assistant' || role === 'tool') return false
  const kind = sourceKindOf(message)
  if (kind !== undefined) return kind !== 'user'
  // No role-level evidence and no source.kind: old fixture or role-less plain
  // projection. Preserve the historical prefix heuristic for this case only.
  const text = normalizeMessageText(textOf(message))
  return RUNTIME_PREFIXES.some((prefix) => text.startsWith(prefix))
}

/**
 * The message sequence one task expects, given its pairs and current index.
 * Pairs below `index` are already in history; the current user line is last.
 * @param {{pairs: Array<{user: string, assistant: string}>, index: number}} task
 * @returns {{role: 'user' | 'assistant', text: string}[]}
 */
export function expectedSequence(task) {
  const sequence = []
  for (let index = 0; index <= task.index && index < task.pairs.length; index += 1) {
    const pair = task.pairs[index]
    sequence.push({ role: 'user', text: normalizeMessageText(pair.user) })
    if (index < task.index) sequence.push({ role: 'assistant', text: normalizeMessageText(pair.assistant) })
  }
  return sequence
}

/**
 * Role of a request message.
 *
 * Measured on DSH 0.2.2-rc.5: the user line a step claims can reach
 * `options.messages` as a role-less projection carrying only `content`/`id`/
 * `source`, while the runtime reminder after it keeps `role: 'user'`. A missing
 * role is therefore reported as `undefined` and the matcher falls back to text
 * equality for that position.
 */
export function roleOf(message) {
  if (message === null || typeof message !== 'object') return undefined
  const role = /** @type {any} */ (message).role
  return typeof role === 'string' ? role : undefined
}

/** True when `messages[start..]` equals `expected` message by message. */
function blockMatches(messages, start, expected) {
  for (let offset = 0; offset < expected.length; offset += 1) {
    const actual = messages[start + offset]
    const want = expected[offset]
    const role = roleOf(actual)
    // A present role must agree; a role-less projection is accepted on text.
    if (role !== undefined && role !== want.role) return false
    if (normalizeMessageText(textOf(actual)) !== want.text) return false
  }
  return true
}

/** True for a non-null non-array object. */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Comparison form for dialogue and result text: whitespace runs collapse, ends trim. */
function comparableText(value) {
  return normalizeMessageText(typeof value === 'string' ? value : '')
}

/** Structural equality of one canonical ImageAttachmentRef (known fields only). */
function sameAttachmentRef(actual, expected) {
  if (!isRecord(actual) || !isRecord(expected)) return false
  if (actual.attachmentId !== expected.attachmentId) return false
  if (actual.mediaType !== expected.mediaType) return false
  if (actual.bytes !== expected.bytes) return false
  if (actual.width !== expected.width) return false
  if (actual.height !== expected.height) return false
  if ((actual.name ?? undefined) !== (expected.name ?? undefined)) return false
  const actualDims = actual.originalDimensions
  const expectedDims = expected.originalDimensions
  if (expectedDims === undefined) return actualDims === undefined
  if (!isRecord(actualDims) || !isRecord(expectedDims)) return false
  return actualDims.width === expectedDims.width && actualDims.height === expectedDims.height
}

/** One content block must agree on type and on every recorded field of that type. */
function contentBlockMatches(actual, expected) {
  if (!isRecord(actual) || !isRecord(expected)) return false
  if (actual.type !== expected.type) return false
  switch (expected.type) {
    case 'text':
    case 'reasoning':
      return typeof actual.text === 'string' && typeof expected.text === 'string' && comparableText(actual.text) === comparableText(expected.text)
    case 'image':
      return sameAttachmentRef(actual.attachment, expected.attachment)
    case 'tool-call':
      return (
        typeof expected.id === 'string' &&
        typeof expected.name === 'string' &&
        typeof expected.arguments === 'string' &&
        actual.id === expected.id &&
        actual.name === expected.name &&
        actual.arguments === expected.arguments
      )
    default:
      return false
  }
}

/** Ordered block-by-block equality; absent or non-array content never matches. */
function contentBlocksMatch(actualContent, expectedContent) {
  if (!Array.isArray(actualContent) || !Array.isArray(expectedContent)) return false
  if (actualContent.length !== expectedContent.length) return false
  for (let index = 0; index < expectedContent.length; index += 1) {
    if (!contentBlockMatches(actualContent[index], expectedContent[index])) return false
  }
  return true
}

/**
 * Compare one host message with the message shape a v2 task predicted.
 *
 * - user: a missing role is tolerated for the measured role-less projection;
 *   any present role must be `user`. Images compare by canonical reference.
 * - assistant: reasoning/text by normalized text, images by reference,
 *   tool calls by wire id, wire name and exact wire argument string.
 * - tool: role `tool`, matching call id in both fields and source, original
 *   rendered content blocks, and native success (`isError` absent or false).
 *
 * Extra host bookkeeping fields (id, source/provider metadata, timestamps) are
 * ignored; unknown expected block types fail closed.
 */
export function matchesExpectedMessage(actual, expected) {
  if (!isRecord(actual) || !isRecord(expected)) return false
  const role = roleOf(actual)
  if (expected.role === 'user') {
    if (role !== undefined && role !== 'user') return false
  } else if (role !== expected.role) return false
  if (expected.role === 'assistant' || expected.role === 'user') return contentBlocksMatch(actual.content, expected.content)
  if (expected.role !== 'tool') return false
  const expectedCallId = typeof expected.toolCallId === 'string' ? expected.toolCallId : expected.source?.callId
  if (typeof expectedCallId !== 'string' || expectedCallId.length === 0) return false
  const actualCallId = typeof actual.toolCallId === 'string' ? actual.toolCallId : actual.source?.callId
  if (actualCallId !== expectedCallId) return false
  if (isRecord(actual.source)) {
    if (actual.source.kind !== undefined && actual.source.kind !== 'tool') return false
    if (actual.source.callId !== undefined && actual.source.callId !== expectedCallId) return false
  }
  if (actual.isError === true) return false
  if (expected.isError === true && actual.isError !== true) return false
  return contentBlocksMatch(actual.content, expected.content)
}

/** True when the unfiltered messages end with the complete expected tail. */
function tailMatches(messages, expected) {
  if (messages.length < expected.length) return false
  const start = messages.length - expected.length
  for (let offset = 0; offset < expected.length; offset += 1) {
    if (!matchesExpectedMessage(messages[start + offset], expected[offset])) return false
  }
  return true
}

/** The current pair's plain user text, or the newest predicted user message as fallback. */
function mismatchNeedle(task, expected) {
  const direct = typeof task.expectedUser === 'string' ? comparableText(task.expectedUser) : ''
  if (direct.length > 0) return direct
  for (let index = expected.length - 1; index >= 0; index -= 1) {
    if (expected[index]?.role !== 'user') continue
    const text = comparableText(textOf(expected[index]))
    if (text.length > 0) return text
  }
  return ''
}

/**
 * v2 classification against `task.expectedTail`, the task's own predicted
 * surface messages (user, each assistant step in wire form, paired tool
 * results). Only a suffix equal to the whole expected tail is accepted after
 * runtime reminders are discarded; ordinary prior history may precede it.
 * @param {object} task task with expectedTail (and expectedUser for mismatch).
 * @param {unknown} messages the request's `options.messages`.
 * @returns {{verdict: 'match'} | {verdict: 'mismatch', reason: string} | {verdict: 'not-ours'}}
 */
export function classifyExpectedTail(task, messages) {
  if (!Array.isArray(messages)) return { verdict: 'not-ours' }
  const expected = Array.isArray(task?.expectedTail) ? task.expectedTail : []
  if (expected.length === 0) return { verdict: 'not-ours' }
  // Exact suffix first: a real user line that merely looks like runtime
  // context must never be filtered out of its own turn.
  if (tailMatches(messages, expected)) return { verdict: 'match' }
  const relevant = messages.filter((message) => !isRuntimeContext(message))
  if (tailMatches(relevant, expected)) return { verdict: 'match' }
  const needle = mismatchNeedle(task, expected)
  if (needle.length > 0 && relevant.some((message) => comparableText(textOf(message)) === needle)) {
    if (relevant.length < expected.length) {
      return { verdict: 'mismatch', reason: `请求只有 ${relevant.length} 条有效消息，少于期望的 ${expected.length} 条` }
    }
    return { verdict: 'mismatch', reason: '本轮 user 文本在请求里，但前后历史与预设的 expectedTail 结构对不上' }
  }
  return { verdict: 'not-ours' }
}

/**
 * Classify one request against the armed task.
 *
 * New v2 tasks carry `expectedTail` and take the structural matcher. Old
 * hand-built tasks (without that field) keep the legacy plain-text sequence
 * matcher byte-for-byte, so their unit tests and fixtures remain meaningful.
 *
 * Runtime-context messages are dropped before comparison: on 0.2.2-rc.5 the
 * reminder is committed as its own `user/message`, so a later request carries it
 * between the injected user line and the assistant line.
 *
 * @param {object} task task snapshot.
 * @param {unknown} messages the request's `options.messages`.
 * @returns {{verdict: 'match'} | {verdict: 'mismatch', reason: string} | {verdict: 'not-ours'}}
 */
export function classifyRequest(task, messages) {
  if (isRecord(task) && Array.isArray(task.expectedTail)) return classifyExpectedTail(task, messages)
  if (!Array.isArray(messages)) return { verdict: 'not-ours' }
  const expected = expectedSequence(task)
  if (expected.length === 0) return { verdict: 'not-ours' }

  // Exact suffix first, without dropping anything: a user line that happens to
  // look like runtime context must never be filtered out of its own turn.
  const exactStart = messages.length - expected.length
  if (exactStart >= 0 && blockMatches(messages, exactStart, expected)) return { verdict: 'match' }

  // Otherwise drop committed runtime reminders and compare the rest.
  const relevant = messages.filter((message) => !isRuntimeContext(message))
  const start = relevant.length - expected.length
  if (start >= 0 && blockMatches(relevant, start, expected)) return { verdict: 'match' }

  // Our turn but the history does not line up: the user typed in between, or a
  // different message was claimed first.
  const needle = expected[expected.length - 1].text
  if (relevant.some((message) => normalizeMessageText(textOf(message)) === needle)) {
    if (start < 0) {
      return { verdict: 'mismatch', reason: `请求只有 ${relevant.length} 条有效消息，少于期望的 ${expected.length} 条` }
    }
    return { verdict: 'mismatch', reason: '本轮 user 文本在请求里，但前后历史与预设对不上' }
  }
  return { verdict: 'not-ours' }
}

/**
 * Backwards-compatible two-outcome view used by tests: `match` or a mismatch.
 * @param {object} task task snapshot.
 * @param {unknown} messages candidate request messages.
 */
export function matchRequest(task, messages) {
  const verdict = classifyRequest(task, messages)
  if (verdict.verdict === 'match') return { verdict: 'match' }
  if (verdict.verdict === 'mismatch') return verdict
  return { verdict: 'mismatch', reason: '请求里没有本轮要注入的 user 文本' }
}
