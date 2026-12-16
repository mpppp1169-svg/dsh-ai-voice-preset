/**
 * Integration checks for the Host half without a live DSH process.
 *
 * The plugin is mounted on a stub Cordis context that records its routes and
 * event listeners; the test then drives one import task end to end through the
 * same code paths a real session uses:
 *
 *   POST /task -> agent.followup(pair.user) -> llm/stream(listener) -> commit
 *   events -> next followup -> ... -> done
 *
 * It covers: the armed-only interception rule, prefix mismatch fail-closed, the
 * zero-provider-call property of an import turn, queue advance on turn/end, and
 * cancellation. It does not cover what the real agent loop does with the
 * synthetic stream; that needs a live session.
 *
 * Run: node --test test/integration.test.mjs
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { apply } = await import('../index.js')

const BASE = 'http://127.0.0.1'
const PREFIX = '/api/local/dsh-ai-voice-preset'

/** Build a stub context with a fresh preset home and mount the plugin on it. */
async function mount() {
  process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'ai-voice-preset-home-'))
  /** @type {Map<string, any>} path -> route registration */
  const routes = new Map()
  /** @type {Map<string, Function[]>} event -> listeners */
  const listeners = new Map()
  /** @type {Map<string, any>} sessionId -> agent */
  const agents = new Map()
  /** Every model call the plugin makes on its own (generation channel). */
  const llmCalls = []
  /** Tools the plugin registered, by name. */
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
    agents: {
      get: (id) => agents.get(id),
    },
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
  apply(ctx)
  return { routes, listeners, agents, llmCalls, tools }
}

/** Fake idle agent that records what the plugin submits. */
function makeAgent(id) {
  const calls = []
  return {
    id,
    status: 'idle',
    calls,
    followup: (input) => {
      calls.push(input)
      return Promise.resolve('message-id')
    },
  }
}

/** Call one registered route. */
async function call(routes, path, { method = 'GET', body, query } = {}) {
  const route = routes.get(path)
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

/** A stream listener standing in for the real adapter. */
function nextStream() {
  return () =>
    (async function* () {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'real-model-line' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })()
}

/** Drain an async iterable into an array. */
async function collect(stream) {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

/** Let the plugin's deferred advance run (it leaves the append publish stack). */
function tick() {
  return new Promise((resolve) => setTimeout(resolve, 10))
}

/** Deliver one session event to the plugin's listener. */
function emit(listeners, sessionId, event) {
  for (const listener of listeners.get('session/event') ?? []) listener({ id: sessionId }, event)
}

/** Create one preset through the HTTP surface. */
async function seedPreset(routes, pairs, extra = {}) {
  const created = await call(routes, `${PREFIX}/presets`, {
    method: 'POST',
    body: { preset: { name: 'rainy night', pairs, ...extra } },
  })
  assert.equal(created.status, 200)
  assert.equal(created.body.ok, true)
  return created.body.preset.id
}

const PAIRS = [
  { user: 'user line one', assistant: 'assistant line one' },
  { user: 'user line two', assistant: 'assistant line two' },
]

test('two pairs: followup, synthetic stream, advance, done; zero own model calls', async () => {
  const { routes, listeners, agents, llmCalls } = await mount()
  const agent = makeAgent('s-1')
  agents.set('s-1', agent)
  const presetId = await seedPreset(routes, PAIRS)

  const started = await call(routes, `${PREFIX}/task`, { method: 'POST', body: { sessionId: 's-1', presetId } })
  assert.equal(started.status, 202)
  assert.equal(started.body.task.total, 2)
  assert.equal(agent.calls.length, 1, 'first pair submitted')
  assert.equal(agent.calls[0].content[0].text, PAIRS[0].user)
  assert.deepEqual(agent.calls[0].source, { kind: 'user' })

  const intercepted = await collect(
    listeners.get('llm/stream')[0](
      { sessionId: 's-1', messages: [{ role: 'user', content: [{ type: 'text', text: PAIRS[0].user }] }] },
      nextStream(),
    ),
  )
  assert.deepEqual(
    intercepted.map((chunk) => chunk.type),
    ['block-start', 'text-delta', 'block-end', 'finish'],
  )
  assert.equal(intercepted[1].text, PAIRS[0].assistant)
  assert.deepEqual(intercepted[3].reason, { kind: 'stop' })

  emit(listeners, 's-1', { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: PAIRS[0].user }] } })
  emit(listeners, 's-1', { type: 'assistant/message', data: { turn: 1, step: 1 } })
  emit(listeners, 's-1', { type: 'turn/end', data: { turn: 1, reason: { kind: 'complete' } } })
  await tick()

  assert.equal(agent.calls.length, 2, 'second pair submitted after the first turn closed')
  assert.equal(agent.calls[1].content[0].text, PAIRS[1].user)

  const second = await collect(
    listeners.get('llm/stream')[0](
      {
        sessionId: 's-1',
        messages: [
          { role: 'user', content: [{ type: 'text', text: PAIRS[0].user }] },
          { role: 'assistant', content: [{ type: 'text', text: PAIRS[0].assistant }] },
          { role: 'user', content: [{ type: 'text', text: PAIRS[1].user }] },
        ],
      },
      nextStream(),
    ),
  )
  assert.equal(second[1].text, PAIRS[1].assistant)

  emit(listeners, 's-1', { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: PAIRS[1].user }] } })
  emit(listeners, 's-1', { type: 'assistant/message', data: { turn: 2, step: 1 } })
  emit(listeners, 's-1', { type: 'turn/end', data: { turn: 2, reason: { kind: 'complete' } } })
  await tick()

  const status = await call(routes, `${PREFIX}/task`, { query: { sessionId: 's-1' } })
  assert.equal(status.body.task.state, 'done')
  assert.equal(status.body.task.done, 2)
  assert.equal(llmCalls.length, 0, 'import turns never call a provider through the plugin')
})

test('thinking: each pair emits reasoning before text, and history with reasoning still matches the next pair', async () => {
  const { routes, listeners, agents, llmCalls } = await mount()
  const agent = makeAgent('s-think')
  agents.set('s-think', agent)
  const pairs = [
    { user: '你回来了。', assistant: '嗯，外面雨很大。', thinking: '（他还在等我……先把伞收好，别让他看见我发抖。）' },
    { user: '伞呢。', assistant: '忘在店里了，明天去拿。', thinking: '（糟了，又被发现了。先装可怜，别让他生气。）' },
  ]
  const presetId = await seedPreset(routes, pairs)
  await call(routes, `${PREFIX}/task`, { method: 'POST', body: { sessionId: 's-think', presetId } })

  const first = await collect(
    listeners.get('llm/stream')[0](
      { sessionId: 's-think', messages: [{ role: 'user', content: [{ type: 'text', text: pairs[0].user }] }] },
      nextStream(),
    ),
  )
  assert.deepEqual(
    first.map((chunk) => chunk.type),
    ['block-start', 'reasoning-delta', 'block-end', 'block-start', 'text-delta', 'block-end', 'finish'],
  )
  assert.equal(first[0].blockType, 'reasoning')
  assert.equal(first[0].index, 0)
  assert.equal(first[1].text, pairs[0].thinking)
  assert.deepEqual(first[2].block, { type: 'reasoning', text: pairs[0].thinking })
  assert.equal(first[3].blockType, 'text')
  assert.equal(first[3].index, 1)
  assert.equal(first[4].text, pairs[0].assistant)
  assert.deepEqual(first[5].block, { type: 'text', text: pairs[0].assistant })
  assert.equal(first.some((chunk) => chunk.replayState !== undefined), false, 'no native replay metadata is fabricated')

  emit(listeners, 's-think', { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: pairs[0].user }] } })
  emit(listeners, 's-think', { type: 'assistant/message', data: { turn: 1, step: 1 } })
  emit(listeners, 's-think', { type: 'turn/end', data: { turn: 1, reason: { kind: 'complete' } } })
  await tick()

  const second = await collect(
    listeners.get('llm/stream')[0](
      {
        sessionId: 's-think',
        messages: [
          { role: 'user', content: [{ type: 'text', text: pairs[0].user }] },
          {
            role: 'assistant',
            content: [
              { type: 'reasoning', text: pairs[0].thinking },
              { type: 'text', text: pairs[0].assistant },
            ],
          },
          { role: 'user', content: [{ type: 'text', text: pairs[1].user }] },
        ],
      },
      nextStream(),
    ),
  )
  assert.equal(second[1].type, 'reasoning-delta')
  assert.equal(second[1].text, pairs[1].thinking, 'the task snapshot keeps thinking for later pairs')
  assert.equal(second[4].text, pairs[1].assistant)

  emit(listeners, 's-think', { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: pairs[1].user }] } })
  emit(listeners, 's-think', { type: 'assistant/message', data: { turn: 2, step: 1 } })
  emit(listeners, 's-think', { type: 'turn/end', data: { turn: 2, reason: { kind: 'complete' } } })
  await tick()
  const status = await call(routes, `${PREFIX}/task`, { query: { sessionId: 's-think' } })
  assert.equal(status.body.task.state, 'done')
  assert.equal(llmCalls.length, 0)
})

test('a request that does not match the expected prefix fails closed', async () => {
  const { routes, listeners, agents } = await mount()
  const agent = makeAgent('s-2')
  agents.set('s-2', agent)
  const presetId = await seedPreset(routes, PAIRS)
  await call(routes, `${PREFIX}/task`, { method: 'POST', body: { sessionId: 's-2', presetId } })

  assert.throws(
    () =>
      listeners.get('llm/stream')[0](
        {
          sessionId: 's-2',
          // Our user line is present, but an assistant message follows it: the
          // history does not line up with the preset, so fail closed.
          messages: [
            { role: 'user', content: [{ type: 'text', text: PAIRS[0].user }] },
            { role: 'assistant', content: [{ type: 'text', text: '不是预设里的那句话' }] },
          ],
        },
        nextStream(),
      ),
    /prefix|前缀/u,
  )
  const status = await call(routes, `${PREFIX}/task`, { query: { sessionId: 's-2' } })
  assert.equal(status.body.task.state, 'failed')
  assert.equal(agent.calls.length, 1, 'the queue does not submit anything else')
})

test('a non-import request always reaches the real model', async () => {
  const { routes, listeners, agents } = await mount()
  agents.set('s-3', makeAgent('s-3'))
  const presetId = await seedPreset(routes, PAIRS)
  await call(routes, `${PREFIX}/task`, { method: 'POST', body: { sessionId: 's-3', presetId } })

  const other = await collect(
    listeners.get('llm/stream')[0](
      { sessionId: 's-4', messages: [{ role: 'user', content: [{ type: 'text', text: 'anything' }] }] },
      nextStream(),
    ),
  )
  assert.equal(other[1].block.text, 'real-model-line')

  const handBuilt = await collect(
    listeners.get('llm/stream')[0]({ messages: [{ role: 'user', content: [{ type: 'text', text: 'gen' }] }] }, nextStream()),
  )
  assert.equal(handBuilt[1].block.text, 'real-model-line')
})

test('cancel stops the queue and keeps the completed count', async () => {
  const { routes, listeners, agents } = await mount()
  const agent = makeAgent('s-5')
  agents.set('s-5', agent)
  const presetId = await seedPreset(routes, PAIRS)
  await call(routes, `${PREFIX}/task`, { method: 'POST', body: { sessionId: 's-5', presetId } })
  await collect(
    listeners.get('llm/stream')[0](
      { sessionId: 's-5', messages: [{ role: 'user', content: [{ type: 'text', text: PAIRS[0].user }] }] },
      nextStream(),
    ),
  )
  emit(listeners, 's-5', { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: PAIRS[0].user }] } })
  emit(listeners, 's-5', { type: 'assistant/message', data: { turn: 1, step: 1 } })
  emit(listeners, 's-5', { type: 'turn/end', data: { turn: 1, reason: { kind: 'complete' } } })
  await tick()
  assert.equal(agent.calls.length, 2)

  const cancelled = await call(routes, `${PREFIX}/task`, { method: 'DELETE', query: { sessionId: 's-5' } })
  assert.equal(cancelled.body.task.state, 'cancelled')
  assert.equal(cancelled.body.task.done, 1)

  const after = await collect(
    listeners.get('llm/stream')[0](
      {
        sessionId: 's-5',
        messages: [
          { role: 'user', content: [{ type: 'text', text: PAIRS[0].user }] },
          { role: 'assistant', content: [{ type: 'text', text: PAIRS[0].assistant }] },
          { role: 'user', content: [{ type: 'text', text: PAIRS[1].user }] },
        ],
      },
      nextStream(),
    ),
  )
  assert.equal(after[1].block.text, 'real-model-line')
})

test('refuses to start when the session is busy or the agent is absent', async () => {
  const { routes, agents } = await mount()
  const presetId = await seedPreset(routes, PAIRS)

  const noAgent = await call(routes, `${PREFIX}/task`, { method: 'POST', body: { sessionId: 's-6', presetId } })
  assert.equal(noAgent.status, 409)
  assert.equal(noAgent.body.reason, 'no-agent')

  agents.set('s-7', { ...makeAgent('s-7'), status: 'running' })
  const busy = await call(routes, `${PREFIX}/task`, { method: 'POST', body: { sessionId: 's-7', presetId } })
  assert.equal(busy.status, 409)
  assert.equal(busy.body.reason, 'busy-agent')
})

test('open mode sends the hand-off line as a real user message after the pairs', async () => {
  const { routes, listeners, agents } = await mount()
  const agent = makeAgent('s-8')
  agents.set('s-8', agent)
  const presetId = await seedPreset(routes, PAIRS, { handoffUser: 'let me in' })
  const created = await call(routes, `${PREFIX}/presets`)
  assert.equal(created.body.presets[0].mode, 'open')

  await call(routes, `${PREFIX}/task`, { method: 'POST', body: { sessionId: 's-8', presetId } })
  assert.equal(agent.calls.length, 1)
  let tail = []
  for (const pair of PAIRS) {
    tail = [...tail, { role: 'user', content: [{ type: 'text', text: pair.user }] }]
    await collect(listeners.get('llm/stream')[0]({ sessionId: 's-8', messages: tail }, nextStream()))
    emit(listeners, 's-8', { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: pair.user }] } })
    emit(listeners, 's-8', { type: 'assistant/message', data: { turn: 1, step: 1 } })
    emit(listeners, 's-8', { type: 'turn/end', data: { turn: 1, reason: { kind: 'complete' } } })
    await tick()
    tail = [...tail, { role: 'assistant', content: [{ type: 'text', text: pair.assistant }] }]
  }
  assert.equal(agent.calls.length, 3, 'two pairs plus the hand-off')
  assert.equal(agent.calls[2].content[0].text, 'let me in')
  // The hand-off turn really calls the model, so the task waits for it.
  const pending = await call(routes, `${PREFIX}/task`, { query: { sessionId: 's-8' } })
  assert.equal(pending.body.task.state, 'running')
  assert.equal(pending.body.task.phase, 'handoff')

  emit(listeners, 's-8', { type: 'assistant/message', data: { turn: 3, step: 1 } })
  emit(listeners, 's-8', { type: 'turn/end', data: { turn: 3, reason: { kind: 'complete' } } })
  await tick()
  const status = await call(routes, `${PREFIX}/task`, { query: { sessionId: 's-8' } })
  assert.equal(status.body.task.state, 'done')
})

test('open mode reports a failed hand-off turn against the task', async () => {
  const { routes, listeners, agents } = await mount()
  const agent = makeAgent('s-10')
  agents.set('s-10', agent)
  const presetId = await seedPreset(routes, PAIRS, { handoffUser: 'let me in' })
  await call(routes, `${PREFIX}/task`, { method: 'POST', body: { sessionId: 's-10', presetId } })
  let tail = []
  for (const pair of PAIRS) {
    tail = [...tail, { role: 'user', content: [{ type: 'text', text: pair.user }] }]
    await collect(listeners.get('llm/stream')[0]({ sessionId: 's-10', messages: tail }, nextStream()))
    emit(listeners, 's-10', { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: pair.user }] } })
    emit(listeners, 's-10', { type: 'assistant/message', data: { turn: 1, step: 1 } })
    emit(listeners, 's-10', { type: 'turn/end', data: { turn: 1, reason: { kind: 'complete' } } })
    await tick()
    tail = [...tail, { role: 'assistant', content: [{ type: 'text', text: pair.assistant }] }]
  }
  emit(listeners, 's-10', {
    type: 'turn/end',
    data: { turn: 3, reason: { kind: 'error', error: { message: 'transport failed', code: 'TRANSPORT' } } },
  })
  await tick()
  const status = await call(routes, `${PREFIX}/task`, { query: { sessionId: 's-10' } })
  assert.equal(status.body.task.state, 'failed')
  assert.match(status.body.task.error, /交棒/u)
  assert.match(status.body.task.error, /transport failed/u)
})

test('import and export round-trip through the HTTP surface', async () => {
  const { routes } = await mount()
  const preview = await call(routes, `${PREFIX}/import`, {
    method: 'POST',
    body: { format: 'text', content: 'user: home?\nassistant: downstairs.', name: 'home' },
  })
  assert.equal(preview.status, 200)
  assert.equal(preview.body.preview.pairs.length, 1)
  assert.equal(preview.body.preview.name, 'home')

  const saved = await call(routes, `${PREFIX}/presets`, { method: 'POST', body: { preset: preview.body.preview } })
  assert.equal(saved.body.ok, true)
  const exported = await call(routes, `${PREFIX}/export`)
  assert.equal(exported.body.presets.length, 1)
  assert.equal(exported.body.presets[0].pairs[0].assistant, 'downstairs.')
  assert.equal(exported.body.presets[0].pairs[0].thinking, '')
})

test('JSON import, save and export keep thinking', async () => {
  const { routes } = await mount()
  const thinking = '（他回来了……先把锅铲放下。）'
  const preview = await call(routes, `${PREFIX}/import`, {
    method: 'POST',
    body: {
      format: 'json',
      content: JSON.stringify([{ user: '好香。', assistant: '就去洗个手，马上开饭。', thinking }]),
    },
  })
  assert.equal(preview.status, 200)
  assert.equal(preview.body.preview.pairs[0].thinking, thinking)
  assert.equal(preview.body.preview.thinkingCount, 1)

  const saved = await call(routes, `${PREFIX}/presets`, { method: 'POST', body: { preset: preview.body.preview } })
  assert.equal(saved.body.ok, true)
  const exported = await call(routes, `${PREFIX}/export`)
  assert.equal(exported.body.presets.length, 1)
  assert.equal(exported.body.presets[0].pairs[0].thinking, thinking)
  assert.equal(exported.body.presets[0].pairs[0].assistant, '就去洗个手，马上开饭。')
})

test('a leftover turn/end before our turn starts does not fail the task', async () => {
  const { routes, listeners, agents } = await mount()
  const agent = makeAgent('s-9')
  agents.set('s-9', agent)
  const presetId = await seedPreset(routes, PAIRS)
  await call(routes, `${PREFIX}/task`, { method: 'POST', body: { sessionId: 's-9', presetId } })

  // A previous turn of that session closes with none of our messages in it.
  emit(listeners, 's-9', { type: 'turn/end', data: { turn: 0, reason: { kind: 'complete' } } })
  await tick()
  const stillRunning = await call(routes, `${PREFIX}/task`, { query: { sessionId: 's-9' } })
  assert.equal(stillRunning.body.task.state, 'running')

  // Our own turn then runs and completes normally.
  await collect(
    listeners.get('llm/stream')[0](
      { sessionId: 's-9', messages: [{ role: 'user', content: [{ type: 'text', text: PAIRS[0].user }] }] },
      nextStream(),
    ),
  )
  emit(listeners, 's-9', { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: PAIRS[0].user }] } })
  emit(listeners, 's-9', { type: 'assistant/message', data: { turn: 1, step: 1 } })
  emit(listeners, 's-9', { type: 'turn/end', data: { turn: 1, reason: { kind: 'complete' } } })
  await tick()
  assert.equal(agent.calls.length, 2)
})

test('status exposes the build stamp and limits', async () => {
  const { routes } = await mount()
  const status = await call(routes, `${PREFIX}/status`)
  assert.equal(status.body.ok, true)
  assert.equal(typeof status.body.build, 'string')
  assert.equal(status.body.stepTimeoutMs, 60_000)
})

test('the agent tool shares the same guards as the route', async () => {
  const { routes, agents, tools } = await mount()
  const presetId = await seedPreset(routes, PAIRS)
  const tool = tools.get('ai_voice_preset')
  assert.ok(tool !== undefined, 'tool registered')

  const listed = await tool.execute({ action: 'list' })
  assert.equal(listed.presets.length, 1)

  // No live agent for this session: refused with the same reason the route uses.
  const refused = await tool.execute({ action: 'insert', sessionId: 'tool-session', presetId })
  assert.equal(refused.ok, false)
  assert.equal(refused.reason, 'no-agent')

  agents.set('tool-session', makeAgent('tool-session'))
  const started = await tool.execute({ action: 'insert', sessionId: 'tool-session', presetId })
  assert.equal(started.httpStatus, 202)
  assert.equal(started.task.total, 2)

  const status = await tool.execute({ action: 'status', sessionId: 'tool-session' })
  assert.equal(status.task.state, 'running')

  const cancelled = await tool.execute({ action: 'cancel', sessionId: 'tool-session' })
  assert.equal(cancelled.task.state, 'cancelled')
})
