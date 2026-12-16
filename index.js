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
  normalizeMessageText,
  presetFromJson,
  presetFromText,
  summarize,
  validatePreset,
} from './parse.js'
import { BUDGETS, PROMPT_VERSION, checkDraft, readGenerationRequest, resolveGenerationTarget, runGeneration } from './generate.js'
import { classifyRequest, textOf } from './match.js'

/** Cordis plugin row name. */
const name = 'ai-voice-preset'

/** Services the plugin cannot work without. */
const inject = ['connection', 'agents', 'llm', 'tools']

/** Build stamp: lets a verification run tell whether the Host reloaded. */
const BUILD = '2026-12-16.2'

/** Generation defaults to DeepSeek's official account route when it is available. */
const PREFERRED_GENERATION_PROVIDER = 'deepseek-account'
const PREFERRED_GENERATION_MODEL = 'deepseek-flash'

/** Every route of this plugin lives under this prefix. */
const BASE = '/api/local/dsh-ai-voice-preset'

/** One state may not stall longer than this before the task fails closed. */
const STEP_TIMEOUT_MS = 60_000

/** Pairs per preset are capped by characters, not count. */
const MAX_PRESET_CHARS = DEFAULT_MAX_CHARS

/** System instruction for the generation channel. */
const GENERATION_SYSTEM = [
  '你只输出一个 JSON 对象，键是 pairs 与 handoffUser；每对是 user / assistant / thinking。',
  '不要输出解释、前后缀、代码围栏以外的任何文字。',
  'user 与 assistant 台词内禁止括号、旁白、角色标签、标题、列表与 Markdown。',
  '每对都必须写 thinking：助手说出台词前的第一人称角色内心活动，不写任务分析，不出现「用户」「助手」「扮演」「AI」「系统」。',
].join('\n')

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

/** The synthetic stream the loop commits as one assistant message. */
async function* syntheticStream(text, thinking = '') {
  let textIndex = 0
  if (typeof thinking === 'string' && thinking.trim().length > 0) {
    yield { type: 'block-start', index: 0, blockType: 'reasoning' }
    yield { type: 'reasoning-delta', index: 0, text: thinking }
    yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: thinking } }
    textIndex = 1
  }
  yield { type: 'block-start', index: textIndex, blockType: 'text' }
  yield { type: 'text-delta', index: textIndex, text }
  yield { type: 'block-end', index: textIndex, block: { type: 'text', text } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

/** Clamp an integer into a range. */
function clampInt(value, fallback, min, max) {
  if (!Number.isInteger(value)) return fallback
  return Math.min(Math.max(value, min), max)
}

/**
 * Register the plugin.
 * @param {any} ctx Cordis context with `connection`, `agents`, `llm`.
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
      done: Math.min(task.index, task.pairs.length),
      state: task.state,
      phase: task.phase,
      error: task.error,
      committedUser: task.committedUser,
      committedAssistant: task.committedAssistant,
      lastRequest: task.lastRequest ?? null,
      startedAt: task.startedAt,
      updatedAt: task.updatedAt,
    }
  }

  function failTask(task, reason) {
    if (task.state !== 'running') return
    task.state = 'failed'
    task.armed = false
    task.phase = 'failed'
    task.error = reason
    task.updatedAt = Date.now()
    clearStepTimer(task.sessionId)
    log(`task ${task.taskId} failed at pair ${task.index + 1}/${task.pairs.length}: ${reason}`)
  }

  function finishTask(task) {
    task.state = 'done'
    task.armed = false
    task.phase = 'done'
    task.index = task.pairs.length
    task.committedUser = false
    task.committedAssistant = false
    task.updatedAt = Date.now()
    clearStepTimer(task.sessionId)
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
    task.committedUser = false
    task.committedAssistant = false
    task.intercepted = false
    task.error = null
    task.updatedAt = Date.now()
    armStepTimer(task)
    try {
      // A UserMessage needs `role`; without it the durable user/message lands
      // role-less and every later provider request of this session is rejected.
      const receipt = agent.followup({ role: 'user', content: [{ type: 'text', text: pair.user }], source: { kind: 'user' } })
      if (receipt !== null && receipt !== undefined && typeof receipt.then === 'function') {
        receipt.then(undefined, (error) => failTask(task, `提交用户消息失败：${error instanceof Error ? error.message : String(error)}`))
      }
    } catch (error) {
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
      // instead of showing "done 2/2" plus an unrelated turn error.
      task.armed = false
      task.phase = 'handoff'
      task.expectedUser = task.handoffUser
      task.committedUser = false
      task.committedAssistant = false
      task.intercepted = false
      task.error = null
      task.updatedAt = Date.now()
      armStepTimer(task)
      try {
        const receipt = agent.followup({ role: 'user', content: [{ type: 'text', text: task.handoffUser }], source: { kind: 'user' } })
        if (receipt !== null && receipt !== undefined && typeof receipt.then === 'function') {
          receipt.then(undefined, (error) =>
            failTask(task, `交棒消息提交失败：${error instanceof Error ? error.message : String(error)}`),
          )
        }
      } catch (error) {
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
    if (task.committedUser && task.committedAssistant) {
      log(`pair ${task.index + 1} committed but no turn/end within timeout; advancing`)
      advance(task)
      return
    }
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
    let result
    if (format === 'text') {
      result = presetFromText(content, { name: typeof source.name === 'string' ? source.name : '' })
    } else {
      let parsed
      try {
        parsed = JSON.parse(content)
      } catch (error) {
        return json({ ok: false, reason: 'invalid-json', error: `不是合法 JSON：${error instanceof Error ? error.message : ''}` }, 400)
      }
      result = presetFromJson(parsed)
    }
    const preset = result.preset
    return json({
      ok: true,
      warnings: result.warnings,
      preview: {
        ...summarize(preset),
        handoffUser: preset.handoffUser,
        pairs: preset.pairs,
      },
    })
  }

  async function handleExport(request) {
    const url = new URL(request.url, 'http://local.invalid')
    const id = url.searchParams.get('id') ?? ''
    if (id.length > 0) {
      const preset = await store.get(id)
      if (preset === undefined) return json({ ok: false, reason: 'no-preset', error: '预设不存在' }, 404)
      return json({ ok: true, preset })
    }
    const presets = await store.list()
    return json({ ok: true, schemaVersion: 1, presets, exportedAt: Date.now() })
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
    if (running !== undefined && running.state === 'running') {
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
  async function startImportWithPreset(sessionId, preset) {
    const running = tasks.get(sessionId)
    if (running !== undefined && running.state === 'running') {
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
    const task = {
      taskId: randomUUID(),
      sessionId,
      presetId: preset.id,
      presetName: preset.name,
      mode: preset.handoffUser === null || preset.handoffUser === undefined ? 'closed' : 'open',
      pairs: preset.pairs.map((pair) => ({
        user: pair.user,
        assistant: pair.assistant,
        thinking: typeof pair.thinking === 'string' ? pair.thinking : '',
      })),
      handoffUser: typeof preset.handoffUser === 'string' ? preset.handoffUser : null,
      index: 0,
      state: 'running',
      phase: 'sending',
      armed: false,
      expectedUser: '',
      committedUser: false,
      committedAssistant: false,
      intercepted: false,
      lastRequest: null,
      error: null,
      startedAt: Date.now(),
      updatedAt: Date.now(),
    }
    tasks.set(sessionId, task)
    log(`task ${task.taskId} start: preset "${preset.name}", ${task.pairs.length} pairs, mode ${task.mode}`)
    sendCurrentPair(task)
    return { status: 202, body: { ok: true, task: publicTask(task) } }
  }

  /** Cancel one session's task; shared by the route and the tool. */
  function cancelImport(sessionId) {
    const task = tasks.get(sessionId)
    if (task === undefined) return { status: 404, body: { ok: false, reason: 'no-task', error: '这个会话没有任务' } }
    const wasRunning = task.state === 'running'
    task.state = 'cancelled'
    task.armed = false
    task.phase = 'cancelled'
    if (wasRunning) task.error = '用户取消'
    task.updatedAt = Date.now()
    clearStepTimer(sessionId)
    log(`task ${task.taskId} cancelled at pair ${task.index + 1}/${task.pairs.length}`)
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
        if (task === undefined || task.armed !== true || task.state !== 'running') {
          noteProvider('unarmed')
          return next()
        }
        task.lastRequest = summarizeRequest(/** @type {any} */ (options).messages)
        const verdict = classifyRequest(task, /** @type {any} */ (options).messages)
        if (verdict.verdict === 'not-ours') {
          noteProvider('not-ours')
          return next()
        }
        if (verdict.verdict === 'mismatch') {
          failTask(task, verdict.reason)
          throw Object.assign(new Error(`[${name}] 前缀校验失败，已拒绝让真模型接手这一轮：${verdict.reason}`), {
            code: 'AI_VOICE_PREFIX_MISMATCH',
          })
        }
        log(`intercept pair ${task.index + 1}/${task.pairs.length} for task ${task.taskId}`)
        task.intercepted = true
        return syntheticStream(task.pairs[task.index].assistant, task.pairs[task.index].thinking)
      }),
    'ai-voice-preset: stream replacement',
  )

  ctx.effect(
    () =>
      ctx.on('session/event', (session, event) => {
        const sessionId = session !== null && typeof session === 'object' ? /** @type {any} */ (session).id : undefined
        if (typeof sessionId !== 'string') return
        const task = tasks.get(sessionId)
        if (task === undefined || task.state !== 'running') return
        if (task.phase !== 'waiting' && task.phase !== 'handoff') return
        const type = /** @type {any} */ (event)?.type
        const data = /** @type {any} */ (event)?.data
        if (type === 'user/message') {
          if (normalizeMessageText(textOf(data)) === normalizeMessageText(task.expectedUser)) task.committedUser = true
          return
        }
        if (type === 'assistant/message') {
          task.committedAssistant = true
          return
        }
        if (type === 'turn/end') {
          const reason = data?.reason
          const kind = typeof reason === 'string' ? reason : typeof reason?.kind === 'string' ? reason.kind : ''
          const detail = typeof reason?.error?.message === 'string' ? reason.error.message : kind
          if (task.phase === 'handoff') {
            if (/error|abort|interrupt|cancel|fail/i.test(kind)) {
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
          if (/error|abort|interrupt|cancel|fail/i.test(kind)) {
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
            failTask(task, `第 ${task.index + 1} 对没有按预期进入会话历史（这一轮的 user 消息对不上），已停止`)
            return
          }
          if (!task.committedAssistant) {
            failTask(task, `第 ${task.index + 1} 对只写入了 user，assistant 没有落盘，已停止`)
            return
          }
          deferAdvance(task)
        }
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
      }
      tasks.clear()
    },
    'ai-voice-preset: teardown',
  )
}

export { apply, inject, name, BUILD }
