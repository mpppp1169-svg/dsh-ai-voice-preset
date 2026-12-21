/**
 * V2 contract checks for the canonical preset model (parse.js) and the v2
 * store with automatic v1 migration (store.js). No provider or DSH process is
 * involved; store tests only touch freshly created directories under os.tmpdir.
 *
 * Run: node --test test/v2-parse-store.test.mjs
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  PRESET_SCHEMA_VERSION,
  EXPORT_FORMAT,
  PresetError,
  DEFAULT_MAX_CHARS,
  MAX_STEPS_PER_PAIR,
  MAX_BLOCKS_PER_STEP,
  MAX_TOTAL_BLOCKS,
  MAX_IMAGES_PER_PRESET,
  MAX_TOOL_ARGUMENT_CHARS,
  MAX_META_DEPTH,
  MAX_META_NODES,
  MAX_META_BYTES,
  charCount,
  validatePreset,
  summarize,
  exportablePreset,
  buildExportBundle,
  presetsFromJson,
  presetFromJson,
  presetFromText,
  countPresetChars,
  migrateV1Preset,
} from '../parse.js'
import { createStore, SCHEMA_VERSION, StorageError } from '../store.js'

function isPresetError(reason) {
  return (error) => {
    assert.ok(error instanceof PresetError, `expected PresetError, got ${error}`)
    if (reason !== undefined) assert.equal(error.reason, reason)
    return true
  }
}

function ref(n = 1, patch = {}) {
  return {
    attachmentId: `att-${n}`,
    mediaType: 'image/png',
    bytes: typeof n === 'number' ? 1000 + n : 1000,
    width: 64,
    height: 32,
    ...patch,
  }
}

function results(...content) {
  return { content, isError: false }
}

function v2(pairs, extra = {}) {
  return { schemaVersion: 2, name: 'v2 test', pairs, ...extra }
}

function wrapBlocks(blocks) {
  return v2([{ user: 'u', steps: [{ blocks }] }])
}

function toolBlock(patch = {}, resultPatch = {}) {
  return {
    type: 'tool-call',
    id: 'call_1',
    name: 'lookup',
    arguments: '{"q":1}',
    result: { content: [{ type: 'text', text: 'result' }], isError: false, ...resultPatch },
    ...patch,
  }
}

async function tempDir() {
  return mkdtemp(join(tmpdir(), 'ai-voice-v2-store-'))
}

function legacyRaw(patch = {}) {
  return {
    schemaVersion: 1,
    id: 'old-1',
    name: '旧预设',
    origin: 'generated',
    userVoice: 'sample',
    pairs: [{ user: '  你好  ', assistant: ' 在的 ', thinking: ' 想想 ' }],
    createdAt: 111,
    updatedAt: 222,
    ...patch,
  }
}

// ---------------------------------------------------------------- parse: migration + canonical shape

test('legacy v1 migrates purely to one-step canonical pairs, trimmed, preserving timestamps on request', () => {
  const raw = {
    schemaVersion: 1,
    id: ' keep-id ',
    name: '  old name  ',
    description: '  desc  ',
    origin: 'generated',
    userVoice: 'sample',
    createdAt: 111,
    updatedAt: 222,
    generation: { schemaVersion: 1, nested: { ok: true } },
    handoffUser: '  go  ',
    pairs: [
      { user: '  u1 \n ', assistant: ' a1 ', thinking: '  think me  ' },
      { user: 'u2', assistant: 'a2' },
      { user: 'u3', assistant: 'a3', thinking: '   ' },
      { user: 'u4', assistant: 'a4', thinking: null },
    ],
  }
  const before = JSON.stringify(raw)
  const preset = validatePreset(raw, { now: 999 })
  assert.equal(preset.schemaVersion, 2)
  assert.equal(preset.id, 'keep-id')
  assert.equal(preset.name, 'old name')
  assert.equal(preset.description, 'desc')
  assert.equal(preset.origin, 'generated')
  assert.equal(preset.userVoice, 'sample')
  assert.equal(preset.handoffUser, 'go')
  assert.equal(preset.createdAt, 111)
  assert.equal(preset.updatedAt, 999, 'default validation stamps updatedAt')
  assert.deepEqual(preset.generation, raw.generation)
  assert.deepEqual(preset.pairs, [
    {
      user: 'u1',
      userImages: [],
      steps: [{ blocks: [{ type: 'reasoning', text: 'think me' }, { type: 'text', text: 'a1' }] }],
    },
    { user: 'u2', userImages: [], steps: [{ blocks: [{ type: 'text', text: 'a2' }] }] },
    { user: 'u3', userImages: [], steps: [{ blocks: [{ type: 'text', text: 'a3' }] }] },
    { user: 'u4', userImages: [], steps: [{ blocks: [{ type: 'text', text: 'a4' }] }] },
  ])
  assert.equal(JSON.stringify(raw), before, 'input is not mutated')

  const migrated = migrateV1Preset({ ...raw, schemaVersion: undefined }, { now: 999, preserveUpdatedAt: true })
  assert.equal(migrated.updatedAt, 222, 'preserved updatedAt survives migration')
  assert.equal(migrated.createdAt, 111)
  assert.deepEqual(migrated.pairs, preset.pairs)
  assert.equal(raw.pairs[0].user, '  u1 \n ', 'migration does not mutate the source')
  assert.throws(() => migrateV1Preset(validatePreset({ name: 'canon', pairs: [{ user: 'u', steps: [{ blocks: [{ type: 'text', text: 'a' }] }] }] })), isPresetError('invalid-schema'))
})

test('canonical v2 keeps raw text, trims tool id/name, normalizes attachments/meta and drops extra fields', () => {
  const rawResultContent = [
    { type: 'text', text: '  raw output\n', ignored: true },
    { type: 'image', attachment: { ...ref(2), extra: 'drop' }, ignored: true },
  ]
  const raw = {
    schemaVersion: 2,
    id: 'v2-id',
    name: '  V2 name  ',
    description: '  v2 desc  ',
    origin: 'manual',
    userVoice: 'generic',
    createdAt: 10,
    updatedAt: 20,
    pairs: [
      {
        user: '  raw user\n second line  ',
        userImages: [{ ...ref(1), name: 'pic.png', originalDimensions: { width: 640, height: 480, extra: 'drop' }, extra: 'drop' }],
        extraPairField: 'drop',
        steps: [
          {
            extraStepField: 'drop',
            blocks: [
              { type: 'reasoning', text: '  first thought\n', extra: 'drop' },
              {
                type: 'tool-call',
                id: '  call_1  ',
                name: ' lookup ',
                arguments: '  {"q": "kept raw, even if not json"?',
                extra: 'drop',
                result: {
                  content: rawResultContent,
                  isError: true,
                  meta: { ok: true, list: [1, 'x', null, { deep: false }] },
                  extra: 'drop',
                },
              },
              { type: 'text', text: '  ```js\nconst a = 1\n```\n![alt](https://example.test/a.png)  ', extra: 'drop' },
              { type: 'image', attachment: { ...ref(3), extra: 'drop' }, extra: 'drop' },
            ],
          },
          {
            blocks: [
              toolBlock(
                { id: '  call_2 ', name: ' second ' },
                { content: [{ type: 'text', text: '' }], meta: null },
              ),
            ],
          },
        ],
      },
    ],
    handoffUser: '  next line  ',
    unknownTopLevel: 'drop',
  }
  const preset = validatePreset(raw, { now: 30 })
  assert.equal(preset.schemaVersion, 2)
  assert.equal(preset.name, 'V2 name')
  assert.equal(preset.description, 'v2 desc')
  assert.equal(preset.handoffUser, 'next line')
  assert.equal(preset.createdAt, 10)
  assert.equal(preset.updatedAt, 30)
  assert.equal(preset.generation, null)
  assert.equal(preset.unknownTopLevel, undefined)
  assert.equal(preset.pairs[0].extraPairField, undefined)
  assert.equal(preset.pairs[0].steps[0].extraStepField, undefined)
  const pair = preset.pairs[0]
  assert.equal(pair.user, '  raw user\n second line  ', 'v2 user text is never trimmed')
  assert.deepEqual(pair.userImages, [
    {
      attachmentId: 'att-1',
      mediaType: 'image/png',
      bytes: 1001,
      width: 64,
      height: 32,
      name: 'pic.png',
      originalDimensions: { width: 640, height: 480 },
    },
  ])
  assert.deepEqual(pair.steps[0].blocks, [
    { type: 'reasoning', text: '  first thought\n' },
    {
      type: 'tool-call',
      id: 'call_1',
      name: 'lookup',
      arguments: '  {"q": "kept raw, even if not json"?',
      result: {
        content: [
          { type: 'text', text: '  raw output\n' },
          { type: 'image', attachment: { attachmentId: 'att-2', mediaType: 'image/png', bytes: 1002, width: 64, height: 32 } },
        ],
        isError: true,
        meta: { ok: true, list: [1, 'x', null, { deep: false }] },
      },
    },
    { type: 'text', text: '  ```js\nconst a = 1\n```\n![alt](https://example.test/a.png)  ' },
    { type: 'image', attachment: { attachmentId: 'att-3', mediaType: 'image/png', bytes: 1003, width: 64, height: 32 } },
  ])
  assert.deepEqual(pair.steps[1].blocks, [
    {
      type: 'tool-call',
      id: 'call_2',
      name: 'second',
      arguments: '{"q":1}',
      result: { content: [{ type: 'text', text: '' }], isError: false, meta: null },
    },
  ])
  assert.equal(JSON.stringify(preset).includes('drop'), false, 'extra fields are not serialized')
  assert.equal(JSON.stringify(preset).includes('extra'), false)
})

test('shape inference and schemaVersion 1/2 never mix or accept other versions', () => {
  const legacyPair = { user: 'u', assistant: 'a' }
  const v2Pair = { user: 'u', steps: [{ blocks: [{ type: 'text', text: 'x' }] }] }
  assert.equal(validatePreset({ name: 'inferred legacy', pairs: [legacyPair] }).schemaVersion, 2)
  assert.deepEqual(validatePreset({ name: 'inferred v2', pairs: [v2Pair] }).pairs[0].steps, [{ blocks: [{ type: 'text', text: 'x' }] }])
  const mixed = { name: 'mixed', pairs: [legacyPair, v2Pair] }
  assert.throws(() => validatePreset(mixed), isPresetError('invalid-pair'))
  assert.throws(() => validatePreset({ ...mixed, pairs: [v2Pair, legacyPair] }), isPresetError('invalid-pair'))
  assert.throws(() => validatePreset({ name: 'x', schemaVersion: 1, pairs: [v2Pair] }), isPresetError('invalid-pair'))
  assert.throws(() => validatePreset({ name: 'x', schemaVersion: 2, pairs: [legacyPair] }), isPresetError('invalid-pair'))
  for (const bad of [0, 3, 1.5, -1, '2', null, {}]) {
    assert.throws(() => validatePreset({ name: 'x', schemaVersion: bad, pairs: [v2Pair] }), isPresetError('invalid-schema'))
  }
  for (const bad of [null, [], 'x', 5, true]) {
    assert.throws(() => validatePreset(bad), isPresetError('invalid-preset'))
  }
  assert.throws(() => validatePreset({}), isPresetError('no-pairs'))
  assert.throws(() => validatePreset({ name: 'x', schemaVersion: 2, pairs: [{ user: 'u', steps: [] }] }), isPresetError('invalid-pair'))
  assert.throws(() => validatePreset({ name: 'x', schemaVersion: 2, pairs: [{ user: 'u' }] }), isPresetError('invalid-pair'))
  assert.throws(() => validatePreset({ name: 'x', schemaVersion: 2, pairs: [{ user: '   ', steps: [{ blocks: [{ type: 'text', text: 'a' }] }] }] }), isPresetError('invalid-field'))
  assert.throws(() => validatePreset({ name: 'x', pairs: [{ user: 'u', userImages: null, steps: [{ blocks: [{ type: 'text', text: 'a' }] }] }] }), isPresetError('invalid-field'))
})

test('block rules: unknown types throw, unknown extras drop, only non-final steps require a tool-call', () => {
  for (const blocks of [[{ type: 'video', url: 'x' }], [{ type: 'unknown' }], [{}], [null], ['text'], [{ type: 'tool-call', id: 'c', name: 'n', arguments: '', result: { content: [{ type: 'audio' }], isError: false } }]]) {
    assert.throws(() => validatePreset(wrapBlocks(blocks)), isPresetError('invalid-block'))
  }
  for (const text of ['', '   ', 5, null, undefined]) {
    assert.throws(() => validatePreset(wrapBlocks([{ type: 'text', text }])), isPresetError('invalid-field'))
    assert.throws(() => validatePreset(wrapBlocks([{ type: 'reasoning', text }])), isPresetError('invalid-field'))
  }
  // A non-final step without any tool-call is rejected; the last step need not contain one.
  assert.throws(
    () => validatePreset(v2([{ user: 'u', steps: [{ blocks: [{ type: 'text', text: 'a' }, { type: 'reasoning', text: 'r' }] }, { blocks: [toolBlock()] }] }])),
    isPresetError('invalid-pair'),
  )
  const accepted = validatePreset(v2([{ user: 'u', steps: [{ blocks: [toolBlock()] }, { blocks: [{ type: 'text', text: 'done' }] }] }]))
  assert.equal(accepted.pairs[0].steps.length, 2)
})

test('step rules: every step, including the final one, must contain at least one block', () => {
  const rejectsEmpty = (raw) => assert.throws(
    () => validatePreset(raw),
    (error) => {
      assert.ok(error instanceof PresetError)
      assert.equal(error.reason, 'empty-step-blocks')
      assert.match(error.message, /blocks 不能为空/u)
      assert.match(error.message, /至少要有一个块/u)
      return true
    },
  )
  rejectsEmpty(wrapBlocks([]))
  rejectsEmpty(v2([{ user: 'u', steps: [{ blocks: [] }] }]))
  rejectsEmpty(v2([{ user: 'u', steps: [{ blocks: [] }, { blocks: [toolBlock()] }] }]))
  rejectsEmpty(v2([{ user: 'u', steps: [{ blocks: [toolBlock()] }, { blocks: [] }] }]))
  rejectsEmpty(v2([{ user: 'u', steps: [{ blocks: [toolBlock()] }, { blocks: [{ type: 'text', text: 'done' }] }] }, { user: 'u2', steps: [{ blocks: [] }] }]))
  const accepted = validatePreset(v2([{ user: 'u', steps: [{ blocks: [toolBlock()] }, { blocks: [{ type: 'reasoning', text: 'r' }, { type: 'text', text: 'done' }] }] }]))
  assert.equal(accepted.pairs[0].steps.length, 2)
  assert.equal(accepted.pairs[0].steps[1].blocks.length, 2)
})

test('attachment references: valid boundaries accepted, every bad dimension/type rejected', () => {
  const edge = validatePreset(wrapBlocks([{ type: 'image', attachment: ref(1, { attachmentId: 'x'.repeat(512), name: 'n'.repeat(256), originalDimensions: { width: 1, height: 1 } }) }]))
  assert.equal(edge.pairs[0].steps[0].blocks[0].attachment.name.length, 256)
  const badRefs = [
    { mediaType: 'image/svg+xml' },
    { mediaType: 'IMAGE/PNG' },
    { mediaType: null },
    { bytes: 0 },
    { bytes: -1 },
    { bytes: 1.5 },
    { bytes: Number.MAX_SAFE_INTEGER + 1 },
    { bytes: '10' },
    { width: 0 },
    { width: -3 },
    { width: Number.NaN },
    { height: 1.2 },
    { height: Number.MAX_SAFE_INTEGER + 1 },
    { attachmentId: '' },
    { attachmentId: '   ' },
    { attachmentId: 'x'.repeat(513) },
    { attachmentId: 7 },
    { name: 5 },
    { name: null },
    { name: 'n'.repeat(257) },
    { originalDimensions: null },
    { originalDimensions: [] },
    { originalDimensions: { width: 0, height: 2 } },
    { originalDimensions: { width: 2, height: -1 } },
    { originalDimensions: { width: 1.5, height: 2 } },
    { originalDimensions: { width: Number.MAX_SAFE_INTEGER + 1, height: 2 } },
  ]
  for (const patch of badRefs) {
    assert.throws(() => validatePreset(wrapBlocks([{ type: 'image', attachment: ref(1, patch) }])), isPresetError('invalid-field'), JSON.stringify(patch))
    assert.throws(
      () => validatePreset(v2([{ user: 'u', userImages: [ref(1, patch)], steps: [{ blocks: [{ type: 'text', text: 'x' }] }] }])),
      isPresetError('invalid-field'),
      `userImages ${JSON.stringify(patch)}`,
    )
    assert.throws(
      () => validatePreset(wrapBlocks([toolBlock({}, { content: [{ type: 'image', attachment: ref(1, patch) }] })])),
      isPresetError('invalid-field'),
      `result ${JSON.stringify(patch)}`,
    )
  }
  assert.throws(() => validatePreset(wrapBlocks([{ type: 'image' }])), isPresetError('invalid-field'))
  assert.throws(() => validatePreset(wrapBlocks([{ type: 'image', attachment: null }])), isPresetError('invalid-field'))
})

test('tool-call fields are strict: ids/names, raw string arguments, result shape and isError', () => {
  const bads = [
    [{ ...toolBlock(), id: '   ' }],
    [{ ...toolBlock(), id: 5 }],
    [{ ...toolBlock(), name: '' }],
    [{ ...toolBlock(), name: null }],
    [{ ...toolBlock(), arguments: undefined }],
    [{ ...toolBlock(), arguments: { q: 1 } }],
    [{ ...toolBlock(), arguments: 5 }],
    [{ ...toolBlock(), result: null }],
    [{ ...toolBlock(), result: 'x' }],
    [{ ...toolBlock(), result: { content: [], isError: false } }],
    [{ ...toolBlock(), result: { content: 'x', isError: false } }],
    [{ ...toolBlock(), result: { content: [{ type: 'text', text: 5 }], isError: false } }],
    [{ ...toolBlock(), result: { content: [null], isError: false } }],
    [{ ...toolBlock(), result: { content: [{ type: 'text', text: 'x' }], isError: undefined } }],
    [{ ...toolBlock(), result: { content: [{ type: 'text', text: 'x' }], isError: 'false' } }],
  ]
  for (const blocks of bads) assert.throws(() => validatePreset(wrapBlocks(blocks)), (error) => error instanceof PresetError)
  const ok = validatePreset(wrapBlocks([toolBlock({ id: ' c1 ', name: ' fn ', arguments: 'not json at all {' }, { content: [{ type: 'text', text: '  ' }], isError: true, meta: { n: 1 } })]))
  assert.deepEqual(ok.pairs[0].steps[0].blocks[0], {
    type: 'tool-call',
    id: 'c1',
    name: 'fn',
    arguments: 'not json at all {',
    result: { content: [{ type: 'text', text: '  ' }], isError: true, meta: { n: 1 } },
  })
})

// ---------------------------------------------------------------- parse: meta boundary

test('meta: lossless JSON accepted at depth/node/byte boundaries, non-JSON and cycles rejected', () => {
  let atDepth32 = 'leaf'
  for (let i = 0; i < 32; i += 1) atDepth32 = [atDepth32]
  const deepOk = validatePreset(wrapBlocks([toolBlock({}, { meta: atDepth32 })]))
  assert.deepEqual(deepOk.pairs[0].steps[0].blocks[0].result.meta, atDepth32)
  let atDepth33 = atDepth32
  for (let i = 0; i < 1; i += 1) atDepth33 = [atDepth33]
  assert.throws(() => validatePreset(wrapBlocks([toolBlock({}, { meta: atDepth33 })])), isPresetError('invalid-meta'))

  const nodesAtLimit = new Array(MAX_META_NODES - 1).fill(0)
  assert.equal(validatePreset(wrapBlocks([toolBlock({}, { meta: nodesAtLimit })])).pairs[0].steps[0].blocks[0].result.meta.length, MAX_META_NODES - 1)
  const nodesOver = new Array(MAX_META_NODES).fill(0)
  assert.throws(() => validatePreset(wrapBlocks([toolBlock({}, { meta: nodesOver })])), isPresetError('invalid-meta'))

  const bytesAtLimit = 'x'.repeat(MAX_META_BYTES - 2)
  assert.equal(validatePreset(wrapBlocks([toolBlock({}, { meta: bytesAtLimit })])).pairs[0].steps[0].blocks[0].result.meta.length, MAX_META_BYTES - 2)
  assert.throws(() => validatePreset(wrapBlocks([toolBlock({}, { meta: 'x'.repeat(MAX_META_BYTES - 1) })])), isPresetError('invalid-meta'))

  const cycle = { a: 1 }
  cycle.self = cycle
  const sparse = [1]
  delete sparse[0]
  const arrayWithProp = [1]
  arrayWithProp.extra = 'x'
  class Custom {}
  const badValues = [() => {}, Symbol('s'), 1n, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -0, { a: undefined }, { a: () => {} }, { a: 1n }, [undefined], sparse, arrayWithProp, cycle, new Date(), new Map(), new Custom(), { toJSON() { return 1 } }]
  for (const meta of badValues) {
    assert.throws(() => validatePreset(wrapBlocks([toolBlock({}, { meta })])), isPresetError('invalid-meta'), String(typeof meta))
  }
  for (const meta of [null, true, false, 0, -1.5, 's', [], {}, { n: null, s: 'x', a: [true, 0] }]) {
    const preset = validatePreset(wrapBlocks([toolBlock({}, { meta })]))
    assert.deepEqual(preset.pairs[0].steps[0].blocks[0].result.meta, meta)
  }
  const withProtoKey = JSON.parse('{"__proto__":{"polluted":true},"ok":1}')
  const kept = validatePreset(wrapBlocks([toolBlock({}, { meta: withProtoKey })])).pairs[0].steps[0].blocks[0].result.meta
  assert.equal(Object.getPrototypeOf(kept), Object.prototype)
  assert.equal(Object.prototype.hasOwnProperty.call(kept, '__proto__'), true)
  assert.deepEqual(kept['__proto__'], { polluted: true })
  assert.equal(kept.ok, 1)
  assert.equal({}.polluted, undefined)
  const hidden = {}
  Object.defineProperty(hidden, 'notJson', { value: 1, enumerable: false })
  assert.throws(() => validatePreset(wrapBlocks([toolBlock({}, { meta: hidden })])), isPresetError('invalid-meta'))
})

// ---------------------------------------------------------------- parse: resources, counting, summary

test('resource constants match the contract and character counting follows the agreed scope', () => {
  assert.equal(PRESET_SCHEMA_VERSION, 2)
  assert.equal(DEFAULT_MAX_CHARS, 2_000_000)
  assert.equal(MAX_STEPS_PER_PAIR, 512)
  assert.equal(MAX_BLOCKS_PER_STEP, 2048)
  assert.equal(MAX_TOTAL_BLOCKS, 20_000)
  assert.equal(MAX_IMAGES_PER_PRESET, 1024)
  assert.equal(MAX_TOOL_ARGUMENT_CHARS, 2_000_000)
  assert.equal(MAX_META_DEPTH, 32)
  assert.equal(MAX_META_NODES, 100_000)
  assert.equal(MAX_META_BYTES, 1024 * 1024)

  const raw = v2([
    {
      user: '😀 user ',
      userImages: [ref(1, { attachmentId: 'i'.repeat(512), name: 'n'.repeat(256) })],
      steps: [
        {
          blocks: [
            { type: 'reasoning', text: ' think ' },
            toolBlock(
              { id: 'id-not-counted', name: ' tool ' },
              { content: [{ type: 'text', text: ' out ' }, { type: 'image', attachment: ref(2, { name: 'metadata-not-counted' }) }], isError: true, meta: { ignored: 'meta-not-counted' } },
            ),
            { type: 'image', attachment: ref(3) },
          ],
        },
        { blocks: [{ type: 'text', text: ' 正文 text ' }, { type: 'reasoning', text: '尾 ' }] },
      ],
    },
  ], { name: 'count me', generation: { ignored: 'generation-not-counted' }, handoffUser: 'go' })
  const expected =
    charCount('😀 user ') +
    charCount(' think ') +
    charCount('tool') +
    charCount('{"q":1}') +
    charCount(' out ') +
    charCount(' 正文 text ') +
    charCount('尾 ')
  const preset = validatePreset(raw, { maxChars: expected, now: 1 })
  assert.equal(countPresetChars(preset), expected)
  assert.equal(summarize(preset).charCount, expected)
  assert.throws(() => validatePreset(raw, { maxChars: expected - 1, now: 1 }), isPresetError('too-long'))
  assert.throws(() => validatePreset({ name: 'too big', pairs: [{ user: 'a'.repeat(DEFAULT_MAX_CHARS), assistant: 'b' }] }), isPresetError('too-long'))
})

test('step/block/total-block/image ceilings throw explicit reasons (tool-result images included)', () => {
  assert.throws(
    () => validatePreset(v2([{ user: 'u', steps: new Array(MAX_STEPS_PER_PAIR + 1).fill(null) }])),
    isPresetError('too-many-steps'),
  )
  assert.throws(
    () => validatePreset(v2([{ user: 'u', steps: [{ blocks: new Array(MAX_BLOCKS_PER_STEP + 1).fill(null) }] }])),
    isPresetError('too-many-blocks'),
  )
  const tool = toolBlock()
  const overflowing = Array.from({ length: 10 }, () => ({
    blocks: [tool, ...new Array(MAX_BLOCKS_PER_STEP - 1).fill({ type: 'text', text: 'x' })],
  }))
  assert.equal(overflowing.length * MAX_BLOCKS_PER_STEP > MAX_TOTAL_BLOCKS, true)
  assert.throws(() => validatePreset(v2([{ user: 'u', steps: overflowing }])), isPresetError('too-many-blocks'))

  const accepted = validatePreset(v2([{ user: 'u', steps: [{ blocks: [tool, ...new Array(MAX_BLOCKS_PER_STEP - 1).fill({ type: 'text', text: 'x' })] }] }]))
  assert.equal(accepted.pairs[0].steps[0].blocks.length, MAX_BLOCKS_PER_STEP)

  const atImageLimit = validatePreset(v2([{ user: 'u', userImages: new Array(MAX_IMAGES_PER_PRESET).fill(null).map((_, i) => ref(i)), steps: [{ blocks: [{ type: 'text', text: 'x' }] }] }]))
  assert.equal(atImageLimit.pairs[0].userImages.length, MAX_IMAGES_PER_PRESET)
  assert.throws(
    () => validatePreset(v2([{ user: 'u', userImages: new Array(MAX_IMAGES_PER_PRESET + 1).fill(ref(1)), steps: [{ blocks: [{ type: 'text', text: 'x' }] }] }])),
    isPresetError('too-many-images'),
  )
  const oneResultImageTooMany = v2([{ user: 'u', userImages: new Array(MAX_IMAGES_PER_PRESET).fill(ref(1)), steps: [{ blocks: [toolBlock({}, { content: [{ type: 'image', attachment: ref(9) }] })] }] }])
  assert.throws(() => validatePreset(oneResultImageTooMany), isPresetError('too-many-images'))
})

test('summarize keeps every old key and reports canonical step/reasoning/text/tool/image counts', () => {
  const preset = validatePreset({
    schemaVersion: 2,
    name: 'rich',
    handoffUser: '继续',
    origin: 'generated',
    pairs: [
      {
        user: '  first   user  ',
        userImages: [ref('u1'), ref('u2')],
        steps: [
          {
            blocks: [
              { type: 'reasoning', text: ' r1 ' },
              { type: 'text', text: ' 第一条正文  ' },
              toolBlock({ id: 't1', name: ' search ', arguments: '{"q":"a b"}' }, { content: [{ type: 'text', text: '结果一' }, { type: 'image', attachment: ref('r1') }], isError: false, meta: { x: 1 } }),
              { type: 'image', attachment: ref('a1') },
            ],
          },
          {
            blocks: [
              { type: 'reasoning', text: ' r2 ' },
              toolBlock({ id: 't2', name: 'fetch', arguments: '' }, { content: [{ type: 'text', text: '结果二' }, { type: 'image', attachment: ref('r2') }], isError: true }),
              { type: 'image', attachment: ref('a2') },
            ],
          },
          { blocks: [{ type: 'reasoning', text: ' r3 ' }, { type: 'text', text: '最终回答' }, { type: 'text', text: '第二段' }] },
        ],
      },
      { user: 'second', userImages: [ref('u3')], steps: [{ blocks: [{ type: 'text', text: '另一对' }] }] },
    ],
  }, { now: 77 })
  const expectedChars =
    charCount('  first   user  ') + charCount(' r1 ') + charCount(' 第一条正文  ') + charCount('search') + charCount('{"q":"a b"}') +
    charCount('结果一') + charCount(' r2 ') + charCount('fetch') + charCount('') + charCount('结果二') + charCount(' r3 ') +
    charCount('最终回答') + charCount('第二段') + charCount('second') + charCount('另一对')
  assert.equal(countPresetChars(preset), expectedChars)
  assert.deepEqual(summarize(preset), {
    id: preset.id,
    name: 'rich',
    description: '',
    origin: 'generated',
    mode: 'open',
    pairCount: 2,
    charCount: expectedChars,
    thinkingCount: 3,
    firstUserLine: 'first user',
    firstAssistantLine: '第一条正文',
    updatedAt: 77,
    stepCount: 4,
    reasoningCount: 3,
    textBlockCount: 4,
    toolCallCount: 2,
    imageCount: 4,
    userImageCount: 3,
  })

  const toolOnly = validatePreset(v2([{ user: 'u', steps: [{ blocks: [{ type: 'reasoning', text: 'think' }, toolBlock({}, { content: [{ type: 'text', text: 'tool output' }] })] }] }]))
  const summary = summarize(toolOnly)
  assert.equal(summary.mode, 'closed')
  assert.equal(summary.firstAssistantLine, '', 'tool-result text is not an assistant text block')
  assert.equal(summary.firstUserLine, 'u')
  assert.equal(summary.reasoningCount, 1)
  assert.equal(summary.thinkingCount, 1)
  assert.equal(summary.textBlockCount, 0)
  assert.equal(summary.toolCallCount, 1)
  assert.equal(summary.imageCount, 0)
  assert.equal(summary.userImageCount, 0)
})

// ---------------------------------------------------------------- parse: export/import compatibility

test('export stamps canonical v2, deep-copies pairs, passes generation through and drops runtime fields', () => {
  const generation = { schemaVersion: 1, provider: 'stub', nested: { ok: true } }
  const preset = validatePreset({
    schemaVersion: 2,
    name: 'export me',
    description: 'desc',
    origin: 'generated',
    userVoice: 'sample',
    generation,
    pairs: [
      {
        user: '  raw user  ',
        userImages: [ref('u1')],
        steps: [
          { blocks: [{ type: 'reasoning', text: ' 思考 ' }, toolBlock({ id: 'c1', name: 'lookup' }, { meta: { deep: { n: 1 } } })] },
          { blocks: [{ type: 'text', text: ' ```\ncode\n``` ' }, { type: 'image', attachment: ref('a1') }] },
        ],
      },
    ],
    handoffUser: 'next',
  }, { now: 50 })
  const sourcePairs = structuredClone(preset.pairs)
  const file = exportablePreset(preset)
  assert.deepEqual(Object.keys(file), ['schemaVersion', 'id', 'name', 'description', 'origin', 'userVoice', 'pairs', 'handoffUser', 'generation', 'createdAt'])
  assert.equal(file.schemaVersion, 2)
  assert.equal(file.updatedAt, undefined)
  assert.deepEqual(file.pairs, sourcePairs)
  assert.deepEqual(file.generation, generation)
  assert.notEqual(file.pairs, preset.pairs)
  assert.notEqual(file.pairs[0], preset.pairs[0])
  assert.notEqual(file.pairs[0].steps[0].blocks[1].result.meta, preset.pairs[0].steps[0].blocks[1].result.meta)
  file.pairs[0].user = 'mutated'
  file.pairs[0].steps[0].blocks[0].text = 'mutated'
  file.pairs[0].steps[0].blocks[1].result.meta.deep.n = 999
  file.pairs.pop()
  assert.deepEqual(preset.pairs, sourcePairs)

  const bundle = buildExportBundle([preset])
  assert.equal(bundle.format, EXPORT_FORMAT)
  assert.equal(bundle.schemaVersion, 2)
  assert.ok(!Number.isNaN(Date.parse(bundle.exportedAt)))
  const parsed = presetsFromJson(JSON.parse(JSON.stringify(bundle)))
  assert.deepEqual(parsed.warnings, [])
  assert.equal(parsed.presets.length, 1)
  for (const key of ['id', 'name', 'description', 'origin', 'userVoice', 'pairs', 'handoffUser', 'generation', 'createdAt']) {
    assert.deepEqual(parsed.presets[0][key], preset[key], `round-trip keeps ${key}`)
  }
  assert.equal(parsed.presets[0].schemaVersion, 2)
})

test('importers accept old v1 exports/backups and messages/text channels, always yielding canonical text-only pairs', () => {
  const legacyBundle = {
    format: EXPORT_FORMAT,
    schemaVersion: 1,
    presets: [{ schemaVersion: 1, id: 'legacy-1', name: '旧导出', pairs: [{ user: ' u ', assistant: ' a ', thinking: ' t ' }] }],
  }
  const fromBundle = presetsFromJson(structuredClone(legacyBundle))
  assert.deepEqual(fromBundle.warnings, [])
  assert.equal(fromBundle.presets[0].id, 'legacy-1')
  assert.equal(fromBundle.presets[0].schemaVersion, 2)
  assert.deepEqual(fromBundle.presets[0].pairs, [
    { user: 'u', userImages: [], steps: [{ blocks: [{ type: 'reasoning', text: 't' }, { type: 'text', text: 'a' }] }] },
  ])
  const rawBackup = { ok: true, schemaVersion: 1, presets: [{ name: 'raw', pairs: [{ user: 'u', assistant: 'a' }] }] }
  assert.equal(presetsFromJson(rawBackup).presets[0].pairs[0].userImages.length, 0)
  assert.equal(presetFromJson([{ user: 'u', assistant: 'a' }]).preset.name, '导入的预设')
  assert.equal(presetFromJson([{ user: 'u', steps: [{ blocks: [{ type: 'text', text: 'a' }] }] }]).preset.pairs[0].steps[0].blocks[0].text, 'a')

  const fromMessages = presetFromJson({
    name: 'messages',
    schemaVersion: 2,
    handoffUser: 'must be ignored by the messages channel',
    messages: [
      { role: 'assistant', content: 'leading assistant dropped' },
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'first' },
      { role: 'assistant', content: 'second' },
      { role: 'tool', content: 'tool output must not become chat' },
      { role: 'assistant', content: [{ type: 'text', text: 'structured parts ignored' }] },
      { role: 'user', content: 'again' },
      { role: 'assistant', content: [{ type: 'image', attachment: ref(1) }] },
    ],
  })
  assert.equal(fromMessages.warnings.length, 2)
  assert.equal(fromMessages.preset.name, 'messages')
  assert.equal(fromMessages.preset.schemaVersion, 2)
  assert.equal(fromMessages.preset.handoffUser, null)
  assert.deepEqual(fromMessages.preset.pairs, [{ user: 'hello', userImages: [], steps: [{ blocks: [{ type: 'text', text: 'first\nsecond' }] }] }])

  const fromText = presetFromText('用户: 回来了吗\n助手: 上来吧', { name: '回家' })
  assert.deepEqual(fromText.warnings, [])
  assert.equal(fromText.preset.schemaVersion, 2)
  assert.equal(fromText.preset.name, '回家')
  assert.deepEqual(fromText.preset.pairs, [{ user: '回来了吗', userImages: [], steps: [{ blocks: [{ type: 'text', text: '上来吧' }] }] }])
  assert.equal(fromText.preset.handoffUser, null)
  assert.throws(
    () => presetsFromJson({ schemaVersion: 2, name: 'bad', pairs: [{ user: 'u', steps: [{ blocks: [{ type: 'audio', attachment: ref(1) }] }] }] }),
    isPresetError('invalid-block'),
  )
})

// ---------------------------------------------------------------- store: v2 + migration

test('store: valid v1 file auto-migrates atomically, keeps raw bytes in presets.v1.json and .bak, preserves old timestamps', async () => {
  const dir = await tempDir()
  const file = join(dir, 'presets.json')
  const v1Backup = join(dir, 'presets.v1.json')
  const bak = join(dir, 'presets.json.bak')
  const raw1 = legacyRaw()
  const raw2 = legacyRaw({ id: 'old-2', name: '旧二', createdAt: 333, updatedAt: 444, origin: 'manual', pairs: [{ user: 'u2', assistant: 'a2' }] })
  delete raw2.schemaVersion
  const original = `${JSON.stringify({ schemaVersion: 1, presets: [raw1, raw2] }, null, 4)}\n\n`
  await writeFile(file, original, 'utf8')

  const store = createStore({ dir })
  const listed = await store.list()
  assert.equal(listed.length, 2)
  assert.equal(listed[0].id, 'old-1')
  assert.equal(listed[0].schemaVersion, 2)
  assert.equal(listed[0].updatedAt, 222, 'old updatedAt is not replaced by migration time')
  assert.equal(listed[0].createdAt, 111)
  assert.equal(listed[0].origin, 'generated')
  assert.equal(listed[0].userVoice, 'sample')
  assert.deepEqual(listed[0].pairs, [
    { user: '你好', userImages: [], steps: [{ blocks: [{ type: 'reasoning', text: '想想' }, { type: 'text', text: '在的' }] }] },
  ])
  assert.equal(listed[1].id, 'old-2')
  assert.equal(listed[1].updatedAt, 444)
  assert.equal(listed[1].createdAt, 333)
  assert.equal(listed[1].origin, 'manual')
  assert.deepEqual(listed[1].pairs, [{ user: 'u2', userImages: [], steps: [{ blocks: [{ type: 'text', text: 'a2' }] }] }])
  assert.equal(store.brokenReason(), null)

  const diskAfterMigration = await readFile(file, 'utf8')
  const envelope = JSON.parse(diskAfterMigration)
  assert.equal(envelope.schemaVersion, 2)
  assert.deepEqual(envelope.presets, listed)
  assert.equal(JSON.stringify(envelope).includes('"assistant"'), false, 'disk rows are canonical, not legacy keys')
  assert.equal(await readFile(v1Backup, 'utf8'), original, 'presets.v1.json keeps the exact original bytes')
  assert.equal(await readFile(bak, 'utf8'), original, '.bak is the pre-migration good state')
  assert.deepEqual((await readdir(dir)).sort(), ['presets.json', 'presets.json.bak', 'presets.v1.json'])

  // A later ordinary write rotates .bak but never touches presets.v1.json.
  const added = validatePreset(v2([{ user: '新问', steps: [{ blocks: [{ type: 'reasoning', text: '新想' }, { type: 'text', text: '新答' }] }] }], { name: '新的', origin: 'generated' }))
  await store.upsert(added)
  assert.equal(await readFile(v1Backup, 'utf8'), original, 'v1 backup survives normal writes')
  assert.equal(await readFile(bak, 'utf8'), diskAfterMigration, '.bak rotates to the previous v2 state')
  const envelopeAfter = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(envelopeAfter.schemaVersion, 2)
  assert.deepEqual(envelopeAfter.presets.map((item) => item.name), ['新的', '旧预设', '旧二'])
  assert.equal(envelopeAfter.presets[1].updatedAt, 222, 'migrated row keeps its old updatedAt on disk')
  assert.equal(envelopeAfter.presets[2].updatedAt, 444)
  assert.equal(await readFile(v1Backup, 'utf8'), original)

  // A fresh store instance reads the already-v2 library without another migration or backup rewrite.
  const reopened = createStore({ dir })
  const again = await reopened.list()
  assert.deepEqual(again.map((item) => item.name), ['新的', '旧预设', '旧二'])
  assert.equal(again[1].updatedAt, 222)
  assert.equal(await readFile(v1Backup, 'utf8'), original)
  assert.equal(await readFile(file, 'utf8'), JSON.stringify(envelopeAfter, null, 2) + '\n')
})

test('store: version-less envelope is treated as v1; an existing presets.v1.json is never overwritten', async () => {
  const dir = await tempDir()
  const file = join(dir, 'presets.json')
  const v1Backup = join(dir, 'presets.v1.json')
  const original = JSON.stringify({ presets: [legacyRaw({ id: 'no-version', updatedAt: 555 })] })
  await writeFile(file, original, 'utf8')
  await writeFile(v1Backup, '{"already":"here"}', 'utf8')

  const listed = await createStore({ dir }).list()
  assert.equal(listed.length, 1)
  assert.equal(listed[0].id, 'no-version')
  assert.equal(listed[0].schemaVersion, 2)
  assert.equal(listed[0].updatedAt, 555)
  const envelope = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(envelope.schemaVersion, 2)
  assert.equal(await readFile(v1Backup, 'utf8'), '{"already":"here"}', 'COPYFILE_EXCL keeps the first backup')
  assert.equal(await readFile(join(dir, 'presets.json.bak'), 'utf8'), original)
})

test('store: already-v2 file is validated without rewriting; legacy-looking rows are normalized in memory only', async () => {
  const dir = await tempDir()
  const file = join(dir, 'presets.json')
  const canonical = validatePreset(v2([{ user: '  raw  ', steps: [{ blocks: [{ type: 'tool-call', id: 'c', name: 'n', arguments: '', result: results({ type: 'text', text: 'out' }) }] }] }], { name: 'canon', createdAt: 12 }), { now: 34 })
  const envelope = { schemaVersion: 2, presets: [canonical] }
  const original = JSON.stringify(envelope, null, 2) + '\n'
  await writeFile(file, original, 'utf8')
  const store = createStore({ dir })
  const listed = await store.list()
  assert.deepEqual(listed, [canonical])
  assert.equal(listed[0].updatedAt, 34)
  assert.equal(await readFile(file, 'utf8'), original, 'plain reads never rewrite')
  assert.deepEqual(await readdir(dir), ['presets.json'], 'no backups or temp files on a read')
  assert.equal(store.brokenReason(), null)
})

test('store: any unmigratable/unvalidated row makes the whole library corrupt and leaves the original untouched', async () => {
  const cases = [
    {
      label: 'v1 with one bad canonical row',
      make: () => ({ schemaVersion: 1, presets: [legacyRaw({ id: 'good' }), { schemaVersion: 2, name: 'bad', pairs: [{ user: 'u', steps: [{ blocks: [{ type: 'hologram', text: 'x' }] }] }] }] }),
      pattern: /第 2 个预设/,
    },
    {
      label: 'v1 with one legacy row missing assistant',
      make: () => ({ schemaVersion: 1, presets: [legacyRaw({ id: 'good' }), { name: 'bad', pairs: [{ user: 'u', assistant: '   ' }] }] }),
      pattern: /第 2 个预设/,
    },
    {
      label: 'v2 with one invalid tool-call row',
      make: () => ({ schemaVersion: 2, presets: [validatePreset(legacyRaw({ id: 'good' })), { schemaVersion: 2, name: 'bad', pairs: [{ user: 'u', steps: [{ blocks: [{ type: 'tool-call', id: 'c', name: 'n', arguments: '', result: { content: [], isError: false } }] }] }] }] }),
      pattern: /第 2 个预设/,
    },
    {
      label: 'v2 with one junk row',
      make: () => ({ schemaVersion: 2, presets: [validatePreset(legacyRaw({ id: 'good' })), null] }),
      pattern: /第 2 个预设/,
    },
  ]
  for (const entry of cases) {
    const dir = await tempDir()
    const file = join(dir, 'presets.json')
    const original = `${JSON.stringify(entry.make(), null, 2)}\n`
    await writeFile(file, original, 'utf8')
    const store = createStore({ dir })
    await assert.rejects(store.list(), (error) => {
      assert.ok(error instanceof StorageError)
      assert.equal(error.reason, 'corrupt')
      assert.match(error.message, entry.pattern)
      return true
    }, entry.label)
    assert.match(store.brokenReason(), /无法迁移或校验/)
    assert.equal(await readFile(file, 'utf8'), original, `${entry.label}: original bytes untouched`)
    assert.deepEqual(await readdir(dir), ['presets.json'], `${entry.label}: no backup/tmp/v1 copy written`)
    await assert.rejects(store.upsert(validatePreset(legacyRaw({ id: 'new' }))), (error) => error instanceof StorageError && error.reason === 'corrupt')
    await assert.rejects(store.remove('good'), (error) => error instanceof StorageError && error.reason === 'corrupt')
    assert.equal(await readFile(file, 'utf8'), original, `${entry.label}: writes refused too`)
  }
})

test('store: bad envelope versions/shapes are refused without a write', async () => {
  const cases = [
    [{ schemaVersion: '2', presets: [] }, 'corrupt'],
    [{ schemaVersion: null, presets: [] }, 'corrupt'],
    [{ schemaVersion: 0, presets: [] }, 'corrupt'],
    [{ schemaVersion: 1.5, presets: [] }, 'corrupt'],
    [{ schemaVersion: 3, presets: [] }, 'newer'],
    [{ schemaVersion: 99, presets: [] }, 'newer'],
    [{ schemaVersion: 2, presets: {} }, 'corrupt'],
    [[], 'corrupt'],
  ]
  for (const [envelope, reason] of cases) {
    const dir = await tempDir()
    const file = join(dir, 'presets.json')
    const original = JSON.stringify(envelope)
    await writeFile(file, original, 'utf8')
    const store = createStore({ dir })
    await assert.rejects(store.list(), (error) => error instanceof StorageError && error.reason === reason, original)
    assert.equal(await readFile(file, 'utf8'), original)
    assert.deepEqual(await readdir(dir), ['presets.json'])
    assert.notEqual(store.brokenReason(), null)
  }
})

test('store: a failed migration write keeps v1 intact and a later load retries cleanly', async () => {
  const dir = await tempDir()
  const file = join(dir, 'presets.json')
  const v1Backup = join(dir, 'presets.v1.json')
  const tmpPath = join(dir, 'presets.json.tmp')
  const original = JSON.stringify({ schemaVersion: 1, presets: [legacyRaw({ id: 'retry-me', updatedAt: 222 })] })
  await writeFile(file, original, 'utf8')
  await mkdir(tmpPath)
  const store = createStore({ dir })
  await assert.rejects(store.list(), (error) => error instanceof StorageError && error.reason === 'migration-failed')
  assert.equal(await readFile(file, 'utf8'), original, 'original v1 still in place')
  assert.deepEqual((await readdir(dir)).sort(), ['presets.json', 'presets.json.tmp'])
  await rm(tmpPath, { recursive: true, force: true })

  const listed = await store.list()
  assert.equal(listed.length, 1)
  assert.equal(listed[0].id, 'retry-me')
  assert.equal(listed[0].updatedAt, 222)
  assert.equal(JSON.parse(await readFile(file, 'utf8')).schemaVersion, 2)
  assert.equal(await readFile(v1Backup, 'utf8'), original)
  assert.equal(await readFile(join(dir, 'presets.json.bak'), 'utf8'), original)
})

// ---------------------------------------------------------------- store: API, isolation, timestamps

test('store: get/list return deep copies and never alias caller input or cache internals', async () => {
  const dir = await tempDir()
  const store = createStore({ dir })
  const raw = v2([
    {
      user: 'raw user',
      userImages: [ref('u1')],
      steps: [
        { blocks: [{ type: 'reasoning', text: 'think' }, toolBlock({ id: 'c1', name: 'lookup' }, { meta: { deep: { n: 1 } } })] },
        { blocks: [{ type: 'text', text: 'answer' }] },
      ],
    },
  ], { id: 'deep', name: 'deep copy' })
  const preset = validatePreset(raw, { now: 10 })
  await store.upsert(preset)
  const baseline = await store.get('deep')
  assert.equal(baseline.updatedAt, (await store.list())[0].updatedAt)
  assert.equal(baseline.createdAt, 10)

  preset.name = 'mutated input'
  preset.pairs[0].user = 'mutated input'
  preset.pairs[0].userImages[0].width = 999
  preset.pairs[0].steps[0].blocks[0].text = 'mutated input'
  preset.pairs[0].steps[0].blocks[1].result.meta.deep.n = 999
  assert.deepEqual(await store.get('deep'), baseline)

  const listed = await store.list()
  assert.equal(listed[0].name, 'deep copy')
  listed[0].name = 'mutated list'
  listed[0].pairs[0].user = 'mutated list'
  listed[0].pairs[0].userImages[0].width = 123
  listed[0].pairs[0].steps[0].blocks[0].text = 'mutated list'
  listed[0].pairs[0].steps[0].blocks[1].result.meta.deep.n = 123
  listed[0].pairs[0].steps.pop()
  const got = await store.get('deep')
  assert.equal(got.name, 'deep copy')
  assert.equal(got.pairs[0].user, 'raw user')
  assert.equal(got.pairs[0].userImages[0].width, 64)
  assert.equal(got.pairs[0].steps[0].blocks[0].text, 'think')
  assert.equal(got.pairs[0].steps[0].blocks[1].result.meta.deep.n, 1)
  assert.equal(got.pairs[0].steps.length, 2)
  got.name = 'mutated get'
  got.pairs[0].steps[0].blocks[0].text = 'mutated get'
  const listedAgain = await store.list()
  assert.equal(listedAgain[0].name, 'deep copy')
  assert.equal(listedAgain[0].pairs[0].steps[0].blocks[0].text, 'think')
})

test('store: upsertMany/upsert/remove preserve createdAt, stamp updatedAt, keep order, and empty upsertMany does not write', async () => {
  const dir = await tempDir()
  const file = join(dir, 'presets.json')
  const store = createStore({ dir })
  const make = (id, name, createdAt, text) => validatePreset(v2([{ user: `u-${id}`, steps: [{ blocks: [{ type: 'text', text }] }] }], { id, name, createdAt }), { now: 500 })
  const first = make('one', 'first', 111, 'v1')
  const beforeUpsert = Date.now()
  await store.upsert(first)
  const storedFirst = await store.get('one')
  assert.equal(storedFirst.createdAt, 111)
  assert.ok(storedFirst.updatedAt >= beforeUpsert && storedFirst.updatedAt > first.updatedAt, 'upsert stamps a current updatedAt')
  const updatedAtAfterFirst = storedFirst.updatedAt

  await new Promise((resolve) => setTimeout(resolve, 4))
  const replacement = make('one', 'first updated', 999, 'v2')
  const beforeUpdate = Date.now()
  await store.upsert(replacement)
  const storedUpdated = await store.get('one')
  assert.equal(storedUpdated.name, 'first updated')
  assert.equal(storedUpdated.createdAt, 111, 'existing createdAt is kept even if incoming carries another number')
  assert.ok(storedUpdated.updatedAt >= beforeUpdate && storedUpdated.updatedAt > updatedAtAfterFirst, 'update advances updatedAt')

  const textBeforeEmpty = await readFile(file, 'utf8')
  assert.deepEqual(await store.upsertMany([]), [])
  assert.equal(await readFile(file, 'utf8'), textBeforeEmpty, 'empty upsertMany does not persist')

  const second = make('two', 'second', 222, 'two')
  const third = make('three', 'third', 333, 'three')
  assert.deepEqual(await store.upsertMany([second, third]), ['two', 'three'])
  const listed = await store.list()
  assert.deepEqual(listed.map((item) => item.id), ['three', 'two', 'one'])
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).presets.map((item) => item.id), ['three', 'two', 'one'])

  assert.equal(await store.remove('three'), true)
  assert.equal(await store.remove('three'), false)
  assert.equal(await store.remove('missing'), false)
  assert.deepEqual((await store.list()).map((item) => item.id), ['two', 'one'])
  assert.equal(await store.get('three'), undefined)
})

test('store: fresh empty directory stays read-only until a write; missing ids return undefined', async () => {
  const dir = await tempDir()
  const store = createStore({ dir })
  assert.deepEqual(await store.list(), [])
  assert.equal(await store.get('nope'), undefined)
  assert.deepEqual(await readdir(dir), [])
  assert.equal(store.file, join(dir, 'presets.json'))
  assert.equal(store.dir, dir)
})
