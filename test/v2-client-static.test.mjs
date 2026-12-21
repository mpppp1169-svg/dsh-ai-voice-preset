import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { countPresetChars, summarize, validatePreset } from '../parse.js'

const CLIENT_PATH = fileURLToPath(new URL('../client.js', import.meta.url))
const source = readFileSync(CLIENT_PATH, 'utf8')
const BASE = '/api/local/dsh-ai-voice-preset'
const INTERNALS = [
  'strings', 'buildCanonicalPairs', 'countPairs', 'summaryCounts', 'formatCountsLine',
  'prepareDraft', 'applyAttachmentUpload', 'assetUrl', 'uploadAsset', 'hasAttachmentRef',
  'PresetEditor', 'PresetRow', 'BatchImportPanel', 'GenerateResult', 'GeneratePanel',
  'ImportPanel', 'ComposerEntry', 'PairEditor',
]

const REF_USER = {
  attachmentId: 'att-user', mediaType: 'image/png', bytes: 1200, width: 32, height: 24, name: 'user.png',
}
const REF_BLOCK = {
  attachmentId: 'att-block', mediaType: 'image/webp', bytes: 2300, width: 64, height: 48,
  name: 'block.webp', originalDimensions: { width: 128, height: 96 },
}
const REF_RESULT = {
  attachmentId: 'att-result', mediaType: 'image/gif', bytes: 3400, width: 16, height: 16,
}
const REF_UPLOADED = {
  attachmentId: 'att-uploaded', mediaType: 'image/png', bytes: 9, width: 1, height: 1, name: 'new.png',
}

function stubReact() {
  return {
    createElement(type, props) {
      return { type, props }
    },
  }
}

/** Objects created inside the VM have that realm's prototypes; compare their plain JSON values. */
function plain(value) {
  return JSON.parse(JSON.stringify(value))
}

/** Load the real client source in a VM. Test-only exposure is inserted in memory; the file is untouched. */
function loadClient(react = stubReact(), { language = 'zh-CN' } = {}) {
  const marker = "    return {\n      inject: ['slots'],"
  assert.ok(source.includes(marker), 'client factory return marker exists')
  const instrumented = source.replace(marker, `    return {\n      __test: { ${INTERNALS.join(', ')} },\n      inject: ['slots'],`)
  let definition = null
  const context = {
    window: { __ModuleLoader__: { load(value) { definition = value } } },
    navigator: { language },
    console,
    setTimeout,
    clearTimeout,
  }
  vm.runInNewContext(instrumented, context, { filename: CLIENT_PATH })
  assert.equal(definition.id, 'dsh-ai-voice-preset')
  const exported = definition.factory((name) => {
    assert.equal(name, 'react')
    return react
  })
  return { definition, exported, internals: exported.__test, context }
}

function richInput() {
  return {
    schemaVersion: 2,
    id: 'preset-fixture',
    name: '  富夹具  ',
    description: '结构化往返样例',
    origin: 'manual',
    userVoice: 'generic',
    pairs: [{
      user: '  用户原文 😀\n',
      userImages: [REF_USER],
      steps: [
        {
          blocks: [
            { type: 'reasoning', text: '  第一段思考\n' },
            { type: 'reasoning', text: '第二段思考 🧠' },
            { type: 'text', text: '  中间应答\n```js\nconst answer = 42\n```\n' },
            { type: 'image', attachment: REF_BLOCK },
            {
              type: 'tool-call',
              id: '  call_1  ',
              name: '  bash  ',
              arguments: '  {"command":"echo hi","broken": }  ',
              result: {
                content: [
                  { type: 'text', text: '  工具输出\n' },
                  { type: 'image', attachment: REF_RESULT },
                ],
                isError: true,
                meta: { nested: { list: [1, null, '原文'], flag: true }, zero: 0, empty: '' },
              },
            },
            {
              type: 'tool-call',
              id: 'call_2',
              name: 'unknown_tool',
              arguments: 'not json at all',
              result: { content: [{ type: 'text', text: '第二个结果' }], isError: false },
            },
          ],
        },
        {
          blocks: [
            { type: 'reasoning', text: '第三段思考' },
            { type: 'text', text: '最终回答\n' },
          ],
        },
      ],
    }],
    handoffUser: null,
    generation: null,
    createdAt: 1,
    updatedAt: 2,
  }
}

function canonicalRich(internals = loadClient().internals) {
  const input = richInput()
  const built = internals.buildCanonicalPairs(input.pairs, internals.strings())
  assert.equal(built.ok, true, built.error)
  return {
    schemaVersion: 2, id: input.id, name: '富夹具', description: input.description,
    origin: 'manual', userVoice: 'generic', pairs: built.pairs,
    handoffUser: null, generation: null, createdAt: 1, updatedAt: 2,
  }
}

/** Tiny hook runtime for the pure React.createElement components in client.js. */
function createHarness() {
  const hooks = new Map()
  let rootElement = null
  let tree = null
  let currentPath = ''
  let cursor = 0

  function renderNode(node, path) {
    if (node === null || node === undefined || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map((child, index) => renderNode(child, `${path}[${index}]`))
    if (typeof node.type === 'function') {
      const previousPath = currentPath
      const previousCursor = cursor
      currentPath = path
      cursor = 0
      let out
      try {
        out = node.type(node.props)
      } finally {
        currentPath = previousPath
        cursor = previousCursor
      }
      return renderNode(out, `${path}/out`)
    }
    const children = renderNode(node.props?.children, `${path}.children`)
    return { type: node.type, props: { ...(node.props ?? {}), children }, key: node.key ?? null }
  }

  function paint() {
    tree = renderNode(rootElement, 'root')
  }

  const React = {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
      const next = { ...(props ?? {}) }
      if (children.length === 1) next.children = children[0]
      else if (children.length > 1) next.children = children
      return { type, props: next }
    },
    useState(initial) {
      const key = `${currentPath}#${cursor}`
      cursor += 1
      if (!hooks.has(key)) hooks.set(key, typeof initial === 'function' ? initial() : initial)
      const setState = (next) => {
        const previous = hooks.get(key)
        const value = typeof next === 'function' ? next(previous) : next
        if (Object.is(previous, value)) return
        hooks.set(key, value)
        paint()
      }
      return [hooks.get(key), setState]
    },
    useEffect() {},
    useRef(initial) {
      const key = `${currentPath}#${cursor}`
      cursor += 1
      if (!hooks.has(key)) hooks.set(key, { current: initial })
      return hooks.get(key)
    },
    useCallback(fn) { return fn },
    useMemo(fn) { return fn() },
    memo(fn) { return fn },
  }

  return {
    React,
    mount(element) {
      hooks.clear()
      rootElement = element
      paint()
    },
    tree() { return tree },
  }
}

function collect(node, predicate, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) collect(child, predicate, out)
    return out
  }
  if (predicate(node)) out.push(node)
  collect(node.props?.children, predicate, out)
  return out
}

function textOf(node) {
  if (node === null || node === undefined || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  return textOf(node.props?.children)
}

function button(tree, label) {
  const found = collect(tree, (node) => node.type === 'button' && textOf(node).trim() === label)
  assert.equal(found.length, 1, `exactly one button labelled ${label}`)
  return found[0]
}

function textareas(tree) {
  return collect(tree, (node) => node.type === 'textarea')
}

function textareaByValue(tree, value) {
  const found = textareas(tree).filter((node) => node.props.value === value)
  assert.equal(found.length, 1, `exactly one textarea with value ${JSON.stringify(value)}`)
  return found[0]
}

function tick() {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

async function settle(check, max = 20) {
  for (let i = 0; i < max && !check(); i += 1) await tick()
  assert.equal(check(), true, 'condition settled')
}

/** Install a fetch double on the VM context; api() still executes its real request and envelope code. */
function stubFetch(client, responder) {
  const calls = []
  client.context.fetch = async (url, options = {}) => {
    calls.push({ url, options })
    const reply = await responder(url, options, calls.length)
    return {
      ok: reply.status === undefined ? true : reply.status >= 200 && reply.status < 300,
      status: reply.status ?? 200,
      json: async () => reply.body,
    }
  }
  return calls
}

class FakeFileReader {
  readAsDataURL(file) {
    this.result = file.dataUrl
    queueMicrotask(() => this.onload())
  }
}

test('client bundle loads through the real module loader and registers the existing surfaces', () => {
  const { definition, exported } = loadClient()
  assert.deepEqual(plain(exported.inject), ['slots'])
  assert.equal(typeof definition.factory, 'function')
  const registered = []
  const ctx = {
    slots: {
      inject(name, fn) { fn() },
      register(options, component) {
        registered.push({ name: options.name, id: options.id, component })
        return () => {}
      },
    },
  }
  exported.apply(ctx)
  assert.deepEqual(registered.map((entry) => entry.name), [
    'settings.section', 'settings.section.icon', 'conversation.input.left',
  ])
  assert.ok(registered.every((entry) => entry.id === 'ai-voice-preset'))
})

test('canonical builder keeps raw text/arguments/result/meta and trims only tool id/name', () => {
  const { internals, context } = loadClient()
  const copy = internals.strings()
  assert.equal(context.navigator.language, 'zh-CN')
  assert.equal(copy.invalidUserImage.includes('用户图片'), true)
  context.navigator.language = 'en-US'
  const english = internals.strings()
  assert.match(english.stepNeedsTool, /not the last step/)
  assert.deepEqual(Object.keys(english).sort(), Object.keys(copy).sort(), 'English and Chinese copy expose the same keys')
  context.navigator.language = 'zh-CN'

  const input = richInput()
  const meta = input.pairs[0].steps[0].blocks[4].result.meta
  const before = structuredClone(input.pairs)
  const built = internals.buildCanonicalPairs(input.pairs, copy)
  assert.equal(built.ok, true, built.error)
  assert.deepEqual(plain(input.pairs), before, 'builder does not mutate the draft')

  const [pair] = built.pairs
  assert.deepEqual(Object.keys(pair), ['user', 'userImages', 'steps'])
  assert.equal(pair.user, '  用户原文 😀\n')
  assert.deepEqual(plain(pair.userImages), [REF_USER])
  assert.equal(pair.steps.length, 2)
  const first = pair.steps[0].blocks
  assert.deepEqual(plain(first.map((block) => block.type)), [
    'reasoning', 'reasoning', 'text', 'image', 'tool-call', 'tool-call',
  ])
  assert.equal(first[0].text, '  第一段思考\n')
  assert.equal(first[1].text, '第二段思考 🧠')
  assert.equal(first[2].text, '  中间应答\n```js\nconst answer = 42\n```\n')
  assert.deepEqual(plain(first[3]), { type: 'image', attachment: REF_BLOCK })
  for (const block of first) assert.equal('_key' in block, false)
  for (const block of pair.steps[1].blocks) assert.equal('_key' in block, false)

  const tool = first[4]
  assert.deepEqual(plain(Object.keys(tool).sort()), ['arguments', 'id', 'name', 'result', 'type'])
  assert.equal(tool.id, 'call_1')
  assert.equal(tool.name, 'bash')
  assert.equal(tool.arguments, '  {"command":"echo hi","broken": }  ')
  assert.equal(tool.result.isError, true)
  assert.deepEqual(plain(tool.result.content), [
    { type: 'text', text: '  工具输出\n' },
    { type: 'image', attachment: REF_RESULT },
  ])
  assert.strictEqual(tool.result.meta, meta, 'meta keeps its value/reference while editing other fields')
  assert.deepEqual(plain(tool.result.meta), { nested: { list: [1, null, '原文'], flag: true }, zero: 0, empty: '' })
  assert.equal(first[5].arguments, 'not json at all', 'arguments are not parsed or normalized')
  assert.equal('meta' in first[5].result, false)
  assert.equal(pair.steps[1].blocks[0].text, '第三段思考')
  assert.equal(pair.steps[1].blocks[1].text, '最终回答\n')
})

test('canonical validation rejects structural errors explicitly without mutating any data', () => {
  const { internals } = loadClient()
  const copy = internals.strings()
  const base = () => canonicalRich(internals)
  const cases = [
    ['non-final step without tool call', (p) => { p[0].steps[0].blocks.splice(4, 2) }, /第 1 对第 1 步不是最后一步，至少加一个工具调用/],
    ['empty user', (p) => { p[0].user = ' \n ' }, /第 1 对的用户文本为空/],
    ['no steps', (p) => { p[0].steps = [] }, /第 1 对：至少要有一个步骤/],
    ['empty reasoning', (p) => { p[0].steps[0].blocks[0].text = '  ' }, /思考块文本为空/],
    ['empty text', (p) => { p[0].steps[1].blocks[1].text = '' }, /文本块文本为空/],
    ['image without uploaded attachment', (p) => { p[0].steps[0].blocks[3].attachment = null }, /图片块还没有上传附件/],
    ['empty tool id', (p) => { p[0].steps[0].blocks[4].id = '  ' }, /工具调用 id 为空/],
    ['empty tool name', (p) => { p[0].steps[0].blocks[4].name = '' }, /工具名为空/],
    ['empty result content', (p) => { p[0].steps[0].blocks[4].result.content = [] }, /工具结果至少要有一块内容/],
    ['non-string result text', (p) => { p[0].steps[0].blocks[4].result.content[0].text = 42 }, /工具结果文本必须是字符串/],
    ['empty final step blocks', (p) => { p[0].steps[1].blocks = [] }, /第 1 对第 2 步还没有内容块，至少加一块/],
    ['result image without uploaded attachment', (p) => { p[0].steps[0].blocks[4].result.content[1].attachment = null }, /工具结果里的图片还没有上传附件/],
    ['unknown result content item', (p) => { p[0].steps[0].blocks[4].result.content.push({ type: 'audio', data: 'x' }) }, /只允许文本块或图片块/],
    ['unknown block type', (p) => { p[0].steps[1].blocks.push({ type: 'video', url: 'x' }) }, /不支持的内容块类型.*video/],
    ['user image ref missing', (p) => { p[0].userImages.push(null) }, /用户图片的附件引用缺失或无效/],
  ]
  for (const [label, mutate, pattern] of cases) {
    const pairs = base().pairs
    mutate(pairs)
    const before = structuredClone(pairs)
    const built = internals.buildCanonicalPairs(pairs, copy)
    assert.equal(built.ok, false, label)
    assert.match(built.error, pattern, label)
    assert.deepEqual(plain(pairs), before, `${label}: failed validation leaves the draft unchanged`)
  }
  assert.equal(internals.buildCanonicalPairs([], copy).error, copy.invalidPairs)
  // Result text may be empty (it is raw tool output); the canonical rule only requires a string.
  const emptyOutput = canonicalRich(internals).pairs
  emptyOutput[0].steps[0].blocks[4].result.content[0].text = ''
  const builtEmpty = internals.buildCanonicalPairs(emptyOutput, copy)
  assert.equal(builtEmpty.ok, true, builtEmpty.error)
  assert.deepEqual(plain(builtEmpty.pairs[0].steps[0].blocks[4].result.content[0]), { type: 'text', text: '' })
  assert.equal(internals.buildCanonicalPairs([{ user: 'u', userImages: [], steps: [{ blocks: [] }] }], copy).ok, false)
})

test('canonical character counting uses all payload rules and summary rows keep new and old counts', () => {
  const { internals } = loadClient()
  const ref = REF_USER
  const pairs = [{
    user: '😀a ',
    userImages: [ref, ref],
    steps: [
      {
        blocks: [
          { type: 'reasoning', text: 'ab' },
          { type: 'reasoning', text: '  cd ' },
          { type: 'text', text: 'EF\n' },
          { type: 'image', attachment: ref },
          {
            type: 'tool-call', id: 'ignored-id', name: '  tool  ', arguments: ' {x:😀} ',
            result: {
              content: [
                { type: 'text', text: ' out ' },
                { type: 'image', attachment: ref },
                { type: 'text', text: 'z' },
              ],
              isError: true,
              meta: { huge: 'not counted at all' },
            },
          },
        ],
      },
      { blocks: [{ type: 'text', text: 'end' }] },
    ],
  }]
  assert.deepEqual(plain(internals.countPairs(pairs)), {
    pairCount: 1, stepCount: 2, reasoningCount: 2, thinkingCount: 2,
    textBlockCount: 2, toolCallCount: 1, imageCount: 2, userImageCount: 2, charCount: 33,
  })
  const built = internals.buildCanonicalPairs(pairs, internals.strings())
  assert.equal(built.ok, true, built.error)
  assert.equal(internals.countPairs(built.pairs).charCount, 33)

  const summary = {
    id: 's1', name: '摘要样例', origin: 'manual', mode: 'closed',
    pairCount: 2, charCount: 321, thinkingCount: 4, stepCount: 3,
    reasoningCount: 4, textBlockCount: 5, toolCallCount: 6, imageCount: 7, userImageCount: 8,
  }
  const counts = internals.summaryCounts(summary)
  assert.equal(counts.pairCount, 2)
  assert.equal(counts.charCount, 321)
  assert.equal(counts.stepCount, 3)
  assert.equal(counts.reasoningCount, 4)
  assert.equal(counts.textBlockCount, 5)
  assert.equal(counts.toolCallCount, 6)
  assert.equal(counts.imageCount, 7)
  assert.equal(counts.userImageCount, 8)
  assert.equal(internals.formatCountsLine(counts, internals.strings()), '2 对 · 3 步 · 4 段思考 · 5 个文本块 · 6 次工具调用 · 7 张图片 · 8 张用户图 · 321 字')
})

test('client canonical builder and counters agree with the installed Host parse.js', () => {
  const { internals } = loadClient()
  const copy = internals.strings()
  const input = richInput()
  const host = validatePreset(input, { now: 123, preserveUpdatedAt: true })
  const built = internals.buildCanonicalPairs(input.pairs, copy)
  assert.equal(built.ok, true, built.error)
  assert.deepEqual(plain(built.pairs), plain(host.pairs), 'trim/raw/meta/image rules match the Host normalizer')
  assert.equal(internals.countPairs(built.pairs).charCount, countPresetChars(host))
  const summary = summarize(host)
  const counts = internals.summaryCounts(summary)
  for (const key of ['pairCount', 'charCount', 'stepCount', 'reasoningCount', 'thinkingCount', 'textBlockCount', 'toolCallCount', 'imageCount', 'userImageCount']) {
    assert.equal(counts[key], summary[key], `summary ${key}`)
  }
  // The Host allows empty raw result text; the client builder accepts and preserves it too.
  const emptied = canonicalRich(internals).pairs
  emptied[0].steps[0].blocks[4].result.content[0].text = ''
  const hostEmpty = validatePreset({ name: '空输出对照', pairs: emptied }, { now: 1 })
  assert.deepEqual(plain(internals.buildCanonicalPairs(emptied, copy).pairs), plain(hostEmpty.pairs))
})

test('editor decoration is render-only: keys are added and the canonical round-trip is deepEqual', () => {
  const { internals } = loadClient()
  const canonical = canonicalRich(internals)
  const before = plain(canonical)
  const prepared = internals.prepareDraft(canonical)
  assert.deepEqual(plain(canonical), before, 'prepareDraft does not mutate canonical input')
  const pair = prepared.pairs[0]
  assert.ok(pair._key && pair.steps[0]._key && pair.steps[0].blocks[0]._key)
  const tool = pair.steps[0].blocks[4]
  assert.ok(tool.result.content[0]._key && tool.result.content[1]._key)
  assert.strictEqual(tool.result.meta, canonical.pairs[0].steps[0].blocks[4].result.meta)
  const rebuilt = internals.buildCanonicalPairs(prepared.pairs, internals.strings())
  assert.equal(rebuilt.ok, true, rebuilt.error)
  assert.deepEqual(plain(rebuilt.pairs), before.pairs)
  assert.equal(JSON.stringify(rebuilt.pairs).includes('_key'), false)
})

test('attachment uploads patch the latest draft by stable keys without clobbering edits or meta', () => {
  const { internals } = loadClient()
  const draft = internals.prepareDraft({
    pairs: [{
      user: '旧用户名', userImages: [],
      steps: [{
        blocks: [
          { type: 'image', attachment: null },
          {
            type: 'tool-call', id: 'c1', name: 'demo', arguments: '{}',
            result: { content: [{ type: 'image', attachment: null }], isError: false, meta: { keep: [1, 2] } },
          },
        ],
      }],
    }],
  })
  const pairKey = draft.pairs[0]._key
  const blockImageKey = draft.pairs[0].steps[0].blocks[0]._key
  const toolKey = draft.pairs[0].steps[0].blocks[1]._key
  const resultItemKey = draft.pairs[0].steps[0].blocks[1].result.content[0]._key
  const meta = draft.pairs[0].steps[0].blocks[1].result.meta

  // Simulate edits committed while uploads are in flight.
  let latest = {
    ...draft,
    pairs: draft.pairs.map((pair) => ({
      ...pair,
      user: '编辑后的用户名',
      steps: pair.steps.map((step) => ({
        ...step,
        blocks: step.blocks.map((block) => (
          block._key === toolKey
            ? { ...block, result: { ...block.result, isError: true, meta: { keep: [1, 2], added: 'latest' } } }
            : block
        )),
      })),
    })),
  }
  latest = internals.applyAttachmentUpload(latest, { kind: 'userImage', pairKey }, REF_USER)
  latest = internals.applyAttachmentUpload(latest, { kind: 'blockImage', blockKey: blockImageKey }, REF_BLOCK)
  latest = internals.applyAttachmentUpload(latest, { kind: 'resultImage', blockKey: toolKey, itemKey: resultItemKey }, REF_RESULT)
  assert.equal(latest.pairs[0].user, '编辑后的用户名')
  assert.deepEqual(plain(latest.pairs[0].userImages), [REF_USER])
  assert.deepEqual(plain(latest.pairs[0].steps[0].blocks[0].attachment), REF_BLOCK)
  const result = latest.pairs[0].steps[0].blocks[1].result
  assert.equal(result.isError, true)
  assert.deepEqual(plain(result.meta), { keep: [1, 2], added: 'latest' })
  assert.strictEqual(result.meta === meta, false, 'latest edited meta was not replaced by stale upload closure')
  assert.deepEqual(plain(result.content[0].attachment), REF_RESULT)
  assert.strictEqual(draft.pairs[0].user, '旧用户名', 'draft update is immutable')
  assert.strictEqual(internals.applyAttachmentUpload(latest, { kind: 'blockImage', blockKey: 'missing' }, REF_BLOCK), latest)
})

test('image helpers use encoded GET refs and POST the FileReader data URL to /assets', async () => {
  const client = loadClient()
  const { internals, context } = client
  const oddRef = { attachmentId: '图 / 1"?', mediaType: 'image/png', bytes: 1, width: 1, height: 1 }
  assert.equal(internals.assetUrl(oddRef), `${BASE}/asset?ref=${encodeURIComponent(JSON.stringify(oddRef))}`)
  assert.ok(internals.assetUrl(oddRef).includes('ref=%7B%22attachmentId%22'))
  assert.equal(internals.hasAttachmentRef(null), false)
  assert.equal(internals.hasAttachmentRef({}), false)
  assert.equal(internals.hasAttachmentRef({ attachmentId: '  ' }), false)
  assert.equal(internals.hasAttachmentRef(oddRef), true)

  context.FileReader = FakeFileReader
  let status = 200
  let replyBody = { ok: true, ref: REF_UPLOADED }
  const calls = stubFetch(client, async () => ({ status, body: replyBody }))
  const uploaded = await internals.uploadAsset({ dataUrl: 'data:image/png;base64,AAAA' })
  assert.deepEqual(plain(uploaded), REF_UPLOADED)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, `${BASE}/assets`)
  assert.equal(calls[0].options.method, 'POST')
  assert.equal(calls[0].options.credentials, 'include')
  assert.equal(calls[0].options.headers['content-type'], 'application/json')
  assert.deepEqual(JSON.parse(calls[0].options.body), { dataUrl: 'data:image/png;base64,AAAA' })

  status = 400
  replyBody = { ok: false, error: 'unsupported image bytes' }
  await assert.rejects(internals.uploadAsset({ dataUrl: 'data:image/png;base64,BBBB' }), /unsupported image bytes/)
  assert.equal(calls.length, 2)
})

test('PresetEditor renders existing refs as /asset thumbnails and posts edited canonical pairs with meta intact', async () => {
  const harness = createHarness()
  const client = loadClient(harness.React, { language: 'zh-CN' })
  const { internals } = client
  const copy = internals.strings()
  const canonical = canonicalRich(internals)
  let saved = 0
  let canceled = 0
  const calls = stubFetch(client, async (url) => {
    assert.equal(url, `${BASE}/presets`)
    return { status: 200, body: { ok: true } }
  })
  harness.mount(harness.React.createElement(internals.PresetEditor, {
    copy, initial: canonical, source: 'manual', onCancel: () => { canceled += 1 }, onSaved: () => { saved += 1 },
  }))
  let tree = harness.tree()
  const images = collect(tree, (node) => node.type === 'img')
  assert.deepEqual(images.map((node) => node.props.src).sort(), [REF_USER, REF_BLOCK, REF_RESULT].map(internals.assetUrl).sort())
  assert.match(textOf(tree), /1 对 · 2 步 · 3 段思考 · 2 个文本块 · 2 次工具调用 · 2 张图片 · 1 张用户图/)
  for (const label of ['+ 加一步', '+ 思考块', '+ 文本块', '+ 图片块', '+ 工具调用', '↑ 上移', '↓ 下移', '删除块']) {
    assert.ok(collect(tree, (node) => node.type === 'button' && textOf(node).trim() === label).length > 0, label)
  }
  assert.match(textOf(tree), /结果 meta 将原样保留/)
  assert.match(textOf(tree), /工具调用 id/)
  assert.match(textOf(tree), /参数（原始字符串）/)

  // Raw edits through the real controlled inputs.
  textareaByValue(tree, '  用户原文 😀\n').props.onChange({ target: { value: '  用户改过 😀  ' } })
  textareaByValue(harness.tree(), '  第一段思考\n').props.onChange({ target: { value: '  第一段思考（改）\n' } })
  const nameInput = collect(harness.tree(), (node) => node.type === 'input' && node.props.value === 'bash')
  assert.equal(nameInput.length, 1)
  nameInput[0].props.onChange({ target: { value: '  bash_v2  ' } })
  const idInput = collect(harness.tree(), (node) => node.type === 'input' && node.props.value === 'call_1')
  assert.equal(idInput.length, 1)
  idInput[0].props.onChange({ target: { value: '  call_1_new  ' } })
  const argsValue = '  {"command":"echo hi","broken": }  '
  textareaByValue(harness.tree(), argsValue).props.onChange({ target: { value: ' {"command":"echo updated","still":"not closed" ' } })
  const flagged = collect(harness.tree(), (node) => node.type === 'input' && node.props.type === 'checkbox')
  assert.equal(flagged.length, 2, 'one result.isError checkbox per tool call')
  assert.equal(flagged[0].props.checked, true)
  assert.equal(flagged[1].props.checked, false)
  flagged[0].props.onChange({ target: { checked: false } })
  textareaByValue(harness.tree(), '  工具输出\n').props.onChange({ target: { value: '  工具输出（改）\n' } })
  assert.equal(saved, 0)

  tree = harness.tree()
  button(tree, copy.save).props.onClick({})
  await settle(() => saved === 1)
  assert.equal(canceled, 0)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].options.method, 'POST')
  const posted = JSON.parse(calls[0].options.body)
  const expected = plain(canonical.pairs)
  expected[0].user = '  用户改过 😀  '
  expected[0].steps[0].blocks[0].text = '  第一段思考（改）\n'
  const tool = expected[0].steps[0].blocks[4]
  tool.id = 'call_1_new'
  tool.name = 'bash_v2'
  tool.arguments = ' {"command":"echo updated","still":"not closed" '
  tool.result.isError = false
  tool.result.content[0].text = '  工具输出（改）\n'
  assert.deepEqual(posted.preset.pairs, expected)
  assert.deepEqual(posted.preset.pairs[0].steps[0].blocks[4].result.meta, { nested: { list: [1, null, '原文'], flag: true }, zero: 0, empty: '' })
  assert.equal(JSON.stringify(posted).includes('_key'), false)
  assert.equal(posted.preset.handoffUser, null)
  assert.equal(textOf(harness.tree()).includes('错误'), false)
})

test('PresetEditor rejects a non-final step without tool calls, keeps the edits, and does not save', async () => {
  const harness = createHarness()
  const client = loadClient(harness.React, { language: 'zh-CN' })
  const { internals } = client
  const copy = internals.strings()
  const calls = stubFetch(client, async () => ({ status: 200, body: { ok: true } }))
  const initial = {
    name: '校验样例', origin: 'manual', userVoice: 'generic', handoffUser: null,
    pairs: [{
      user: '用户原文', userImages: [],
      steps: [
        { blocks: [{ type: 'reasoning', text: '第一段' }] },
        { blocks: [{ type: 'text', text: '最终文本' }] },
      ],
    }],
  }
  let saved = 0
  harness.mount(harness.React.createElement(internals.PresetEditor, {
    copy, initial, source: 'manual', onCancel: () => {}, onSaved: () => { saved += 1 },
  }))
  let tree = harness.tree()
  const warning = '第 1 对第 1 步不是最后一步，至少加一个工具调用，或删掉这一步。'
  assert.ok(textOf(tree).includes(warning), 'inline warning is visible before saving')
  textareaByValue(tree, '最终文本').props.onChange({ target: { value: '  最终文本（保留）  ' } })
  tree = harness.tree()
  button(tree, copy.save).props.onClick({})
  await tick()
  assert.equal(saved, 0)
  assert.equal(calls.length, 0, 'invalid draft never reaches POST /presets')
  tree = harness.tree()
  const alerts = collect(tree, (node) => node.props?.role === 'alert')
  assert.equal(alerts.length, 1)
  assert.equal(textOf(alerts[0]), warning)
  const values = textareas(tree).map((node) => node.props.value)
  assert.ok(values.includes('用户原文'))
  assert.ok(values.includes('第一段'))
  assert.ok(values.includes('  最终文本（保留）  '), 'validation failure keeps raw edited text')
  assert.match(textOf(tree), /1 对 · 2 步 · 1 段思考 · 1 个文本块/)
})

test('PresetEditor adds step/block types, moves blocks within a step, and deletes them', async () => {
  const harness = createHarness()
  const client = loadClient(harness.React, { language: 'zh-CN' })
  const { internals } = client
  const copy = internals.strings()
  stubFetch(client, async () => ({ status: 200, body: { ok: true } }))
  const initial = {
    name: '操作样例', origin: 'manual', userVoice: 'generic', handoffUser: null,
    pairs: [{ user: 'U', userImages: [], steps: [{ blocks: [{ type: 'reasoning', text: 'R1' }, { type: 'text', text: 'T1' }] }] }],
  }
  harness.mount(harness.React.createElement(internals.PresetEditor, {
    copy, initial, source: 'manual', onCancel: () => {}, onSaved: () => {},
  }))
  const bodyValues = () => textareas(harness.tree()).map((node) => node.props.value).slice(0, -1)
  assert.deepEqual(bodyValues(), ['U', 'R1', 'T1'])

  let down = collect(harness.tree(), (node) => node.type === 'button' && textOf(node).includes('下移') && node.props.disabled !== true)
  assert.equal(down.length, 1)
  down[0].props.onClick({})
  assert.deepEqual(bodyValues(), ['U', 'T1', 'R1'])
  const up = collect(harness.tree(), (node) => node.type === 'button' && textOf(node).includes('上移') && node.props.disabled !== true)
  assert.equal(up.length, 1)
  up[0].props.onClick({})
  assert.deepEqual(bodyValues(), ['U', 'R1', 'T1'])
  const removes = collect(harness.tree(), (node) => node.type === 'button' && textOf(node).trim() === '删除块')
  assert.equal(removes.length, 2)
  removes[0].props.onClick({})
  assert.deepEqual(bodyValues(), ['U', 'T1'])

  const countTextareas = () => textareas(harness.tree()).length
  let before = countTextareas()
  await button(harness.tree(), '+ 思考块').props.onClick({})
  assert.equal(countTextareas(), before + 1)
  before = countTextareas()
  await button(harness.tree(), '+ 文本块').props.onClick({})
  assert.equal(countTextareas(), before + 1)

  const fileInputs = () => collect(harness.tree(), (node) => node.type === 'input' && node.props.type === 'file')
  const filesBefore = fileInputs().length
  await button(harness.tree(), '+ 图片块').props.onClick({})
  assert.equal(fileInputs().length, filesBefore + 1, 'new image block exposes its upload chooser')
  assert.match(textOf(harness.tree()), /还没有上传图片/)

  await button(harness.tree(), '+ 工具调用').props.onClick({})
  const withTool = textOf(harness.tree())
  for (const label of ['工具调用 id', '工具名', '参数（原始字符串）', '结果 isError', '结果内容', '加结果文本', '加结果图片']) {
    assert.ok(withTool.includes(label), label)
  }
  assert.ok(collect(harness.tree(), (node) => node.type === 'input' && node.props.type === 'checkbox').length === 1)

  await button(harness.tree(), '+ 加一步').props.onClick({})
  let tree = harness.tree()
  assert.match(textOf(tree), /2 步/)
  assert.equal(collect(tree, (node) => node.type === 'button' && textOf(node).trim() === '删除这一步').length, 2)
  const stepRemoves = collect(tree, (node) => node.type === 'button' && textOf(node).trim() === '删除这一步')
  await stepRemoves[stepRemoves.length - 1].props.onClick({})
  tree = harness.tree()
  assert.match(textOf(tree), /1 步/)
  assert.equal(collect(tree, (node) => node.type === 'button' && textOf(node).trim() === '删除这一步').length, 1)
})

test('PresetEditor user-image file input uses FileReader, POST /assets, shows GET thumbnail, and saves the returned ref', async () => {
  const harness = createHarness()
  const client = loadClient(harness.React, { language: 'zh-CN' })
  const { internals, context } = client
  const copy = internals.strings()
  context.FileReader = FakeFileReader
  const calls = stubFetch(client, async (url) => {
    if (url === `${BASE}/assets`) return { status: 200, body: { ok: true, ref: REF_UPLOADED } }
    if (url === `${BASE}/presets`) return { status: 200, body: { ok: true } }
    throw new Error(`unexpected ${url}`)
  })
  let saved = 0
  harness.mount(harness.React.createElement(internals.PresetEditor, {
    copy,
    initial: {
      name: '传图样例', origin: 'manual', userVoice: 'generic', handoffUser: null,
      pairs: [{ user: 'U', userImages: [], steps: [{ blocks: [{ type: 'text', text: 'T' }] }] }],
    },
    source: 'manual', onCancel: () => {}, onSaved: () => { saved += 1 },
  }))
  let fileInputs = collect(harness.tree(), (node) => node.type === 'input' && node.props.type === 'file')
  assert.equal(fileInputs.length, 1, 'only the user-image chooser is present in this draft')
  assert.equal(fileInputs[0].props.accept, 'image/png,image/jpeg,image/webp,image/gif')
  const file = { dataUrl: 'data:image/png;base64,AAAA' }
  fileInputs[0].props.onChange({ target: { files: [file], value: 'picked' } })
  await settle(() => collect(harness.tree(), (node) => node.type === 'img').length === 1)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, `${BASE}/assets`)
  assert.equal(calls[0].options.method, 'POST')
  assert.deepEqual(JSON.parse(calls[0].options.body), { dataUrl: file.dataUrl })
  const thumbs = collect(harness.tree(), (node) => node.type === 'img')
  assert.equal(thumbs[0].props.src, `${BASE}/asset?ref=${encodeURIComponent(JSON.stringify(REF_UPLOADED))}`)
  assert.equal(thumbs[0].props.alt, 'new.png')
  assert.match(textOf(harness.tree()), /1 张用户图/)
  assert.match(textOf(harness.tree()), /new\.png/)

  button(harness.tree(), copy.save).props.onClick({})
  await settle(() => saved === 1)
  assert.equal(calls.length, 2)
  const posted = JSON.parse(calls[1].options.body)
  assert.deepEqual(posted.preset.pairs[0].userImages, [REF_UPLOADED])
  assert.equal(posted.preset.pairs[0].user, 'U')
  assert.equal(posted.preset.pairs[0].steps[0].blocks[0].text, 'T')
})

test('GenerateResult displays each canonical step/reasoning/text block and adopts without legacy fields', () => {
  const harness = createHarness()
  const { internals } = loadClient(harness.React, { language: 'zh-CN' })
  const copy = internals.strings()
  const draft = {
    pairs: [{
      user: '生成的用户文本', userImages: [],
      steps: [
        { blocks: [{ type: 'reasoning', text: '思考甲' }, { type: 'reasoning', text: '思考乙' }, { type: 'text', text: '正文一' }] },
        { blocks: [{ type: 'reasoning', text: '思考丙' }, { type: 'text', text: '正文二\n```js\n1 + 1\n```' }] },
      ],
    }],
    handoffUser: null,
  }
  let adopted = 0
  harness.mount(harness.React.createElement(internals.GenerateResult, {
    copy,
    result: {
      draft,
      checks: { ok: true, totalChars: 21, pairCount: 1, thinkingChars: 9, issues: [] },
      elapsedMs: 5,
    },
    onAdopt: () => { adopted += 1 },
  }))
  const text = textOf(harness.tree())
  for (const expected of ['生成的用户文本', '思考甲', '思考乙', '正文一', '思考丙', '正文二\n```js\n1 + 1\n```']) {
    assert.ok(text.includes(expected), expected)
  }
  const order = ['思考甲', '思考乙', '正文一', '思考丙', '正文二'].map((part) => text.indexOf(part))
  assert.deepEqual(order, order.slice().sort((a, b) => a - b))
  for (const badge of ['21 字', '9 思考字', '2 步', '3 段思考', '2 个文本块', '0 次工具调用']) {
    assert.ok(text.includes(badge), badge)
  }
  button(harness.tree(), copy.genAdopt).props.onClick({})
  assert.equal(adopted, 1)

  // GeneratePanel.adopt hands the canonical draft pairs straight through; it never reads old thinking/assistant.
  const adoptBody = source.slice(source.indexOf('const adopt = () => {'), source.indexOf('const ready = provider.length'))
  assert.ok(adoptBody.includes('pairs: Array.isArray(draft.pairs) ? draft.pairs : []'))
  assert.equal(/draft\.pairs\.(map|filter)|pair\.(assistant|thinking)/.test(adoptBody), false)
  assert.equal(source.includes('pair.assistant'), false)
  assert.equal(source.includes('pair.thinking'), false)
})

test('summary rows show all new counts, and batch import previews canonical counts and posts presets untouched', async () => {
  const harness = createHarness()
  const client = loadClient(harness.React, { language: 'zh-CN' })
  const { internals } = client
  const copy = internals.strings()
  const summary = {
    id: 's1', name: '摘要样例', description: '', origin: 'generated', mode: 'open',
    pairCount: 2, charCount: 321, thinkingCount: 4, stepCount: 3,
    reasoningCount: 4, textBlockCount: 5, toolCallCount: 6, imageCount: 7, userImageCount: 8,
    firstUserLine: '用户首行', firstAssistantLine: '助手首行', updatedAt: 1,
  }
  harness.mount(harness.React.createElement(internals.PresetRow, {
    preset: summary, copy, onExport() {}, onEdit() {}, onRemove() {},
  }))
  const rowText = textOf(harness.tree())
  for (const expected of ['摘要样例', '2 对', '3 步', '4 段思考', '5 个文本块', '6 次工具调用', '7 张图片', '8 张用户图', '321 字', 'open', '生成', '用户首行 / 助手首行']) {
    assert.ok(rowText.includes(expected), expected)
  }

  const first = canonicalRich(internals)
  const second = {
    schemaVersion: 2, id: 'second', name: '第二个预设', description: '', origin: 'manual', userVoice: 'generic',
    pairs: [{ user: '二', userImages: [], steps: [{ blocks: [{ type: 'text', text: '答' }] }] }],
    handoffUser: '交棒', generation: null, createdAt: 1, updatedAt: 1,
  }
  const presets = [first, second]
  const snapshot = plain(presets)
  const calls = stubFetch(client, async () => ({ status: 200, body: { ok: true, imported: 2 } }))
  let imported = 0
  harness.mount(harness.React.createElement(internals.BatchImportPanel, {
    copy, presets, warnings: [], onCancel() {}, onImported() { imported += 1 },
  }))
  const batchText = textOf(harness.tree())
  assert.ok(batchText.includes('1 对 · 2 步 · 3 段思考 · 2 个文本块 · 2 次工具调用 · 2 张图片 · 1 张用户图'))
  assert.ok(batchText.includes('1 对 · 1 步 · 0 段思考 · 1 个文本块 · 0 次工具调用 · 0 张图片 · 0 张用户图 · 2 字'))
  button(harness.tree(), copy.importAll).props.onClick({})
  await settle(() => imported === 1)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, `${BASE}/presets`)
  assert.deepEqual(JSON.parse(calls[0].options.body), { presets: snapshot })
  assert.deepEqual(plain(presets), snapshot, 'batch import does not normalize or mutate presets in the client')
})

test('toolbar and export/import wiring stay unchanged and carry data without client-side rewriting', () => {
  const composer = source.slice(source.indexOf('function ComposerEntry(props)'), source.indexOf('function SettingsIcon()'))
  assert.ok(composer.includes("api('/presets')"))
  assert.ok(composer.includes("body: JSON.stringify({ sessionId, presetId: selected })"))
  assert.ok(composer.includes('Math.min(task.done + 1, task.total)'))
  assert.ok(composer.includes('task.done}/${task.total}'))
  assert.ok(composer.includes('task.total}/${task.total}'))
  assert.ok(composer.includes('`${preset.name} (${preset.pairCount})`'))
  assert.ok(composer.includes('function ComposerEntry(props) {') && composer.includes('copy.requirement'))

  const exportWiring = source.slice(source.indexOf('const exportOne = async'), source.indexOf("if (view.kind === 'batch-preview')"))
  assert.ok(exportWiring.includes("const body = await api('/export')"))
  assert.ok(exportWiring.includes("downloadJson('ai-voice-presets.json', body)"))
  assert.ok(exportWiring.includes("const body = await api(`/export?id=${encodeURIComponent(preset.id)}`)"))
  assert.ok(exportWiring.includes('downloadJson(exportFileName(body.name), body)'))
  assert.equal(/structuredClone|pairs\.map|JSON\.stringify/.test(exportWiring), false, 'downloads the Host body as-is')

  const importPanel = source.slice(source.indexOf('function ImportPanel(props)'), source.indexOf('function ReadonlyBlock'))
  assert.ok(importPanel.includes("body: JSON.stringify({ format, content, name: name.trim() })"))
  assert.ok(source.includes("await api('/presets', { method: 'POST', body: JSON.stringify({ presets }) })"))
})
