/**
 * Checks for the generation channel's pure parts: draft parsing, machine
 * checks, and prompt rendering. The model call itself is not covered here.
 *
 * Run: node --test test/generate.test.mjs
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  BUDGETS,
  PROMPT_VERSION,
  buildPrompt,
  checkDraft,
  compressCard,
  machineCheck,
  parseCard,
  parseDraft,
  presetFromDraft,
  readGenerationRequest,
  resolveGenerationTarget,
} from '../generate.js'

const codePoints = (text) => [...text].length

const GOOD = {
  pairs: [
    { user: '回来啦。', assistant: '嗯，路上淋了点雨。' },
    { user: '伞呢。', assistant: '忘在店里了，明天去拿。' },
  ],
  handoffUser: null,
}

// v3 canonical answer: one pair with two reasoning segments, one with one.
const CANONICAL = {
  pairs: [
    {
      user: '回来啦。',
      steps: [{
        blocks: [
          { type: 'reasoning', text: '先把伞收好，别让雨水滴到地毯上。' },
          { type: 'reasoning', text: '他今天回来得比平时晚，问问路上是不是很堵，但别显得盘问。' },
          { type: 'text', text: '嗯，路上淋了点雨。' },
        ],
      }],
    },
    {
      user: '伞呢。',
      steps: [{
        blocks: [
          { type: 'reasoning', text: '伞忘在店里了，说明天去拿就好。' },
          { type: 'text', text: '忘在店里了，明天去拿。' },
        ],
      }],
    },
  ],
  handoffUser: null,
}

const withUserImages = (draft) => ({
  ...draft,
  pairs: draft.pairs.map((pair) => ({ user: pair.user, userImages: [], steps: pair.steps })),
})

test('parseDraft: closed mode requires a null hand-off and complete pairs', () => {
  const draft = parseDraft(JSON.stringify(GOOD), { mode: 'closed' })
  assert.equal(draft.pairs.length, 2)
  assert.equal(draft.handoffUser, null)
  // A legacy answer is normalized into the same canonical shape as v3.
  assert.deepEqual(draft.pairs[0], {
    user: '回来啦。',
    userImages: [],
    steps: [{ blocks: [{ type: 'text', text: '嗯，路上淋了点雨。' }] }],
  })
  const legacyWithThinking = parseDraft(JSON.stringify({
    pairs: [{ user: ' 回来啦。 ', assistant: ' 嗯，路上淋了点雨。 ', thinking: ' 先收伞。 ' }],
    handoffUser: null,
  }), { mode: 'closed' })
  assert.deepEqual(legacyWithThinking.pairs[0], {
    user: '回来啦。',
    userImages: [],
    steps: [{ blocks: [{ type: 'reasoning', text: '先收伞。' }, { type: 'text', text: '嗯，路上淋了点雨。' }] }],
  })

  assert.throws(() => parseDraft(JSON.stringify({ ...GOOD, handoffUser: '多一句' }), { mode: 'closed' }), /null/u)
  assert.throws(() => parseDraft(JSON.stringify({ pairs: [{ user: 'a', assistant: ' ' }] }), { mode: 'closed' }), /空白台词/u)
  assert.throws(() => parseDraft(JSON.stringify({ pairs: [{ user: 'a', assistant: 'b', extra: 1 }] }), { mode: 'closed' }), /不是对象|多余字段/u)
  assert.throws(() => parseDraft('not json', { mode: 'closed' }), /合法 JSON/u)
  assert.throws(() => parseDraft('', { mode: 'closed' }), /没有返回内容/u)
})

test('parseDraft: open mode requires a hand-off line', () => {
  assert.throws(() => parseDraft(JSON.stringify(GOOD), { mode: 'open' }), /handoffUser/u)
  const draft = parseDraft(JSON.stringify({ ...GOOD, handoffUser: '那我先进来了。' }), { mode: 'open' })
  assert.equal(draft.handoffUser, '那我先进来了。')
})

test('parseDraft: accepts a fenced JSON answer', () => {
  const draft = parseDraft('```json\n' + JSON.stringify(GOOD) + '\n```', { mode: 'closed' })
  assert.equal(draft.pairs.length, 2)
})

test('parseDraft: v3 canonical keeps multiple reasoning segments and round-trips', () => {
  const draft = parseDraft(JSON.stringify(CANONICAL), { mode: 'closed' })
  assert.deepEqual(draft, withUserImages(CANONICAL))
  assert.deepEqual(
    draft.pairs[0].steps[0].blocks.map((block) => block.type),
    ['reasoning', 'reasoning', 'text'],
  )
  assert.equal(draft.pairs[0].steps[0].blocks[1].text, CANONICAL.pairs[0].steps[0].blocks[1].text)

  // An outer fence around the whole JSON answer is still accepted.
  assert.deepEqual(parseDraft('```json\n' + JSON.stringify(CANONICAL) + '\n```', { mode: 'closed' }), draft)

  // The parsed draft is itself valid input: JSON round-trip and pure re-check.
  assert.deepEqual(parseDraft(JSON.stringify(draft), { mode: 'closed' }), draft)
  const rechecked = checkDraft({ ...draft, mode: 'closed', budget: 'short', goal: { forbidden: '' }, voice: { samples: [] } })
  assert.deepEqual(rechecked.draft, draft)
  assert.deepEqual(parseDraft(JSON.stringify(rechecked.draft), { mode: 'closed' }), draft)

  const blocks = CANONICAL.pairs.flatMap((pair) => pair.steps.flatMap((step) => step.blocks))
  const reasoning = blocks.filter((block) => block.type === 'reasoning')
  const spoken = blocks.filter((block) => block.type === 'text')
  const checks = machineCheck(draft, { mode: 'closed', budget: BUDGETS.short })
  assert.equal(checks.ok, true)
  assert.equal(checks.thinkingChars, reasoning.reduce((sum, block) => sum + codePoints(block.text), 0))
  assert.equal(checks.thinkingPairs, 2)
  assert.equal(
    checks.totalChars,
    CANONICAL.pairs.reduce((sum, pair) => sum + codePoints(pair.user), 0)
      + spoken.reduce((sum, block) => sum + codePoints(block.text), 0),
  )
})

test('presetFromDraft: canonical draft becomes a generated canonical preset', () => {
  const raw = JSON.stringify(CANONICAL)
  const draft = parseDraft(raw, { mode: 'closed' })
  const preset = presetFromDraft({
    draft,
    request: { name: '', voice: { mode: 'generic' }, goal: { start: '', target: '开始提近况', forbidden: '' } },
    cardText: '',
    raw,
    provider: 'p',
    model: 'm',
    sampling: { temperature: 0.9, maxTokens: 6000 },
  })
  assert.equal(preset.schemaVersion, 2)
  assert.equal(preset.origin, 'generated')
  assert.deepEqual(preset.pairs, draft.pairs)
  assert.equal(preset.generation.promptVersion, 3)
  assert.equal(preset.generation.rawAnswer, raw)
  const rechecked = checkDraft({ mode: 'closed', budget: 'short', pairs: preset.pairs, handoffUser: preset.handoffUser })
  assert.deepEqual(rechecked.draft.pairs, draft.pairs)
  assert.equal(rechecked.checks.thinkingPairs, 2)
})

test('parseDraft: v3 canonical rejects unknown fields and non-text blocks', () => {
  const valid = () => ({
    pairs: [{
      user: '回来啦。',
      steps: [{ blocks: [{ type: 'reasoning', text: '先收伞。' }, { type: 'text', text: '嗯。' }] }],
    }],
    handoffUser: null,
  })
  const withPairExtra = valid()
  withPairExtra.pairs[0].extra = 1
  assert.throws(() => parseDraft(JSON.stringify(withPairExtra), { mode: 'closed' }), /多余字段/u)
  const withStepExtra = valid()
  withStepExtra.pairs[0].steps[0].extra = 1
  assert.throws(() => parseDraft(JSON.stringify(withStepExtra), { mode: 'closed' }), /多余字段/u)
  const withBlockExtra = valid()
  withBlockExtra.pairs[0].steps[0].blocks[0].extra = 1
  assert.throws(() => parseDraft(JSON.stringify(withBlockExtra), { mode: 'closed' }), /多余字段/u)
  const withImage = valid()
  withImage.pairs[0].steps[0].blocks.push({ type: 'image', attachment: {} })
  assert.throws(() => parseDraft(JSON.stringify(withImage), { mode: 'closed' }), /只输出 reasoning\/text/u)
  const withTool = valid()
  withTool.pairs[0].steps[0].blocks.push({ type: 'tool-call', id: 'call_1', name: 'x', arguments: '{}', result: { content: [], isError: false } })
  assert.throws(() => parseDraft(JSON.stringify(withTool), { mode: 'closed' }), /只输出 reasoning\/text/u)
  const unknownType = valid()
  unknownType.pairs[0].steps[0].blocks[0].type = 'mystery'
  assert.throws(() => parseDraft(JSON.stringify(unknownType), { mode: 'closed' }), /未知/u)
  const withoutText = valid()
  withoutText.pairs[0].steps[0].blocks = [{ type: 'reasoning', text: '只有想法。' }]
  assert.throws(() => parseDraft(JSON.stringify(withoutText), { mode: 'closed' }), /缺 assistant 正文 text 块/u)
  const trailingReasoning = valid()
  trailingReasoning.pairs[0].steps[0].blocks.push({ type: 'reasoning', text: '说完又想了一句。' })
  assert.throws(() => parseDraft(JSON.stringify(trailingReasoning), { mode: 'closed' }), /最后一个块必须是 text/u)
  const blankText = valid()
  blankText.pairs[0].steps[0].blocks[1].text = '   '
  assert.throws(() => parseDraft(JSON.stringify(blankText), { mode: 'closed' }), /空白台词/u)
  const withImageUser = { pairs: [{ ...valid().pairs[0], userImages: [{ attachmentId: 'sha256:x' }] }], handoffUser: null }
  assert.throws(() => parseDraft(JSON.stringify(withImageUser), { mode: 'closed' }), /只产文本/u)
})

test('machineCheck: a closed draft that ends on a question fails', () => {
  const checks = machineCheck(
    { pairs: [...GOOD.pairs.slice(0, 1), { user: '伞呢。', assistant: '明天去拿好吗？' }], handoffUser: null },
    { mode: 'closed', budget: BUDGETS.short },
  )
  assert.equal(checks.ok, false)
  assert.ok(checks.issues.some((issue) => issue.code === 'closed-question'))
})

test('machineCheck: markdown, role prefixes and parentheses are errors', () => {
  const checks = machineCheck(
    {
      pairs: [
        { user: '**回来啦。**', assistant: '（笑了笑）路上淋了点雨。' },
        { user: '伞呢。', assistant: '忘在店里了。' },
      ],
      handoffUser: null,
    },
    { mode: 'closed', budget: BUDGETS.short },
  )
  assert.equal(checks.ok, false)
  const codes = checks.issues.map((issue) => issue.code)
  assert.ok(codes.includes('bold'))
  assert.ok(codes.includes('paren-narration'))
})

test('machineCheck: budget overflow is an error, under-count is a warning', () => {
  const big = machineCheck(
    { pairs: [{ user: 'a'.repeat(1000), assistant: 'b'.repeat(1000) }], handoffUser: null },
    { mode: 'closed', budget: { pairsMin: 1, pairsMax: 2, charsMin: 100, charsMax: 1200 } },
  )
  assert.equal(big.ok, false)
  assert.ok(big.issues.some((issue) => issue.code === 'too-long'))

  const small = machineCheck(GOOD, { mode: 'closed', budget: BUDGETS.standard })
  assert.equal(small.ok, true)
  assert.ok(small.issues.some((issue) => issue.code === 'too-short'))
})

test('machineCheck: forbidden terms and copied samples are reported', () => {
  const checks = machineCheck(
    {
      pairs: [
        { user: '回来啦。', assistant: '路上淋了点雨，鞋都湿了。' },
        { user: '伞呢。', assistant: '忘在店里了，明天去拿。' },
      ],
      handoffUser: null,
    },
    { mode: 'closed', budget: BUDGETS.short, forbidden: '生病,感冒', samples: ['路上淋了点雨，鞋都湿了。'] },
  )
  const codes = checks.issues.map((issue) => issue.code)
  assert.ok(codes.includes('copied-sample'))
  assert.equal(checks.ok, false)
})

test('machineCheck: reasoning warnings are per segment and never hard errors', () => {
  const user = '回来啦。'
  const spoken = '嗯，路上淋了点雨。'
  const twoShort = {
    pairs: [{
      user,
      steps: [{
        blocks: [
          { type: 'reasoning', text: '甲'.repeat(250) },
          { type: 'reasoning', text: '乙'.repeat(250) },
          { type: 'text', text: spoken },
        ],
      }],
    }],
    handoffUser: null,
  }
  let checks = machineCheck(twoShort, { mode: 'closed', budget: BUDGETS.short })
  assert.equal(checks.ok, true)
  assert.equal(checks.thinkingChars, 500)
  assert.equal(checks.thinkingPairs, 1)
  assert.equal(checks.totalChars, codePoints(user) + codePoints(spoken))
  assert.equal(checks.issues.some((issue) => issue.code === 'thinking-too-long'), false)

  const warned = {
    pairs: [{
      user,
      steps: [{
        blocks: [
          { type: 'reasoning', text: '   ' },
          { type: 'reasoning', text: '丙'.repeat(401) },
          { type: 'text', text: spoken },
        ],
      }],
    }],
    handoffUser: null,
  }
  checks = machineCheck(warned, { mode: 'closed', budget: BUDGETS.short })
  assert.equal(checks.ok, true)
  assert.equal(checks.thinkingPairs, 1)
  assert.equal(checks.thinkingChars, 3 + 401)
  assert.equal(checks.issues.filter((issue) => issue.code === 'thinking-too-long').length, 1)
  assert.equal(checks.issues.filter((issue) => issue.code === 'thinking-missing').length, 1)

  const missing = {
    pairs: [{ user, steps: [{ blocks: [{ type: 'text', text: spoken }] }] }],
    handoffUser: null,
  }
  checks = machineCheck(missing, { mode: 'closed', budget: BUDGETS.short })
  assert.equal(checks.ok, true)
  assert.equal(checks.thinkingChars, 0)
  assert.equal(checks.thinkingPairs, 0)
  assert.ok(checks.issues.some((issue) => issue.code === 'thinking-missing'))
})

test('machineCheck: fenced code inside a text block is not checked as spoken formatting', () => {
  const reasoning = '**先把雨伞撑开**（心里想想）'
  const text = [
    '嗯，路上淋了点雨。',
    '```text',
    '# 不是标题',
    '- **不是列表项**',
    '1. 也不是编号',
    '用户：不是角色前缀',
    '（不是旁白）',
    '还有问号？',
    '```',
    '湿了半边袖子。',
  ].join('\n')
  const raw = {
    pairs: [{
      user: '回来啦。',
      steps: [{ blocks: [{ type: 'reasoning', text: reasoning }, { type: 'text', text }] }],
    }],
    handoffUser: null,
  }
  // Raw JSON containing fenced code strings must not be mistaken for an outer fence.
  const parsed = parseDraft(JSON.stringify(raw), { mode: 'closed' })
  assert.equal(parsed.pairs[0].steps[0].blocks[1].text, text)
  const outerFenced = parseDraft('```json\n' + JSON.stringify(raw) + '\n```', { mode: 'closed' })
  assert.equal(outerFenced.pairs[0].steps[0].blocks[1].text, text)
  const checks = machineCheck(parsed, { mode: 'closed', budget: BUDGETS.short })
  assert.equal(checks.ok, true)
  assert.equal(checks.issues.some((issue) => issue.severity === 'error'), false)
  assert.equal(checks.totalChars, codePoints('回来啦。') + codePoints(text))
  assert.equal(checks.thinkingChars, codePoints(reasoning))
  const rechecked = checkDraft({ ...parsed, mode: 'closed', budget: 'short' })
  assert.equal(rechecked.checks.ok, true)

  const leaked = {
    pairs: [{
      user: '回来啦。',
      steps: [{
        blocks: [{
          type: 'text',
          text: '看这里：\n```text\n**里面的粗体**（里面的旁白）\n```\n（外面真正的旁白）',
        }],
      }],
    }],
    handoffUser: null,
  }
  const outside = machineCheck(leaked, { mode: 'closed', budget: BUDGETS.short })
  const errorCodes = outside.issues.filter((issue) => issue.severity === 'error').map((issue) => issue.code)
  assert.equal(outside.ok, false)
  assert.deepEqual(errorCodes, ['paren-narration'])
})

test('machineCheck/checkDraft: reasoning and tool records are not spoken lines or budget text', () => {
  const reasoning = '**先把伞收好**（心里想想）'
  const spoken = '嗯，路上淋了点雨。'
  const toolCall = {
    type: 'tool-call',
    id: 'call_demo',
    name: 'demo_tool',
    arguments: '{"q":"工具参数（旁白）**粗**"}',
    result: {
      content: [
        { type: 'text', text: '工具结果（旁白）**粗**\n- 列表' },
        { type: 'image', attachment: { attachmentId: 'sha256:demo', mediaType: 'image/png', bytes: 1, width: 1, height: 1 } },
      ],
      isError: false,
      meta: { note: '工具参数' },
    },
  }
  const draft = {
    pairs: [{
      user: '回来啦。',
      userImages: [],
      steps: [{ blocks: [{ type: 'reasoning', text: reasoning }, { type: 'text', text: spoken }, toolCall] }],
    }],
    handoffUser: null,
  }
  const checks = machineCheck(draft, {
    mode: 'closed',
    budget: { pairsMin: 1, pairsMax: 1, charsMin: 1, charsMax: 100 },
    forbidden: '工具参数',
    samples: ['工具结果（旁白）**粗**'],
  })
  assert.equal(checks.ok, true)
  assert.equal(checks.totalChars, codePoints('回来啦。') + codePoints(spoken))
  assert.equal(checks.thinkingChars, codePoints(reasoning))
  assert.equal(checks.thinkingPairs, 1)
  assert.equal(
    checks.issues.some((issue) => ['bold', 'paren-narration', 'markdown-list', 'forbidden-term', 'copied-sample'].includes(issue.code)),
    false,
  )

  // The pure re-check route accepts canonical pairs and returns tool/image records intact.
  const rechecked = checkDraft({
    ...draft,
    mode: 'closed',
    budget: 'short',
    goal: { forbidden: '工具参数' },
    voice: { samples: ['工具结果（旁白）**粗**'] },
  })
  assert.deepEqual(rechecked.draft, draft)
  assert.equal(rechecked.checks.ok, true)
  assert.equal(rechecked.checks.totalChars, codePoints('回来啦。') + codePoints(spoken))
  assert.equal(rechecked.checks.thinkingChars, codePoints(reasoning))
})

test('parseCard and compressCard: v2 JSON and markdown both reduce to facts and samples', () => {
  const json = JSON.stringify({
    spec: 'chara_card_v2',
    data: {
      name: '小雨',
      description: '住对门的邻居。',
      personality: '嘴硬',
      scenario: '梅雨季',
      first_mes: '你回来了。',
      mes_example: '{{user}}: 回来了\n{{char}}: 嗯。',
      system_prompt: '不要主动提工作。',
    },
  })
  const parsed = parseCard(json)
  assert.equal(parsed.card.name, '小雨')
  const compressed = compressCard(parsed.card)
  assert.ok(compressed.facts.join(' ').includes('住对门的邻居'))
  assert.equal(compressed.samples.length, 1)
  assert.equal(compressed.constraints, '不要主动提工作。')

  const markdown = parseCard('# 名字\n小雨\n\n## 场景\n梅雨季\n\n## 示例对话\n用户: 回来了\n助手: 嗯。', { format: 'markdown' })
  assert.equal(markdown.card.name, '小雨')
  assert.ok(markdown.card.scenario.includes('梅雨季'))
})

test('buildPrompt: v3 template asks for canonical steps.blocks and renders every placeholder', async () => {
  assert.equal(PROMPT_VERSION, 3)
  const prompt = await buildPrompt({
    card: { name: '小雨', description: '', personality: '', scenario: '', firstMes: '', mesExample: '', systemPrompt: '' },
    goal: { start: '同居第三周', target: '开始主动提一句近况', forbidden: '不要提工作' },
    voice: { samples: ['我先去洗澡了'] },
    mode: 'closed',
    budget: BUDGETS.short,
  })
  assert.ok(prompt.includes('同居第三周'))
  assert.ok(prompt.includes('开始主动提一句近况'))
  assert.ok(prompt.includes('不要提工作'))
  assert.ok(prompt.includes('我先去洗澡了'))
  assert.ok(prompt.includes('closed'))
  assert.ok(prompt.includes('模板 v3'))
  assert.ok(prompt.includes('"steps"'))
  assert.ok(prompt.includes('"blocks"'))
  assert.ok(prompt.includes('"reasoning"'))
  assert.ok(prompt.includes('多段'))
  assert.ok(prompt.includes('围栏'))
  assert.equal(/\{\{[A-Z_]+\}\}/.test(prompt), false, 'no unrendered placeholder remains')
})

test('readGenerationRequest: refuses a request without a target or model', () => {
  assert.throws(() => readGenerationRequest({ provider: 'p', model: 'm', goal: { target: '' }, card: 'x' }), /目标/u)
  assert.throws(() => readGenerationRequest({ provider: '', model: 'm', goal: { target: 't' }, card: 'x' }), /provider/u)
  const request = readGenerationRequest({
    provider: 'p',
    model: 'm',
    goal: { target: '开始提近况' },
    card: '{"name":"小雨"}',
    budget: 'short',
  })
  assert.equal(request.mode, 'closed')
  assert.equal(request.budget.pairsMax, BUDGETS.short.pairsMax)
  assert.equal(request.voice.mode, 'generic')
})

test('target: an explicit pair passes the listing through', () => {
  assert.deepEqual(resolveGenerationTarget({ provider: 'p', model: 'm' }, ['p'], ['m', 'n'], null), {
    provider: 'p',
    model: 'm',
    source: 'request',
  })
})

test('target: an empty request falls back to the default selection', () => {
  assert.deepEqual(resolveGenerationTarget({ provider: '', model: '' }, ['p'], [], { provider: 'p', model: 'm' }), {
    provider: 'p',
    model: 'm',
    source: 'default',
  })
  assert.throws(() => resolveGenerationTarget({ provider: '', model: '' }, [], [], null), /默认模型/u)
})

test('target: a provider alone takes the first listed model', () => {
  assert.deepEqual(resolveGenerationTarget({ provider: 'p' }, ['p'], ['first', 'second'], null), {
    provider: 'p',
    model: 'first',
    source: 'listed',
  })
  assert.throws(() => resolveGenerationTarget({ provider: 'p' }, ['p'], [], null), /没有可用模型/u)
})

test('target: an unlisted explicit pair fails instead of switching silently', () => {
  assert.throws(() => resolveGenerationTarget({ provider: 'p', model: 'm' }, ['p'], ['n'], null), /没有模型/u)
  assert.throws(() => resolveGenerationTarget({ provider: 'q', model: 'm' }, ['p'], ['m'], null), /未知的 provider/u)
  assert.throws(() => resolveGenerationTarget({ model: 'm' }, ['p'], ['m'], null), /默认 provider/u)
})

test('check route: re-checks an edited draft without a model call', () => {
  const { draft, checks } = checkDraft({
    mode: 'closed',
    budget: 'short',
    pairs: GOOD.pairs,
    handoffUser: null,
    goal: { forbidden: '' },
    voice: { samples: [] },
  })
  assert.equal(draft.pairs.length, GOOD.pairs.length)
  assert.equal(typeof checks.ok, 'boolean')
  assert.ok(Array.isArray(checks.issues))
  assert.throws(() => checkDraft({ pairs: [] }), /pairs/u)
  assert.throws(() => checkDraft({ pairs: [{ user: 'a', assistant: '' }] }), /不能为空/u)
})

test('check route: open mode without a hand-off is an error', () => {
  const { checks } = checkDraft({ mode: 'open', pairs: GOOD.pairs, handoffUser: null })
  assert.equal(checks.ok, false)
  assert.ok(checks.issues.some((issue) => issue.code === 'open-handoff'))
})

test('request: the output ceiling follows the budget', () => {
  const base = { provider: 'p', model: 'm', goal: { target: 't' }, card: '{"name":"x"}' }
  assert.equal(readGenerationRequest({ ...base, budget: 'short' }).maxTokens, 6000)
  assert.equal(readGenerationRequest({ ...base }).maxTokens, 11000)
  assert.equal(readGenerationRequest({ ...base, budget: 'long' }).maxTokens, 16000)
  assert.equal(readGenerationRequest({ ...base, budget: 'long', maxTokens: 20000 }).maxTokens, 20000)
  assert.equal(readGenerationRequest({ ...base, budget: 'nonsense' }).maxTokens, 11000)
})
