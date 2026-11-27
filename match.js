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
 * Add a shape here when a new DSH build introduces one; anything unrecognized
 * still fails closed rather than silently intercepting someone else's turn.
 */
const RUNTIME_PREFIXES = ['<system-reminder', 'Time sampled while preparing turn ']

/** True when a message carries Harness context rather than a conversation line. */
export function isRuntimeContext(message) {
  const role = roleOf(message)
  if (role === 'system' || role === 'developer') return true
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

/**
 * Classify one request against the armed task.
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
