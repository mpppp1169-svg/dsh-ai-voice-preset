/**
 * v2 host-injection checks with a fake Cordis context and a small fake agent
 * loop. The fake loop assembles synthetic stream chunks into the assistant
 * message it commits, executes tool calls through the agent-scoped registry,
 * emits the native tool/call + tool/result events and then asks for the next
 * step. It deliberately does not stand in for the real host's validation.
 *
 * Run: node --test test/v2-inject.test.mjs
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { apply, REPLAY_TOOL_NAME, BUILD, inject } = await import('../index.js')
const { classifyRequest, matchesExpectedMessage, expectedSequence, matchRequest } = await import('../match.js')

const BASE = 'http://127.0.0.1'
const PREFIX = '/api/local/dsh-ai-voice-preset'

/** Structured deep copy used only inside the test harness. */
function copy(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

/** Let the plugin's deferred advance leave the append stack and run. */
function tick() {
  return new Promise((resolve) => setTimeout(resolve, 25))
}

/** Poll a synchronous predicate until it holds. */
async function waitFor(predicate, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 4))
  }
  throw new Error(`timed out waiting for ${label}`)
}

/** One canonical image reference for the fake attachment library. */
function imageRef(attachmentId, overrides = {}) {
  return { attachmentId, mediaType: 'image/png', bytes: 4, width: 2, height: 2, ...overrides }
}

/** Fake attachment service backed by an in-memory byte map. */
function createAttachments() {
  const store = new Map()
  const saves = []
  const service = {
    store,
    saves,
    reads: [],
    async saveImage(input) {
      saves.push({ data: new Uint8Array(input.data), mediaType: input.mediaType, name: input.name })
      const ref = {
        attachmentId: `saved-${saves.length}`,
        mediaType: input.mediaType,
        bytes: input.data.byteLength,
        width: 1,
        height: 1,
        ...(typeof input.name === 'string' && input.name.length > 0 ? { name: input.name } : {}),
      }
      store.set(ref.attachmentId, new Uint8Array(input.data))
      return ref
    },
    async readImage(ref) {
      service.reads.push(copy(ref))
      const data = store.get(ref.attachmentId)
      if (data === undefined) throw Object.assign(new Error('Attachment object is missing.'), { code: 'ATTACHMENT_NOT_FOUND' })
      return { ref: copy(ref), data: new Uint8Array(data) }
    },
  }
  return service
}

/** Mount the plugin on a fake host. */
async function mount() {
  process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'ai-voice-preset-v2-'))
  const routes = new Map()
  const listeners = new Map()
  const agents = new Map()
  const llmCalls = []
  const tools = new Map()
  const llm = {
    listProviders: () => [{ id: 'stub', name: 'Stub' }],
    listModels: async () => [{ id: 'stub-model', name: 'Stub model' }],
    stream: (options) => {
      llmCalls.push(options)
      return (async function* () {
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  const ctx = {
    llm,
    agents: { get: (id) => agents.get(id) },
    connection: {
      fetch: {
        register: (route) => {
          routes.set(route.path, route)
          return () => routes.delete(route.path)
        },
      },
    },
    tools: {
      register: (definition) => {
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
    },
    attachments: createAttachments(),
    effect: (fn) => {
      fn()
    },
    on: (event, listener) => {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => {}
    },
  }
  // Only generation/probe use ctx.get; v2 injection reads no optional services.
  ctx.get = () => undefined
  apply(ctx)
  const env = { routes, listeners, agents, llmCalls, tools, attachments: ctx.attachments, realModelCalls: [] }
  env.emit = (sessionId, event) => {
    for (const listener of listeners.get('session/event') ?? []) listener({ id: sessionId }, event)
  }
  env.agent = (id) => {
    const agent = makeAgent(env, id)
    agents.set(id, agent)
    return agent
  }
  return env
}

/** Fake agent with its own agent-scoped tool registry. */
function makeAgent(env, id) {
  const agent = {
    id,
    status: 'idle',
    calls: [],
    followupLog: [],
    pending: Promise.resolve(),
    hooks: {},
    scopedTools: new Map(),
    toolEvents: [],
    toolRegistrations: [],
    nativeResults: [],
    turnLogs: [],
    concludeCalls: [],
    completedTurns: 0,
  }
  agent.ctx = {
    tools: {
      register(definition) {
        if (agent.scopedTools.has(definition.name)) throw new Error(`tool "${definition.name}" is already registered in this scope`)
        agent.scopedTools.set(definition.name, definition)
        const record = { name: definition.name, definition, disposed: false }
        agent.toolRegistrations.push(record)
        agent.toolEvents.push({ type: 'register', name: definition.name })
        return () => {
          if (record.disposed) return
          record.disposed = true
          agent.toolEvents.push({ type: 'dispose', name: definition.name })
          if (agent.scopedTools.get(definition.name) === definition) agent.scopedTools.delete(definition.name)
        }
      },
    },
  }
  agent.followup = (input) => {
    agent.calls.push(input)
    agent.followupLog.push({ text: input.content.filter((block) => block.type === 'text').map((block) => block.text).join(''), tools: [...agent.scopedTools.keys()] })
    agent.pending = agent.pending.then(() => driveTurn(env, agent, input, agent.hooks))
    return Promise.resolve(`message-${agent.calls.length}`)
  }
  agent.settle = async () => {
    for (let round = 0; round < 50; round += 1) {
      const pending = agent.pending
      await pending
      if (pending === agent.pending) return
    }
  }
  return agent
}

/** Call one JSON route. */
async function call(env, path, { method = 'GET', body, query } = {}) {
  const route = env.routes.get(path)
  assert.ok(route !== undefined, `route ${path} registered`)
  const url = new URL(path, BASE)
  if (query !== undefined) for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value)
  const request = new Request(url, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const response = await route.fetch(request)
  return { status: response.status, body: await response.json() }
}

/** Seed one canonical preset through the HTTP surface. */
async function seedPreset(env, pairs, extra = {}) {
  const created = await call(env, `${PREFIX}/presets`, {
    method: 'POST',
    body: { preset: { name: 'v2 inject fixture', schemaVersion: 2, pairs, ...extra } },
  })
  assert.equal(created.status, 200, JSON.stringify(created.body))
  assert.equal(created.body.ok, true)
  return created.body.preset.id
}

/** Start an import through the route. */
async function startTask(env, sessionId, presetId) {
  return call(env, `${PREFIX}/task`, { method: 'POST', body: { sessionId, presetId } })
}

/** Current public task of a session. */
async function taskOf(env, sessionId) {
  const answer = await call(env, `${PREFIX}/task`, { query: { sessionId } })
  return answer.body.task
}

/** The host BlockAssembler behaviour needed by these fixtures. */
function assembleChunks(chunks) {
  const partials = new Map()
  const order = []
  let finish = { kind: 'stop' }
  const ensure = (index, blockType) => {
    if (!partials.has(index)) {
      order.push(index)
      partials.set(index, { blockType, text: '', toolCallArguments: '', toolCallId: undefined, toolCallName: undefined })
    }
    return partials.get(index)
  }
  for (const chunk of chunks) {
    if (chunk.type === 'block-start') ensure(chunk.index, chunk.blockType)
    else if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') ensure(chunk.index, chunk.type === 'text-delta' ? 'text' : 'reasoning').text += chunk.text
    else if (chunk.type === 'tool-call-delta') {
      const partial = ensure(chunk.index, 'tool-call')
      partial.toolCallId = chunk.id
      if (chunk.name !== undefined) partial.toolCallName = chunk.name
      partial.toolCallArguments += chunk.argumentsDelta
    } else if (chunk.type === 'block-end') ensure(chunk.index, chunk.block.type).block = chunk.block
    else if (chunk.type === 'finish') finish = chunk.reason
  }
  return {
    blocks: order.map((index) => {
      const partial = partials.get(index)
      if (partial.block !== undefined) return partial.block
      if (partial.blockType === 'text') return { type: 'text', text: partial.text }
      if (partial.blockType === 'reasoning') return { type: 'reasoning', text: partial.text }
      if (partial.blockType === 'tool-call') return { type: 'tool-call', id: partial.toolCallId, name: partial.toolCallName, arguments: partial.toolCallArguments }
      throw new Error(`cannot assemble incomplete ${partial.blockType}`)
    }),
    finish,
  }
}

/**
 * Fake one real agent turn: commit the user message, ask for model steps,
 * assemble each reply, execute every tool-call through the scoped registry,
 * emit the native events in model order and finally emit turn/end.
 */
async function driveTurn(env, agent, input, hooks) {
  const sessionId = agent.id
  const turn = (agent.turnCounter = (agent.turnCounter ?? 0) + 1)
  const log = { turn, events: [], requests: [], replies: [], real: [] }
  agent.turnLogs.push(log)
  const surface = agent.surface ?? (agent.surface = [])
  const emit = (type, data) => {
    log.events.push({ type, data: copy(data) })
    env.emit(sessionId, { type, data })
  }
  emit('turn/start', { turn })
  const userMessage = { ...copy(input), id: `user-${turn}` }
  surface.push(userMessage)
  emit('user/message', userMessage)
  let turnError = null
  for (let step = 1; step <= 64 && turnError === null; step += 1) {
    emit('step/start', { turn, step })
    if (step === 1) {
      const reminder = hooks.reminderText ?? '<system-reminder>runtime context</system-reminder>'
      if (reminder !== null) {
        const runtime = { role: 'user', id: `runtime-${turn}`, source: { kind: 'runtime-context' }, content: [{ type: 'text', text: reminder }] }
        surface.push(runtime)
        emit('user/message', runtime)
      }
    }
    if (typeof hooks.beforeRequest === 'function') await hooks.beforeRequest({ turn, step, surface, agent, env, log })
    let requestMessages = surface.map((message) => {
      const projected = copy(message)
      if (hooks.rolelessUser === true && projected.role === 'user') delete projected.role
      return projected
    })
    if (typeof hooks.project === 'function') requestMessages = hooks.project(requestMessages)
    log.requests.push(copy(requestMessages))
    const next = () => {
      env.realModelCalls.push({ sessionId, messages: copy(requestMessages), tools: [...agent.scopedTools.keys()] })
      log.real.push({ step, tools: [...agent.scopedTools.keys()] })
      return (async function* () {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'real-model-line' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    }
    let chunks = []
    try {
      const stream = env.listeners.get('llm/stream')[0]({ sessionId, provider: 'fake', model: 'fake-model', messages: copy(requestMessages), tools: [...agent.scopedTools.values()] }, next)
      for await (const chunk of stream) chunks.push(chunk)
    } catch (error) {
      turnError = error
      break
    }
    const assembled = assembleChunks(chunks)
    const assistantMessage = { role: 'assistant', id: `assistant-${turn}-${step}`, source: { kind: 'model', provider: 'fake', model: 'fake-model' }, content: copy(assembled.blocks) }
    surface.push(assistantMessage)
    emit('assistant/message', { turn, step, message: copy(assistantMessage), usage: { inputTokens: 0, outputTokens: 0 }, stream: { chunks: copy(chunks) } })
    log.replies.push({ step, chunks: copy(chunks), blocks: copy(assembled.blocks), finish: assembled.finish })
    const toolCalls = assembled.blocks.filter((block) => block.type === 'tool-call')
    if (toolCalls.length === 0) break
    let concluded = false
    for (const block of toolCalls) {
      emit('tool/call', { turn, step, callId: block.id, name: block.name, arguments: block.arguments })
      const definition = agent.scopedTools.get(block.name)
      let parsed
      try {
        parsed = block.arguments ? JSON.parse(block.arguments) : {}
      } catch {
        parsed = block.arguments
      }
      let concludeCalled = false
      const exec = {
        callId: block.id,
        name: block.name,
        arguments: parsed,
        agent,
        concludeTurn() {
          concludeCalled = true
          concluded = true
          agent.concludeCalls.push({ callId: block.id, name: block.name, turn, step })
        },
      }
      let result
      if (definition === undefined) {
        result = { isError: true, content: [{ type: 'text', text: `unknown tool "${block.name}"` }] }
      } else {
        try {
          if (typeof hooks.beforeExecute === 'function') await hooks.beforeExecute({ definition, parsed, exec, block, turn, step, agent, env })
          const value = await definition.execute(parsed, exec)
          if (typeof hooks.afterExecute === 'function') await hooks.afterExecute({ definition, parsed, exec, block, turn, step, agent, value })
          const rendered = definition.output.render(parsed, value)
          let meta
          if (typeof definition.output.presentationMeta === 'function') {
            const projected = definition.output.presentationMeta(parsed, value)
            if (projected !== undefined) meta = projected
          }
          result = { isError: false, value, content: rendered, ...(meta !== undefined ? { meta } : {}) }
        } catch (error) {
          result = { isError: true, content: [{ type: 'text', text: `Error: ${error instanceof Error ? error.message : String(error)}` }] }
        }
      }
      const toolMessage = {
        role: 'tool',
        id: `tool-${turn}-${step}-${block.id}`,
        toolCallId: block.id,
        source: { kind: 'tool', callId: block.id },
        content: copy(result.content),
        isError: result.isError,
      }
      agent.nativeResults.push({
        callId: block.id,
        name: block.name,
        wireArguments: block.arguments,
        step,
        turn,
        concludeCalled,
        isError: result.isError,
        content: copy(result.content),
        value: result.value,
        meta: result.meta,
      })
      surface.push(toolMessage)
      emit('tool/result', {
        turn,
        step,
        message: copy(toolMessage),
        ...(result.meta !== undefined ? { meta: copy(result.meta) } : {}),
        ...(result.isError ? { error: { message: 'tool error' } } : {}),
      })
    }
    if (concluded) break
  }
  emit('turn/end', { turn, reason: turnError === null ? { kind: 'completed' } : { kind: 'error', error: { message: turnError.message, code: turnError.code ?? 'UNKNOWN' } } })
  log.error = turnError === null ? null : { message: turnError.message, code: turnError.code ?? null }
  agent.completedTurns += 1
  if (typeof hooks.afterTurn === 'function') await hooks.afterTurn({ turn, log, agent, env })
}

/** The chunk type sequence of one assistant reply. */
function chunkTypes(chunks) {
  return chunks.map((chunk) => chunk.type)
}

/** All synthetic assistant replies of one agent (real hand-off replies excluded). */
function syntheticReplies(agent) {
  return agent.turnLogs.flatMap((log) => log.replies).filter((reply) => reply.blocks.some((block) => block.type !== 'text' || block.text !== 'real-model-line'))
}

// ------------------------------------------------------------------ exports

test('exports and service requirements describe the replay-capable build', () => {
  assert.equal(REPLAY_TOOL_NAME, 'ai_voice_preset_replay')
  assert.notEqual(BUILD, '2026-12-20.1')
  assert.deepEqual([...inject].sort(), ['agents', 'attachments', 'connection', 'llm', 'tools'].sort())
})

// ------------------------------------------------------- structural matcher

test('match: expectedTail matches role-less user projection, runtime reminders and prior history', () => {
  const tail = [
    { role: 'user', content: [{ type: 'image', attachment: imageRef('u1', { name: 'in.png', originalDimensions: { width: 4, height: 4 } }) }, { type: 'text', text: '看图' }] },
    { role: 'assistant', content: [{ type: 'reasoning', text: '先  想想' }, { type: 'text', text: '好的\n```js\nx()\n```' }, { type: 'image', attachment: imageRef('a1') }] },
  ]
  const task = { expectedTail: tail, expectedUser: '看图' }
  const roleless = { content: copy(tail[0].content), source: { kind: 'user' } }
  const reminder = { role: 'user', content: [{ type: 'text', text: 'Time sampled while preparing turn 1, step 1: now' }] }
  const assistant = { role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'reasoning', text: '先 想想' }, { type: 'text', text: '好的 ```js x() ```' }, { type: 'image', attachment: imageRef('a1') }] }
  const history = [{ role: 'user', content: [{ type: 'text', text: '更早的真实历史' }] }]
  assert.equal(classifyRequest(task, history.map(copy).concat([roleless, reminder, copy(assistant)])).verdict, 'match')
  assert.equal(classifyRequest(task, [copy(roleless), copy(assistant)]).verdict, 'match')
  assert.equal(classifyRequest(task, [copy(assistant), copy(roleless)]).verdict, 'mismatch')
  assert.equal(classifyRequest(task, [{ role: 'user', content: [{ type: 'text', text: '标题生成' }] }]).verdict, 'not-ours')
  assert.equal(classifyRequest(task, undefined).verdict, 'not-ours')
})

test('match: reasoning/text normalize only for comparison; args, ids and image refs are strict', () => {
  const assistant = { role: 'assistant', content: [{ type: 'reasoning', text: 'r' }, { type: 'text', text: 't' }, { type: 'tool-call', id: 'call_1', name: 'wire_tool', arguments: '{"key":"k","tool":"orig","arguments":"{ }"}' }] }
  const tool = { role: 'tool', toolCallId: 'call_1', source: { kind: 'tool', callId: 'call_1' }, isError: false, content: [{ type: 'image', attachment: imageRef('t1') }, { type: 'text', text: 'result' }] }
  const task = { expectedTail: [{ role: 'user', content: [{ type: 'text', text: 'u' }] }, assistant, tool], expectedUser: 'u' }
  const user = { role: 'user', content: [{ type: 'text', text: 'u' }] }
  assert.equal(classifyRequest(task, [user, copy(assistant), copy(tool)]).verdict, 'match')
  const spacedArgs = copy(assistant)
  spacedArgs.content[2].arguments = '{"key": "k", "tool":"orig","arguments":"{ }"}'
  assert.equal(classifyRequest(task, [user, spacedArgs, copy(tool)]).verdict, 'mismatch')
  const wrongName = copy(assistant)
  wrongName.content[2].name = 'orig'
  assert.equal(classifyRequest(task, [user, wrongName, copy(tool)]).verdict, 'mismatch')
  const wrongId = copy(assistant)
  wrongId.content[2].id = 'call_2'
  assert.equal(classifyRequest(task, [user, wrongId, copy(tool)]).verdict, 'mismatch')
  const wrongImage = copy(tool)
  wrongImage.content[0].attachment.bytes += 1
  assert.equal(classifyRequest(task, [user, copy(assistant), wrongImage]).verdict, 'mismatch')
  const wrongCall = copy(tool)
  wrongCall.toolCallId = 'other'
  wrongCall.source.callId = 'other'
  assert.equal(classifyRequest(task, [user, copy(assistant), wrongCall]).verdict, 'mismatch')
  const nativeError = copy(tool)
  nativeError.isError = true
  assert.equal(classifyRequest(task, [user, copy(assistant), nativeError]).verdict, 'mismatch')
  const wrongText = copy(assistant)
  wrongText.content[1].text = 'changed'
  // The request still carries this pair's user text, so a changed tail fails closed.
  assert.equal(classifyRequest(task, [user, wrongText, copy(tool)]).verdict, 'mismatch')
  const foreign = { role: 'user', content: [{ type: 'text', text: '标题或旁路请求' }] }
  assert.equal(classifyRequest(task, [foreign]).verdict, 'not-ours')
  assert.equal(matchesExpectedMessage({ role: 'assistant', content: [{ type: 'tool-call', id: 'x', name: 'y', arguments: '{}' }] }, { role: 'assistant', content: [{ type: 'tool-call', id: 'x', name: 'y', arguments: '{}' }] }), true)
})

test('match: old hand-built tasks keep expectedSequence and legacy verdicts', () => {
  const pairs = [{ user: 'hello', assistant: 'hi' }]
  assert.deepEqual(expectedSequence({ pairs, index: 0 }), [{ role: 'user', text: 'hello' }])
  assert.equal(matchRequest({ pairs, index: 0 }, [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }, { role: 'user', content: [{ type: 'text', text: 'Time sampled while preparing turn 1, step 1: x' }] }]).verdict, 'match')
  assert.equal(classifyRequest({ pairs, index: 0 }, [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }, { role: 'assistant', content: [{ type: 'tool-call', id: 'c' }] }]).verdict, 'mismatch')
})

// ------------------------------------------------ plain multi-block stream

test('inject: multiple reasoning/text/image blocks keep order, indices, raw code and stop finish', async () => {
  const env = await mount()
  const agent = env.agent('rich-plain')
  agent.hooks.rolelessUser = true
  const ref = imageRef('assistant-img-1', { mediaType: 'image/webp', name: 'pic.webp' })
  env.attachments.store.set(ref.attachmentId, Uint8Array.from([1, 2, 3, 4]))
  const code = '先看这段：\n```js\nconst a = 1\n  const b = 2\n```\n结束。  \n'
  const blocks = [
    { type: 'reasoning', text: '第一段思考\n带换行。' },
    { type: 'reasoning', text: '第二段思考，和上一段不是一块。' },
    { type: 'text', text: '开头一句。' },
    { type: 'text', text: code },
    { type: 'image', attachment: ref },
    { type: 'reasoning', text: '看图后的第三段思考。' },
    { type: 'text', text: '最后一句。' },
  ]
  const presetId = await seedPreset(env, [{ user: '  原样保留的用户行  ', userImages: [], steps: [{ blocks }] }])
  const started = await startTask(env, 'rich-plain', presetId)
  assert.equal(started.status, 202)
  await waitFor(() => agent.completedTurns === 1, 'turn complete')
  await agent.settle()
  await tick()
  const task = await taskOf(env, 'rich-plain')
  assert.equal(task.state, 'done')
  assert.equal(task.done, 1)
  assert.equal(task.partial, false)
  assert.equal(task.replayHeld, false)
  assert.equal(env.attachments.reads.length, 1)
  assert.equal(agent.toolRegistrations.length, 0, 'a plain transcript needs no replay tool')
  assert.equal(env.realModelCalls.length, 0)
  assert.equal(env.llmCalls.length, 0)
  const reply = agent.turnLogs[0].replies[0]
  assert.deepEqual(chunkTypes(reply.chunks), [
    'block-start', 'reasoning-delta', 'block-end',
    'block-start', 'reasoning-delta', 'block-end',
    'block-start', 'text-delta', 'block-end',
    'block-start', 'text-delta', 'block-end',
    'block-start', 'block-end',
    'block-start', 'reasoning-delta', 'block-end',
    'block-start', 'text-delta', 'block-end',
    'finish',
  ])
  const starts = reply.chunks.filter((chunk) => chunk.type === 'block-start')
  assert.deepEqual(starts.map((chunk) => [chunk.index, chunk.blockType]), [
    [0, 'reasoning'], [1, 'reasoning'], [2, 'text'], [3, 'text'], [4, 'image'], [5, 'reasoning'], [6, 'text'],
  ])
  assert.deepEqual(reply.blocks, blocks)
  assert.equal(reply.chunks.find((chunk) => chunk.type === 'text-delta' && chunk.index === 3).text, code)
  const imageChunk = reply.chunks.filter((chunk) => chunk.index === 4)
  assert.deepEqual(imageChunk.map((chunk) => chunk.type), ['block-start', 'block-end'])
  assert.deepEqual(imageChunk[1].block, { type: 'image', attachment: ref })
  assert.deepEqual(reply.finish, { kind: 'stop' })
  assert.equal(agent.calls[0].content[0].text, '  原样保留的用户行  ', 'canonical user text is not trimmed')
  assert.equal(agent.calls[0].content[0].type, 'text')
})

// ------------------------------------------------- multi-step tool replay

test('inject: multi-step multi-call replay uses only the private wire tool, preserves results/meta, concludes only on final success', async () => {
  const env = await mount()
  const agent = env.agent('tools-multi')
  let liveChecks = null
  agent.hooks.afterExecute = async ({ definition, parsed, exec }) => {
    if (liveChecks !== null) return
    liveChecks = {}
    let dummyConcluded = false
    try {
      await definition.execute(parsed, { concludeTurn() { dummyConcluded = true } })
      liveChecks.duplicate = 'did-not-throw'
    } catch (error) {
      liveChecks.duplicate = error.message
    }
    try {
      await definition.execute({ key: 'not-a-key' }, { concludeTurn() { dummyConcluded = true } })
      liveChecks.unknown = 'did-not-throw'
    } catch (error) {
      liveChecks.unknown = error.message
    }
    liveChecks.dummyConcluded = dummyConcluded
  }
  const resultA = [{ type: 'text', text: '原始错误结果也要保真' }]
  const resultB = [{ type: 'text', text: 'B 的返回\n第二行' }]
  const resultC = [{ type: 'text', text: 'C result' }]
  const resultD = [{ type: 'text', text: '{\"ok\":true}' }]
  const resultE = []
  for (let index = 0; index < 6; index += 1) resultE.push({ type: 'text', text: `E-${index}` })
  const metaA = { kind: 'file', nested: { n: 1, list: [true, null, 'x'] }, 中文: '值' }
  const finalReasoning = '最后一步'
  const finalText = '修好了。\n```diff\n- a\n+ b\n```'
  const pairs = [{
    user: '帮我处理这三个阶段',
    userImages: [],
    steps: [
      {
        blocks: [
          { type: 'reasoning', text: '第一步先读文件' },
          { type: 'text', text: '我看看。' },
          { type: 'tool-call', id: 'orig-a', name: 'fs_read', arguments: '{"path":"a.txt"}', result: { content: resultA, isError: true, meta: metaA } },
          { type: 'tool-call', id: 'orig-b', name: 'web_search', arguments: 'not-json{', result: { content: resultB, isError: false } },
        ],
      },
      {
        blocks: [
          { type: 'reasoning', text: '第二步再执行' },
          { type: 'tool-call', id: 'orig-c', name: 'shell', arguments: '{"cmd":"echo hi"}', result: { content: resultC, isError: false } },
        ],
      },
      {
        blocks: [
          { type: 'reasoning', text: finalReasoning },
          { type: 'text', text: finalText },
          { type: 'tool-call', id: 'orig-d', name: 'apply_patch', arguments: '{"p":1}', result: { content: resultD, isError: false, meta: { patched: true } } },
          { type: 'tool-call', id: 'orig-e', name: 'finish_job', arguments: '', result: { content: resultE, isError: false } },
        ],
      },
    ],
  }]
  const presetId = await seedPreset(env, pairs)
  const started = await startTask(env, 'tools-multi', presetId)
  assert.equal(started.status, 202)
  assert.deepEqual([...agent.scopedTools.keys()], [REPLAY_TOOL_NAME])
  await waitFor(() => agent.completedTurns === 1 && agent.nativeResults.length === 5, 'multi-step turn complete')
  await agent.settle()
  await tick()
  const task = await taskOf(env, 'tools-multi')
  assert.equal(task.state, 'done')
  assert.equal(task.done, 1)
  assert.equal(task.partial, false)
  assert.equal(task.replayHeld, false)
  assert.equal(env.realModelCalls.length, 0, 'no synthetic request reached the real model')
  assert.equal(env.llmCalls.length, 0)
  assert.deepEqual(agent.toolRegistrations.map((record) => record.name), [REPLAY_TOOL_NAME])
  assert.equal(agent.scopedTools.size, 0, 'registration disposed after the task')
  assert.deepEqual(agent.toolEvents.map((event) => event.type), ['register', 'dispose'])
  // The original tool names never became callable definitions here.
  assert.equal(env.tools.has('fs_read'), false)

  const replies = syntheticReplies(agent)
  assert.equal(replies.length, 3)
  assert.deepEqual(replies.map((reply) => reply.finish), [{ kind: 'tool-calls' }, { kind: 'tool-calls' }, { kind: 'tool-calls' }])
  assert.deepEqual(agent.nativeResults.map((entry) => entry.name), Array(5).fill(REPLAY_TOOL_NAME))
  assert.deepEqual(agent.concludeCalls.map((entry) => entry.step), [3, 3], 'only both calls of the final step conclude')
  assert.deepEqual(agent.nativeResults.map((entry) => entry.concludeCalled), [false, false, false, true, true])
  assert.deepEqual(agent.nativeResults.map((entry) => entry.isError), [false, false, false, false, false], 'native replay success is not faked as a native failure')

  const originals = pairs[0].steps.flatMap((step) => step.blocks.filter((block) => block.type === 'tool-call'))
  const expectedResults = [resultA, resultB, resultC, resultD, resultE]
  const expectedMeta = [metaA, undefined, undefined, { patched: true }, undefined]
  const replyOfCall = [0, 0, 1, 2, 2]
  for (let index = 0; index < originals.length; index += 1) {
    const block = replies[replyOfCall[index]].blocks.find((item) => item.type === 'tool-call' && item.id === agent.nativeResults[index].callId)
    assert.ok(block !== undefined)
    assert.equal(block.name, REPLAY_TOOL_NAME)
    const wire = JSON.parse(block.arguments)
    assert.deepEqual(Object.keys(wire), ['key', 'tool', 'arguments'])
    assert.equal(typeof wire.key, 'string')
    assert.notEqual(wire.key.length, 0)
    assert.equal(wire.tool, originals[index].name)
    assert.equal(wire.arguments, originals[index].arguments)
    assert.notEqual(block.id, originals[index].id, 'host call ids are fresh, not source ids')
    const chunks = replies[replyOfCall[index]].chunks
    const position = chunks.findIndex((chunk) => chunk.type === 'tool-call-delta' && chunk.id === block.id)
    assert.ok(position >= 0)
    assert.deepEqual(chunks[position - 1], { type: 'block-start', index: chunks[position].index, blockType: 'tool-call' })
    assert.deepEqual(chunks[position], { type: 'tool-call-delta', index: chunks[position].index, id: block.id, name: REPLAY_TOOL_NAME, argumentsDelta: block.arguments })
    assert.deepEqual(chunks[position + 1], { type: 'block-end', index: chunks[position].index, block })
    // Native result content is the originally rendered content, not {replayed:true}.
    const native = agent.nativeResults[index]
    assert.deepEqual(native.wireArguments, block.arguments)
    assert.deepEqual(native.content, expectedResults[index])
    assert.deepEqual(native.value, { replayed: true })
    if (expectedMeta[index] === undefined) assert.equal(native.meta, null)
    else assert.deepEqual(native.meta, expectedMeta[index])
  }
  // Every step restarts its block indices at 0 and each tool block has a unique index/id.
  for (const reply of replies) {
    const starts = reply.chunks.filter((chunk) => chunk.type === 'block-start')
    assert.deepEqual(starts.map((chunk) => chunk.index), starts.map((_, index) => index))
  }
  assert.equal(new Set(agent.nativeResults.map((entry) => entry.callId)).size, 5)
  assert.notEqual(liveChecks, null)
  assert.match(liveChecks.duplicate, /already consumed/u)
  assert.match(liveChecks.unknown, /unknown or expired/u)
  assert.equal(liveChecks.dummyConcluded, false, 'rejected duplicate/unknown keys never conclude')
  // Expired keys are unknown once the task released its runtime map.
  const expired = await agent.toolRegistrations[0].definition.execute({ key: JSON.parse(replies[0].blocks.find((block) => block.type === 'tool-call').arguments).key }, { concludeTurn() { throw new Error('must not conclude') } }).then(() => 'resolved', (error) => error.message)
  assert.match(expired, /unknown or expired/u)
})

test('inject: tool replay spans multiple pairs with one registration, fresh per-turn tokens and one dispose', async () => {
  const env = await mount()
  const agent = env.agent('tools-pairs')
  let crossTurn = null
  agent.hooks.afterExecute = async ({ definition, parsed, turn }) => {
    if (turn !== 2 || crossTurn !== null) return
    const oldKey = JSON.parse(agent.nativeResults[0].wireArguments).key
    let dummyConcluded = false
    let message = 'resolved'
    try {
      await definition.execute({ key: oldKey }, { concludeTurn() { dummyConcluded = true } })
    } catch (error) {
      message = error.message
    }
    crossTurn = { message, dummyConcluded, oldKey, newKey: parsed.key }
  }
  const presetId = await seedPreset(env, [
    {
      user: '第一轮',
      userImages: [],
      steps: [{ blocks: [{ type: 'tool-call', id: 'same-source-id', name: 'tool_a', arguments: '{"n":0}', result: { content: [{ type: 'text', text: 'r0' }], isError: false } }] }],
    },
    {
      user: '第二轮',
      userImages: [],
      steps: [{ blocks: [{ type: 'reasoning', text: '再查一次' }, { type: 'tool-call', id: 'same-source-id', name: 'tool_b', arguments: '{"n":1}', result: { content: [{ type: 'text', text: 'r1' }], isError: true, meta: { second: true } } }] }],
    },
  ])
  const started = await startTask(env, 'tools-pairs', presetId)
  assert.equal(started.status, 202)
  await waitFor(() => agent.completedTurns === 2 && agent.nativeResults.length === 2, 'both tool pairs completed')
  await agent.settle()
  await tick()
  const task = await taskOf(env, 'tools-pairs')
  assert.equal(task.state, 'done')
  assert.equal(task.done, 2)
  assert.equal(task.partial, false)
  assert.equal(task.replayHeld, false)
  assert.deepEqual(agent.followupLog.map((entry) => entry.tools), [[REPLAY_TOOL_NAME], [REPLAY_TOOL_NAME]])
  assert.equal(agent.toolRegistrations.length, 1, 'one agent-scoped registration served both pairs')
  assert.deepEqual(agent.toolEvents.map((event) => event.type), ['register', 'dispose'])
  assert.equal(agent.scopedTools.size, 0)
  assert.deepEqual(agent.nativeResults.map((entry) => entry.name), [REPLAY_TOOL_NAME, REPLAY_TOOL_NAME])
  assert.deepEqual(agent.nativeResults.map((entry) => entry.concludeCalled), [true, true])
  assert.deepEqual(agent.nativeResults.map((entry) => entry.isError), [false, false])
  assert.deepEqual(agent.nativeResults.map((entry) => entry.content), [[{ type: 'text', text: 'r0' }], [{ type: 'text', text: 'r1' }]])
  assert.equal(agent.nativeResults[0].meta, null)
  assert.deepEqual(agent.nativeResults[1].meta, { second: true })
  assert.deepEqual(agent.concludeCalls.map((entry) => entry.turn), [1, 2])
  const firstWire = JSON.parse(agent.nativeResults[0].wireArguments)
  const secondWire = JSON.parse(agent.nativeResults[1].wireArguments)
  assert.equal(firstWire.tool, 'tool_a')
  assert.equal(firstWire.arguments, '{"n":0}')
  assert.equal(secondWire.tool, 'tool_b')
  assert.equal(secondWire.arguments, '{"n":1}')
  assert.notEqual(firstWire.key, secondWire.key)
  assert.notEqual(agent.nativeResults[0].callId, agent.nativeResults[1].callId, 'identical source ids still get distinct host call ids')
  assert.equal(syntheticReplies(agent).length, 2)
  assert.equal(env.realModelCalls.length, 0)
  assert.equal(env.llmCalls.length, 0)
  assert.notEqual(crossTurn, null)
  assert.match(crossTurn.message, /unknown or expired/u, 'a previous turn token is already invalid in the next pair')
  assert.equal(crossTurn.dummyConcluded, false)
  assert.notEqual(crossTurn.oldKey, crossTurn.newKey)
})

// --------------------------------------- images, preflight, tool result

test('inject: user images lead the followup; assistant and tool-result images survive; all refs are preflighted first', async () => {
  const env = await mount()
  const agent = env.agent('images')
  const userRef = imageRef('user-img-1', { mediaType: 'image/jpeg', bytes: 4, width: 8, height: 8, name: 'in.jpg' })
  const assistantRef = imageRef('assistant-img-1', { bytes: 4, width: 3, height: 2 })
  const toolRef = imageRef('tool-img-1', { mediaType: 'image/gif', bytes: 4, width: 1, height: 1, originalDimensions: { width: 2, height: 2 } })
  for (const ref of [userRef, assistantRef, toolRef]) env.attachments.store.set(ref.attachmentId, Uint8Array.from([9, 9, 9, 4]))
  const userText = ' 请看这三张图 '
  const blocks0 = [
    { type: 'reasoning', text: '先看用户图。' },
    { type: 'image', attachment: assistantRef },
    { type: 'text', text: '这是用户传来的。' },
    { type: 'tool-call', id: 'orig-view', name: 'vision', arguments: '{"n":1}', result: { content: [{ type: 'text', text: '工具图：' }, { type: 'image', attachment: toolRef }], isError: false, meta: { m: [1, 2] } } },
  ]
  const presetId = await seedPreset(env, [{ user: userText, userImages: [userRef], steps: [{ blocks: blocks0 }] }])
  const started = await startTask(env, 'images', presetId)
  assert.equal(started.status, 202)
  await waitFor(() => agent.completedTurns === 1 && agent.nativeResults.length === 1, 'image turn complete')
  await agent.settle()
  await tick()
  const task = await taskOf(env, 'images')
  assert.equal(task.state, 'done')
  assert.equal(agent.calls[0].content[0].type, 'image')
  assert.deepEqual(agent.calls[0].content[0].attachment, userRef)
  assert.deepEqual(agent.calls[0].content[1], { type: 'text', text: userText })
  // The committed user/message carried the image block before the text block.
  assert.deepEqual(agent.surface.find((message) => message.role === 'user').content, [{ type: 'image', attachment: userRef }, { type: 'text', text: userText }])
  const reply = agent.turnLogs[0].replies[0]
  assert.deepEqual(reply.blocks, [
    { type: 'reasoning', text: '先看用户图。' },
    { type: 'image', attachment: assistantRef },
    { type: 'text', text: '这是用户传来的。' },
    { type: 'tool-call', id: agent.nativeResults[0].callId, name: REPLAY_TOOL_NAME, arguments: reply.blocks[3].arguments },
  ])
  assert.deepEqual(agent.nativeResults[0].content, [{ type: 'text', text: '工具图：' }, { type: 'image', attachment: toolRef }])
  assert.deepEqual(agent.nativeResults[0].meta, { m: [1, 2] })
  assert.deepEqual(env.attachments.reads.map((ref) => ref.attachmentId).sort(), ['assistant-img-1', 'tool-img-1', 'user-img-1'])
  assert.equal(env.realModelCalls.length, 0)
})

test('inject: a failing image preflight refuses to start; no followup, task or replay registration happens', async () => {
  const env = await mount()
  const agent = env.agent('bad-image')
  const good = imageRef('good-img')
  const missing = imageRef('missing-img')
  env.attachments.store.set(good.attachmentId, Uint8Array.from([1, 2, 3, 4]))
  const presetId = await seedPreset(env, [{ user: 'hi', userImages: [good], steps: [{ blocks: [{ type: 'text', text: 'ok' }, { type: 'tool-call', id: 'o', name: 'real_tool', arguments: '{}', result: { content: [{ type: 'image', attachment: missing }], isError: false } }] }] }])
  const started = await startTask(env, 'bad-image', presetId)
  assert.equal(started.status, 409)
  assert.equal(started.body.ok, false)
  assert.equal(started.body.reason, 'asset-preflight-failed')
  assert.equal(started.body.attachmentId, 'missing-img')
  assert.equal(agent.calls.length, 0)
  assert.equal(agent.toolRegistrations.length, 0)
  assert.equal(agent.scopedTools.size, 0)
  assert.equal(await taskOf(env, 'bad-image'), null)
  assert.deepEqual(env.attachments.reads.map((ref) => ref.attachmentId).sort(), ['good-img', 'missing-img'])
})

// ------------------------------------------ cancel, partial, open hand-off

test('cancel during an issued replay step holds the registration, drains this turn, then releases without calling the real model', async () => {
  const env = await mount()
  const agent = env.agent('cancel-drain')
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let reached = false
  agent.hooks.beforeExecute = async () => {
    reached = true
    await gate
  }
  const presetId = await seedPreset(env, [{
    user: '先查再答',
    userImages: [],
    steps: [
      { blocks: [{ type: 'reasoning', text: '查一下' }, { type: 'tool-call', id: 'o1', name: 'lookup', arguments: '{"q":"x"}', result: { content: [{ type: 'text', text: '查到' }], isError: false } }] },
      { blocks: [{ type: 'text', text: '答案是查到的。' }] },
    ],
  }])
  const started = await startTask(env, 'cancel-drain', presetId)
  assert.equal(started.status, 202)
  await waitFor(() => reached, 'tool execution paused')
  assert.deepEqual([...agent.scopedTools.keys()], [REPLAY_TOOL_NAME])
  const cancelled = await call(env, `${PREFIX}/task`, { method: 'DELETE', query: { sessionId: 'cancel-drain' } })
  assert.equal(cancelled.status, 200)
  assert.equal(cancelled.body.task.state, 'cancelled')
  assert.equal(cancelled.body.task.draining, true)
  assert.equal(cancelled.body.task.replayHeld, true)
  assert.deepEqual([...agent.scopedTools.keys()], [REPLAY_TOOL_NAME], 'definition still live while the issued step uses it')
  assert.deepEqual(agent.toolEvents.map((event) => event.type), ['register'])
  release()
  await waitFor(() => agent.completedTurns === 1, 'drained turn complete')
  await agent.settle()
  await tick()
  const task = await taskOf(env, 'cancel-drain')
  assert.equal(task.state, 'cancelled')
  assert.equal(task.error, '用户取消')
  assert.equal(task.draining, false)
  assert.equal(task.replayHeld, false)
  assert.equal(task.done, 1)
  assert.equal(task.partial, false, 'the single issued turn finished completely')
  assert.equal(agent.nativeResults.length, 1)
  assert.deepEqual(agent.concludeCalls, [], 'an intermediate step never concludes')
  assert.equal(syntheticReplies(agent).length, 2, 'both issued steps were synthesized to natural turn/end')
  assert.equal(env.realModelCalls.length, 0)
  assert.equal(agent.scopedTools.size, 0)
  assert.deepEqual(agent.toolEvents.map((event) => event.type), ['register', 'dispose'])
})

test('failure on a later step fails closed with partial history reported and releases replay after turn/end', async () => {
  const env = await mount()
  const agent = env.agent('partial-fail')
  agent.hooks.beforeRequest = async ({ step, surface }) => {
    if (step !== 2) return
    for (const message of surface) {
      if (message.role === 'tool' && Array.isArray(message.content)) message.content.push({ type: 'text', text: '被篡改的结果' })
    }
  }
  const presetId = await seedPreset(env, [{
    user: '两步工具',
    userImages: [],
    steps: [
      { blocks: [{ type: 'reasoning', text: '先调用' }, { type: 'tool-call', id: 'o1', name: 'real_lookup', arguments: '{"q":1}', result: { content: [{ type: 'text', text: '原始结果' }], isError: false } }] },
      { blocks: [{ type: 'text', text: '原本要说的最后一句' }] },
    ],
  }])
  const started = await startTask(env, 'partial-fail', presetId)
  assert.equal(started.status, 202)
  await waitFor(() => agent.completedTurns === 1, 'failed turn settled')
  await agent.settle()
  await tick()
  const task = await taskOf(env, 'partial-fail')
  assert.equal(task.state, 'failed')
  assert.equal(task.partial, true)
  assert.equal(task.done, 0)
  assert.equal(task.replayHeld, false)
  assert.match(task.error, /expectedTail/u)
  assert.match(task.error, /部分预设历史/u)
  assert.match(task.error, /新建会话/u)
  const log = agent.turnLogs[0]
  assert.equal(log.error.code, 'AI_VOICE_PREFIX_MISMATCH')
  assert.equal(syntheticReplies(agent).length, 1, 'the mismatching later step was never synthesized')
  assert.equal(env.realModelCalls.length, 0, 'the tampered continuation did not fall through to the real model')
  assert.equal(env.llmCalls.length, 0)
  assert.equal(agent.nativeResults.length, 1, 'only the already-committed first batch exists; no orphan call')
  assert.equal(agent.concludeCalls.length, 0)
  assert.equal(agent.scopedTools.size, 0)
  assert.deepEqual(agent.toolEvents.map((event) => event.type), ['register', 'dispose'])
})

test('open hand-off: replay tool is disposed before the real followup; hand-off reaches the real model and completes the task', async () => {
  const env = await mount()
  const agent = env.agent('handoff-tool')
  const presetId = await seedPreset(env, [{
    user: '先记一下',
    userImages: [],
    steps: [
      { blocks: [{ type: 'tool-call', id: 'o1', name: 'note', arguments: '{"t":"x"}', result: { content: [{ type: 'text', text: '记好了' }], isError: false } }] },
      { blocks: [{ type: 'text', text: '记好了。' }] },
    ],
  }], { handoffUser: '那我们现在继续聊。' })
  const started = await startTask(env, 'handoff-tool', presetId)
  assert.equal(started.status, 202)
  await waitFor(() => agent.completedTurns === 2, 'pair plus handoff settled')
  await agent.settle()
  await tick()
  const task = await taskOf(env, 'handoff-tool')
  assert.equal(task.state, 'done')
  assert.equal(task.done, 1)
  assert.equal(task.replayHeld, false)
  assert.equal(agent.calls.length, 2)
  assert.deepEqual(agent.followupLog[0].tools, [REPLAY_TOOL_NAME])
  assert.deepEqual(agent.followupLog[1].tools, [], 'replay definition gone before the real hand-off follow-up')
  assert.equal(agent.followupLog[1].text, '那我们现在继续聊。')
  assert.equal(env.realModelCalls.length, 1)
  assert.deepEqual(env.realModelCalls[0].tools, [])
  assert.ok(env.realModelCalls[0].messages.some((message) => message.role === 'assistant' && message.content.some((block) => block.type === 'tool-call' && block.name === REPLAY_TOOL_NAME)))
  assert.equal(env.llmCalls.length, 0)
  assert.equal(agent.scopedTools.size, 0)
  assert.deepEqual(agent.toolEvents.map((event) => event.type), ['register', 'dispose'])
})

// ------------------------------------------------------------- asset routes

test('POST /assets accepts strict raw base64 and data URLs, rejects malformed/unsupported/oversized input', async () => {
  const env = await mount()
  const bytes = Buffer.from([137, 80, 78, 71, 1, 2, 3, 250])
  const raw = await call(env, `${PREFIX}/assets`, { method: 'POST', body: { data: bytes.toString('base64'), mediaType: 'image/png', name: 'p.png' } })
  assert.equal(raw.status, 200)
  assert.equal(raw.body.ok, true)
  assert.deepEqual(raw.body.ref, { attachmentId: 'saved-1', mediaType: 'image/png', bytes: bytes.byteLength, width: 1, height: 1, name: 'p.png' })
  assert.equal(env.attachments.saves[0].data instanceof Uint8Array, true)
  assert.deepEqual([...env.attachments.saves[0].data], [...bytes])
  assert.equal(env.attachments.saves[0].mediaType, 'image/png')
  assert.equal(env.attachments.saves[0].name, 'p.png')
  const dataUrl = await call(env, `${PREFIX}/assets`, { method: 'POST', body: { dataUrl: `data:image/jpeg;base64,${bytes.toString('base64')}` } })
  assert.equal(dataUrl.status, 200)
  assert.equal(dataUrl.body.ok, true)
  assert.equal(env.attachments.saves[1].mediaType, 'image/jpeg')
  assert.equal(env.attachments.saves[1].name, undefined)

  const bad = async (body, status, reason) => {
    const answer = await call(env, `${PREFIX}/assets`, { method: 'POST', body })
    assert.equal(answer.status, status, JSON.stringify(answer.body))
    assert.equal(answer.body.ok, false)
    assert.equal(typeof answer.body.error, 'string')
    if (reason !== undefined) assert.equal(answer.body.reason, reason)
  }
  await bad({ data: bytes.toString('base64'), mediaType: 'image/svg+xml' }, 400, 'unsupported-media-type')
  await bad({ dataUrl: `data:image/svg+xml;base64,${bytes.toString('base64')}` }, 400, 'unsupported-media-type')
  await bad({ dataUrl: 'https://example.com/a.png' }, 400, 'invalid-data-url')
  await bad({ dataUrl: `data:image/png,${bytes.toString('base64')}` }, 400, 'invalid-data-url')
  await bad({ data: 'AAAAA', mediaType: 'image/png' }, 400, 'invalid-base64')
  await bad({ data: 'AA=A', mediaType: 'image/png' }, 400, 'invalid-base64')
  await bad({ data: 'AAAA\nAAAA', mediaType: 'image/png' }, 400, 'invalid-base64')
  await bad({ data: 'AB==', mediaType: 'image/png' }, 400, 'invalid-base64')
  await bad({ data: '', mediaType: 'image/png' }, 400, 'invalid-base64')
  await bad({ dataUrl: 'data:image/png;base64,' }, 400, 'invalid-base64')
  await bad({ data: bytes.toString('base64'), mediaType: 'image/png', name: 7 }, 400, 'invalid-name')
  await bad({ data: bytes.toString('base64'), mediaType: 'image/png', dataUrl: `data:image/png;base64,${bytes.toString('base64')}` }, 400, 'invalid-body')
  await bad({ data: bytes.toString('base64') }, 400, 'invalid-media-type')
  await bad({ dataUrl: 7 }, 400, 'invalid-data-url')
  await bad([], 400, 'invalid-body')
  const oversized = 'A'.repeat(34_952_540)
  await bad({ data: oversized, mediaType: 'image/png' }, 413, 'asset-too-large')
  await bad({ dataUrl: `data:image/png;base64,${oversized}` }, 413, 'asset-too-large')
  assert.equal(env.attachments.saves.length, 2, 'rejected uploads never reach saveImage')

  env.attachments.saveImage = async () => {
    throw Object.assign(new Error('too large for host'), { code: 'IMAGE_TOO_LARGE' })
  }
  await bad({ data: bytes.toString('base64'), mediaType: 'image/png' }, 413, 'asset-too-large')
  env.attachments.saveImage = async () => {
    throw Object.assign(new Error('not really a png'), { code: 'UNSUPPORTED_IMAGE_TYPE' })
  }
  const rejected = await call(env, `${PREFIX}/assets`, { method: 'POST', body: { data: bytes.toString('base64'), mediaType: 'image/png' } })
  assert.equal(rejected.status, 400)
  assert.equal(rejected.body.reason, 'asset-rejected')
  assert.equal(rejected.body.code, 'UNSUPPORTED_IMAGE_TYPE')
})

test('GET /asset serves validated local bytes with no-store and refuses bad or missing refs', async () => {
  const env = await mount()
  const ref = imageRef('asset-read-1', { mediaType: 'image/webp', bytes: 3, width: 1, height: 1, name: 'a.webp' })
  env.attachments.store.set(ref.attachmentId, Uint8Array.from([7, 8, 9]))
  const url = `${BASE}${PREFIX}/asset?ref=${encodeURIComponent(JSON.stringify(ref))}`
  const response = await env.routes.get(`${PREFIX}/asset`).fetch(new Request(url))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'image/webp')
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [7, 8, 9])
  assert.deepEqual(env.attachments.reads.at(-1), ref)
  assert.equal(env.attachments.reads.length, 1)

  const missing = imageRef('does-not-exist')
  const notFound = await call(env, `${PREFIX}/asset`, { query: { ref: JSON.stringify(missing) } })
  assert.equal(notFound.status, 404)
  assert.equal(notFound.body.ok, false)
  assert.equal(notFound.body.code, 'ATTACHMENT_NOT_FOUND')
  const bad = async (refParam) => {
    const answer = await call(env, `${PREFIX}/asset`, { query: refParam === undefined ? {} : { ref: refParam } })
    assert.equal(answer.status, 400)
    assert.equal(answer.body.ok, false)
  }
  await bad(undefined)
  await bad('{not json')
  await bad('null')
  await bad('[]')
  await bad(JSON.stringify({ ...imageRef('x'), url: 'https://example.com/x.png' }))
  await bad(JSON.stringify({ ...imageRef('x'), mediaType: 'image/svg+xml' }))
  await bad(JSON.stringify({ ...imageRef('x'), bytes: -1 }))
  await bad(JSON.stringify({ ...imageRef('x'), width: 1.5 }))
  await bad(JSON.stringify({ ...imageRef('x'), attachmentId: '' }))
  assert.equal(env.attachments.reads.length, 2, 'invalid refs never reach readImage')
})
