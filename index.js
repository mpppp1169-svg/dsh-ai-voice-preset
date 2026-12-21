/**
 * Host half of dsh-ai-voice-preset.
 *
 * Injects a prepared user/assistant transcript into the current session as real
 * history. Each pair runs a real agent turn: the user side enters through
 * `agent.followup()` and lands as a normal `user/message`, while the assistant
 * side short-circuits `llm/stream` with a synthetic stream, so the loop commits
 * an ordinary `assistant/message` without calling any provider.
 *
 * Guard rail: a stream is only replaced when the task is armed for that exact
 * session *and* the request's message tail matches the expected preset prefix.
 * A mismatch fails the turn and stops the queue instead of silently calling the
 * real model.
 *
 * @module dsh-ai-voice-preset
 */

import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createStore, StorageError } from './store.js'
import {
  PresetError,
  DEFAULT_MAX_CHARS,
  buildExportBundle,
  exportablePreset,
  normalizeMessageText,
  presetsFromJson,
  presetFromText,
  summarize,
  validatePreset,
} from './parse.js'
import { BUDGETS, PROMPT_VERSION, checkDraft, readGenerationRequest, resolveGenerationTarget, runGeneration } from './generate.js'
import { classifyRequest, matchesExpectedMessage, textOf } from './match.js'

/** Cordis plugin row name. */
const name = 'ai-voice-preset'

/** Services the plugin cannot work without. */
const inject = ['connection', 'agents', 'llm', 'tools', 'attachments']

/** Build stamp: lets a verification run tell whether the Host reloaded. */
const BUILD = '2026-12-21.1'

/** Agent-scoped wire tool that replays recorded results; never a real tool name. */
const REPLAY_TOOL_NAME = 'ai_voice_preset_replay'

/** Images accepted by the asset routes (mirrors ImageMediaType). */
const IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

/** Decoded upload ceiling for POST /assets. */
const MAX_ASSET_BYTES = 25 * 1024 * 1024

/** Generation defaults to DeepSeek's official account route when it is available. */
const PREFERRED_GENERATION_PROVIDER = 'deepseek-account'
const PREFERRED_GENERATION_MODEL = 'deepseek-flash'

/** Every route of this plugin lives under this prefix. */
const BASE = '/api/local/dsh-ai-voice-preset'

/** One state may not stall longer than this before the task fails closed. */
const STEP_TIMEOUT_MS = 60_000

/** Pairs per preset are capped by characters, not count. */
const MAX_PRESET_CHARS = DEFAULT_MAX_CHARS

/** System instruction for the generation channel (canonical v3 draft shape). */
const GENERATION_SYSTEM = [
  '你只输出一个 JSON 对象，键是 pairs 与 handoffUser。pairs 的每一项形如 {"user":"…","steps":[{"blocks":[…]}]}。',
  'steps 至少有一项；每项形如 {"blocks":[{"type":"reasoning","text":"…"},{"type":"text","text":"…"}]}，块按发生顺序排列，可包含多段 reasoning 与多个 text 块，台词放在 text 块里。',
  '不要输出解释、前后缀或任何额外键；不要生成 tool-call、image 等其它块类型，也不要生成 userImages。',
  '每对至少有一段 reasoning，最后一块是 text。user 与 text 块的台词内禁止括号、旁白、角色标签、标题、列表与 Markdown；剧情确实需要展示代码、配置或命令时，只把原文放进 text 块内的 Markdown 代码围栏。',
  '每段 reasoning 都是角色说出台词前的第一人称内心活动，可分成多段、也可与 text 交替，不写任务分析，不出现「用户」「助手」「扮演」「AI」「系统」。',
].join('\n')

/** Lossless deep copy for plain JSON values (canonical presets and messages). */
function cloneJson(value) {
  if (value === undefined) return undefined
  return JSON.parse(JSON.stringify(value))
}

/** Log one line; logging must never break a task. */
function log(message) {
  try {
    console.log(`[${name}] ${message}`)
  } catch {
    // A closed stdout must not fail an import.
  }
}

/** One JSON response with no caching. */
function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  })
}

/** Map a thrown error onto the HTTP answer the Client shows. */
function failureResponse(error) {
  if (error instanceof PresetError) return json({ ok: false, reason: error.reason, error: error.message }, 400)
  if (error instanceof StorageError) return json({ ok: false, reason: error.reason, error: error.message }, 503)
  const message = error instanceof Error ? error.message : String(error)
  return json({ ok: false, reason: 'internal', error: message }, 500)
}

/**
 * The user message the loop will commit for one canonical pair. Images lead;
 * the preset's text is preserved verbatim.
 */
function userMessageOf(pair) {
  const content = []
  const images = Array.isArray(pair.userImages) ? pair.userImages : []
  for (const attachment of images) content.push({ type: 'image', attachment: cloneJson(attachment) })
  content.push({ type: 'text', text: pair.user })
  return { role: 'user', content }
}

/** The assistant message one synthetic step will commit (wire form, replay tool name). */
function assistantMessageOfStep(planStep) {
  return {
    role: 'assistant',
    content: planStep.entries.map((entry) => (entry.kind === 'tool' ? cloneJson(entry.wireBlock) : cloneJson(entry.block))),
  }
}

/** The native tool-result message a successful replay commits for one planned call. */
function toolResultMessageOfEntry(entry) {
  return {
    role: 'tool',
    toolCallId: entry.callId,
    source: { kind: 'tool', callId: entry.callId },
    content: cloneJson(entry.record.result.content),
    isError: false,
  }
}

/**
 * The synthetic stream for one canonical step. Indices start at 0 and increase
 * monotonically; every reasoning/text/image/tool-call block keeps its recorded
 * order. Steps carrying tool calls finish with `tool-calls` so the loop runs
 * them through the agent-scoped replay tool; every other step finishes `stop`.
 */
async function* syntheticStream(planStep) {
  let index = 0
  let hasToolCall = false
  for (const entry of planStep.entries) {
    if (entry.kind === 'tool') {
      hasToolCall = true
      yield { type: 'block-start', index, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index, id: entry.callId, name: REPLAY_TOOL_NAME, argumentsDelta: entry.wireArgs }
      yield { type: 'block-end', index, block: cloneJson(entry.wireBlock) }
      index += 1
      continue
    }
    const block = entry.block
    if (block.type === 'reasoning' || block.type === 'text') {
      yield { type: 'block-start', index, blockType: block.type }
      yield { type: block.type === 'reasoning' ? 'reasoning-delta' : 'text-delta', index, text: block.text }
      yield { type: 'block-end', index, block: { type: block.type, text: block.text } }
      index += 1
      continue
    }
    if (block.type === 'image') {
      yield { type: 'block-start', index, blockType: 'image' }
      yield { type: 'block-end', index, block: { type: 'image', attachment: cloneJson(block.attachment) } }
      index += 1
      continue
    }
    throw new Error(`[${name}] 不支持的预设块类型：${String(block.type)}`)
  }
  yield { type: 'finish', reason: { kind: hasToolCall ? 'tool-calls' : 'stop' } }
}

/** Clamp an integer into a range. */
function clampInt(value, fallback, min, max) {
  if (!Number.isInteger(value)) return fallback
  return Math.min(Math.max(value, min), max)
}

/** True for a non-null plain JSON object. */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Validate one ImageAttachmentRef and return a clean canonical copy, or null.
 * Shared by the asset routes, preflight and task planning so a malformed ref
 * never reaches the host attachment service or a synthesized message.
 */
function cleanImageRef(value) {
  if (!isRecord(value)) return null
  const allowed = new Set(['attachmentId', 'mediaType', 'bytes', 'width', 'height', 'name', 'originalDimensions'])
  if (Object.keys(value).some((key) => !allowed.has(key))) return null
  const { attachmentId, mediaType, bytes, width, height, name, originalDimensions } = value
  if (typeof attachmentId !== 'string' || attachmentId.trim().length === 0 || [...attachmentId].length > 512) return null
  if (typeof mediaType !== 'string' || !IMAGE_MEDIA_TYPES.has(mediaType)) return null
  for (const number of [bytes, width, height]) if (!Number.isSafeInteger(number) || number <= 0) return null
  const ref = { attachmentId, mediaType, bytes, width, height }
  if (name !== undefined) {
    if (typeof name !== 'string' || [...name].length > 256) return null
    ref.name = name
  }
  if (originalDimensions !== undefined) {
    if (!isRecord(originalDimensions)) return null
    if (Object.keys(originalDimensions).some((key) => key !== 'width' && key !== 'height')) return null
    const dims = originalDimensions
    if (!Number.isSafeInteger(dims.width) || dims.width <= 0 || !Number.isSafeInteger(dims.height) || dims.height <= 0) return null
    ref.originalDimensions = { width: dims.width, height: dims.height }
  }
  return ref
}

/** Collect every canonical image reference used by a preset, in traversal order. */
function collectPresetImageRefs(pairs) {
  const refs = []
  for (const pair of pairs) {
    for (const ref of Array.isArray(pair.userImages) ? pair.userImages : []) refs.push(ref)
    for (const step of Array.isArray(pair.steps) ? pair.steps : []) {
      for (const block of Array.isArray(step.blocks) ? step.blocks : []) {
        if (block.type === 'image') refs.push(block.attachment)
        else if (block.type === 'tool-call') {
          for (const part of block.result.content) if (part.type === 'image') refs.push(part.attachment)
        }
      }
    }
  }
  return refs
}

/**
 * Strictly decode either `{dataUrl}` or `{data,mediaType,name?}`. Returns the
 * decoded bytes or a structured error; declared image dimensions are never
 * trusted from the client, only the bytes are handed to the host service.
 */
function decodeAssetRequest(body) {
  if (!isRecord(body)) return { ok: false, status: 400, reason: 'invalid-body', error: '请求体必须是 JSON 对象' }
  const hasDataUrl = Object.hasOwn(body, 'dataUrl')
  const hasData = Object.hasOwn(body, 'data')
  if (hasDataUrl === hasData) return { ok: false, status: 400, reason: 'invalid-body', error: '请求体必须且只能提供 dataUrl 或 data 之一' }
  let mediaType
  let payload
  if (hasDataUrl) {
    if (typeof body.dataUrl !== 'string') return { ok: false, status: 400, reason: 'invalid-data-url', error: 'dataUrl 必须是字符串' }
    const comma = body.dataUrl.indexOf(',')
    if (!body.dataUrl.startsWith('data:') || comma < 5) return { ok: false, status: 400, reason: 'invalid-data-url', error: 'dataUrl 必须是 base64 编码的图片 data URL' }
    const header = body.dataUrl.slice(5, comma)
    if (!header.endsWith(';base64')) return { ok: false, status: 400, reason: 'invalid-data-url', error: 'dataUrl 必须声明 ;base64' }
    mediaType = header.slice(0, -';base64'.length)
    payload = body.dataUrl.slice(comma + 1)
  } else {
    if (typeof body.data !== 'string') return { ok: false, status: 400, reason: 'invalid-data', error: 'data 必须是 base64 字符串' }
    if (typeof body.mediaType !== 'string') return { ok: false, status: 400, reason: 'invalid-media-type', error: 'mediaType 必须是受支持的图片 MIME' }
    mediaType = body.mediaType
    payload = body.data
  }
  if (!IMAGE_MEDIA_TYPES.has(mediaType)) {
    return { ok: false, status: 400, reason: 'unsupported-media-type', error: `只接受 ${[...IMAGE_MEDIA_TYPES].join(' / ')}` }
  }
  if (payload.length === 0 || payload.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(payload)) {
    return { ok: false, status: 400, reason: 'invalid-base64', error: '图片数据不是严格的 base64' }
  }
  const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0
  const estimated = (payload.length / 4) * 3 - padding
  if (estimated > MAX_ASSET_BYTES) return { ok: false, status: 413, reason: 'asset-too-large', error: '图片解码后超过 25MB 上限' }
  const bytes = Buffer.from(payload, 'base64')
  if (bytes.toString('base64') !== payload) return { ok: false, status: 400, reason: 'invalid-base64', error: '图片数据不是规范的 base64' }
  if (bytes.byteLength === 0) return { ok: false, status: 400, reason: 'empty-asset', error: '图片数据为空' }
  if (bytes.byteLength > MAX_ASSET_BYTES) return { ok: false, status: 413, reason: 'asset-too-large', error: '图片解码后超过 25MB 上限' }
  if (body.name !== undefined) {
    if (typeof body.name !== 'string' || body.name.length > 512) return { ok: false, status: 400, reason: 'invalid-name', error: 'name 必须是不超过 512 字符的字符串' }
  }
  return { ok: true, bytes, mediaType, ...(typeof body.name === 'string' && body.name.length > 0 ? { name: body.name } : {}) }
}

/**
 * Register the plugin.
 * @param {any} ctx Cordis context with `connection`, `agents`, `llm`, `tools`, `attachments`.
 */
function apply(ctx) {
  const store = createStore({
    maxChars: MAX_PRESET_CHARS,
    onSkip: (count) => log(`skipped ${count} unreadable preset entries on load`),
  })

  /** @type {Map<string, any>} sessionId -> task */
  const tasks = new Map()
  /** @type {Map<string, NodeJS.Timeout>} sessionId -> step timer */
  const timers = new Map()

  function clearStepTimer(sessionId) {
    const timer = timers.get(sessionId)
    if (timer !== undefined) {
      clearTimeout(timer)
      timers.delete(sessionId)
    }
  }

  function armStepTimer(task) {
    clearStepTimer(task.sessionId)
    const timer = setTimeout(() => onStepTimeout(task), STEP_TIMEOUT_MS)
    // A pending step timer is not work that should keep a process alive.
    if (typeof timer.unref === 'function') timer.unref()
    timers.set(task.sessionId, timer)
  }

  function publicTask(task) {
    return {
      taskId: task.taskId,
      sessionId: task.sessionId,
      presetId: task.presetId,
      presetName: task.presetName,
      mode: task.mode,
      total: task.pairs.length,
      done: Math.min(task.completedPairs ?? task.index, task.pairs.length),
      state: task.state,
      phase: task.phase,
      error: task.error,
      committedUser: task.committedUser,
      committedAssistant: task.committedAssistant,
      partial: task.partial === true,
      replayHeld: task.registrationHeld === true,
      draining: task.drainingCancel === true,
      lastRequest: task.lastRequest ?? null,
      startedAt: task.startedAt,
      updatedAt: task.updatedAt,
    }
  }

  /** True when this task already left, or may have left, durable history behind. */
  function hasPartialHistory(task) {
    const total = task.pairs.length
    const completed = task.completedPairs ?? 0
    if (completed >= total) return false
    if (completed > 0) return true
    return (
      task.committedUser === true ||
      task.committedAssistant === true ||
      task.confirmedAssistants > 0 ||
      task.confirmedToolResults > 0 ||
      task.anyHistory === true
    )
  }

  /**
   * Dispose the agent-scoped replay tool once it is safe: no issued step can
   * still call it. `force` is reserved for task completion and plugin teardown.
   */
  function releaseReplay(task, options = {}) {
    if (task.registrationHeld !== true) return false
    if (options.force !== true && task.turnOutstanding === true) return false
    task.registrationHeld = false
    const disposer = task.registration
    task.registration = null
    try {
      if (typeof disposer === 'function') disposer()
      else if (disposer !== null && disposer !== undefined && typeof disposer.dispose === 'function') disposer.dispose()
    } catch (error) {
      log(`task ${task.taskId} replay disposer failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    try {
      task.records.clear()
    } catch {
      // A cleared map must never fail task settlement.
    }
    task.updatedAt = Date.now()
    log(`task ${task.taskId} replay tool released`)
    return true
  }

  function failTask(task, reason) {
    if (task.state !== 'running') return
    const wasHandoff = task.phase === 'handoff'
    task.state = 'failed'
    task.armed = false
    task.phase = 'failed'
    task.terminal = wasHandoff ? 'handoff-failed' : 'failed'
    task.drainingCancel = false
    clearStepTimer(task.sessionId)
    const partial = !wasHandoff && hasPartialHistory(task)
    task.partial = partial
    const completed = task.completedPairs ?? 0
    task.error = partial
      ? `${reason}（该会话已写入部分预设历史：已完成 ${completed}/${task.pairs.length} 对；重试请新建会话，插件不会自动回滚或重放）`
      : reason
    task.updatedAt = Date.now()
    log(`task ${task.taskId} failed at pair ${task.index + 1}/${task.pairs.length}: ${task.error}`)
    releaseReplay(task)
  }

  function finishTask(task) {
    task.state = 'done'
    task.armed = false
    task.phase = 'done'
    task.index = task.pairs.length
    task.completedPairs = task.pairs.length
    task.committedUser = false
    task.committedAssistant = false
    task.partial = false
    task.terminal = 'done'
    task.drainingCancel = false
    task.turnOutstanding = false
    task.updatedAt = Date.now()
    clearStepTimer(task.sessionId)
    releaseReplay(task, { force: true })
    log(`task ${task.taskId} done (${task.pairs.length} pairs)`)
  }

  /** Send the user half of the current pair and wait for its turn. */
  function sendCurrentPair(task) {
    const pair = task.pairs[task.index]
    if (pair === undefined) {
      finishTask(task)
      return
    }
    const agent = ctx.agents.get(task.sessionId)
    if (agent === undefined) {
      failTask(task, '会话的 agent 已不在内存中（可能被休眠或关闭），导入停止')
      return
    }
    task.phase = 'waiting'
    task.armed = true
    task.expectedUser = pair.user
    task.expectedUserMessage = userMessageOf(pair)
    task.committedUser = false
    task.committedAssistant = false
    task.intercepted = false
    task.error = null
    task.stepCursor = 0
    task.servedAssistants = []
    task.confirmedAssistants = 0
    task.expectedToolResults = []
    task.confirmedToolResults = 0
    task.nativeToolCalls = 0
    task.records = new Map()
    task.expectedTail.push(cloneJson(task.expectedUserMessage))
    task.turnOutstanding = true
    task.updatedAt = Date.now()
    armStepTimer(task)
    try {
      // A UserMessage needs `role`; without it the durable user/message lands
      // role-less and every later provider request of this session is rejected.
      const receipt = agent.followup({ ...cloneJson(task.expectedUserMessage), source: { kind: 'user' } })
      if (receipt !== null && receipt !== undefined && typeof receipt.then === 'function') {
        receipt.then(undefined, (error) => {
          task.turnOutstanding = false
          failTask(task, `提交用户消息失败：${error instanceof Error ? error.message : String(error)}`)
        })
      }
    } catch (error) {
      task.turnOutstanding = false
      failTask(task, `提交用户消息失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** Move to the next pair, or finish the task once every pair is committed. */
  function advance(task) {
    if (task.state !== 'running') return
    clearStepTimer(task.sessionId)
    task.index += 1
    if (task.index < task.pairs.length) {
      sendCurrentPair(task)
      return
    }
    if (task.mode === 'open' && typeof task.handoffUser === 'string' && task.handoffUser.length > 0) {
      const agent = ctx.agents.get(task.sessionId)
      if (agent === undefined) {
        failTask(task, '会话的 agent 已不在内存中，交棒的那条用户消息没有发出')
        return
      }
      // The hand-off turn calls the real model. Keep the task running until that
      // turn settles, so a provider failure is reported against this task
      // instead of showing "done 2/2" plus an unrelated turn error. The replay
      // tool must be gone before the real model sees the next request's tools.
      releaseReplay(task, { force: true })
      task.armed = false
      task.phase = 'handoff'
      task.expectedUser = task.handoffUser
      task.expectedUserMessage = userMessageOf({ user: task.handoffUser, userImages: [] })
      task.committedUser = false
      task.committedAssistant = false
      task.intercepted = false
      task.drainingCancel = false
      task.error = null
      task.turnOutstanding = true
      task.updatedAt = Date.now()
      armStepTimer(task)
      try {
        const receipt = agent.followup({ role: 'user', content: [{ type: 'text', text: task.handoffUser }], source: { kind: 'user' } })
        if (receipt !== null && receipt !== undefined && typeof receipt.then === 'function') {
          receipt.then(undefined, (error) => {
            task.turnOutstanding = false
            failTask(task, `交棒消息提交失败：${error instanceof Error ? error.message : String(error)}`)
          })
        }
      } catch (error) {
        task.turnOutstanding = false
        failTask(task, `交棒消息提交失败：${error instanceof Error ? error.message : String(error)}`)
      }
      return
    }
    finishTask(task)
  }

  function onStepTimeout(task) {
    if (task.state !== 'running') return
    if (task.phase === 'handoff') {
      if (task.committedAssistant) {
        finishTask(task)
        return
      }
      failTask(task, `交棒那一轮在 ${Math.round(STEP_TIMEOUT_MS / 1000)} 秒内没有完成`)
      return
    }
    if (task.phase !== 'waiting') return
    // Multi-step turns cannot be advanced safely without their turn/end: later
    // steps or tool results may still be pending. Fail closed and keep the
    // replay definition until that turn actually ends.
    failTask(task, `第 ${task.index + 1} 对在 ${Math.round(STEP_TIMEOUT_MS / 1000)} 秒内没有完成，已停止`)
  }

  /**
   * Advance after the current append finishes publishing.
   *
   * `session/event` fires inside `session.append`, and appending from there
   * throws "session append cannot reenter while another append is being
   * published" (measured on 0.2.2-rc.5). The next follow-up therefore leaves the
   * publish stack first.
   */
  function deferAdvance(task) {
    const timer = setTimeout(() => advance(task), 0)
    if (typeof timer.unref === 'function') timer.unref()
  }

  // ---------------------------------------------------------------- routes

  async function handlePresets(request) {
    const method = request.method
    const url = new URL(request.url, 'http://local.invalid')
    if (method === 'GET' || method === 'HEAD') {
      const id = url.searchParams.get('id') ?? ''
      if (id.length > 0) {
        const preset = await store.get(id)
        if (preset === undefined) return json({ ok: false, reason: 'no-preset', error: '预设不存在' }, 404)
        return json({ ok: true, preset })
      }
      const presets = await store.list()
      return json({
        ok: true,
        build: BUILD,
        file: store.file,
        broken: store.brokenReason(),
        presets: presets.map(summarize),
      })
    }
    if (method === 'DELETE') {
      const id = url.searchParams.get('id') ?? ''
      if (id.length === 0) return json({ ok: false, reason: 'no-id', error: '缺少 id' }, 400)
      const removed = await store.remove(id)
      return json({ ok: true, removed })
    }
    const body = await request.json().catch(() => null)
    if (body === null || typeof body !== 'object') return json({ ok: false, reason: 'invalid-body', error: '请求体必须是 JSON 对象' }, 400)
    if (Array.isArray(/** @type {any} */ (body).presets)) {
      const candidates = /** @type {any} */ (body).presets
      if (candidates.length === 0) return json({ ok: false, reason: 'no-presets', error: '没有可导入的预设' }, 400)
      const presets = candidates.map((candidate, index) => {
        try {
          return validatePreset(candidate, { maxChars: MAX_PRESET_CHARS })
        } catch (error) {
          if (error instanceof PresetError) throw new PresetError(error.reason, `第 ${index + 1} 个预设：${error.message}`)
          throw error
        }
      })
      await store.upsertMany(presets)
      return json({ ok: true, imported: presets.length, presets: presets.map(summarize) })
    }
    const candidate = /** @type {any} */ (body).preset ?? body
    const preset = validatePreset(candidate, { maxChars: MAX_PRESET_CHARS })
    await store.upsert(preset)
    return json({ ok: true, preset: summarize(preset) })
  }

  async function handleImport(request) {
    const body = await request.json().catch(() => null)
    if (body === null || typeof body !== 'object') return json({ ok: false, reason: 'invalid-body', error: '请求体必须是 JSON 对象' }, 400)
    const source = /** @type {any} */ (body)
    const content = typeof source.content === 'string' ? source.content : ''
    const format = source.format === 'text' ? 'text' : 'json'
    if (content.trim().length === 0) return json({ ok: false, reason: 'empty', error: '内容为空' }, 400)
    let presets
    let warnings
    if (format === 'text') {
      const parsed = presetFromText(content, { name: typeof source.name === 'string' ? source.name : '' })
      presets = [parsed.preset]
      warnings = parsed.warnings
    } else {
      let parsed
      try {
        parsed = JSON.parse(content)
      } catch (error) {
        return json({ ok: false, reason: 'invalid-json', error: `不是合法 JSON：${error instanceof Error ? error.message : ''}` }, 400)
      }
      const result = presetsFromJson(parsed)
      presets = result.presets
      warnings = result.warnings
    }
    const first = presets[0]
    return json({
      ok: true,
      count: presets.length,
      warnings,
      preset: first,
      presets,
      preview: {
        ...summarize(first),
        handoffUser: first.handoffUser,
        pairs: first.pairs,
      },
    })
  }

  async function handleExport(request) {
    const url = new URL(request.url, 'http://local.invalid')
    const id = url.searchParams.get('id') ?? ''
    if (id.length > 0) {
      const preset = await store.get(id)
      if (preset === undefined) return json({ ok: false, reason: 'no-preset', error: '预设不存在' }, 404)
      return json(exportablePreset(preset))
    }
    return json(buildExportBundle(await store.list()))
  }

  /**
   * Start one import task for a session. Shared by the HTTP route and the
   * `ai_voice_preset` tool, so both callers get identical guards.
   * @param {string} sessionId target session.
   * @param {string} presetId preset to inject.
   * @returns {Promise<{status: number, body: object}>}
   */
  async function startImport(sessionId, presetId) {
    if (sessionId.length === 0) return { status: 400, body: { ok: false, reason: 'no-session', error: '缺少 sessionId' } }
    if (presetId.length === 0) return { status: 400, body: { ok: false, reason: 'no-preset', error: '缺少 presetId' } }
    const running = tasks.get(sessionId)
    if (running !== undefined && taskBlocksSession(running)) {
      return {
        status: 409,
        body: { ok: false, reason: 'busy', error: `这个会话正在导入「${running.presetName}」`, task: publicTask(running) },
      }
    }
    const preset = await store.get(presetId)
    if (preset === undefined) return { status: 404, body: { ok: false, reason: 'no-preset', error: '预设不存在或已被删除' } }
    return startImportWithPreset(sessionId, preset)
  }

  /**
   * Start an import for an already-resolved preset snapshot.
   * @param {string} sessionId target session.
   * @param {any} preset validated preset.
   * @returns {Promise<{status: number, body: object}>}
   */
  /** Whether a task still owns an issued turn or a live replay registration. */
  function taskBlocksSession(task) {
    if (task === undefined) return false
    return task.state === 'running' || task.drainingCancel === true || task.registrationHeld === true
  }

  /**
   * Preflight every picture reference through the host attachment store. The
   * import starts only when each referenced image can be read back with the
   * recorded byte length; nothing is registered or followed up on failure.
   */
  async function preflightPresetImages(pairs) {
    const rawRefs = collectPresetImageRefs(pairs)
    if (rawRefs.length === 0) return { ok: true, checked: 0 }
    const unique = new Map()
    for (const raw of rawRefs) {
      const ref = cleanImageRef(raw)
      if (ref === null) return { ok: false, status: 400, reason: 'invalid-asset-ref', error: '预设包含格式不合法的图片引用，导入未开始' }
      unique.set(JSON.stringify(ref), ref)
    }
    const service = ctx.attachments
    if (service === undefined || service === null || typeof service.readImage !== 'function') {
      return { ok: false, status: 503, reason: 'attachments-unavailable', error: '宿主附件服务不可用，无法预检图片，导入未开始' }
    }
    const refs = [...unique.values()]
    const checks = await Promise.all(
      refs.map(async (ref) => {
        try {
          const stored = await service.readImage(cloneJson(ref))
          const data = stored?.data
          if (!(data instanceof Uint8Array) && !(data instanceof ArrayBuffer) && !ArrayBuffer.isView(data)) {
            return { ok: false, ref, error: '附件服务没有返回图片字节' }
          }
          if (data.byteLength !== ref.bytes) return { ok: false, ref, error: `读回字节数 ${data.byteLength} 与引用的 ${ref.bytes} 不一致` }
          return { ok: true }
        } catch (error) {
          return { ok: false, ref, error: error instanceof Error ? error.message : String(error) }
        }
      }),
    )
    const failed = checks.find((check) => check.ok !== true)
    if (failed !== undefined) {
      return {
        ok: false,
        status: 409,
        reason: 'asset-preflight-failed',
        error: `图片附件预检失败（${failed.ref.attachmentId}）：${failed.error}。导入未开始`,
        attachmentId: failed.ref.attachmentId,
      }
    }
    return { ok: true, checked: refs.length }
  }

  /**
   * Turn canonical steps into immutable wire entries. Every tool call gets a
   * fresh opaque token and host call id; only calls in the final step carry the
   * terminal mark that lets the successful replay conclude the turn.
   */
  function planSteps(pairs) {
    return pairs.map((pair) =>
      pair.steps.map((step, stepIndex) => ({
        index: stepIndex,
        entries: step.blocks.map((block) => {
          if (block.type !== 'tool-call') return { kind: 'block', block: cloneJson(block) }
          const token = randomUUID()
          const callId = `call_${randomUUID()}`
          const wireArgs = JSON.stringify({ key: token, tool: block.name, arguments: block.arguments })
          const record = {
            terminal: stepIndex === pair.steps.length - 1,
            consumed: false,
            result: {
              content: cloneJson(block.result.content),
              isError: block.result.isError === true,
              ...(block.result.meta === undefined ? {} : { meta: cloneJson(block.result.meta) }),
            },
          }
          return {
            kind: 'tool',
            callId,
            token,
            wireArgs,
            wireBlock: { type: 'tool-call', id: callId, name: REPLAY_TOOL_NAME, arguments: wireArgs },
            record,
          }
        }),
      })),
    )
  }

  /** The recorded call behind a render/presentation lookup, regardless of consumption. */
  function replayRecordOf(task, args) {
    const key = isRecord(args) ? args.key : undefined
    const record = typeof key === 'string' ? task.records.get(key) : undefined
    if (record === undefined) throw new Error(`${REPLAY_TOOL_NAME}: no recorded replay result for this key`)
    return record
  }

  /**
   * The agent-scoped replay tool. It recognizes only this task's opaque keys,
   * returns recorded material with no external effect, and concludes a turn
   * only when a terminal call succeeds.
   */
  function buildReplayTool(task) {
    return {
      name: REPLAY_TOOL_NAME,
      description:
        'Replay recorded results from a prepared preset transcript. Only the opaque key issued by the active import is recognized; it returns the recorded result with no external side effects, performs no real tool work, and never calls a provider.',
      parameters: {
        type: 'object',
        required: ['key'],
        additionalProperties: true,
        properties: {
          key: { type: 'string', description: 'Opaque replay token.' },
          tool: { type: 'string' },
          arguments: { type: 'string' },
        },
      },
      output: {
        schema: {
          type: 'object',
          properties: { replayed: { type: 'boolean' } },
          required: ['replayed'],
          additionalProperties: false,
        },
        render: (args, value) => cloneJson(replayRecordOf(task, args).result.content),
        presentationMeta: (args, value) => {
          const meta = replayRecordOf(task, args).result.meta
          return meta === undefined ? null : cloneJson(meta)
        },
      },
      async execute(args, exec) {
        const key = isRecord(args) ? args.key : undefined
        const record = typeof key === 'string' ? task.records.get(key) : undefined
        if (record === undefined) throw new Error(`${REPLAY_TOOL_NAME}: unknown or expired replay key`)
        if (record.consumed === true) throw new Error(`${REPLAY_TOOL_NAME}: replay key already consumed`)
        record.consumed = true
        const value = { replayed: true }
        if (record.terminal === true) {
          if (exec === null || typeof exec !== 'object' || typeof exec.concludeTurn !== 'function') {
            throw new Error(`${REPLAY_TOOL_NAME}: this host execution cannot conclude the turn`)
          }
          exec.concludeTurn()
        }
        return value
      },
    }
  }

  /**
   * Start an import for an already-resolved preset snapshot.
   * @param {string} sessionId target session.
   * @param {any} preset validated canonical preset.
   * @returns {Promise<{status: number, body: object}>}
   */
  async function startImportWithPreset(sessionId, preset) {
    const running = tasks.get(sessionId)
    if (running !== undefined && taskBlocksSession(running)) {
      return {
        status: 409,
        body: { ok: false, reason: 'busy', error: `这个会话正在导入「${running.presetName}」`, task: publicTask(running) },
      }
    }
    const agent = ctx.agents.get(sessionId)
    if (agent === undefined) {
      return {
        status: 409,
        body: { ok: false, reason: 'no-agent', error: '这个会话当前没有在内存中的 agent（可能已休眠），先在界面上打开它' },
      }
    }
    const agentStatus = typeof agent.status === 'string' ? agent.status : 'unknown'
    if (agentStatus !== 'idle') {
      return { status: 409, body: { ok: false, reason: 'busy-agent', error: `会话状态是 ${agentStatus}，等它空闲再插入` } }
    }
    const pairs = cloneJson(preset.pairs)
    const preflight = await preflightPresetImages(pairs)
    if (preflight.ok !== true) {
      return {
        status: preflight.status,
        body: {
          ok: false,
          reason: preflight.reason,
          error: preflight.error,
          ...(preflight.attachmentId === undefined ? {} : { attachmentId: preflight.attachmentId }),
        },
      }
    }
    const plan = planSteps(pairs)
    const usesReplay = plan.some((steps) => steps.some((step) => step.entries.some((entry) => entry.kind === 'tool')))
    const task = {
      taskId: randomUUID(),
      sessionId,
      presetId: preset.id,
      presetName: preset.name,
      mode: preset.handoffUser === null || preset.handoffUser === undefined ? 'closed' : 'open',
      pairs,
      plan,
      handoffUser: typeof preset.handoffUser === 'string' ? preset.handoffUser : null,
      index: 0,
      completedPairs: 0,
      state: 'running',
      phase: 'sending',
      armed: false,
      expectedUser: '',
      expectedUserMessage: null,
      expectedTail: [],
      committedUser: false,
      committedAssistant: false,
      partial: false,
      anyHistory: false,
      intercepted: false,
      lastRequest: null,
      error: null,
      stepCursor: 0,
      servedAssistants: [],
      confirmedAssistants: 0,
      expectedToolResults: [],
      confirmedToolResults: 0,
      nativeToolCalls: 0,
      records: new Map(),
      registration: null,
      registrationHeld: false,
      turnOutstanding: false,
      drainingCancel: false,
      startedAt: Date.now(),
      updatedAt: Date.now(),
    }
    if (usesReplay) {
      const scopedTools = agent.ctx !== null && agent.ctx !== undefined ? agent.ctx.tools : undefined
      if (scopedTools === undefined || scopedTools === null || typeof scopedTools.register !== 'function') {
        return {
          status: 409,
          body: { ok: false, reason: 'replay-unavailable', error: '目标 Agent scope 没有可用的工具注册表，无法注册回放工具，导入未开始' },
        }
      }
      let disposer
      try {
        disposer = scopedTools.register(buildReplayTool(task))
      } catch (error) {
        return {
          status: 409,
          body: {
            ok: false,
            reason: 'replay-register-failed',
            error: `无法在这个 Agent scope 注册回放工具：${error instanceof Error ? error.message : String(error)}`,
          },
        }
      }
      if (typeof disposer !== 'function' && !(disposer !== null && disposer !== undefined && typeof disposer.dispose === 'function')) {
        return {
          status: 409,
          body: { ok: false, reason: 'replay-register-failed', error: '回放工具注册没有返回 disposer，导入未开始' },
        }
      }
      task.registration = disposer
      task.registrationHeld = true
    }
    tasks.set(sessionId, task)
    log(`task ${task.taskId} start: preset "${preset.name}", ${task.pairs.length} pairs, ${pairs.reduce((sum, pair) => sum + pair.steps.length, 0)} steps, mode ${task.mode}`)
    sendCurrentPair(task)
    return { status: 202, body: { ok: true, task: publicTask(task) } }
  }

  /** Cancel one session's task; shared by the route and the tool. */
  function cancelImport(sessionId) {
    const task = tasks.get(sessionId)
    if (task === undefined) return { status: 404, body: { ok: false, reason: 'no-task', error: '这个会话没有任务' } }
    const wasRunning = task.state === 'running'
    task.state = 'cancelled'
    task.terminal = 'cancel'
    if (wasRunning) task.error = '用户取消'
    task.updatedAt = Date.now()
    clearStepTimer(sessionId)
    if (wasRunning && task.turnOutstanding === true && task.phase === 'waiting' && (task.registrationHeld === true || task.intercepted === true)) {
      // A synthetic step (or a queued tool-capable turn) is already issued. Keep
      // serving this turn to its natural turn/end so no tool call is orphaned;
      // advance stops afterwards. A never-intercepted plain turn keeps the
      // historical cancel behaviour.
      task.drainingCancel = true
      task.armed = true
      task.phase = 'cancelled'
      task.partial = hasPartialHistory(task)
    } else {
      task.drainingCancel = false
      task.armed = false
      task.phase = 'cancelled'
      task.partial = wasRunning ? hasPartialHistory(task) : task.partial === true
      if (task.registrationHeld !== true) task.turnOutstanding = false
      releaseReplay(task)
    }
    log(`task ${task.taskId} cancelled at pair ${task.index + 1}/${task.pairs.length}${task.drainingCancel === true ? ' (draining issued turn)' : ''}`)
    return { status: 200, body: { ok: true, task: publicTask(task) } }
  }

  async function handleTask(request) {
    const method = request.method
    const url = new URL(request.url, 'http://local.invalid')
    if (method === 'GET' || method === 'HEAD') {
      const sessionId = url.searchParams.get('sessionId') ?? ''
      if (sessionId.length > 0) {
        const task = tasks.get(sessionId)
        return json({ ok: true, task: task === undefined ? null : publicTask(task) })
      }
      return json({ ok: true, tasks: [...tasks.values()].map(publicTask) })
    }
    if (method === 'DELETE') {
      const sessionId = url.searchParams.get('sessionId') ?? ''
      const outcome = cancelImport(sessionId)
      return json(outcome.body, outcome.status)
    }

    const body = await request.json().catch(() => null)
    if (body === null || typeof body !== 'object') return json({ ok: false, reason: 'invalid-body', error: '请求体必须是 JSON 对象' }, 400)
    const source = /** @type {any} */ (body)
    const sessionId = typeof source.sessionId === 'string' ? source.sessionId.trim() : ''
    const presetId = typeof source.presetId === 'string' ? source.presetId.trim() : ''
    const outcome = await startImport(sessionId, presetId)
    return json(outcome.body, outcome.status)
  }

  /** Default model selection of the product, or null when none is configured. */
  function currentDefaultSelection() {
    const service = typeof ctx.get === 'function' ? ctx.get('agentDefaultModel') : undefined
    const selection =
      service !== undefined && typeof service.currentSelection === 'function' ? service.currentSelection() : undefined
    if (selection === undefined || selection === null) return null
    if (typeof selection.provider !== 'string' || typeof selection.model !== 'string') return null
    return {
      provider: selection.provider,
      model: selection.model,
      ...(typeof selection.reasoningEffort === 'string' ? { reasoningEffort: selection.reasoningEffort } : {}),
    }
  }

  /** Listed provider ids, tolerating either string or `{id}` entries. */
  function listedProviderIds() {
    try {
      return ctx.llm
        .listProviders()
        .map((entry) => (typeof entry === 'string' ? entry : String(entry?.id ?? '')))
        .filter((id) => id.length > 0)
    } catch {
      return []
    }
  }

  /** Listed model ids of one provider, tolerating either string or `{id}` entries. */
  async function listedModelIds(provider) {
    if (provider.length === 0) return []
    try {
      const models = await ctx.llm.listModels(provider)
      return models.map((entry) => (typeof entry === 'string' ? entry : String(entry?.id ?? ''))).filter((id) => id.length > 0)
    } catch {
      return []
    }
  }

  /**
   * Default target for generation (not for ordinary chat). Prefer DeepSeek's
   * official account route because the generator always asks for effort `off`,
   * which that route supports; fall back to the agent default when unavailable.
   */
  async function generationDefaultSelection() {
    const current = currentDefaultSelection()
    if (listedProviderIds().length > 0 && !listedProviderIds().includes(PREFERRED_GENERATION_PROVIDER)) return current
    const models = await listedModelIds(PREFERRED_GENERATION_PROVIDER)
    if (models.length === 0) return current
    const model = models.includes(PREFERRED_GENERATION_MODEL) ? PREFERRED_GENERATION_MODEL : models[0]
    return { provider: PREFERRED_GENERATION_PROVIDER, model }
  }

  /** Resolve the provider/model one generation request would use; omitted halves use the generation default. */
  async function targetOf(body) {
    const provider = typeof body?.provider === 'string' ? body.provider.trim() : ''
    const model = typeof body?.model === 'string' ? body.model.trim() : ''
    const fallback = await generationDefaultSelection()
    const providers = provider.length > 0 ? listedProviderIds() : []
    const models = provider.length > 0 ? await listedModelIds(provider) : model.length > 0 ? await listedModelIds(fallback?.provider ?? '') : []
    return resolveGenerationTarget({ provider, model }, providers, models, fallback)
  }

  /** Persist one generation sample next to the preset store (local evidence only, never sent anywhere). */
  async function writeGenerationEvidence(payload) {
    const directory = join(dirname(store.file), 'verify')
    await mkdir(directory, { recursive: true })
    const file = join(directory, `generate-${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
    await writeFile(file, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    return file
  }

  /**
   * Resolve the target, require the caller to confirm exactly that target, then
   * run one generation. The confirmation binding keeps a silently switched
   * default from sending a character card to a provider the user did not approve.
   */
  async function runGenerationFor(body) {
    const target = await targetOf(body)
    const expected = `${target.provider}/${target.model}`
    const confirmed = typeof body?.confirmedTarget === 'string' ? body.confirmedTarget.trim() : ''
    if (confirmed !== expected) {
      throw new PresetError('unconfirmed-target', `发送目标没有确认：这次实际会发往 ${expected}`)
    }
    const generation = readGenerationRequest({ ...body, provider: target.provider, model: target.model })
    const startedAt = Date.now()
    const result = await runGeneration({
      llm: ctx.llm,
      provider: generation.provider,
      model: generation.model,
      maxTokens: generation.maxTokens,
      temperature: generation.temperature,
      card: generation.card,
      goal: generation.goal,
      voice: generation.voice,
      mode: generation.mode,
      budget: generation.budget,
      reasoningEffort: 'off',
      system: GENERATION_SYSTEM,
    })
    const budgetName =
      typeof body?.budget === 'string' && Object.hasOwn(BUDGETS, body.budget) ? body.budget : 'standard'
    return { target, generation, result, budgetName, elapsedMs: Date.now() - startedAt }
  }

  /** Response body shared by the HTTP route and the agent tool. */
  function generationAnswer(outcome) {
    const { target, generation, result, elapsedMs } = outcome
    const budgetName = typeof outcome.budgetName === 'string' ? outcome.budgetName : 'standard'
    const card = generation.card ?? {}
    return {
      ok: true,
      build: BUILD,
      provider: target.provider,
      model: target.model,
      targetSource: target.source,
      draft: result.draft,
      checks: result.checks,
      cardWarnings: generation.cardWarnings,
      suggestedName: typeof card.name === 'string' ? card.name.trim() : '',
      cardSummary: {
        name: typeof card.name === 'string' ? card.name : '',
        descriptionChars: String(card.description ?? '').length,
        personalityChars: String(card.personality ?? '').length,
        scenarioChars: String(card.scenario ?? '').length,
        firstMesChars: String(card.firstMes ?? '').length,
        sampleCount: Array.isArray(card.samples) ? card.samples.length : 0,
      },
      promptVersion: PROMPT_VERSION,
      budget: generation.budget,
      mode: generation.mode,
      elapsedMs,
      generation: {
        provider: target.provider,
        model: target.model,
        sampling: { temperature: generation.temperature, maxTokens: generation.maxTokens },
        goal: generation.goal,
        budgetName,
        cardHash: null,
        normalizedInput: null,
        rawAnswer: result.raw,
        schemaVersion: 1,
        promptVersion: PROMPT_VERSION,
        createdAt: Date.now(),
      },
    }
  }

  /** `GET /generate/target`: the default selection the panel shows before the user confirms it. */
  async function handleGenerateTarget() {
    return json({ ok: true, target: await generationDefaultSelection() })
  }

  /** `POST /generate/check`: deterministic re-check of an edited draft; never calls a model. */
  async function handleGenerateCheck(request) {
    const body = await request.json().catch(() => null)
    if (body === null || typeof body !== 'object') {
      return json({ ok: false, reason: 'invalid-body', error: '请求体必须是 JSON 对象' }, 400)
    }
    const { checks } = checkDraft(body)
    return json({ ok: true, checks })
  }

  /** `POST /generate`: one real generation behind an explicit confirmation of the target. */
  async function handleGenerate(request) {
    const body = await request.json().catch(() => null)
    if (body === null || typeof body !== 'object') {
      return json({ ok: false, reason: 'invalid-body', error: '请求体必须是 JSON 对象' }, 400)
    }
    return json(generationAnswer(await runGenerationFor(body)))
  }

  async function handleProviders(request) {
    const url = new URL(request.url, 'http://local.invalid')
    const provider = url.searchParams.get('provider') ?? ''
    /** One listing entry as `{id, name}`, whichever shape the adapter returned. */
    const listed = (entry) => {
      if (typeof entry === 'string') return { id: entry, name: entry }
      const id = typeof entry?.id === 'string' ? entry.id : ''
      const name = typeof entry?.name === 'string' && entry.name.length > 0 ? entry.name : id
      return { id, name }
    }
    if (provider.length === 0) {
      const providers = ctx.llm.listProviders().map(listed).filter((entry) => entry.id.length > 0)
      return json({ ok: true, providers })
    }
    const models = (await ctx.llm.listModels(provider)).map(listed).filter((entry) => entry.id.length > 0)
    return json({ ok: true, models })
  }

  async function handleStatus() {
    return json({
      ok: true,
      build: BUILD,
      file: store.file,
      broken: store.brokenReason(),
      promptVersion: PROMPT_VERSION,
      budgets: BUDGETS,
      tasks: [...tasks.values()].map(publicTask),
      stepTimeoutMs: STEP_TIMEOUT_MS,
      maxPresetChars: MAX_PRESET_CHARS,
    })
  }

  /** POST /assets: strictly decode one local image upload and store it via the host attachment service. */
  async function handleAssets(request) {
    const body = await request.json().catch(() => null)
    const decoded = decodeAssetRequest(body)
    if (decoded.ok !== true) return json({ ok: false, reason: decoded.reason, error: decoded.error }, decoded.status)
    const service = ctx.attachments
    if (service === undefined || service === null || typeof service.saveImage !== 'function') {
      return json({ ok: false, reason: 'attachments-unavailable', error: '宿主附件服务不可用，无法保存图片' }, 503)
    }
    let ref
    try {
      const input = { data: new Uint8Array(decoded.bytes), mediaType: decoded.mediaType }
      if (decoded.name !== undefined) input.name = decoded.name
      ref = await service.saveImage(input)
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : ''
      const status = /TOO_LARGE|TOO_MANY/i.test(code) ? 413 : 400
      return json(
        {
          ok: false,
          reason: status === 413 ? 'asset-too-large' : 'asset-rejected',
          error: `附件服务拒绝了这张图片：${error instanceof Error ? error.message : String(error)}`,
          ...(code.length > 0 ? { code } : {}),
        },
        status,
      )
    }
    const clean = cleanImageRef(ref)
    if (clean === null) return json({ ok: false, reason: 'invalid-saved-ref', error: '附件服务返回了不合法的图片引用' }, 502)
    return json({ ok: true, ref: clean })
  }

  /** GET /asset: serve one validated local attachment's bytes; never proxies a URL. */
  async function handleAsset(request) {
    const url = new URL(request.url, 'http://local.invalid')
    const raw = url.searchParams.get('ref')
    if (raw === null || raw.length === 0) return json({ ok: false, reason: 'missing-ref', error: '缺少 ref 参数' }, 400)
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      return json({ ok: false, reason: 'invalid-ref', error: 'ref 不是合法的 JSON' }, 400)
    }
    const ref = cleanImageRef(parsed)
    if (ref === null) return json({ ok: false, reason: 'invalid-ref', error: 'ref 不是合法的图片附件引用' }, 400)
    const service = ctx.attachments
    if (service === undefined || service === null || typeof service.readImage !== 'function') {
      return json({ ok: false, reason: 'attachments-unavailable', error: '宿主附件服务不可用，无法读取图片' }, 503)
    }
    let stored
    try {
      stored = await service.readImage(cloneJson(ref))
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : ''
      const status = code === 'ATTACHMENT_NOT_FOUND' ? 404 : /INVALID_ATTACHMENT_REF|UNSUPPORTED/.test(code) ? 400 : 502
      return json(
        {
          ok: false,
          reason: 'asset-unavailable',
          error: `无法读取这张图片：${error instanceof Error ? error.message : String(error)}`,
          ...(code.length > 0 ? { code } : {}),
        },
        status,
      )
    }
    const data = stored?.data
    if (!(data instanceof Uint8Array) && !(data instanceof ArrayBuffer) && !ArrayBuffer.isView(data)) {
      return json({ ok: false, reason: 'asset-unavailable', error: '附件服务没有返回图片字节' }, 502)
    }
    const bytes = data instanceof Uint8Array ? data : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data)
    return new Response(bytes, {
      status: 200,
      headers: { 'content-type': ref.mediaType, 'cache-control': 'no-store' },
    })
  }

  /** Wrap one handler so every thrown error becomes a JSON answer. */
  function route(handler) {
    return async (request) => {
      try {
        return await handler(request)
      } catch (error) {
        return failureResponse(error)
      }
    }
  }

  // ------------------------------------------------------- registrations

  /**
   * End-to-end diagnostic: create a throwaway session, import two pairs through
   * the real loop, record the committed events and the resulting model
   * messages, then dispose the session. It never touches an existing session.
   * @param {string} presetId preset to use, or empty for the built-in two pairs.
   */
  /**
   * Send one real user turn and report whether real assistant text landed.
   * The import replaces provider calls for its own pairs; this turn proves the
   * session is still usable afterwards.
   */
  async function realTurn(sessionId, agent) {
    const result = { ok: false, reason: null, error: null, reply: '', eventTypes: [] }
    let stop = () => {}
    const settled = new Promise((resolve) => {
      const timer = setTimeout(() => resolve('timeout'), 30_000)
      if (typeof timer.unref === 'function') timer.unref()
      stop = ctx.on('session/event', (session, event) => {
        if (session === null || typeof session !== 'object' || /** @type {any} */ (session).id !== sessionId) return
        const type = /** @type {any} */ (event)?.type
        result.eventTypes.push(type)
        if (type === 'assistant/message') result.reply = textOf(/** @type {any} */ (event)?.data?.message).slice(0, 160)
        if (type === 'turn/end') {
          const reason = /** @type {any} */ (event)?.data?.reason
          result.reason = reason === undefined ? null : JSON.parse(JSON.stringify(reason))
          if (typeof reason?.error?.message === 'string') result.error = reason.error.message
          clearTimeout(timer)
          stop()
          resolve('done')
        }
      })
    })
    try {
      agent.followup({ role: 'user', content: [{ type: 'text', text: '只回复两个字：收到' }], source: { kind: 'user' } })
    } catch (error) {
      stop()
      result.error = error instanceof Error ? error.message : String(error)
      return result
    }
    const outcome = await settled
    result.ok = outcome === 'done' && result.error === null && result.reply.length > 0
    return result
  }

  /** Block kinds of one message, in stored order. */
  function contentTypesOf(message) {
    const content = message !== null && typeof message === 'object' && Array.isArray(/** @type {any} */ (message).content)
      ? /** @type {any} */ (message).content
      : []
    return content.map((block) => (block !== null && typeof block === 'object' && typeof block.type === 'string' ? block.type : typeof block))
  }

  async function selfTest(presetId, target = {}) {
    const overrideProvider = typeof target.provider === 'string' ? target.provider.trim() : ''
    const overrideModel = typeof target.model === 'string' ? target.model.trim() : ''
    const defaultModel = typeof ctx.get === 'function' ? ctx.get('agentDefaultModel') : undefined
    const selection =
      defaultModel !== undefined && typeof defaultModel.currentSelection === 'function' ? defaultModel.currentSelection() : undefined
    const provider = overrideProvider.length > 0 ? overrideProvider : selection?.provider
    const model = overrideModel.length > 0 ? overrideModel : overrideProvider.length > 0 ? '' : selection?.model
    if (typeof provider !== 'string' || typeof model !== 'string' || provider.length === 0 || model.length === 0) {
      return { ok: false, reason: 'no-model', error: '没有可用的默认模型选择，无法自检' }
    }
    let preset = presetId.length > 0 ? await store.get(presetId) : undefined
    if (preset === undefined) {
      preset = validatePreset({
        name: '自检预设',
        pairs: [
          {
            user: '你今天怎么这么晚才回来。',
            assistant: '路上耽搁了一下，雨比想的要大。',
            thinking: '他大概等急了……先把伞收好，别让他看出我其实是绕路去买了那家关东煮。',
          },
          {
            user: '是不是又把伞落在店里了。',
            assistant: '嗯……鞋都湿了，先让我在门口站一会儿。',
            thinking: '被他说中了。要是现在承认伞又丢了，肯定要被念一晚上……算了，先装可怜蒙混过去。',
          },
        ],
      })
    }
    const sessionId = randomUUID()
    /** @type {{type: string, turn?: number, step?: number}[]} */
    const events = []
    providerWatch.set(sessionId, [])
    const off = ctx.on('session/event', (session, event) => {
      if (session === null || typeof session !== 'object' || /** @type {any} */ (session).id !== sessionId) return
      const data = /** @type {any} */ (event)?.data
      events.push({ type: /** @type {any} */ (event)?.type, turn: data?.turn, step: data?.step })
    })
    let handle
    try {
      handle = await ctx.agents.create({ sessionId, agentOptions: { provider, model } })
    } catch (error) {
      off()
      return { ok: false, reason: 'create-failed', error: String(error instanceof Error ? error.message : error) }
    }
    try {
      const outcome = await startImportWithPreset(sessionId, preset)
      const startedTask = tasks.get(sessionId)
      if (startedTask !== undefined) startedTask.diagnostic = true
      if (outcome.body.ok !== true) return { ok: false, reason: outcome.body.reason, error: outcome.body.error, events }
      const deadline = Date.now() + 45_000
      while (Date.now() < deadline) {
        const current = tasks.get(sessionId)
        if (current === undefined || current.state !== 'running') break
        await new Promise((resolve) => setTimeout(resolve, 200))
      }
      const task = tasks.get(sessionId)
      const session = /** @type {any} */ (handle.agent)?.session
      const readMessages = () =>
        session !== undefined && typeof session.deriveMessages === 'function' ? session.deriveMessages() : []
      const importedMessages = readMessages()
      // Acceptance for HANDOFF §三: prove the session still holds a real turn after the import.
      const postTurn = task !== undefined && task.state === 'done' ? await realTurn(sessionId, /** @type {any} */ (handle.agent)) : null
      const providerRequests = providerWatch.get(sessionId) ?? []
      const messages = readMessages()
      return {
        ok: task !== undefined && task.state === 'done',
        build: BUILD,
        provider,
        model,
        task: task === undefined ? null : publicTask(task),
        eventTypes: events.map((entry) => entry.type),
        turns: events.filter((entry) => entry.type === 'turn/start' && typeof entry.turn === 'number').map((entry) => entry.turn),
        steps: events.filter((entry) => entry.type === 'step/start' && typeof entry.step === 'number').map((entry) => entry.step),
        messagesTail: messages.slice(-4).map((message) => ({
          role: typeof (/** @type {any} */ (message)?.role) === 'string' ? /** @type {any} */ (message).role : null,
          text: textOf(message).slice(0, 160),
          contentTypes: contentTypesOf(message),
        })),
        assistantMessagesAfterImport: importedMessages
          .filter((message) => /** @type {any} */ (message)?.role === 'assistant')
          .map((message) => ({
          role: typeof (/** @type {any} */ (message)?.role) === 'string' ? /** @type {any} */ (message).role : null,
          text: textOf(message).slice(0, 160),
          contentTypes: contentTypesOf(message),
          blocks: (Array.isArray(/** @type {any} */ (message)?.content) ? /** @type {any} */ (message).content : []).map((block) => ({
            type: block !== null && typeof block === 'object' && typeof block.type === 'string' ? block.type : typeof block,
            text: block !== null && typeof block === 'object' && typeof block.text === 'string' ? block.text.slice(0, 160) : '',
          })),
        })),
        expected: preset.pairs,
        postTurn,
        lastRequest: task?.lastRequest ?? null,
        providerRequests,
      }
    } finally {
      off()
      providerWatch.delete(sessionId)
      const leftover = tasks.get(sessionId)
      if (leftover !== undefined) {
        leftover.drainingCancel = false
        leftover.turnOutstanding = false
        releaseReplay(leftover, { force: true })
      }
      try {
        if (handle !== undefined && typeof handle.dispose === 'function') await handle.dispose()
      } catch {
        // The diagnostic must not fail on cleanup.
      }
      tasks.delete(sessionId)
      clearStepTimer(sessionId)
    }
  }

  /** Sessions the diagnostic is watching for requests that reach the provider. @type {Map<string, object[]>} */
  const providerWatch = new Map()

  /** One-shot request captures armed by the `capture` action, per session id. @type {Map<string, any>} */
  const requestCaptures = new Map()
  const CAPTURE_LIMIT = 8

  /** Project one request message without payloads, images or signatures. */
  function describeMessage(message) {
    const source = message !== null && typeof message === 'object' ? /** @type {any} */ (message).source : undefined
    const content =
      message !== null && typeof message === 'object' && Array.isArray(/** @type {any} */ (message).content)
        ? /** @type {any} */ (message).content
        : []
    return {
      role: /** @type {any} */ (message) !== null && typeof /** @type {any} */ (message)?.role === 'string' ? /** @type {any} */ (message).role : null,
      keys: message !== null && typeof message === 'object' ? Object.keys(/** @type {any} */ (message)).sort() : [],
      contentTypes: content.map((block) =>
        block !== null && typeof block === 'object' && typeof block.type === 'string' ? block.type : typeof block,
      ),
      text: textOf(message).slice(0, 400),
      source:
        source === null || typeof source !== 'object'
          ? null
          : {
              kind: typeof source.kind === 'string' ? source.kind : null,
              provider: typeof source.provider === 'string' ? source.provider : null,
              model: typeof source.model === 'string' ? source.model : null,
              keys: Object.keys(source).sort(),
              replayState: source.replayState === undefined ? null : 'present',
            },
    }
  }

  /** Arm a one-shot capture for the next request of this session. */
  function armCapture(sessionId) {    if (requestCaptures.size >= CAPTURE_LIMIT && !requestCaptures.has(sessionId)) {
      const oldest = requestCaptures.keys().next()
      if (oldest.done !== true) requestCaptures.delete(oldest.value)
    }
    const entry = { sessionId, armedAt: new Date().toISOString(), at: null, model: null, reasoningEffort: null, systemLength: null, toolCount: null, messages: null }
    requestCaptures.set(sessionId, entry)
    return entry
  }

  /** Per-message shape of a request: role, length, and provider metadata. */
  function shapeOf(messages) {
    if (!Array.isArray(messages)) return []
    return messages.map((message) => {
      const source = message !== null && typeof message === 'object' ? /** @type {any} */ (message).source : undefined
      return {
        role: message !== null && typeof message === 'object' && typeof /** @type {any} */ (message).role === 'string' ? /** @type {any} */ (message).role : 'none',
        len: textOf(message).length,
        contentTypes: contentTypesOf(message),
        provider: typeof source?.provider === 'string' ? source.provider : null,
        replay: source?.replayState !== undefined,
      }
    })
  }

  /** Compact, JSON-safe view of a request for the diagnostic self-test. */
  function summarizeRequest(messages) {    if (!Array.isArray(messages)) return { count: 0, messages: [] }
    return {
      count: messages.length,
      messages: messages.slice(-4).map((message) => {
        const source = message !== null && typeof message === 'object' ? /** @type {any} */ (message) : {}
        return {
          role: typeof source.role === 'string' ? source.role : null,
          keys: Object.keys(source).sort(),
          text: textOf(message).slice(0, 120),
        }
      }),
    }
  }

  const routes = [
    { path: `${BASE}/presets`, methods: ['GET', 'HEAD', 'POST', 'DELETE'], fetch: route(handlePresets) },
    { path: `${BASE}/import`, methods: ['POST'], fetch: route(handleImport) },
    { path: `${BASE}/export`, methods: ['GET', 'HEAD'], fetch: route(handleExport) },
    { path: `${BASE}/task`, methods: ['GET', 'HEAD', 'POST', 'DELETE'], fetch: route(handleTask) },
    { path: `${BASE}/assets`, methods: ['POST'], fetch: route(handleAssets) },
    { path: `${BASE}/asset`, methods: ['GET'], fetch: route(handleAsset) },
    { path: `${BASE}/generate/target`, methods: ['GET', 'HEAD'], fetch: route(handleGenerateTarget) },
    { path: `${BASE}/generate/check`, methods: ['POST'], fetch: route(handleGenerateCheck) },
    { path: `${BASE}/generate`, methods: ['POST'], fetch: route(handleGenerate) },
    { path: `${BASE}/providers`, methods: ['GET', 'HEAD'], fetch: route(handleProviders) },
    { path: `${BASE}/status`, methods: ['GET', 'HEAD'], fetch: route(handleStatus) },
  ]

  ctx.effect(
    () => {
      const disposers = routes.map((entry) =>
        ctx.connection.fetch.register({
          path: entry.path,
          methods: entry.methods,
          requestBody: 'buffered',
          fetch: entry.fetch,
        }),
      )
      return () => {
        for (const dispose of disposers) {
          try {
            dispose()
          } catch {
            // A failed disposer must not keep the rest registered.
          }
        }
      }
    },
    'ai-voice-preset: routes',
  )

  /** Live agents known to the Host, for diagnostics. */
  function listAgents() {
    try {
      return { ok: true, agents: ctx.agents.list().map((agent) => ({ id: agent.id, status: typeof agent.status === 'string' ? agent.status : 'unknown' })) }
    } catch (error) {
      return { ok: false, error: `列会话失败：${error instanceof Error ? error.message : String(error)}` }
    }
  }

  /**
   * Diagnostic: prove the model route works, optionally inside one session so
   * its existing (imported) history is part of the request. Never used by the
   * import path.
   * @param {string} sessionId session to drive, or empty for a bare call.
   */
  /** One hand-built model call; returns text or the failure message. */
  async function callOnce(provider, model, messages, reasoningEffort, system) {
    let text = ''
    try {
      const stream = ctx.llm.stream({
        provider,
        model,
        maxTokens: 64,
        messages,
        ...(typeof reasoningEffort === 'string' ? { reasoningEffort } : {}),
        ...(typeof system === 'string' ? { system } : {}),
      })
      for await (const chunk of stream) {
        if (chunk.type === 'text-delta') text += chunk.text
        if (chunk.type === 'finish' && chunk.reason.kind !== 'stop') {
          const failure = chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted' ? chunk.reason.failure : undefined
          return { ok: false, error: failure?.message ?? chunk.reason.kind, code: failure?.code ?? null }
        }
      }
      return { ok: true, text: text.slice(0, 200) }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  async function probeModel(sessionId, withHistory, systemLength) {
    const defaultModel = typeof ctx.get === 'function' ? ctx.get('agentDefaultModel') : undefined
    const selection =
      defaultModel !== undefined && typeof defaultModel.currentSelection === 'function' ? defaultModel.currentSelection() : undefined
    if (selection === undefined || typeof selection.provider !== 'string' || typeof selection.model !== 'string') {
      return { ok: false, error: '没有可用的默认模型选择' }
    }
    const paddedSystem = Number.isInteger(systemLength) && systemLength > 0 ? 'x'.repeat(systemLength) : undefined
    if (sessionId.length === 0) {
      /** A request that replays one synthetic assistant turn, like an import. */
      const messages = withHistory === true
        ? [
            { role: 'user', content: [{ type: 'text', text: '你今天怎么这么晚才回来。' }] },
            {
              role: 'assistant',
              content: [{ type: 'text', text: '路上耽搁了一下，雨比想的要大。' }],
              source: { kind: 'model', provider: selection.provider, model: selection.model },
            },
            { role: 'user', content: [{ type: 'text', text: '只回复两个字：收到' }] },
          ]
        : [{ role: 'user', content: [{ type: 'text', text: '只回复两个字：收到' }] }]
      const result = await callOnce(selection.provider, selection.model, messages, undefined, paddedSystem)
      return {
        ...result,
        route: withHistory === true ? 'bare-with-history' : 'bare',
        provider: selection.provider,
        model: selection.model,
        systemLength: paddedSystem === undefined ? 0 : paddedSystem.length,
      }
    }

    const agent = ctx.agents.get(sessionId)
    if (agent === undefined) return { ok: false, route: 'session', error: '会话不在内存中' }
    if (typeof agent.status === 'string' && agent.status !== 'idle') {
      return { ok: false, route: 'session', error: `会话状态是 ${agent.status}` }
    }
    // Same route, hand-built request: isolates "the route is broken" from
    // "something about this session's request is broken".
    const sessionSelection = typeof agent.model?.current === 'function' ? agent.model.current() : undefined
    const routeProbe =
      sessionSelection !== undefined && typeof sessionSelection.provider === 'string' && typeof sessionSelection.model === 'string'
        ? await callOnce(sessionSelection.provider, sessionSelection.model, [
            { role: 'user', content: [{ type: 'text', text: '你今天怎么这么晚才回来。' }] },
            {
              role: 'assistant',
              content: [{ type: 'text', text: '路上耽搁了一下，雨比想的要大。' }],
              source: { kind: 'model', provider: sessionSelection.provider, model: sessionSelection.model },
            },
            { role: 'user', content: [{ type: 'text', text: '只回复两个字：收到' }] },
          ], sessionSelection.reasoningEffort)
        : { ok: false, error: '拿不到这个会话的模型选择' }
    const events = []
    providerWatch.set(sessionId, [])
    const errorMessage = { value: null }
    const turnReason = { value: null }
    const retries = []
    let off = () => {}
    const finished = new Promise((resolve) => {
      const timer = setTimeout(() => resolve('timeout'), 30_000)
      if (typeof timer.unref === 'function') timer.unref()
      off = ctx.on('session/event', (session, event) => {
        if (session === null || typeof session !== 'object' || /** @type {any} */ (session).id !== sessionId) return
        const type = /** @type {any} */ (event)?.type
        const data = /** @type {any} */ (event)?.data
        events.push(type)
        if (type === 'agent/error') {
          const error = data?.error
          errorMessage.value = error instanceof Error ? error.message : String(error)
        }
        if (type === 'llm/retry' && retries.length < 2) {
          const failure = data?.failure
          /** Walk the wrapped cause chain so the transport layer stops hiding the throw site. */
          const chain = []
          let cursor = failure ?? data?.error
          for (let depth = 0; depth < 4 && cursor !== undefined && cursor !== null; depth += 1) {
            const item = /** @type {any} */ (cursor)
            chain.push({
              name: typeof item.name === 'string' ? item.name : null,
              message: typeof item.message === 'string' ? item.message : String(item),
              code: typeof item.code === 'string' ? item.code : null,
              status: typeof item.status === 'number' ? item.status : null,
              extra: Object.getOwnPropertyNames(item).filter(
                (key) => !['name', 'message', 'stack', 'code', 'status', 'cause'].includes(key),
              ),
            })
            cursor = item.cause
          }
          retries.push({
            failure: failure === undefined ? null : JSON.parse(JSON.stringify(failure)),
            attempt: data?.attempt ?? null,
            chain: chain.slice(1),
            raw: failure === undefined ? null : Object.getOwnPropertyNames(Object(failure)).sort(),
          })
        }
        if (type === 'turn/end') {
          turnReason.value = data?.reason === undefined ? null : JSON.parse(JSON.stringify(data.reason))
          clearTimeout(timer)
          resolve('done')
        }
      })
    })
    try {
      agent.followup({ role: 'user', content: [{ type: 'text', text: '只回复两个字：收到' }], source: { kind: 'user' } })
    } catch (error) {
      off()
      return { ok: false, route: 'session', error: error instanceof Error ? error.message : String(error) }
    }
    const outcome = await finished
    off()
    const watched = (providerWatch.get(sessionId) ?? []).slice(0, 1)
    providerWatch.delete(sessionId)
    return {
      ok: outcome === 'done' && errorMessage.value === null && turnReason.value !== null && !/error|abort/i.test(String(turnReason.value?.kind)),
      route: 'session',
      eventTypes: events,
      error: errorMessage.value,
      turnReason: turnReason.value,
      retries,
      sessionSelection: sessionSelection ?? null,
      routeProbe,
      requestShape: watched.length > 0 ? watched[0].shape : null,
    }
  }

  /** Dispatch one `ai_voice_preset` call; the tool wraps this in a JSON-safe copy. */
  async function runTool(args) {
    const input = args !== null && typeof args === 'object' ? /** @type {any} */ (args) : {}
    const action = typeof input.action === 'string' ? input.action : ''
    if (action === 'list') {
      const presets = await store.list()
      return { ok: true, presets: presets.map(summarize) }
    }
    if (action === 'insert') {
      const outcome = await startImport(
        typeof input.sessionId === 'string' ? input.sessionId.trim() : '',
        typeof input.presetId === 'string' ? input.presetId.trim() : '',
      )
      return { httpStatus: outcome.status, ...outcome.body }
    }
    if (action === 'status') {
      const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : ''
      if (sessionId.length > 0) {
        const task = tasks.get(sessionId)
        return { ok: true, build: BUILD, task: task === undefined ? null : publicTask(task) }
      }
      return { ok: true, build: BUILD, tasks: [...tasks.values()].map(publicTask) }
    }
    if (action === 'cancel') {
      const outcome = cancelImport(typeof input.sessionId === 'string' ? input.sessionId.trim() : '')
      return { httpStatus: outcome.status, ...outcome.body }
    }
    if (action === 'selftest') {
      return selfTest(typeof input.presetId === 'string' ? input.presetId.trim() : '', {
        provider: typeof input.provider === 'string' ? input.provider : '',
        model: typeof input.model === 'string' ? input.model : '',
      })
    }
    if (action === 'agents') {
      return listAgents()
    }
    if (action === 'probe') {
      return probeModel(
        typeof input.sessionId === 'string' ? input.sessionId.trim() : '',
        input.withHistory === true,
        input.systemLength,
      )
    }
    if (action === 'capture') {
      const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : ''
      if (sessionId.length === 0) {
        return { ok: true, captures: [...requestCaptures.values()] }
      }
      const existing = requestCaptures.get(sessionId)
      if (existing !== undefined) return { ok: true, capture: existing }
      return { ok: true, armed: armCapture(sessionId) }
    }
    if (action === 'generate') {
      if (input.confirm !== true) {
        return {
          ok: false,
          reason: 'unconfirmed',
          error: '生成会把角色卡内容发往当前 provider；确认后带 confirm: true 再调用',
        }
      }
      const body = {
        provider: typeof input.provider === 'string' ? input.provider : '',
        model: typeof input.model === 'string' ? input.model : '',
        mode: input.mode === 'open' ? 'open' : 'closed',
        budget: typeof input.budget === 'string' ? input.budget : 'standard',
        card: typeof input.card === 'string' ? input.card : '',
        name: typeof input.name === 'string' ? input.name : '',
        goal: {
          start: typeof input.goal?.start === 'string' ? input.goal.start : '',
          target: typeof input.goal?.target === 'string' ? input.goal.target : '',
          forbidden: typeof input.goal?.forbidden === 'string' ? input.goal.forbidden : '',
        },
        voice: {
          samples: Array.isArray(input.voice?.samples)
            ? input.voice.samples.filter((line) => typeof line === 'string' && line.trim().length > 0)
            : [],
        },
      }
      const target = await targetOf(body)
      body.confirmedTarget = `${target.provider}/${target.model}`
      const answer = generationAnswer(await runGenerationFor(body))
      const evidence = await writeGenerationEvidence({
        at: new Date().toISOString(),
        provider: answer.provider,
        model: answer.model,
        targetSource: answer.targetSource,
        mode: answer.mode,
        budget: answer.budget,
        elapsedMs: answer.elapsedMs,
        pairCount: answer.checks.pairCount,
        checks: answer.checks,
        cardWarnings: answer.cardWarnings,
        cardSummary: answer.cardSummary,
        draft: answer.draft,
      })
      return { ...answer, evidence }
    }
    throw new Error(`unknown action: ${action}`)
  }

  ctx.effect(
    () =>
      ctx.tools.register({
        name: 'ai_voice_preset',
        description:
          'Prepared transcripts. list presets; insert one into a session as real history (one real turn per pair, no provider call for the replaced half); read task progress; cancel a running import. A session that is running cannot be targeted.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            action: {
              type: 'string',
              enum: ['list', 'insert', 'status', 'cancel', 'selftest', 'agents', 'probe', 'capture', 'generate'],
              description:
                'list presets; insert a preset into a session; status of one task or all tasks; cancel one task; selftest runs a two-pair import in a throwaway session and reports the committed events; agents lists live sessions; probe checks that the model route answers, optionally inside one session; capture arms or reads a one-shot full projection of the next provider request of a session; generate produces one preset draft from a character card (the card text is sent to the chosen provider).',
            },
            sessionId: { type: 'string', description: 'Target session id. Required for insert and cancel; optional for status, probe and selftest.' },
            presetId: { type: 'string', description: 'Preset id to insert.' },
            withHistory: { type: 'boolean', description: 'probe only: replay one synthetic assistant turn in the test request.' },
            systemLength: { type: 'integer', description: 'probe only: pad the system prompt to this many characters.' },
            provider: { type: 'string', description: 'generate only: provider id; omit to use the default model selection. selftest accepts it with model to use a throwaway session on that route.' },
            model: { type: 'string', description: 'generate only: model id; omit to use the default model selection. selftest accepts it with provider to use a throwaway session on that route.' },
            mode: { type: 'string', enum: ['closed', 'open'], description: 'generate only: preset mode.' },
            budget: { type: 'string', enum: ['short', 'standard', 'long'], description: 'generate only: draft size budget.' },
            card: { type: 'string', description: 'generate only: character card text (SillyTavern v2 JSON or a markdown card).' },
            goal: {
              type: 'object',
              additionalProperties: false,
              description: 'generate only: relationship start, observable target, forbidden content.',
              properties: {
                start: { type: 'string' },
                target: { type: 'string' },
                forbidden: { type: 'string' },
              },
            },
            voice: {
              type: 'object',
              additionalProperties: false,
              description: 'generate only: user voice samples.',
              properties: { samples: { type: 'array', items: { type: 'string' } } },
            },
            name: { type: 'string', description: 'generate only: suggested preset name.' },
            confirm: {
              type: 'boolean',
              description: 'generate only: must be true; the character card text is sent to the chosen provider.',
            },
          },
          required: ['action'],
        },
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: (args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
        },
        async execute(args) {
          return JSON.parse(JSON.stringify(await runTool(args)))
        },
      }),
    'ai-voice-preset: agent tool',
  )

  /** Record, serve and register predictions for this pair's next synthetic step. */
  function serveSyntheticStep(task) {
    const steps = task.plan[task.index]
    const stepIndex = task.stepCursor
    const planStep = steps[stepIndex]
    for (const entry of planStep.entries) if (entry.kind === 'tool') task.records.set(entry.token, entry.record)
    const assistantMessage = assistantMessageOfStep(planStep)
    const resultMessages = planStep.entries.filter((entry) => entry.kind === 'tool').map((entry) => toolResultMessageOfEntry(entry))
    task.servedAssistants.push({ step: stepIndex, message: cloneJson(assistantMessage) })
    task.expectedTail.push(cloneJson(assistantMessage))
    for (const message of resultMessages) {
      task.expectedToolResults.push(cloneJson(message))
      task.expectedTail.push(cloneJson(message))
    }
    task.stepCursor = stepIndex + 1
    task.intercepted = true
    task.updatedAt = Date.now()
    log(`intercept pair ${task.index + 1}/${task.pairs.length} step ${stepIndex + 1}/${steps.length} for task ${task.taskId}`)
    return syntheticStream(planStep)
  }

  /** The replay entry a native tool/call event names, limited to steps already served. */
  function servedReplayEntry(task, callId) {
    if (typeof callId !== 'string') return undefined
    const steps = task.plan[task.index] ?? []
    for (let stepIndex = 0; stepIndex < task.stepCursor; stepIndex += 1) {
      for (const entry of steps[stepIndex].entries) if (entry.kind === 'tool' && entry.callId === callId) return entry
    }
    return undefined
  }

  /** Whether the task has predicted, served or observed every verdict of the current pair. */
  function pairFullyCommitted(task) {
    const steps = task.plan[task.index] ?? []
    return (
      task.committedUser === true &&
      task.stepCursor === steps.length &&
      task.confirmedAssistants === task.stepCursor &&
      task.servedAssistants.length === task.stepCursor &&
      task.confirmedToolResults === task.expectedToolResults.length
    )
  }

  /** Whether a turn/end after terminal intent belongs to this task rather than a stale turn. */
  function turnBelongsToTask(task) {
    return (
      task.committedUser === true ||
      task.committedAssistant === true ||
      task.intercepted === true ||
      task.anyHistory === true ||
      task.lastRequest !== null ||
      task.phase === 'handoff'
    )
  }

  ctx.effect(
    () =>
      ctx.on('llm/stream', (options, next) => {
        const sessionId = options !== null && typeof options === 'object' ? /** @type {any} */ (options).sessionId : undefined
        if (typeof sessionId !== 'string' || sessionId.length === 0) return next()
        const capture = requestCaptures.get(sessionId)
        if (capture !== undefined && capture.messages === null) {
          const raw = options !== null && typeof options === 'object' ? /** @type {any} */ (options) : {}
          capture.at = new Date().toISOString()
          capture.model = typeof raw.model === 'string' ? raw.model : null
          capture.reasoningEffort = typeof raw.reasoningEffort === 'string' ? raw.reasoningEffort : null
          capture.systemLength = typeof raw.system === 'string' ? raw.system.length : 0
          capture.toolCount = Array.isArray(raw.tools) ? raw.tools.length : 0
          capture.messages = Array.isArray(raw.messages) ? raw.messages.map(describeMessage) : []
        }
        const task = tasks.get(sessionId)
        /** Record every request of a watched session that is handed to the adapter. */
        const noteProvider = (verdict) => {
          const log = providerWatch.get(sessionId)
          if (log !== undefined) {
            log.push({ verdict, shape: shapeOf(/** @type {any} */ (options).messages), ...summarizeRequest(/** @type {any} */ (options).messages) })
          }
        }
        if (task === undefined) {
          noteProvider('unarmed')
          return next()
        }
        const messages = /** @type {any} */ (options).messages
        const runningArmed = task.state === 'running' && task.armed === true
        // A cancelled tool turn that was already issued keeps being synthesized
        // until its natural turn/end; nothing from later pairs is started.
        const draining = task.state === 'cancelled' && task.drainingCancel === true && task.turnOutstanding === true
        if (!runningArmed && !draining) {
          if (task.state !== 'running' && task.registrationHeld === true && task.turnOutstanding === true) {
            // Terminal intent was recorded while an issued turn may still ask
            // for another step. Never let that request reach the real model.
            const verdict = classifyRequest(task, messages)
            if (verdict.verdict === 'match' || verdict.verdict === 'mismatch') {
              throw Object.assign(
                new Error(`[${name}] 前缀校验失败，任务已终止（${task.state}），拒绝继续合成也拒绝让真模型接手这一轮：${verdict.reason ?? '历史仍命中已发出的回放步骤'}`),
                { code: 'AI_VOICE_PREFIX_MISMATCH' },
              )
            }
          }
          noteProvider('unarmed')
          return next()
        }
        task.lastRequest = summarizeRequest(messages)
        const verdict = classifyRequest(task, messages)
        if (verdict.verdict === 'not-ours') {
          noteProvider('not-ours')
          return next()
        }
        if (verdict.verdict === 'mismatch') {
          if (task.state === 'running') failTask(task, verdict.reason)
          else {
            task.error = `${task.error ?? '任务已取消'}；收尾时历史校验失败，已拒绝让真模型接手：${verdict.reason}`
            task.updatedAt = Date.now()
          }
          throw Object.assign(new Error(`[${name}] 前缀校验失败，已拒绝让真模型接手这一轮：${verdict.reason}`), {
            code: 'AI_VOICE_PREFIX_MISMATCH',
          })
        }
        const steps = task.plan[task.index] ?? []
        if (task.stepCursor >= steps.length) {
          const reason = '合成步骤已经全部发出，拒绝再次拦截或让真模型接手这一轮'
          if (task.state === 'running') failTask(task, reason)
          throw Object.assign(new Error(`[${name}] 前缀校验失败，已拒绝让真模型接手这一轮：${reason}`), {
            code: 'AI_VOICE_PREFIX_MISMATCH',
          })
        }
        return serveSyntheticStep(task)
      }),
    'ai-voice-preset: stream replacement',
  )

  ctx.effect(
    () =>
      ctx.on('session/event', (session, event) => {
        const sessionId = session !== null && typeof session === 'object' ? /** @type {any} */ (session).id : undefined
        if (typeof sessionId !== 'string') return
        const task = tasks.get(sessionId)
        if (task === undefined) return
        const type = /** @type {any} */ (event)?.type
        const data = /** @type {any} */ (event)?.data
        if (task.state === 'running' && task.phase !== 'waiting' && task.phase !== 'handoff') return
        const terminal = task.state !== 'running'
        const waitingSurface = task.phase === 'waiting' || task.drainingCancel === true
        if (type === 'user/message') {
          if (task.committedUser !== true && task.expectedUserMessage !== null && matchesExpectedMessage(data, task.expectedUserMessage)) {
            task.committedUser = true
            task.anyHistory = true
            task.updatedAt = Date.now()
          }
          return
        }
        if (type === 'assistant/message') {
          if (task.phase === 'handoff') {
            task.committedAssistant = true
            task.anyHistory = true
            task.updatedAt = Date.now()
            return
          }
          if (!waitingSurface) return
          const expected = task.servedAssistants[task.confirmedAssistants]
          if (expected === undefined) {
            if (!terminal) failTask(task, `第 ${task.index + 1} 对出现了超出已发合成步骤的 assistant 消息，已停止`)
            return
          }
          if (data?.message !== undefined && !matchesExpectedMessage(data.message, expected.message)) {
            if (!terminal) failTask(task, `第 ${task.index + 1} 对第 ${expected.step + 1} 步落盘的 assistant 内容与合成步骤不一致，已停止`)
            return
          }
          task.confirmedAssistants += 1
          task.committedAssistant = true
          task.anyHistory = true
          task.updatedAt = Date.now()
          return
        }
        if (type === 'tool/call') {
          if (!terminal && waitingSurface) {
            const entry = servedReplayEntry(task, data?.callId)
            if (entry !== undefined && data?.name === REPLAY_TOOL_NAME && data?.arguments === entry.wireArgs) task.nativeToolCalls += 1
          }
          return
        }
        if (type === 'tool/result') {
          if (!waitingSurface) return
          const expected = task.expectedToolResults[task.confirmedToolResults]
          if (expected === undefined) {
            if (!terminal) failTask(task, `第 ${task.index + 1} 对出现了计划之外的工具结果，已停止`)
            return
          }
          if (data?.message !== undefined && !matchesExpectedMessage(data.message, expected)) {
            if (!terminal) failTask(task, `第 ${task.index + 1} 对第 ${task.confirmedToolResults + 1} 条工具回放结果与记录不一致或并非成功执行，已停止`)
            return
          }
          task.confirmedToolResults += 1
          task.anyHistory = true
          task.updatedAt = Date.now()
          return
        }
        if (type !== 'turn/end') return
        const reason = data?.reason
        const kind = typeof reason === 'string' ? reason : typeof reason?.kind === 'string' ? reason.kind : ''
        const detail = typeof reason?.error?.message === 'string' ? reason.error.message : kind
        const failedTurn = /error|abort|interrupt|cancel|fail/i.test(kind)
        if (terminal) {
          if (task.turnOutstanding === true && turnBelongsToTask(task) && (task.registrationHeld === true || task.drainingCancel === true)) {
            task.turnOutstanding = false
            if (task.terminal === 'cancel' && task.drainingCancel === true) {
              if (pairFullyCommitted(task)) task.completedPairs = Math.min(task.pairs.length, Math.max(task.completedPairs, task.index + 1))
              task.drainingCancel = false
              task.armed = false
              task.partial = hasPartialHistory(task)
              if (failedTurn) task.error = `${task.error ?? '用户取消'}（收尾轮以 ${kind} 结束）`
            }
            if (task.terminal === 'failed') {
              const nowPartial = hasPartialHistory(task)
              if (nowPartial && task.partial !== true && typeof task.error === 'string' && !task.error.includes('部分预设历史')) {
                task.error = `${task.error}（该会话已写入部分预设历史：已完成 ${task.completedPairs ?? 0}/${task.pairs.length} 对；重试请新建会话，插件不会自动回滚或重放）`
              }
              task.partial = task.partial === true || nowPartial
            }
            task.updatedAt = Date.now()
            releaseReplay(task)
          }
          return
        }
        if (task.phase !== 'waiting' && task.phase !== 'handoff') return
        if (task.phase === 'handoff') {
          task.turnOutstanding = false
          if (failedTurn) {
            failTask(task, `导入已完成，但交棒那一轮失败：${detail}`)
            return
          }
          if (!task.committedAssistant) {
            failTask(task, '导入已完成，但交棒那一轮没有回复落盘')
            return
          }
          finishTask(task)
          return
        }
        if (failedTurn) {
          task.turnOutstanding = false
          failTask(task, `第 ${task.index + 1} 对的这一轮以 ${kind} 结束`)
          return
        }
        if (!task.committedUser) {
          if (task.intercepted !== true && task.lastRequest === null) {
            // A leftover turn (from an earlier aborted import) drained before
            // ours started. Keep waiting for our own turn instead of failing.
            log(`ignoring leftover turn/end for task ${task.taskId} before pair ${task.index + 1} started`)
            return
          }
          task.turnOutstanding = false
          failTask(task, `第 ${task.index + 1} 对没有按预期进入会话历史（这一轮的 user 消息对不上），已停止`)
          return
        }
        if (!pairFullyCommitted(task)) {
          task.turnOutstanding = false
          if (task.confirmedAssistants === 0) failTask(task, `第 ${task.index + 1} 对只写入了 user，assistant 没有落盘，已停止`)
          else {
            failTask(
              task,
              `第 ${task.index + 1} 对只完成了部分合成步骤（assistant ${task.confirmedAssistants}/${task.stepCursor} 步，工具回放结果 ${task.confirmedToolResults}/${task.expectedToolResults.length} 条），已停止`,
            )
          }
          return
        }
        task.turnOutstanding = false
        task.completedPairs = Math.min(task.pairs.length, Math.max(task.completedPairs, task.index + 1))
        task.updatedAt = Date.now()
        deferAdvance(task)
      }),
    'ai-voice-preset: task bookkeeping',
  )

  ctx.effect(
    () => () => {
      for (const [sessionId, timer] of timers) {
        clearTimeout(timer)
        timers.delete(sessionId)
      }
      for (const task of tasks.values()) {
        if (task.state === 'running') {
          task.state = 'cancelled'
          task.armed = false
          task.error = '插件重载，导入中断'
        }
        task.drainingCancel = false
        task.turnOutstanding = false
        releaseReplay(task, { force: true })
      }
      tasks.clear()
    },
    'ai-voice-preset: teardown',
  )
}

export { apply, inject, name, BUILD, REPLAY_TOOL_NAME }
