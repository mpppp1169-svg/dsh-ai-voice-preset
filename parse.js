/**
 * Preset shape and import parsing for dsh-ai-voice-preset.
 *
 * Everything here runs at the boundary: HTTP bodies, stored v1 rows and pasted
 * text arrive as `unknown` and leave as canonical v2 presets. The queue never
 * re-validates a snapshot it took from the store.
 *
 * @module dsh-ai-voice-preset/parse
 */

import { randomUUID } from 'node:crypto'
import { Buffer } from 'node:buffer'

/** Current preset schema version. */
export const PRESET_SCHEMA_VERSION = 2

/** Marks a multi-preset export file; single-preset exports are a bare preset object. */
export const EXPORT_FORMAT = 'dsh-ai-voice-preset-export'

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

/** Total characters one preset may spend across its counted text. */
export const DEFAULT_MAX_CHARS = 2_000_000

/** Resource ceilings for one canonical preset. */
export const MAX_STEPS_PER_PAIR = 512
export const MAX_BLOCKS_PER_STEP = 2048
export const MAX_TOTAL_BLOCKS = 20_000
export const MAX_IMAGES_PER_PRESET = 1024
export const MAX_TOOL_ARGUMENT_CHARS = 2_000_000
export const MAX_META_DEPTH = 32
export const MAX_META_NODES = 100_000
export const MAX_META_BYTES = 1024 * 1024

const IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

/** True for a non-array object. */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** String, trimmed, or a failure naming the field. */
function requireText(value, field) {
  if (typeof value !== 'string') throw new PresetError('invalid-field', `${field} 必须是字符串`)
  const text = value.trim()
  if (text.length === 0) throw new PresetError('invalid-field', `${field} 不能为空`)
  return text
}

/** Positive safe integer or a failure naming the field. */
function requirePositiveInt(value, field) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new PresetError('invalid-field', `${field} 必须是正安全整数`)
  }
  return value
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

/** Validate and copy an image attachment reference; unknown keys are dropped. */
function normalizeAttachment(value, label) {
  if (!isRecord(value)) throw new PresetError('invalid-field', `${label} 必须是对象`)
  const attachmentId = value.attachmentId
  if (typeof attachmentId !== 'string' || attachmentId.length === 0 || charCount(attachmentId) > 512 || attachmentId.trim().length === 0) {
    throw new PresetError('invalid-field', `${label}.attachmentId 必须是 1–512 字的非空字符串`)
  }
  if (typeof value.mediaType !== 'string' || !IMAGE_MEDIA_TYPES.has(value.mediaType)) {
    throw new PresetError('invalid-field', `${label}.mediaType 只支持 image/png、image/jpeg、image/webp、image/gif`)
  }
  const ref = {
    attachmentId,
    mediaType: value.mediaType,
    bytes: requirePositiveInt(value.bytes, `${label}.bytes`),
    width: requirePositiveInt(value.width, `${label}.width`),
    height: requirePositiveInt(value.height, `${label}.height`),
  }
  if (value.name !== undefined) {
    if (typeof value.name !== 'string' || charCount(value.name) > 256) {
      throw new PresetError('invalid-field', `${label}.name 必须是不超过 256 字的字符串`)
    }
    ref.name = value.name
  }
  if (value.originalDimensions !== undefined) {
    if (!isRecord(value.originalDimensions)) {
      throw new PresetError('invalid-field', `${label}.originalDimensions 必须是 {width,height} 对象`)
    }
    ref.originalDimensions = {
      width: requirePositiveInt(value.originalDimensions.width, `${label}.originalDimensions.width`),
      height: requirePositiveInt(value.originalDimensions.height, `${label}.originalDimensions.height`),
    }
  }
  return ref
}

/**
 * Validate that a value is lossless JSON and return a detached copy.
 * Depth counts container levels (the root container is level 1); nodes count
 * every value including primitives. Size is the UTF-8 byte length of the
 * compact JSON serialization.
 */
function normalizeMeta(value, label) {
  let nodes = 0
  const ancestors = new Set()
  const visit = (current, depth) => {
    nodes += 1
    if (nodes > MAX_META_NODES) {
      throw new PresetError('invalid-meta', `${label} 的节点数超过上限 ${MAX_META_NODES}`)
    }
    if (current === null || typeof current === 'string' || typeof current === 'boolean') return current
    if (typeof current === 'number') {
      if (!Number.isFinite(current) || Object.is(current, -0)) {
        throw new PresetError('invalid-meta', `${label} 只能包含可无损往返的 JSON 数值`)
      }
      return current
    }
    if (typeof current !== 'object') {
      throw new PresetError('invalid-meta', `${label} 只能包含 JSON 值（不允许 undefined、函数、Symbol 或 BigInt）`)
    }
    if (ancestors.has(current)) throw new PresetError('invalid-meta', `${label} 不能含循环引用`)
    if (depth + 1 > MAX_META_DEPTH) {
      throw new PresetError('invalid-meta', `${label} 的嵌套深度超过上限 ${MAX_META_DEPTH}`)
    }
    ancestors.add(current)
    try {
      if (Object.getOwnPropertySymbols(current).length > 0) {
        throw new PresetError('invalid-meta', `${label} 不能含 Symbol 键`)
      }
      if (Array.isArray(current)) {
        const copy = new Array(current.length)
        for (let index = 0; index < current.length; index += 1) {
          if (!Object.prototype.hasOwnProperty.call(current, index)) {
            throw new PresetError('invalid-meta', `${label} 的数组不能含空洞`)
          }
          copy[index] = visit(current[index], depth + 1)
        }
        for (const key of Object.keys(current)) {
          const numeric = /^(?:0|[1-9]\d*)$/.test(key) && Number(key) < current.length
          if (!numeric) throw new PresetError('invalid-meta', `${label} 的数组不能含非索引属性`)
        }
        return copy
      }
      const prototype = Object.getPrototypeOf(current)
      if (prototype !== Object.prototype && prototype !== null) {
        throw new PresetError('invalid-meta', `${label} 只能包含普通 JSON 对象和数组`)
      }
      const keys = Object.keys(current)
      if (Object.getOwnPropertyNames(current).length !== keys.length) {
        throw new PresetError('invalid-meta', `${label} 不能含不可枚举属性`)
      }
      const copy = {}
      for (const key of keys) {
        // defineProperty keeps an own "__proto__" key as data instead of mutating the copy's prototype.
        Object.defineProperty(copy, key, { value: visit(current[key], depth + 1), enumerable: true, writable: true, configurable: true })
      }
      return copy
    } finally {
      ancestors.delete(current)
    }
  }
  let copy
  try {
    copy = visit(value, 0)
  } catch (error) {
    if (error instanceof PresetError) throw error
    throw new PresetError('invalid-meta', `${label} 不是可无损序列化的 JSON：${error instanceof Error ? error.message : String(error)}`)
  }
  let serialized
  try {
    serialized = JSON.stringify(copy)
  } catch (error) {
    throw new PresetError('invalid-meta', `${label} 无法序列化为 JSON：${error instanceof Error ? error.message : String(error)}`)
  }
  if (typeof serialized !== 'string' || Buffer.byteLength(serialized, 'utf8') > MAX_META_BYTES) {
    throw new PresetError('invalid-meta', `${label} 序列化后超过 ${MAX_META_BYTES} 字节`)
  }
  return copy
}

/** Normalize one tool result content item; only text and image exist here. */
function normalizeResultContent(raw, label, state) {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new PresetError('invalid-field', `${label} 必须是非空数组`)
  }
  return raw.map((item, index) => {
    const where = `${label} 第 ${index + 1} 项`
    if (!isRecord(item)) throw new PresetError('invalid-block', `${where} 必须是对象`)
    if (item.type === 'text') {
      if (typeof item.text !== 'string') throw new PresetError('invalid-field', `${where} 的 text 必须是字符串`)
      return { type: 'text', text: item.text }
    }
    if (item.type === 'image') {
      countImage(state, where)
      return { type: 'image', attachment: normalizeAttachment(item.attachment, `${where}.attachment`) }
    }
    throw new PresetError('invalid-block', `${where} 的类型不受支持：${String(item.type)}`)
  })
}

/** Count one image against the preset ceiling. */
function countImage(state, label) {
  state.images += 1
  if (state.images > MAX_IMAGES_PER_PRESET) {
    throw new PresetError('too-many-images', `${label}：整个预设的图片数超过上限 ${MAX_IMAGES_PER_PRESET}`)
  }
}

/** Normalize one Block; unknown block types always throw. */
function normalizeBlock(raw, label, state) {
  if (!isRecord(raw)) throw new PresetError('invalid-block', `${label} 必须是对象`)
  const type = raw.type
  if (type === 'reasoning' || type === 'text') {
    if (typeof raw.text !== 'string' || raw.text.trim().length === 0) {
      throw new PresetError('invalid-field', `${label} 的 ${type} 文本必须是非空字符串`)
    }
    return { type, text: raw.text }
  }
  if (type === 'image') {
    countImage(state, label)
    return { type: 'image', attachment: normalizeAttachment(raw.attachment, `${label}.attachment`) }
  }
  if (type === 'tool-call') {
    if (typeof raw.id !== 'string' || raw.id.trim().length === 0) {
      throw new PresetError('invalid-field', `${label}.id 必须是非空字符串`)
    }
    if (typeof raw.name !== 'string' || raw.name.trim().length === 0) {
      throw new PresetError('invalid-field', `${label}.name 必须是非空字符串`)
    }
    if (typeof raw.arguments !== 'string') {
      throw new PresetError('invalid-field', `${label}.arguments 必须是字符串`)
    }
    if (!isRecord(raw.result)) throw new PresetError('invalid-field', `${label}.result 必须是对象`)
    if (typeof raw.result.isError !== 'boolean') {
      throw new PresetError('invalid-field', `${label}.result.isError 必须是布尔值`)
    }
    const content = normalizeResultContent(raw.result.content, `${label}.result.content`, state)
    const result = { content, isError: raw.result.isError }
    if (Object.prototype.hasOwnProperty.call(raw.result, 'meta') && raw.result.meta !== undefined) {
      result.meta = normalizeMeta(raw.result.meta, `${label}.result.meta`)
    }
    return {
      type: 'tool-call',
      id: raw.id.trim(),
      name: raw.name.trim(),
      arguments: raw.arguments,
      result,
    }
  }
  throw new PresetError('invalid-block', `${label} 的类型不受支持：${String(type)}`)
}

/** Normalize `steps` of one canonical v2 pair and enforce block/tool limits. */
function normalizeSteps(rawSteps, label, state) {
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    throw new PresetError('invalid-pair', `${label}的 steps 必须是非空数组`)
  }
  if (rawSteps.length > MAX_STEPS_PER_PAIR) {
    throw new PresetError('too-many-steps', `${label}共有 ${rawSteps.length} 步，超过上限 ${MAX_STEPS_PER_PAIR}`)
  }
  return rawSteps.map((rawStep, stepIndex) => {
    const where = `${label}第 ${stepIndex + 1} 步`
    if (!isRecord(rawStep)) throw new PresetError('invalid-pair', `${where} 必须是对象`)
    if (!Array.isArray(rawStep.blocks)) throw new PresetError('invalid-pair', `${where} 的 blocks 必须是数组`)
    if (rawStep.blocks.length === 0) {
      throw new PresetError('empty-step-blocks', `${where} 的 blocks 不能为空：每个 step 至少要有一个块`)
    }
    if (rawStep.blocks.length > MAX_BLOCKS_PER_STEP) {
      throw new PresetError('too-many-blocks', `${where} 有 ${rawStep.blocks.length} 个块，超过单步上限 ${MAX_BLOCKS_PER_STEP}`)
    }
    state.totalBlocks += rawStep.blocks.length
    if (state.totalBlocks > MAX_TOTAL_BLOCKS) {
      throw new PresetError('too-many-blocks', `${label}所在预设的块总数超过上限 ${MAX_TOTAL_BLOCKS}`)
    }
    const blocks = rawStep.blocks.map((block, blockIndex) => normalizeBlock(block, `${where}第 ${blockIndex + 1} 块`, state))
    if (stepIndex < rawSteps.length - 1 && !blocks.some((block) => block.type === 'tool-call')) {
      throw new PresetError('invalid-pair', `${where}不是最后一步，但没有任何 tool-call`)
    }
    return { blocks }
  })
}

/** Legacy v1 pair: trim and require text, then wrap as a one-step canonical pair. */
function normalizeLegacyPair(entry, label, state) {
  let thinking = ''
  if (entry.thinking !== undefined && entry.thinking !== null) {
    if (typeof entry.thinking !== 'string') {
      throw new PresetError('invalid-field', `${label}的 thinking 必须是字符串`)
    }
    thinking = entry.thinking.trim()
  }
  const user = requireText(entry.user, `${label}的 user`)
  const assistant = requireText(entry.assistant, `${label}的 assistant`)
  const blocks = []
  if (thinking.length > 0) blocks.push({ type: 'reasoning', text: thinking })
  blocks.push({ type: 'text', text: assistant })
  state.totalBlocks += blocks.length
  if (state.totalBlocks > MAX_TOTAL_BLOCKS) {
    throw new PresetError('too-many-blocks', `预设的块总数超过上限 ${MAX_TOTAL_BLOCKS}`)
  }
  return { user, userImages: [], steps: [{ blocks }] }
}

/** Canonical v2 pair: preserve raw user/block text, validate attachments and steps. */
function normalizeV2Pair(entry, label, state) {
  if (typeof entry.user !== 'string') throw new PresetError('invalid-field', `${label}的 user 必须是字符串`)
  if (entry.user.trim().length === 0) throw new PresetError('invalid-field', `${label}的 user 不能为空`)
  const rawImages = entry.userImages === undefined ? [] : entry.userImages
  if (!Array.isArray(rawImages)) throw new PresetError('invalid-field', `${label}的 userImages 必须是数组`)
  const userImages = rawImages.map((ref, index) => {
    countImage(state, `${label}第 ${index + 1} 张用户图片`)
    return normalizeAttachment(ref, `${label}第 ${index + 1} 张用户图片`)
  })
  const steps = normalizeSteps(entry.steps, label, state)
  return { user: entry.user, userImages, steps }
}

/**
 * Count characters against the preset budget: user text, reasoning/text blocks,
 * tool-call names and arguments, and text items of tool results. Attachment
 * metadata, ids, isError and meta are not counted.
 * @param {{pairs?: any[]}} preset canonical preset (or a partial shape with pairs).
 */
export function countPresetChars(preset) {
  const pairs = Array.isArray(preset?.pairs) ? preset.pairs : []
  let total = 0
  for (const pair of pairs) {
    total += charCount(pair?.user)
    const steps = Array.isArray(pair?.steps) ? pair.steps : []
    for (const step of steps) {
      const blocks = Array.isArray(step?.blocks) ? step.blocks : []
      for (const block of blocks) {
        if (block?.type === 'reasoning' || block?.type === 'text') {
          total += charCount(block.text)
        } else if (block?.type === 'tool-call') {
          total += charCount(block.name) + charCount(block.arguments)
          const content = Array.isArray(block.result?.content) ? block.result.content : []
          for (const item of content) {
            if (item?.type === 'text') total += charCount(item.text)
          }
        }
      }
    }
  }
  return total
}

/**
 * Pure legacy migration: validate one v1 preset and return canonical v2.
 * The input is never mutated; `updatedAt` is preserved when it was a number,
 * so a store migration does not stamp migrated rows with the current time.
 * @param {unknown} raw legacy v1 preset object.
 * @param {{maxChars?: number, now?: number, preserveUpdatedAt?: boolean}} [options] limits.
 * @returns {object} canonical v2 preset.
 */
export function migrateV1Preset(raw, options = {}) {
  if (!isRecord(raw)) throw new PresetError('invalid-preset', '预设必须是一个对象')
  if (raw.schemaVersion !== undefined && raw.schemaVersion !== 1) {
    throw new PresetError('invalid-schema', `不支持的 schemaVersion：${String(raw.schemaVersion)}`)
  }
  return validatePreset({ ...raw, schemaVersion: 1 }, options)
}

/**
 * Normalize an untrusted preset object into the canonical v2 stored shape.
 * Accepts legacy v1 pairs or canonical v2 pairs (one shape per preset),
 * inferring the shape from `steps` when schemaVersion is absent.
 * @param {unknown} raw candidate.
 * @param {{maxChars?: number, now?: number, preserveUpdatedAt?: boolean}} [options] limits.
 * @returns {object} validated canonical preset.
 */
export function validatePreset(raw, options = {}) {
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS
  const now = options.now ?? Date.now()
  if (!isRecord(raw)) throw new PresetError('invalid-preset', '预设必须是一个对象')
  const source = /** @type {Record<string, any>} */ (raw)
  if (source.schemaVersion !== undefined && source.schemaVersion !== 1 && source.schemaVersion !== 2) {
    throw new PresetError('invalid-schema', `不支持的 schemaVersion：${String(source.schemaVersion)}`)
  }
  if (!Array.isArray(source.pairs) || source.pairs.length === 0) {
    throw new PresetError('no-pairs', '预设至少要有一对消息')
  }
  const hasSteps = source.pairs.map((pair) => isRecord(pair) && pair.steps !== undefined)
  let shape
  if (source.schemaVersion === 2) {
    if (hasSteps.some((flag) => !flag)) throw new PresetError('invalid-pair', 'schemaVersion 2 的每一对都必须包含 steps（不能混入 legacy 三字段消息对）')
    shape = 'v2'
  } else if (source.schemaVersion === 1) {
    if (hasSteps.some(Boolean)) throw new PresetError('invalid-pair', 'legacy v1 预设的消息对不能包含 steps')
    shape = 'legacy'
  } else if (hasSteps.every(Boolean)) {
    shape = 'v2'
  } else if (hasSteps.every((flag) => !flag)) {
    shape = 'legacy'
  } else {
    throw new PresetError('invalid-pair', '同一个预设不能混用 legacy 三字段消息对与带 steps 的 v2 消息对')
  }
  const state = { totalBlocks: 0, images: 0 }
  const pairs = source.pairs.map((entry, index) => {
    const label = `第 ${index + 1} 对`
    if (!isRecord(entry)) throw new PresetError('invalid-pair', `${label}不是对象`)
    return shape === 'v2' ? normalizeV2Pair(entry, label, state) : normalizeLegacyPair(entry, label, state)
  })
  const totalChars = countPresetChars({ pairs })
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
  const updatedAt = options.preserveUpdatedAt === true && typeof source.updatedAt === 'number' ? source.updatedAt : now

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
    updatedAt,
  }
}

/** Store summary fields a list row needs, without sending whole presets. */
export function summarize(preset) {
  const pairs = Array.isArray(preset?.pairs) ? preset.pairs : []
  let stepCount = 0
  let reasoningCount = 0
  let textBlockCount = 0
  let toolCallCount = 0
  let imageCount = 0
  let userImageCount = 0
  let firstAssistantLine = ''
  for (const pair of pairs) {
    if (Array.isArray(pair?.userImages)) userImageCount += pair.userImages.length
    const steps = Array.isArray(pair?.steps) ? pair.steps : []
    stepCount += steps.length
    for (const step of steps) {
      const blocks = Array.isArray(step?.blocks) ? step.blocks : []
      for (const block of blocks) {
        if (block?.type === 'reasoning') {
          reasoningCount += 1
        } else if (block?.type === 'text') {
          textBlockCount += 1
          if (firstAssistantLine.length === 0) firstAssistantLine = previewOf(block.text, 30)
        } else if (block?.type === 'image') {
          imageCount += 1
        } else if (block?.type === 'tool-call') {
          toolCallCount += 1
          const content = Array.isArray(block.result?.content) ? block.result.content : []
          for (const item of content) if (item?.type === 'image') imageCount += 1
        }
      }
    }
  }
  return {
    id: preset.id,
    name: preset.name,
    description: preset.description,
    origin: preset.origin ?? 'manual',
    mode: preset.handoffUser === null || preset.handoffUser === undefined ? 'closed' : 'open',
    pairCount: pairs.length,
    charCount: countPresetChars(preset),
    thinkingCount: reasoningCount,
    firstUserLine: previewOf(pairs[0]?.user ?? '', 30),
    firstAssistantLine,
    updatedAt: preset.updatedAt ?? 0,
    stepCount,
    reasoningCount,
    textBlockCount,
    toolCallCount,
    imageCount,
    userImageCount,
  }
}

/** Detached copy of canonical pairs, so exported files never alias the store. */
function clonePairs(pairs) {
  return structuredClone(Array.isArray(pairs) ? pairs : [])
}

/** The portable, import-ready shape of one stored preset. */
export function exportablePreset(preset) {
  return {
    schemaVersion: PRESET_SCHEMA_VERSION,
    id: preset.id,
    name: preset.name,
    description: typeof preset.description === 'string' ? preset.description : '',
    origin: preset.origin === 'generated' ? 'generated' : 'manual',
    userVoice: preset.userVoice === 'sample' ? 'sample' : 'generic',
    pairs: clonePairs(preset.pairs),
    handoffUser: typeof preset.handoffUser === 'string' ? preset.handoffUser : null,
    generation: preset.generation ?? null,
    createdAt: typeof preset.createdAt === 'number' ? preset.createdAt : 0,
  }
}

/** One downloadable file containing every selected preset. */
export function buildExportBundle(presets) {
  return {
    format: EXPORT_FORMAT,
    schemaVersion: PRESET_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    presets: presets.map(exportablePreset),
  }
}

/** Preset objects exported by this plugin, or the legacy raw backup envelope. */
function exportedPresetList(body) {
  if (Array.isArray(body) && body.length > 0 && body.every((item) => item !== null && typeof item === 'object' && Array.isArray(item.pairs))) {
    return { items: body, bundle: false }
  }
  if (body !== null && typeof body !== 'object' || Array.isArray(body)) return null
  const record = /** @type {Record<string, unknown>} */ (body)
  if (Array.isArray(record.presets) && !Array.isArray(record.pairs)) return { items: record.presets, bundle: true }
  if (record.preset !== null && typeof record.preset === 'object' && Array.isArray(/** @type {any} */ (record.preset).pairs)) {
    return { items: [record.preset], bundle: false }
  }
  return null
}

/**
 * Parse every preset in an export file (one preset, a bundle, or a list).
 * Any invalid entry rejects the whole file so a bulk import never silently
 * drops part of it.
 * @param {unknown} body parsed JSON.
 * @returns {{presets: object[], warnings: string[]}}
 */
export function presetsFromJson(body) {
  const found = exportedPresetList(body)
  if (found === null) {
    const single = presetFromJson(body)
    return { presets: [single.preset], warnings: single.warnings }
  }
  if (found.items.length === 0) throw new PresetError('no-presets', '导出文件里没有预设')
  const prefix = found.bundle || found.items.length > 1
  const presets = found.items.map((item, index) => {
    try {
      return validatePreset(item)
    } catch (error) {
      if (prefix && error instanceof PresetError) {
        throw new PresetError(error.reason, `第 ${index + 1} 个预设：${error.message}`)
      }
      throw error
    }
  })
  return { presets, warnings: [] }
}

/**
 * Parse the JSON import channel: either one preset object or a bare
 * `[{user, assistant}]` array. Export files are also accepted; use
 * `presetsFromJson` to receive every preset of a multi-preset export.
 * @param {unknown} body parsed JSON.
 * @returns {{preset: object, warnings: string[]}}
 */
export function presetFromJson(body) {
  const exported = exportedPresetList(body)
  if (exported !== null) {
    const { presets, warnings } = presetsFromJson(body)
    return { preset: presets[0], warnings }
  }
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

/** Turn an alternating `{role, content}` list into legacy pairs, merging same-role runs. */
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
 * a silent guess. The result goes through legacy normalization: text only.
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
