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
  buildPrompt,
  checkDraft,
  compressCard,
  machineCheck,
  parseCard,
  parseDraft,
  readGenerationRequest,
  resolveGenerationTarget,
} from '../generate.js'

const GOOD = {
  pairs: [
    { user: '回来啦。', assistant: '嗯，路上淋了点雨。' },
    { user: '伞呢。', assistant: '忘在店里了，明天去拿。' },
  ],
  handoffUser: null,
}

test('parseDraft: closed mode requires a null hand-off and complete pairs', () => {
  const draft = parseDraft(JSON.stringify(GOOD), { mode: 'closed' })
  assert.equal(draft.pairs.length, 2)
  assert.equal(draft.handoffUser, null)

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

test('buildPrompt: renders every placeholder it documents', async () => {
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
  assert.equal(readGenerationRequest({ ...base, budget: 'short' }).maxTokens, 4000)
  assert.equal(readGenerationRequest({ ...base }).maxTokens, 8000)
  assert.equal(readGenerationRequest({ ...base, budget: 'long' }).maxTokens, 12000)
  assert.equal(readGenerationRequest({ ...base, budget: 'long', maxTokens: 20000 }).maxTokens, 20000)
  assert.equal(readGenerationRequest({ ...base, budget: 'nonsense' }).maxTokens, 8000)
})
