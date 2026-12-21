/**
 * The generation channel for dsh-ai-voice-preset.
 *
 * Turns a character card plus a goal into a canonical draft
 * `{ pairs: [{ user, userImages, steps: [{ blocks }] }], handoffUser }`, and
 * machine-checks that draft before it can enter the store. The prompt is a
 * Markdown template next to this file so users can edit it without touching
 * code; its version is stamped into every generated preset.
 *
 * @module dsh-ai-voice-preset/generate
 */

import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { PresetError, charCount, validatePreset } from './parse.js'

/** Prompt template version stamped into generated presets. */
export const PROMPT_VERSION = 3

/** Prompt template for v3; v1/v2 stay beside it so old presets remain auditable. */
const TEMPLATE_URL = new URL('./prompts/generate-v3.md', import.meta.url)

/** Budget presets; a caller may override any field. */
export const BUDGETS = {
  short: { pairsMin: 4, pairsMax: 8, charsMin: 800, charsMax: 2000 },
  standard: { pairsMin: 8, pairsMax: 14, charsMin: 1500, charsMax: 3500 },
  long: { pairsMin: 14, pairsMax: 20, charsMin: 3000, charsMax: 6000 },
}

/** Default output ceiling per budget; the character budget alone does not fit in 6000 tokens. */
export const DEFAULT_MAX_TOKENS = {
  short: 6000,
  standard: 11000,
  long: 16000,
}

/** Upper bounds for one card field, so a huge card cannot eat the context. */
const CARD_LIMITS = {
  description: 4000,
  personality: 2000,
  scenario: 2000,
  firstMes: 1500,
  sampleCount: 8,
  sampleChars: 700,
  constraints: 2500,
}

/** Collapse whitespace and cut to a budget in code points. */
function clip(value, limit) {
  if (typeof value !== 'string') return ''
  const flat = value.replace(/\r\n?/g, '\n').trim()
  const points = [...flat]
  return points.length <= limit ? flat : `${points.slice(0, limit).join('')}…`
}

/** Read a v2 (or flat v1) SillyTavern card object into named fields. */
function cardFromObject(source) {
  const data = source !== null && typeof source === 'object' && source.data !== undefined && source.data !== null
    ? source.data
    : source
  if (data === null || typeof data !== 'object') throw new PresetError('invalid-card', '角色卡不是对象')
  const read = (key) => (typeof data[key] === 'string' ? data[key] : '')
  return {
    name: read('name') || read('char_name'),
    description: read('description'),
    personality: read('personality'),
    scenario: read('scenario'),
    firstMes: read('first_mes') || read('first_message'),
    mesExample: read('mes_example') || read('example_dialogue'),
    systemPrompt: read('system_prompt'),
  }
}

/** Split `{{user}}: …` / `{{char}}: …` blocks out of `mes_example`. */
function styleSamples(mesExample) {
  if (mesExample.trim().length === 0) return []
  const blocks = mesExample.replace(/\r\n?/g, '\n').split(/\n{2,}/)
  const samples = []
  for (const block of blocks) {
    const lines = block.split('\n').filter((line) => line.trim().length > 0)
    if (lines.length === 0) continue
    samples.push(clip(lines.join('\n'), CARD_LIMITS.sampleChars))
    if (samples.length >= CARD_LIMITS.sampleCount) break
  }
  return samples
}

/** Map markdown headings of a card document onto the v2 field names. */
function cardFromMarkdown(text) {
  const fields = {
    name: '',
    description: '',
    personality: '',
    scenario: '',
    firstMes: '',
    mesExample: '',
    systemPrompt: '',
  }
  const keyMap = [
    [/^(?:name|名字|姓名|角色名)$/i, 'name'],
    [/^(?:description|描述|角色描述|角色设定)$/i, 'description'],
    [/^(?:personality|性格|个性)$/i, 'personality'],
    [/^(?:scenario|场景|世界观|背景)$/i, 'scenario'],
    [/^(?:first[ _]?mes(?:sage)?|开场白|第一句话|问候)$/i, 'firstMes'],
    [/^(?:mes[ _]?example|示例对话|对话示例|示例)$/i, 'mesExample'],
    [/^(?:system[ _]?prompt|系统提示|系统指令)$/i, 'systemPrompt'],
  ]
  const warnings = []
  let current = null
  const buckets = { name: [], description: [], personality: [], scenario: [], firstMes: [], mesExample: [], systemPrompt: [] }
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    const heading = /^(#{1,6})\s+(.+?)\s*$/.exec(line)
    if (heading !== null) {
      const title = heading[2].replace(/[:：]\s*$/, '').trim()
      const match = keyMap.find(([pattern]) => pattern.test(title))
      if (match === undefined) {
        current = null
        warnings.push(`未识别的标题「${title}」已忽略。`)
      } else {
        current = match[1]
      }
      continue
    }
    if (current !== null) buckets[current].push(line)
  }
  for (const [key, lines] of Object.entries(buckets)) fields[key] = lines.join('\n').trim()
  return { card: fields, warnings }
}

/**
 * Parse a pasted or uploaded card. JSON is detected first; anything else is
 * read as markdown with heading mapping.
 * @param {string} text raw card content.
 * @param {{format?: 'auto' | 'json' | 'markdown'}} [options] format hint.
 * @returns {{card: object, warnings: string[]}}
 */
export function parseCard(text, options = {}) {
  if (typeof text !== 'string' || text.trim().length === 0) {
    throw new PresetError('invalid-card', '角色卡内容为空')
  }
  const format = options.format ?? 'auto'
  if (format === 'json' || (format === 'auto' && text.trim().startsWith('{'))) {
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      throw new PresetError('invalid-card', `角色卡不是合法 JSON：${error instanceof Error ? error.message : ''}`)
    }
    return { card: cardFromObject(parsed), warnings: [] }
  }
  const { card, warnings } = cardFromMarkdown(text)
  if (card.name.length === 0) warnings.push('没找到名字字段，生成时会让模型自行沿用卡里的称谓。')
  return { card, warnings }
}

/**
 * Compress a parsed card into the parts a generation prompt needs. Facts and
 * style samples stay separated: the prompt forbids copying samples verbatim,
 * and constraint clauses must never leak into a spoken line.
 */
export function compressCard(card) {
  const facts = []
  if (card.name.length > 0) facts.push(`- 名字：${clip(card.name, 80)}`)
  if (card.scenario.trim().length > 0) facts.push(`- 场景事实：${clip(card.scenario, CARD_LIMITS.scenario)}`)
  if (card.description.trim().length > 0) facts.push(`- 角色描述：${clip(card.description, CARD_LIMITS.description)}`)
  if (card.personality.trim().length > 0) facts.push(`- 性格：${clip(card.personality, CARD_LIMITS.personality)}`)
  if (card.firstMes.trim().length > 0) facts.push(`- 卡里的开场白（只用来定位语气与开场位置，不要照抄）：${clip(card.firstMes, CARD_LIMITS.firstMes)}`)
  const samples = styleSamples(card.mesExample)
  return {
    name: card.name,
    facts,
    samples,
    constraints: clip(card.systemPrompt, CARD_LIMITS.constraints),
  }
}

/** Load the prompt template that ships with the plugin. */
export async function loadPromptTemplate() {
  return readFile(fileURLToPath(TEMPLATE_URL), 'utf8')
}

/** Render the template: `{{NAME}}` placeholders are replaced, unknown ones stay. */
function render(template, values) {
  return template.replace(/\{\{([A-Z_]+)\}\}/g, (whole, key) => (key in values ? String(values[key]) : whole))
}

/**
 * Build the generation prompt from the template and the user's inputs.
 * @param {object} input generation inputs.
 * @returns {Promise<string>} the full prompt text.
 */
export async function buildPrompt(input) {
  const template = await loadPromptTemplate()
  const { card, goal, voice, mode, budget } = input
  const compressed = compressCard(card)
  const samples = Array.isArray(voice?.samples) ? voice.samples.filter((line) => typeof line === 'string' && line.trim().length > 0) : []
  const voiceBlock = samples.length === 0
    ? '用户口吻：没有样本。user 侧用通用口吻：短句、口语、不要书面语、不要总结陈词。'
    : `用户口吻样本（模仿用词与句长，禁止照抄原句）：\n${samples.map((line) => `- ${clip(line, 200)}`).join('\n')}`
  const modeBlock = mode === 'open'
    ? [
        '收尾模式：open。',
        '前 N 对全部作为已发生的历史；handoffUser 单独给一条用户自然发言，交给真正的模型接第一句。',
        'handoffUser 必须是单条自然发言，不得预填助手回复。',
      ].join('\n')
    : [
        '收尾模式：closed。',
        '最后一条必须是 assistant 说的话；handoffUser 必须为 null。',
        '最后一条 assistant 不能提问、不能总结、不能告别，要留一个可以立刻接下去的话头。',
      ].join('\n')
  return render(template, {
    CARD_NAME: compressed.name.length > 0 ? compressed.name : '（卡里没写名字）',
    CARD_FACTS: compressed.facts.length > 0 ? compressed.facts.join('\n') : '（卡里没有可用事实）',
    CARD_STYLE: compressed.samples.length > 0 ? compressed.samples.join('\n---\n') : '（卡里没有示例对话）',
    CARD_CONSTRAINTS: compressed.constraints.length > 0 ? compressed.constraints : '（无）',
    GOAL_START: clip(goal.start, 1000) || '（未填写）',
    GOAL_TARGET: clip(goal.target, 1000) || '（未填写）',
    GOAL_FORBIDDEN: clip(goal.forbidden, 1000) || '（无）',
    VOICE_BLOCK: voiceBlock,
    MODE_BLOCK: modeBlock,
    PAIRS_MIN: String(budget.pairsMin),
    PAIRS_MAX: String(budget.pairsMax),
    CHARS_MIN: String(budget.charsMin),
    CHARS_MAX: String(budget.charsMax),
  })
}

/**
 * Strip an outer fence only when the whole answer is wrapped in one. A raw
 * JSON answer legitimately contains fenced code inside its text strings, so
 * searching for the first fence pair would cut into the JSON itself.
 */
function unfence(text) {
  const trimmed = text.trim()
  const opening = /^```(?:json)?[ \t]*\r?\n?/i.exec(trimmed)
  if (opening === null || !trimmed.endsWith('```')) return trimmed
  return trimmed.slice(opening[0].length, -3).trim()
}

/** Clause separators used for the forbidden list. */
function splitClauses(value) {
  return typeof value === 'string'
    ? value.split(/[,，;；\n]/).map((part) => part.trim()).filter((part) => part.length > 0)
    : []
}

/** A plain JSON object, not null or an array. */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Canonical block tags understood by the editor and store, even if generation only emits two. */
const CANONICAL_BLOCK_TYPES = new Set(['reasoning', 'text', 'image', 'tool-call'])

/**
 * Normalize one legacy `{user, assistant, thinking?}` answer into the same
 * canonical pair shape the v3 prompt asks for. Legacy fields keep their old
 * trim behavior; a missing/blank thinking field adds no reasoning block.
 */
function canonicalFromLegacyResponse(pair, index) {
  if (!isRecord(pair)) throw new PresetError('invalid-pair', `第 ${index + 1} 对不是对象`)
  const extraKeys = Object.keys(pair).filter((key) => key !== 'user' && key !== 'assistant' && key !== 'thinking')
  if (extraKeys.length > 0) throw new PresetError('invalid-pair', `第 ${index + 1} 对有多余字段：${extraKeys.join(', ')}`)
  if (typeof pair.user !== 'string' || typeof pair.assistant !== 'string') {
    throw new PresetError('invalid-pair', `第 ${index + 1} 对缺 user 或 assistant 文本`)
  }
  if (pair.user.trim().length === 0 || pair.assistant.trim().length === 0) {
    throw new PresetError('invalid-pair', `第 ${index + 1} 对有空白台词`)
  }
  let thinking = ''
  if (pair.thinking !== undefined) {
    if (typeof pair.thinking !== 'string') {
      throw new PresetError('invalid-pair', `第 ${index + 1} 对的 thinking 必须是字符串`)
    }
    thinking = pair.thinking.trim()
  }
  const blocks = []
  if (thinking.length > 0) blocks.push({ type: 'reasoning', text: thinking })
  blocks.push({ type: 'text', text: pair.assistant.trim() })
  return { user: pair.user.trim(), userImages: [], steps: [{ blocks }] }
}

/**
 * Normalize one v3 canonical response pair. The model may only emit
 * `reasoning` and `text` blocks inside `steps[].blocks`; canonical text keeps
 * its original whitespace. Missing reasoning stays legal (machineCheck warns),
 * while a pair without any spoken text is not a complete turn.
 */
function canonicalFromV3Response(pair, index) {
  const where = `第 ${index + 1} 对`
  if (!isRecord(pair)) throw new PresetError('invalid-pair', `${where}不是对象`)
  const extraKeys = Object.keys(pair).filter((key) => key !== 'user' && key !== 'steps' && key !== 'userImages')
  if (extraKeys.length > 0) throw new PresetError('invalid-pair', `${where}有多余字段：${extraKeys.join(', ')}`)
  if (typeof pair.user !== 'string') throw new PresetError('invalid-pair', `${where}的 user 必须是字符串`)
  if (pair.user.trim().length === 0) throw new PresetError('invalid-pair', `${where}有空白台词`)
  if (pair.userImages !== undefined) {
    if (!Array.isArray(pair.userImages)) throw new PresetError('invalid-pair', `${where}的 userImages 必须是数组`)
    if (pair.userImages.length > 0) throw new PresetError('invalid-pair', `${where}不能包含用户图片，生成草稿只产文本`)
  }
  if (!Array.isArray(pair.steps) || pair.steps.length === 0) throw new PresetError('invalid-pair', `${where}缺少 steps 数组`)
  const steps = pair.steps.map((step, stepIndex) => {
    const at = `${where}第 ${stepIndex + 1} 步`
    if (!isRecord(step)) throw new PresetError('invalid-pair', `${at}不是对象`)
    const extraStepKeys = Object.keys(step).filter((key) => key !== 'blocks')
    if (extraStepKeys.length > 0) throw new PresetError('invalid-pair', `${at}有多余字段：${extraStepKeys.join(', ')}`)
    if (!Array.isArray(step.blocks) || step.blocks.length === 0) throw new PresetError('invalid-pair', `${at}缺少 blocks 数组`)
    const blocks = []
    step.blocks.forEach((block, blockIndex) => {
      const label = `${at}第 ${blockIndex + 1} 块`
      if (!isRecord(block)) throw new PresetError('invalid-block', `${label}不是对象`)
      if (block.type !== 'reasoning' && block.type !== 'text') {
        if (typeof block.type === 'string' && CANONICAL_BLOCK_TYPES.has(block.type)) {
          throw new PresetError('invalid-block', `${label}是 ${block.type}；生成草稿只输出 reasoning/text 文本块`)
        }
        throw new PresetError('invalid-block', `${label}的块类型未知：${String(block.type)}`)
      }
      const extraBlockKeys = Object.keys(block).filter((key) => key !== 'type' && key !== 'text')
      if (extraBlockKeys.length > 0) throw new PresetError('invalid-block', `${label}有多余字段：${extraBlockKeys.join(', ')}`)
      if (typeof block.text !== 'string') throw new PresetError('invalid-block', `${label}的 ${block.type} 缺少字符串 text`)
      if (block.type === 'text') {
        if (block.text.trim().length === 0) throw new PresetError('invalid-pair', `${label}有空白台词`)
        blocks.push({ type: 'text', text: block.text })
      } else if (block.text.trim().length > 0) {
        blocks.push({ type: 'reasoning', text: block.text })
      }
    })
    return { blocks }
  }).filter((step) => step.blocks.length > 0)
  if (steps.length === 0 || !steps.some((step) => step.blocks.some((block) => block.type === 'text'))) {
    throw new PresetError('invalid-pair', `${where}缺 assistant 正文 text 块`)
  }
  if (steps.at(-1).blocks.at(-1).type !== 'text') {
    throw new PresetError('invalid-pair', `${where}最后一个块必须是 text 块`)
  }
  return { user: pair.user, userImages: [], steps }
}

/**
 * Parse and validate the model answer into canonical
 * `{ pairs: [{ user, userImages, steps: [{ blocks }] }], handoffUser }`.
 * v3 canonical answers and old `{user, assistant, thinking}` answers both
 * normalize here; unknown keys and unknown block types are rejected.
 * @param {string} text raw model output.
 * @param {{mode: 'closed' | 'open'}} options closing mode.
 */
export function parseDraft(text, options) {
  if (typeof text !== 'string' || text.trim().length === 0) {
    throw new PresetError('empty-answer', '模型没有返回内容')
  }
  let parsed
  try {
    parsed = JSON.parse(unfence(text))
  } catch (error) {
    throw new PresetError('invalid-json', `模型没有返回合法 JSON：${error instanceof Error ? error.message : ''}`)
  }
  if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.pairs)) {
    throw new PresetError('invalid-json', '模型返回的 JSON 缺少 pairs 数组')
  }
  const extra = Object.keys(parsed).filter((key) => key !== 'pairs' && key !== 'handoffUser')
  if (extra.length > 0) throw new PresetError('invalid-json', `模型返回了多余字段：${extra.join(', ')}`)
  const pairs = parsed.pairs.map((pair, index) => (
    isRecord(pair) && Object.hasOwn(pair, 'steps')
      ? canonicalFromV3Response(pair, index)
      : canonicalFromLegacyResponse(pair, index)
  ))
  const mode = options?.mode
  const handoffUser = mode === 'closed'
    ? null
    : typeof parsed.handoffUser === 'string' && parsed.handoffUser.trim().length > 0
      ? parsed.handoffUser.trim()
      : null
  if (mode === 'open' && handoffUser === null) {
    throw new PresetError('invalid-handoff', 'open 模式必须给出 handoffUser')
  }
  if (mode === 'closed' && parsed.handoffUser !== null && parsed.handoffUser !== undefined) {
    throw new PresetError('invalid-handoff', 'closed 模式的 handoffUser 必须是 null')
  }
  return { pairs, handoffUser }
}

/** Formats that must not appear inside a spoken line. */
const FORMAT_ISSUES = [
  { code: 'markdown-heading', pattern: /^\s*#{1,6}\s/m, message: '出现了 Markdown 标题' },
  { code: 'markdown-list', pattern: /^\s*(?:[-*+]|\d+[.)])\s/m, message: '出现了列表' },
  { code: 'role-prefix', pattern: /^\s*(?:用户|助手|assistant|user|AI|你)\s*[:：]/im, message: '出现了角色前缀' },
  { code: 'paren-narration', pattern: /[（(][^（()）]{1,40}[）)]/, message: '出现了括号旁白或括号说明' },
  { code: 'bold', pattern: /\*\*[^*]+\*\*/, message: '出现了粗体标记' },
]

/**
 * Blank out fenced code regions (backticks or tildes, up to three leading
 * spaces) while keeping the prose around them. Spoken-format and closing
 * checks run on the result, so Markdown inside a quoted code block never
 * masquerades as narration. An unclosed fence hides everything to the end.
 */
function maskFencedCode(text) {
  const lines = text.split(/\r?\n/)
  const visible = []
  let fence = null
  for (const line of lines) {
    if (fence === null) {
      const opening = /^ {0,3}(`{3,}|~{3,})/.exec(line)
      if (opening !== null) {
        fence = { char: opening[1][0], length: opening[1].length }
        visible.push('')
        continue
      }
      visible.push(line)
      continue
    }
    const closing = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)
    if (closing !== null && closing[1][0] === fence.char && closing[1].length >= fence.length) fence = null
    visible.push('')
  }
  return visible.join('\n')
}

/**
 * Read either canonical or legacy draft pairs without mutating them. The
 * assistant's spoken text is every canonical `text` block (legacy: its single
 * `assistant` line); reasoning is kept apart and tool-call/image records are
 * never part of the台词 views.
 */
function checkView(pair) {
  const canonical = isRecord(pair) && Array.isArray(pair.steps)
  const user = typeof pair?.user === 'string' ? pair.user : ''
  if (canonical) {
    const texts = []
    const reasonings = []
    for (const step of pair.steps) {
      if (!isRecord(step) || !Array.isArray(step.blocks)) continue
      for (const block of step.blocks) {
        if (!isRecord(block)) continue
        if (block.type === 'text') texts.push(typeof block.text === 'string' ? block.text : '')
        if (block.type === 'reasoning') reasonings.push(typeof block.text === 'string' ? block.text : '')
      }
    }
    return { canonical, user, texts, reasonings }
  }
  const texts = [typeof pair?.assistant === 'string' ? pair.assistant : '']
  const reasonings = []
  if (typeof pair?.thinking === 'string') {
    const thinking = pair.thinking.trim()
    if (thinking.length > 0) reasonings.push(thinking)
  }
  return { canonical, user, texts, reasonings }
}

/**
 * Machine checks for one canonical or legacy draft. Returned issues are
 * informational: only `severity: 'error'` blocks saving the draft. Budgets
 * keep the v2 meaning — totalChars counts user plus spoken assistant text
 * (every canonical text block), reasoning is reported separately via
 * thinkingChars/thinkingPairs, and missing/short reasoning is only a warning.
 * @param {{pairs: Array<object>, handoffUser: string | null}} draft
 * @param {{mode: 'closed' | 'open', budget: object, forbidden?: string, samples?: string[]}} options
 */
export function machineCheck(draft, options) {
  const issues = []
  const { mode, budget, forbidden, samples } = options
  const pairs = Array.isArray(draft.pairs) ? draft.pairs : []
  const views = pairs.map(checkView)
  const totalChars = views.reduce(
    (sum, view) => sum + charCount(view.user) + view.texts.reduce((tight, text) => tight + charCount(text), 0),
    0,
  )
  let thinkingChars = 0
  let thinkingPairs = 0
  views.forEach((view, index) => {
    if (view.reasonings.length === 0) {
      issues.push({ code: 'thinking-missing', severity: 'warn', message: `第 ${index + 1} 对缺少 thinking（助手正文前的内心活动）`, pair: index + 1 })
      return
    }
    let hasContent = false
    view.reasonings.forEach((text, blockIndex) => {
      thinkingChars += charCount(text)
      if (text.trim().length === 0) {
        issues.push({ code: 'thinking-missing', severity: 'warn', message: `第 ${index + 1} 对第 ${blockIndex + 1} 段 reasoning 是空白`, pair: index + 1 })
        return
      }
      hasContent = true
      if (charCount(text) > 400) {
        issues.push({ code: 'thinking-too-long', severity: 'warn', message: `第 ${index + 1} 对第 ${blockIndex + 1} 段 reasoning 共 ${charCount(text)} 字，超过约 400 字上限`, pair: index + 1 })
      }
    })
    if (hasContent) thinkingPairs += 1
  })

  if (pairs.length < budget.pairsMin || pairs.length > budget.pairsMax) {
    issues.push({
      code: 'pair-count',
      severity: 'warn',
      message: `对数 ${pairs.length} 不在预算 ${budget.pairsMin}–${budget.pairsMax} 之间`,
      pair: null,
    })
  }
  if (totalChars > budget.charsMax) {
    issues.push({ code: 'too-long', severity: 'error', message: `总字数 ${totalChars} 超过硬上限 ${budget.charsMax}`, pair: null })
  } else if (totalChars < budget.charsMin) {
    issues.push({ code: 'too-short', severity: 'warn', message: `总字数 ${totalChars} 低于预算下限 ${budget.charsMin}`, pair: null })
  }

  views.forEach((view, index) => {
    for (const rule of FORMAT_ISSUES) {
      if (rule.pattern.test(view.user)) {
        issues.push({ code: rule.code, severity: 'error', message: `第 ${index + 1} 对 user：${rule.message}`, pair: index + 1 })
      }
    }
    view.texts.forEach((text, blockIndex) => {
      const prose = maskFencedCode(text)
      if (prose.trim().length === 0) return
      for (const rule of FORMAT_ISSUES) {
        if (rule.pattern.test(prose)) {
          const where = view.canonical ? `assistant 第 ${blockIndex + 1} 个 text 块` : 'assistant'
          issues.push({ code: rule.code, severity: 'error', message: `第 ${index + 1} 对 ${where}：${rule.message}`, pair: index + 1 })
        }
      }
    })
  })

  if (mode === 'closed') {
    const last = views[views.length - 1]
    if (last !== undefined) {
      const spoken = last.texts.map(maskFencedCode).join('\n')
      if (/[？?]/.test(spoken)) {
        issues.push({ code: 'closed-question', severity: 'error', message: 'closed 模式末条 assistant 以问句收尾（留了等待回答的钩子）', pair: pairs.length })
      }
      if (/(再见|拜拜|晚安|下次见|回头见)/.test(spoken)) {
        issues.push({ code: 'closed-goodbye', severity: 'error', message: 'closed 模式末条 assistant 像告别/收尾', pair: pairs.length })
      }
    }
  }
  if (mode === 'open' && (draft.handoffUser === null || draft.handoffUser === undefined)) {
    issues.push({ code: 'open-handoff', severity: 'error', message: 'open 模式缺少 handoffUser', pair: null })
  }

  const forbiddenTerms = splitClauses(forbidden)
  if (forbiddenTerms.length > 0) {
    views.forEach((view, index) => {
      const joined = [view.user, ...view.texts, ...view.reasonings].join('\n')
      for (const term of forbiddenTerms) {
        if (charCount(term) >= 2 && joined.includes(term)) {
          issues.push({ code: 'forbidden-term', severity: 'warn', message: `第 ${index + 1} 对出现禁区词「${term}」`, pair: index + 1 })
        }
      }
    })
  }

  if (Array.isArray(samples) && samples.length > 0) {
    views.forEach((view, index) => {
      const joined = [view.user, ...view.texts, ...view.reasonings].join('\n')
      for (const sample of samples) {
        const line = sample.trim()
        if (charCount(line) >= 12 && joined.includes(line)) {
          issues.push({ code: 'copied-sample', severity: 'error', message: `第 ${index + 1} 对逐字复用了卡里的示例对话`, pair: index + 1 })
        }
      }
    })
  }

  return { issues, totalChars, thinkingChars, thinkingPairs, pairCount: pairs.length, ok: issues.every((issue) => issue.severity !== 'error') }
}

/**
 * Ask one provider for a draft. The call goes through `ctx.llm.stream`, so it
 * uses the same adapters and credentials as the agent; nothing is written to
 * the session log.
 * @param {object} input request.
 * @returns {Promise<{draft: object, checks: object, prompt: string, raw: string}>}
 */
export async function runGeneration(input) {
  // Thinking tokens count against maxTokens; a structured draft needs the whole budget for text.
  const { llm, provider, model, maxTokens, temperature, card, goal, voice, mode, budget, signal, system, reasoningEffort } = input
  const prompt = await buildPrompt({ card, goal, voice, mode, budget })
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('generation timed out')), 240_000)
  let raw = ''
  try {
    const stream = llm.stream({
      provider,
      model,
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      maxTokens,
      temperature,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      signal: signal ?? controller.signal,
    })
    for await (const chunk of stream) {
      if (chunk.type === 'text-delta') raw += chunk.text
      if (chunk.type === 'finish' && chunk.reason.kind !== 'stop') {
        const failure = chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted' ? chunk.reason.failure : undefined
        const detail = failure?.message ?? chunk.reason.kind
        throw new PresetError(
          'model-failed',
          chunk.reason.kind === 'max-tokens'
            ? `模型输出被 maxTokens 上限截断（当前 ${maxTokens}），请调小预算或显式调高 maxTokens`
            : `模型调用失败：${detail}`,
        )
      }
    }
  } finally {
    clearTimeout(timer)
  }
  const draft = parseDraft(raw, { mode })
  const checks = machineCheck(draft, {
    mode,
    budget,
    forbidden: goal.forbidden,
    samples: Array.isArray(voice?.samples) ? voice.samples : [],
  })
  return { draft, checks, prompt, raw }
}

/**
 * Validate a generation request body and normalize its budget.
 * @param {unknown} body HTTP body.
 */
export function readGenerationRequest(body) {
  if (body === null || typeof body !== 'object') throw new PresetError('invalid-request', '请求体必须是对象')
  const source = /** @type {Record<string, any>} */ (body)
  const provider = typeof source.provider === 'string' ? source.provider.trim() : ''
  const model = typeof source.model === 'string' ? source.model.trim() : ''
  if (provider.length === 0 || model.length === 0) {
    throw new PresetError('invalid-request', '生成通道必须指定 provider 与 model')
  }
  const mode = source.mode === 'open' ? 'open' : 'closed'
  const budgetName = source.budget === 'short' || source.budget === 'long' ? source.budget : 'standard'
  const preset = BUDGETS[budgetName]
  const budget = {
    pairsMin: Number.isInteger(source.pairsMin) ? source.pairsMin : preset.pairsMin,
    pairsMax: Number.isInteger(source.pairsMax) ? source.pairsMax : preset.pairsMax,
    charsMin: Number.isInteger(source.charsMin) ? source.charsMin : preset.charsMin,
    charsMax: Number.isInteger(source.charsMax) ? source.charsMax : preset.charsMax,
  }
  if (budget.pairsMin < 1 || budget.pairsMax < budget.pairsMin || budget.charsMax < 200) {
    throw new PresetError('invalid-request', '预算参数不合理')
  }
  const goal = {
    start: clip(source.goal?.start ?? '', 1000),
    target: clip(source.goal?.target ?? '', 1000),
    forbidden: clip(source.goal?.forbidden ?? '', 1000),
  }
  if (goal.target.length === 0) throw new PresetError('invalid-request', '必须填写目标（写成后续一两轮可观察的行为）')
  const voiceSamples = Array.isArray(source.voice?.samples)
    ? source.voice.samples.filter((line) => typeof line === 'string' && line.trim().length > 0).map((line) => clip(line, 400))
    : []
  const cardText = typeof source.card === 'string' ? source.card : ''
  const { card, warnings } = parseCard(cardText, { format: source.cardFormat })
  return {
    provider,
    model,
    mode,
    budget,
    goal,
    voice: { samples: voiceSamples, mode: voiceSamples.length > 0 ? 'sample' : 'generic' },
    card,
    cardText,
    cardWarnings: warnings,
    name: typeof source.name === 'string' && source.name.trim().length > 0 ? source.name.trim() : '',
    maxTokens: Number.isInteger(source.maxTokens) && source.maxTokens > 0 ? source.maxTokens : DEFAULT_MAX_TOKENS[budgetName],
    temperature: typeof source.temperature === 'number' && source.temperature >= 0 && source.temperature <= 2 ? source.temperature : 0.9,
  }
}

/**
 * Decide which provider/model a generation request targets.
 * Explicit pairs win; a missing half is filled from the listing or the default
 * selection, and an unusable combination fails instead of silently switching.
 * @param {{provider?: string, model?: string}} request raw request fields.
 * @param {readonly unknown[]} providers listed provider ids (empty list = unknown, allow).
 * @param {readonly unknown[]} models listed model ids of the chosen provider.
 * @param {{provider: string, model: string} | null} fallback product default selection.
 * @returns {{provider: string, model: string, source: string}}
 */
export function resolveGenerationTarget(request, providers, models, fallback) {
  const trimmed = (value) => (typeof value === 'string' ? value.trim() : '')
  const provider = trimmed(/** @type {any} */ (request)?.provider)
  const model = trimmed(/** @type {any} */ (request)?.model)
  const listed = (list, value) => !Array.isArray(list) || list.length === 0 || list.includes(value)
  if (provider.length > 0 && model.length > 0) {
    if (!listed(providers, provider)) throw new PresetError('invalid-request', `未知的 provider：${provider}`)
    if (!listed(models, model)) throw new PresetError('invalid-request', `provider ${provider} 下没有模型 ${model}`)
    return { provider, model, source: 'request' }
  }
  if (provider.length === 0 && model.length === 0) {
    if (fallback === null || fallback === undefined) {
      throw new PresetError('invalid-request', '没有可用的默认模型，请手动选择 provider 与 model')
    }
    return { provider: fallback.provider, model: fallback.model, source: 'default' }
  }
  if (provider.length > 0) {
    if (!listed(providers, provider)) throw new PresetError('invalid-request', `未知的 provider：${provider}`)
    const first = Array.isArray(models) ? models[0] : undefined
    if (typeof first !== 'string' || first.length === 0) {
      throw new PresetError('invalid-request', `provider ${provider} 没有可用模型，请指定 model`)
    }
    return { provider, model: first, source: 'listed' }
  }
  if (fallback === null || fallback === undefined) {
    throw new PresetError('invalid-request', '只给了 model：当前没有默认 provider')
  }
  if (!listed(models, model)) throw new PresetError('invalid-request', `provider ${fallback.provider} 下没有模型 ${model}`)
  return { provider: fallback.provider, model, source: 'default-provider' }
}

/**
 * Normalize one pair sent back by the editor for a pure re-check. Canonical
 * pairs keep every block it can contain (tool-call/image records included, so
 * a round-trip never drops them) and their original text; legacy pairs take
 * the old trim route into canonical `{reasoning?, text}` blocks.
 */
function checkPair(pair, index) {
  const where = `第 ${index + 1} 对`
  if (!isRecord(pair)) throw new PresetError('invalid-request', `${where}不是对象`)
  if (!Object.hasOwn(pair, 'steps')) {
    const user = typeof pair.user === 'string' ? pair.user.trim() : ''
    const assistant = typeof pair.assistant === 'string' ? pair.assistant.trim() : ''
    if (user.length === 0 || assistant.length === 0) throw new PresetError('invalid-request', `${where}的 user/assistant 不能为空`)
    const thinking = typeof pair.thinking === 'string' ? pair.thinking.trim() : ''
    const blocks = []
    if (thinking.length > 0) blocks.push({ type: 'reasoning', text: thinking })
    blocks.push({ type: 'text', text: assistant })
    return { user, userImages: [], steps: [{ blocks }] }
  }
  if (typeof pair.user !== 'string' || pair.user.trim().length === 0) {
    throw new PresetError('invalid-request', `${where}的 user 不能为空`)
  }
  const userImages = pair.userImages === undefined ? [] : pair.userImages
  if (!Array.isArray(userImages)) throw new PresetError('invalid-request', `${where}的 userImages 必须是数组`)
  if (!Array.isArray(pair.steps) || pair.steps.length === 0) throw new PresetError('invalid-request', `${where}的 steps 不能为空`)
  let hasText = false
  const steps = pair.steps.map((step, stepIndex) => {
    if (!isRecord(step)) throw new PresetError('invalid-request', `${where}第 ${stepIndex + 1} 步不是对象`)
    if (!Array.isArray(step.blocks) || step.blocks.length === 0) {
      throw new PresetError('invalid-request', `${where}第 ${stepIndex + 1} 步的 blocks 不能为空`)
    }
    const blocks = step.blocks.map((block, blockIndex) => {
      if (!isRecord(block)) throw new PresetError('invalid-request', `${where}第 ${stepIndex + 1} 步第 ${blockIndex + 1} 块不是对象`)
      if (block.type === 'reasoning' || block.type === 'text') {
        if (typeof block.text !== 'string') throw new PresetError('invalid-request', `${where}第 ${stepIndex + 1} 步的 ${block.type} text 必须是字符串`)
        if (block.type === 'text') {
          if (block.text.trim().length === 0) throw new PresetError('invalid-request', `${where}第 ${stepIndex + 1} 步的 assistant text 不能为空`)
          hasText = true
        }
        return { type: block.type, text: block.text }
      }
      if (block.type === 'image' || block.type === 'tool-call') return structuredClone(block)
      throw new PresetError('invalid-request', `${where}第 ${stepIndex + 1} 步第 ${blockIndex + 1} 块的类型未知：${String(block.type)}`)
    })
    return { blocks }
  })
  if (!hasText) throw new PresetError('invalid-request', `${where}的 assistant text 不能为空`)
  return { user: pair.user, userImages: structuredClone(userImages), steps }
}

/**
 * Validate a re-check body: `{mode, budget, pairs, handoffUser, goal:{forbidden}, voice:{samples}}`.
 * Canonical pairs (as produced by v3) and legacy `{user, assistant, thinking}`
 * pairs are both accepted; `pairs` in the result is always canonical.
 * @param {unknown} body HTTP body of `POST /generate/check`.
 * @returns {{mode: 'closed'|'open', budget: object, pairs: {user: string, userImages: object[], steps: {blocks: object[]}[]}[], handoffUser: string|null, forbidden: string, samples: string[]}}
 */
export function readCheckRequest(body) {
  if (body === null || typeof body !== 'object') throw new PresetError('invalid-request', '请求体必须是对象')
  const source = /** @type {Record<string, any>} */ (body)
  if (!Array.isArray(source.pairs) || source.pairs.length === 0) throw new PresetError('invalid-request', 'pairs 不能为空')
  const pairs = source.pairs.map((pair, index) => checkPair(pair, index))
  const handoff = typeof source.handoffUser === 'string' ? source.handoffUser.trim() : ''
  if (handoff.includes('\n')) throw new PresetError('invalid-handoff', 'handoffUser 只能是单行')
  return {
    mode: source.mode === 'open' ? 'open' : 'closed',
    budget: { ...(BUDGETS[source.budget] ?? BUDGETS.standard) },
    pairs,
    handoffUser: handoff.length > 0 ? handoff : null,
    forbidden: clip(source.goal?.forbidden ?? '', 1000),
    samples: Array.isArray(source.voice?.samples)
      ? source.voice.samples.filter((line) => typeof line === 'string' && line.trim().length > 0).map((line) => clip(line, 400))
      : [],
  }
}

/**
 * Run the deterministic machine check for an already generated draft.
 * @param {unknown} body HTTP body of `POST /generate/check`.
 * @returns {{draft: {pairs: {user: string, userImages: object[], steps: {blocks: object[]}[]}[], handoffUser: string|null}, checks: object}}
 */
export function checkDraft(body) {
  const request = readCheckRequest(body)
  const draft = { pairs: request.pairs, handoffUser: request.handoffUser }
  const checks = machineCheck(draft, {
    mode: request.mode,
    budget: request.budget,
    forbidden: request.forbidden,
    samples: request.samples,
  })
  return { draft, checks }
}

/**
 * Turn a checked draft into a stored canonical preset shape (still needing store.upsert).
 * @param {object} input generation inputs and results.
 */
export function presetFromDraft(input) {
  const { draft, request, cardText, raw, provider, model, sampling } = input
  return validatePreset({
    name: request.name.length > 0 ? request.name : `生成的预设 ${new Date().toLocaleString('zh-CN')}`,
    pairs: draft.pairs,
    handoffUser: draft.handoffUser,
    origin: 'generated',
    userVoice: request.voice.mode,
    generation: {
      provider,
      model,
      sampling,
      goal: request.goal,
      cardHash: null,
      normalizedInput: null,
      rawAnswer: raw,
      schemaVersion: PRESET_SCHEMA_VERSION_STAMP,
      promptVersion: PROMPT_VERSION,
      createdAt: Date.now(),
    },
  })
}

/** Schema stamp kept separate so `presetFromDraft` stays readable. */
const PRESET_SCHEMA_VERSION_STAMP = 1
