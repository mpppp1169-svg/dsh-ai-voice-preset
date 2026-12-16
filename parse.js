/**
 * Preset shape and import parsing for dsh-ai-voice-preset.
 *
 * Everything here runs at the boundary: HTTP bodies and pasted text arrive as
 * `unknown` and leave as validated, normalized presets. The queue never
 * re-validates a snapshot it took from the store.
 *
 * @module dsh-ai-voice-preset/parse
 */

import { randomUUID } from 'node:crypto'

/** Current preset schema version. */
export const PRESET_SCHEMA_VERSION = 1

/** Roles a pasted line may declare. */
const LINE_ROLES = [
  { role: 'user', pattern: /^(?:用户|我|u|user)\s*[:：]\s?/i },
  { role: 'assistant', pattern: /^(?:assistant|助手|你|ai|a)\s*[:：]\s?/i },
]

/** A validation failure the route layer turns into a 400 answer. */
export class PresetError extends Error {
  /**
   * @param {string} reason machine-readable reason.
   * @param {string} message user-facing message.
   */
  constructor(reason, message) {
    super(message)
    this.name = 'PresetError'
    this.reason = reason
  }
}

/** Total characters a preset may spend on both sides of every pair. */
export const DEFAULT_MAX_CHARS = 200_000

/** String, trimmed, or a failure naming the field. */
function requireText(value, field) {
  if (typeof value !== 'string') throw new PresetError('invalid-field', `${field} 必须是字符串`)
  const text = value.trim()
  if (text.length === 0) throw new PresetError('invalid-field', `${field} 不能为空`)
  return text
}

/**
 * Character count used by budgets and the UI. Counts code points, not UTF-16
 * units, so CJK text and emoji are counted the way a reader counts them.
 */
export function charCount(text) {
  return typeof text === 'string' ? [...text].length : 0
}

/** One-line preview of a message for lists. */
export function previewOf(text, limit = 40) {
  const flat = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : ''
  const points = [...flat]
  return points.length > limit ? `${points.slice(0, limit).join('')}…` : flat
}

/**
 * Normalize an untrusted preset object into the stored shape.
 * @param {unknown} raw candidate.
 * @param {{maxChars?: number, now?: number}} [options] limits.
 * @returns {object} validated preset.
 */
export function validatePreset(raw, options = {}) {
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS
  const now = options.now ?? Date.now()
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PresetError('invalid-preset', '预设必须是一个对象')
  }
  const source = /** @type {Record<string, unknown>} */ (raw)
  if (source.schemaVersion !== undefined && source.schemaVersion !== PRESET_SCHEMA_VERSION) {
    throw new PresetError('invalid-schema', `不支持的 schemaVersion：${String(source.schemaVersion)}`)
  }
  if (!Array.isArray(source.pairs) || source.pairs.length === 0) {
    throw new PresetError('no-pairs', '预设至少要有一对消息')
  }
  const pairs = source.pairs.map((pair, index) => {
    if (pair === null || typeof pair !== 'object') {
      throw new PresetError('invalid-pair', `第 ${index + 1} 对不是对象`)
    }
    const entry = /** @type {Record<string, unknown>} */ (pair)
    let thinking = ''
    if (entry.thinking !== undefined && entry.thinking !== null) {
      if (typeof entry.thinking !== 'string') {
        throw new PresetError('invalid-field', `第 ${index + 1} 对的 thinking 必须是字符串`)
      }
      thinking = entry.thinking.trim()
    }
    return {
      user: requireText(entry.user, `第 ${index + 1} 对的 user`),
      assistant: requireText(entry.assistant, `第 ${index + 1} 对的 assistant`),
      thinking,
    }
  })
  const totalChars = pairs.reduce(
    (sum, pair) => sum + charCount(pair.user) + charCount(pair.assistant) + charCount(pair.thinking),
    0,
  )
  if (totalChars > maxChars) {
    throw new PresetError('too-long', `预设共 ${totalChars} 字，超过上限 ${maxChars} 字`)
  }

  let handoffUser = null
  if (source.handoffUser !== undefined && source.handoffUser !== null) {
    handoffUser = requireText(source.handoffUser, 'handoffUser')
    if (handoffUser.includes('\n')) {
      throw new PresetError('invalid-handoff', 'handoffUser 只能是单条消息（不能换行）')
    }
  }

  const origin = source.origin === 'generated' ? 'generated' : 'manual'
  const userVoice = source.userVoice === 'sample' ? 'sample' : 'generic'
  const id = typeof source.id === 'string' && source.id.trim().length > 0 ? source.id.trim() : randomUUID()
  const name = requireText(source.name, 'name')
  if (charCount(name) > 120) throw new PresetError('invalid-field', 'name 太长（上限 120 字）')
  const description = typeof source.description === 'string' ? source.description.trim() : ''

  return {
    schemaVersion: PRESET_SCHEMA_VERSION,
    id,
    name,
    description,
    origin,
    userVoice,
    pairs,
    handoffUser,
    generation: source.generation ?? null,
    createdAt: typeof source.createdAt === 'number' ? source.createdAt : now,
    updatedAt: now,
  }
}

/** Store summary fields a list row needs, without sending whole presets. */
export function summarize(preset) {
  const totalChars = preset.pairs.reduce(
    (sum, pair) => sum + charCount(pair.user) + charCount(pair.assistant) + charCount(pair.thinking),
    0,
  )
  const thinkingCount = preset.pairs.filter(
    (pair) => typeof pair.thinking === 'string' && pair.thinking.trim().length > 0,
  ).length
  return {
    id: preset.id,
    name: preset.name,
    description: preset.description,
    origin: preset.origin ?? 'manual',
    mode: preset.handoffUser === null || preset.handoffUser === undefined ? 'closed' : 'open',
    pairCount: preset.pairs.length,
    charCount: totalChars,
    thinkingCount,
    firstUserLine: previewOf(preset.pairs[0]?.user ?? '', 30),
    firstAssistantLine: previewOf(preset.pairs[0]?.assistant ?? '', 30),
    updatedAt: preset.updatedAt ?? 0,
  }
}

/**
 * Parse the JSON import channel: either one preset object or a bare
 * `[{user, assistant}]` array.
 * @param {unknown} body parsed JSON.
 * @returns {{preset: object, warnings: string[]}}
 */
export function presetFromJson(body) {
  const warnings = []
  let candidate
  if (Array.isArray(body)) {
    candidate = { name: '导入的预设', pairs: body }
    warnings.push('输入是裸数组，已按「用户/助手 交替」组装，预设名暂用「导入的预设」。')
  } else if (body !== null && typeof body === 'object' && Array.isArray(/** @type {any} */ (body).pairs)) {
    candidate = body
  } else if (body !== null && typeof body === 'object' && Array.isArray(/** @type {any} */ (body).messages)) {
    candidate = { name: /** @type {any} */ (body).name ?? '导入的预设', pairs: pairsFromMessages(/** @type {any} */ (body).messages, warnings) }
  } else {
    throw new PresetError('invalid-preset', 'JSON 既不是预设对象，也不是 [{user, assistant}] 数组')
  }
  if (typeof candidate.name !== 'string' || candidate.name.trim().length === 0) {
    if (candidate.name !== undefined) warnings.push('预设名为空，已改用「导入的预设」。')
    candidate.name = '导入的预设'
  }
  return { preset: validatePreset(candidate), warnings }
}

/** Turn an alternating `{role, content}` list into pairs, merging same-role runs. */
function pairsFromMessages(messages, warnings) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new PresetError('no-pairs', 'messages 为空')
  }
  const flat = []
  for (const message of messages) {
    if (message === null || typeof message !== 'object') continue
    const role = /** @type {any} */ (message).role
    const text = typeof /** @type {any} */ (message).content === 'string' ? /** @type {any} */ (message).content : ''
    const mapped = role === 'assistant' || role === 'model' ? 'assistant' : role === 'user' ? 'user' : null
    if (mapped === null || text.trim().length === 0) continue
    const last = flat[flat.length - 1]
    if (last !== undefined && last.role === mapped) {
      last.text = `${last.text}\n${text}`
      continue
    }
    flat.push({ role: mapped, text })
  }
  if (flat.length === 0) throw new PresetError('no-pairs', 'messages 里没有可用的 user/assistant 文本')
  if (flat[0].role === 'assistant') {
    warnings.push('第一条是 assistant，已丢弃；预设必须以用户消息开头。')
    flat.shift()
  }
  if (flat.length === 0) throw new PresetError('no-pairs', '丢掉首条 assistant 后没有剩余消息')
  const pairs = []
  for (let index = 0; index < flat.length; index += 2) {
    const user = flat[index]
    const assistant = flat[index + 1]
    if (assistant === undefined) {
      warnings.push(`最后一条用户消息没有对应的助手回复，已丢弃：${previewOf(user.text, 24)}`)
      break
    }
    pairs.push({ user: user.text.trim(), assistant: assistant.text.trim() })
  }
  return pairs
}

/**
 * Parse the plain-text import channel. Lines declare their role with
 * `用户:` / `我:` / `U:` / `assistant:` / `助手:` / `你:` / `AI:`; a line with
 * no marker continues the previous message. Ambiguity becomes a warning, never
 * a silent guess.
 * @param {string} text pasted transcript.
 * @param {{name?: string}} [options] preset name.
 * @returns {{preset: object, warnings: string[]}}
 */
export function presetFromText(text, options = {}) {
  if (typeof text !== 'string' || text.trim().length === 0) {
    throw new PresetError('no-pairs', '文本为空')
  }
  const warnings = []
  /** @type {{role: 'user' | 'assistant', lines: string[]}[]} */
  const messages = []
  for (const rawLine of text.replace(/\r\n?/g, '\n').split('\n')) {
    const line = rawLine.trim()
    if (line.trim().length === 0) {
      if (messages.length > 0) messages[messages.length - 1].lines.push('')
      continue
    }
    let matched = null
    for (const entry of LINE_ROLES) {
      const hit = entry.pattern.exec(line)
      if (hit !== null) {
        matched = { role: entry.role, rest: line.slice(hit[0].length) }
        break
      }
    }
    if (matched === null) {
      if (messages.length === 0) {
        messages.push({ role: 'user', lines: [line] })
        warnings.push('第一行没有角色标注，已按用户消息处理。')
      } else {
        messages[messages.length - 1].lines.push(line)
      }
      continue
    }
    const last = messages[messages.length - 1]
    if (last !== undefined && last.role === matched.role) {
      last.lines.push(matched.rest)
      warnings.push(`出现连续两条「${matched.role === 'user' ? '用户' : '助手'}」消息，已合并为一条。`)
      continue
    }
    messages.push({ role: matched.role, lines: [matched.rest] })
  }
  const flat = messages
    .map((message) => ({ role: message.role, text: message.lines.join('\n').trim() }))
    .filter((message) => message.text.length > 0)
  if (flat.length === 0) throw new PresetError('no-pairs', '文本里没有可用的消息')
  if (flat[0].role === 'assistant') {
    warnings.push('第一条是助手消息，已丢弃；预设必须以用户消息开头。')
    flat.shift()
  }
  const pairs = []
  for (let index = 0; index < flat.length; index += 2) {
    const user = flat[index]
    const assistant = flat[index + 1]
    if (assistant === undefined) {
      warnings.push(`最后一条用户消息没有对应的助手回复，已丢弃：${previewOf(user.text, 24)}`)
      break
    }
    pairs.push({ user: user.text, assistant: assistant.text })
  }
  if (pairs.length === 0) throw new PresetError('no-pairs', '按「用户/助手」成对切分后没有完整的一对')
  return {
    preset: validatePreset({
      name: options.name !== undefined && options.name.trim().length > 0 ? options.name : '粘贴导入的预设',
      pairs,
    }),
    warnings,
  }
}

/** Normalize text for prefix comparison: whitespace runs collapse to one space. */
export function normalizeMessageText(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
}
