import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { apply } = await import('../index.js')
const { exportablePreset, buildExportBundle, presetsFromJson, presetFromJson, validatePreset } = await import('../parse.js')

const PREFIX = '/api/local/dsh-ai-voice-preset'

/** Concatenated text of one canonical pair's blocks of a given type, in order. */
function blockTextOf(pair, type) {
  return (pair.steps ?? [])
    .flatMap((step) => step.blocks ?? [])
    .filter((block) => block.type === type)
    .map((block) => block.text)
    .join('')
}

async function mount() {
  process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'ai-voice-export-home-'))
  const routes = new Map()
  const tools = new Map()
  const agents = new Map()
  const calls = []
  const ctx = {
    llm: { listProviders: () => [], listModels: async () => [] },
    agents: { get: (id) => agents.get(id), list: () => [] },
    connection: { fetch: { register: (route) => { routes.set(route.path, route); return () => routes.delete(route.path) } } },
    tools: { register: (definition) => { tools.set(definition.name, definition); return () => tools.delete(definition.name) } },
    effect: (fn) => { fn() },
    on: () => () => {},
  }
  apply(ctx)
  const call = async (path, { method = 'GET', body } = {}) => {
    const route = routes.get(`${PREFIX}${path.split('?')[0]}`)
    assert.ok(route, `route ${path} registered`)
    const request = new Request(`http://127.0.0.1${PREFIX}${path}`, {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const response = await route.fetch(request)
    return { status: response.status, body: await response.json() }
  }
  return { call, routes, tools, agents, calls }
}

/** Mimic the browser: serialize the downloaded data, then hand the text to Import. */
async function importFile(call, value) {
  const downloadedText = `${JSON.stringify(value, null, 2)}\n`
  return call('/import', { method: 'POST', body: { format: 'json', content: downloadedText, name: '' } })
}

// Deliberately legacy v1 inputs: import paths must keep accepting them and turn them into canonical v2.
const closed = {
  name: '雨夜 / 示例：闭场',
  description: '两条含思考与空白的消息，用于往返。',
  origin: 'manual',
  pairs: [
    { user: '  你今天怎么这么晚才回来。  ', assistant: '路上耽搁了一下，雨比想的要大。', thinking: ' 先把伞收好。 ' },
    { user: '是不是又把伞落在店里了？', assistant: '嗯……鞋都湿了，先让我在门口站一会儿。' },
  ],
  handoffUser: null,
}

const open = {
  name: '开放场 · "续写"',
  description: '',
  origin: 'generated',
  userVoice: 'sample',
  generation: { schemaVersion: 1, provider: 'stub', model: 'stub-model', rawAnswer: '{"pairs":[]}', nested: { ok: true } },
  pairs: [{ user: '今晚吃什么？', assistant: '先看看冰箱里还剩什么。', thinking: '' }],
  handoffUser: '那就一起做番茄牛腩吧。',
}

test('pure: single export is the portable preset shape and round-trips content', () => {
  const stored = validatePreset(structuredClone(open), { now: 111 })
  const file = exportablePreset(stored)
  assert.equal(file.ok, undefined)
  assert.equal(file.preset, undefined)
  assert.equal(file.schemaVersion, 2)
  assert.equal(file.name, open.name)
  assert.equal(file.origin, 'generated')
  assert.deepEqual(file.pairs, stored.pairs)
  assert.deepEqual(file.pairs[0], {
    user: '今晚吃什么？',
    userImages: [],
    steps: [{ blocks: [{ type: 'text', text: '先看看冰箱里还剩什么。' }] }],
  })
  assert.equal(blockTextOf(file.pairs[0], 'text'), '先看看冰箱里还剩什么。')
  assert.equal(blockTextOf(file.pairs[0], 'reasoning'), '')
  assert.equal(file.handoffUser, open.handoffUser)
  assert.deepEqual(file.generation, open.generation)
  assert.equal(file.updatedAt, undefined)

  const { presets, warnings } = presetsFromJson(JSON.parse(JSON.stringify(file)))
  assert.deepEqual(warnings, [])
  assert.equal(presets.length, 1)
  assert.equal(presets[0].schemaVersion, 2)
  for (const key of ['id', 'name', 'description', 'origin', 'userVoice', 'pairs', 'handoffUser', 'generation', 'createdAt']) {
    assert.deepEqual(presets[0][key], file[key], `single round-trip keeps ${key}`)
  }
  assert.equal(blockTextOf(presets[0].pairs[0], 'text'), '先看看冰箱里还剩什么。')
  // presetFromJson stays a working single-preset entry point for export files.
  assert.equal(presetFromJson(JSON.parse(JSON.stringify(file))).preset.id, stored.id)
})

test('pure: whole-library bundle round-trips every preset', () => {
  const first = validatePreset(structuredClone(closed), { now: 10 })
  const second = validatePreset(structuredClone(open), { now: 20 })
  const bundle = buildExportBundle([first, second])
  assert.equal(bundle.format, 'dsh-ai-voice-preset-export')
  assert.equal(bundle.schemaVersion, 2)
  assert.ok(!Number.isNaN(Date.parse(bundle.exportedAt)))
  assert.deepEqual(bundle.presets.map((item) => item.id), [first.id, second.id])
  assert.deepEqual(bundle.presets.map((item) => item.schemaVersion), [2, 2])

  const parsed = presetsFromJson(JSON.parse(JSON.stringify(bundle)))
  assert.deepEqual(parsed.warnings, [])
  assert.deepEqual(parsed.presets.map((item) => item.schemaVersion), [2, 2])
  assert.deepEqual(parsed.presets.map((item) => item.name), [first.name, second.name])
  assert.deepEqual(parsed.presets[0].pairs, first.pairs)
  assert.equal(parsed.presets[1].handoffUser, open.handoffUser)
  assert.deepEqual(parsed.presets[1].generation, open.generation)
  // Trailing/leading whitespace is normalized by validation, never exported raw.
  assert.equal(parsed.presets[0].pairs[0].user, '你今天怎么这么晚才回来。')
  assert.deepEqual(parsed.presets[0].pairs[0].steps, [
    { blocks: [{ type: 'reasoning', text: '先把伞收好。' }, { type: 'text', text: '路上耽搁了一下，雨比想的要大。' }] },
  ])
  assert.equal(blockTextOf(parsed.presets[0].pairs[0], 'reasoning'), '先把伞收好。')
  assert.equal(blockTextOf(parsed.presets[0].pairs[0], 'text'), '路上耽搁了一下，雨比想的要大。')
  assert.equal(parsed.presets[0].pairs[1].user, '是不是又把伞落在店里了？')
  assert.deepEqual(parsed.presets[0].pairs[1].steps, [
    { blocks: [{ type: 'text', text: '嗯……鞋都湿了，先让我在门口站一会儿。' }] },
  ])
  assert.equal(blockTextOf(parsed.presets[0].pairs[1], 'reasoning'), '')
  assert.equal(blockTextOf(parsed.presets[0].pairs[1], 'text'), '嗯……鞋都湿了，先让我在门口站一会儿。')
})

test('pure: legacy import channels and already-downloaded raw backups still work', () => {
  const pairArray = presetFromJson([{ user: 'u', assistant: 'a' }])
  assert.equal(pairArray.preset.name, '导入的预设')
  assert.ok(pairArray.warnings.length > 0)

  const stored = validatePreset(structuredClone(open), { now: 1 })
  const legacyAll = { ok: true, schemaVersion: 1, presets: [stored], exportedAt: 123 }
  assert.equal(presetsFromJson(legacyAll).presets[0].id, stored.id)
  const legacyOne = { ok: true, preset: stored }
  assert.equal(presetsFromJson(legacyOne).presets[0].id, stored.id)

  assert.throws(() => presetsFromJson({ format: 'dsh-ai-voice-preset-export', schemaVersion: 1, presets: [] }), {
    reason: 'no-presets',
  })
  assert.throws(() => presetsFromJson({ format: 'dsh-ai-voice-preset-export', schemaVersion: 1, presets: [stored, { name: 'bad', pairs: [] }] }), {
    reason: 'no-pairs',
    message: /第 2 个预设/,
  })
})

test('http: one preset exports as a clean file, imports into a fresh library, and runs there', async () => {
  const source = await mount()
  const savedClosed = await source.call('/presets', { method: 'POST', body: { preset: closed } })
  assert.equal(savedClosed.status, 200)
  const savedOpen = await source.call('/presets', { method: 'POST', body: { preset: open } })
  assert.equal(savedOpen.status, 200)

  const list = await source.call('/presets')
  const openRow = list.body.presets.find((row) => row.name === open.name)
  assert.equal(openRow.origin, 'generated')
  assert.equal(openRow.mode, 'open')
  // The edit button reads the full record from /presets?id=, not from the export file.
  const editable = await source.call(`/presets?id=${encodeURIComponent(openRow.id)}`)
  assert.equal(editable.status, 200)
  assert.equal(editable.body.preset.name, open.name)
  assert.equal(editable.body.preset.pairs.length, 1)

  const exported = await source.call(`/export?id=${encodeURIComponent(openRow.id)}`)
  assert.equal(exported.status, 200)
  assert.equal(exported.body.ok, undefined, 'no API envelope in the file')
  assert.equal(exported.body.presets, undefined, 'single export is not a bundle')
  assert.equal(exported.body.schemaVersion, 2)
  assert.equal(exported.body.id, openRow.id)
  assert.equal(exported.body.name, open.name)
  assert.equal(exported.body.handoffUser, open.handoffUser)
  assert.deepEqual(exported.body.pairs[0], {
    user: '今晚吃什么？',
    userImages: [],
    steps: [{ blocks: [{ type: 'text', text: '先看看冰箱里还剩什么。' }] }],
  })
  assert.equal(blockTextOf(exported.body.pairs[0], 'text'), open.pairs[0].assistant)
  assert.equal(blockTextOf(exported.body.pairs[0], 'reasoning'), open.pairs[0].thinking)
  assert.equal(exported.body.pairs[0].assistant, undefined, 'legacy assistant key is gone from exported canonical pairs')
  assert.equal(exported.body.pairs[0].thinking, undefined, 'legacy thinking key is gone from exported canonical pairs')
  assert.deepEqual(exported.body.generation, open.generation)

  const preview = await importFile(source.call, exported.body)
  assert.equal(preview.status, 200)
  assert.equal(preview.body.ok, true)
  assert.equal(preview.body.count, 1)
  assert.deepEqual(preview.body.warnings, [])
  assert.equal(preview.body.preset.schemaVersion, 2)
  assert.deepEqual(preview.body.preset.pairs, exported.body.pairs)
  assert.deepEqual(preview.body.preview.pairs, exported.body.pairs)
  assert.equal(preview.body.preset.id, openRow.id)
  assert.equal(preview.body.preset.origin, 'generated')
  assert.equal(preview.body.preview.mode, 'open')

  // Fresh profile: only the exported file crosses over.
  const target = await mount()
  const before = await target.call('/presets')
  assert.equal(before.body.presets.length, 0)
  const committed = await target.call('/presets', { method: 'POST', body: { preset: preview.body.preset } })
  assert.equal(committed.status, 200)
  assert.equal(committed.body.preset.name, open.name)
  assert.equal(committed.body.preset.origin, 'generated')
  assert.equal(committed.body.preset.mode, 'open')

  const targetList = await target.call('/presets')
  assert.equal(targetList.body.presets.length, 1)
  const importedId = targetList.body.presets[0].id
  const agent = { id: 's1', status: 'idle', followups: [], followup: (input) => { agent.followups.push(input); return Promise.resolve('m') } }
  target.agents.set('s1', agent)
  const started = await target.call('/task', { method: 'POST', body: { sessionId: 's1', presetId: importedId } })
  assert.equal(started.status, 202)
  assert.equal(started.body.ok, true)
  assert.equal(started.body.task.mode, 'open')
  assert.equal(agent.followups[0].content[0].text, open.pairs[0].user)
})

test('http: export-all downloads one bundle that a fresh profile can import in one action', async () => {
  const source = await mount()
  await source.call('/presets', { method: 'POST', body: { preset: closed } })
  await source.call('/presets', { method: 'POST', body: { preset: open } })
  const original = await source.call('/presets')

  const exported = await source.call('/export')
  assert.equal(exported.status, 200)
  assert.equal(exported.body.format, 'dsh-ai-voice-preset-export')
  assert.equal(exported.body.schemaVersion, 2)
  assert.equal(exported.body.ok, undefined)
  assert.equal(exported.body.presets.length, 2)
  assert.deepEqual(exported.body.presets.map((item) => item.schemaVersion), [2, 2])
  assert.deepEqual(exported.body.presets.map((item) => item.name), original.body.presets.map((row) => row.name))

  const target = await mount()
  const preview = await importFile(target.call, exported.body)
  assert.equal(preview.status, 200)
  assert.equal(preview.body.count, 2)
  assert.deepEqual(preview.body.warnings, [])
  const committed = await target.call('/presets', { method: 'POST', body: { presets: preview.body.presets } })
  assert.equal(committed.status, 200)
  assert.equal(committed.body.imported, 2)

  const summary = await target.call('/presets')
  assert.equal(summary.body.presets.length, 2)
  for (const originalRow of original.body.presets) {
    const restored = summary.body.presets.find((row) => row.id === originalRow.id)
    assert.ok(restored, `restored ${originalRow.name}`)
    for (const key of ['name', 'description', 'origin', 'mode', 'pairCount', 'charCount', 'thinkingCount', 'firstUserLine', 'firstAssistantLine']) {
      assert.equal(restored[key], originalRow[key], `${originalRow.name} keeps ${key}`)
    }
  }
  const restoredOpen = summary.body.presets.find((row) => row.name === open.name)
  assert.equal(restoredOpen.origin, 'generated')
  assert.equal(restoredOpen.mode, 'open')
  const full = await target.call(`/presets?id=${encodeURIComponent(restoredOpen.id)}`)
  assert.equal(full.body.preset.schemaVersion, 2)
  assert.equal(full.body.preset.handoffUser, open.handoffUser)
  assert.deepEqual(full.body.preset.pairs, validatePreset(open).pairs)
  assert.equal(blockTextOf(full.body.preset.pairs[0], 'text'), '先看看冰箱里还剩什么。')
  assert.equal(blockTextOf(full.body.preset.pairs[0], 'reasoning'), '')
  assert.deepEqual(full.body.preset.generation, open.generation)

  // The legacy v1 reasoning text also survives as a canonical reasoning block, without a legacy thinking key.
  const restoredClosed = summary.body.presets.find((row) => row.name === closed.name)
  assert.ok(restoredClosed, `restored ${closed.name}`)
  const fullClosed = await target.call(`/presets?id=${encodeURIComponent(restoredClosed.id)}`)
  assert.equal(fullClosed.status, 200)
  assert.equal(fullClosed.body.preset.schemaVersion, 2)
  assert.deepEqual(fullClosed.body.preset.pairs, validatePreset(closed).pairs)
  assert.equal(blockTextOf(fullClosed.body.preset.pairs[0], 'reasoning'), '先把伞收好。')
  assert.equal(blockTextOf(fullClosed.body.preset.pairs[0], 'text'), '路上耽搁了一下，雨比想的要大。')
  assert.equal(blockTextOf(fullClosed.body.preset.pairs[1], 'reasoning'), '')
  assert.equal(blockTextOf(fullClosed.body.preset.pairs[1], 'text'), '嗯……鞋都湿了，先让我在门口站一会儿。')
  assert.equal(fullClosed.body.preset.pairs[0].thinking, undefined, 'legacy thinking key is gone after migration')

  // Re-importing the same bundle updates in place, no duplicates.
  const again = await importFile(target.call, exported.body)
  const recommit = await target.call('/presets', { method: 'POST', body: { presets: again.body.presets } })
  assert.equal(recommit.status, 200)
  assert.equal((await target.call('/presets')).body.presets.length, 2)
})

test('http: a bad item rejects the whole bulk import without touching stored presets', async () => {
  const { call } = await mount()
  await call('/presets', { method: 'POST', body: { preset: closed } })
  const before = await call('/presets')

  const badBundle = { format: 'dsh-ai-voice-preset-export', schemaVersion: 1, presets: [{ ...open, name: 'New but invalid pair', pairs: [{ user: 'x', assistant: 'y' }] }, { name: 'broken', pairs: [] }] }
  const preview = await importFile(call, badBundle)
  assert.equal(preview.status, 400)
  assert.equal(preview.body.ok, false)
  assert.equal(preview.body.reason, 'no-pairs')
  assert.match(preview.body.error, /第 2 个预设/)

  const commit = await call('/presets', { method: 'POST', body: { presets: [validatePreset(open), { name: 'broken', pairs: [] }] } })
  assert.equal(commit.status, 400)
  const after = await call('/presets')
  assert.deepEqual(after.body.presets, before.body.presets)

  const empty = await call('/presets', { method: 'POST', body: { presets: [] } })
  assert.equal(empty.status, 400)
  assert.equal(empty.body.reason, 'no-presets')

  const missing = await call('/export?id=does-not-exist')
  assert.equal(missing.status, 404)
  assert.equal(missing.body.reason, 'no-preset')
})
