/**
 * Unit checks for the parts of dsh-ai-voice-preset that do not need a live
 * agent: prefix matching, import parsing, validation and the preset store.
 *
 * Run: node --test test/logic.test.mjs
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, readFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { classifyRequest, matchRequest, expectedSequence } from '../match.js'
import { validatePreset, presetFromText, presetFromJson, summarize } from '../parse.js'
import { createStore } from '../store.js'

const PAIRS = [
  { user: '你今天怎么这么晚', assistant: '路上耽搁了一下。' },
  { user: '是不是又下雨了', assistant: '嗯，鞋都湿了。' },
]

test('expectedSequence: current index contributes user only after the first pair', () => {
  assert.deepEqual(expectedSequence({ pairs: PAIRS, index: 0 }), [{ role: 'user', text: '你今天怎么这么晚' }])
  assert.deepEqual(expectedSequence({ pairs: PAIRS, index: 1 }), [
    { role: 'user', text: '你今天怎么这么晚' },
    { role: 'assistant', text: '路上耽搁了一下。' },
    { role: 'user', text: '是不是又下雨了' },
  ])
})

test('matchRequest: matches the tail after pre-existing history', () => {
  const history = [
    { role: 'user', content: [{ type: 'text', text: '在吗' }] },
    { role: 'assistant', content: [{ type: 'text', text: '在。' }] },
  ]
  const tail = [{ role: 'user', content: [{ type: 'text', text: '你今天怎么这么晚' }] }]
  assert.equal(matchRequest({ pairs: PAIRS, index: 0 }, [...history, ...tail]).verdict, 'match')
})

test('matchRequest: normalizes whitespace but not content', () => {
  const messages = [{ role: 'user', content: [{ type: 'text', text: '  你今天怎么这么晚\n' }] }]
  assert.equal(matchRequest({ pairs: PAIRS, index: 0 }, messages).verdict, 'match')
  const changed = [{ role: 'user', content: [{ type: 'text', text: '你今天怎么这么早' }] }]
  const result = matchRequest({ pairs: PAIRS, index: 0 }, changed)
  assert.equal(result.verdict, 'mismatch')
})

test('matchRequest: rejects a request whose tail is not the last message', () => {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: '你今天怎么这么晚' }] },
    { role: 'assistant', content: [{ type: 'text', text: '另一句' }] },
  ]
  assert.equal(matchRequest({ pairs: PAIRS, index: 0 }, messages).verdict, 'mismatch')
})

test('matchRequest: rejects a short request', () => {
  assert.equal(matchRequest({ pairs: PAIRS, index: 1 }, []).verdict, 'mismatch')
  assert.equal(matchRequest({ pairs: PAIRS, index: 1 }, undefined).verdict, 'mismatch')
})

test('classifyRequest: a trailing runtime-context user message still matches', () => {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: '你今天怎么这么晚' }] },
    { role: 'user', content: [{ type: 'text', text: '<system-reminder>\nCurrent DSH file policy: workspace-write.</system-reminder>' }] },
  ]
  assert.equal(classifyRequest({ pairs: PAIRS, index: 0 }, messages).verdict, 'match')
})

test('classifyRequest: an unrelated call on the same session is not ours', () => {
  // Session-title generation and compaction ask the model with a different body.
  const titleCall = [
    { role: 'user', content: [{ type: 'text', text: '给这段对话起个标题' }] },
  ]
  assert.equal(classifyRequest({ pairs: PAIRS, index: 0 }, titleCall).verdict, 'not-ours')
  assert.equal(classifyRequest({ pairs: PAIRS, index: 0 }, undefined).verdict, 'not-ours')
})

test('classifyRequest: an assistant message after the expected block is a mismatch', () => {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: '你今天怎么这么晚' }] },
    { role: 'assistant', content: [{ type: 'text', text: '别的回复' }] },
  ]
  assert.equal(classifyRequest({ pairs: PAIRS, index: 0 }, messages).verdict, 'mismatch')
})

test('classifyRequest: the real role-less user projection plus a runtime reminder matches', () => {
  // Measured shape on DSH 0.2.2-rc.5: the claimed user line carries no `role`.
  const messages = [
    { role: 'system', content: [{ type: 'text', text: 'system prompt' }] },
    { content: [{ type: 'text', text: '你今天怎么这么晚' }], id: 'm1', source: { kind: 'user' } },
    { role: 'user', content: [{ type: 'text', text: '<system-reminder>\nfile policy</system-reminder>' }] },
  ]
  assert.equal(classifyRequest({ pairs: PAIRS, index: 0 }, messages).verdict, 'match')
})

test('classifyRequest: a runtime reminder between an injected pair still matches', () => {
  // Measured second-turn shape: the committed reminder sits between the pair.
  const messages = [
    { role: 'system', content: [{ type: 'text', text: 'system prompt' }] },
    { content: [{ type: 'text', text: '你今天怎么这么晚' }], id: 'm1', source: { kind: 'user' } },
    { role: 'user', content: [{ type: 'text', text: '<system-reminder>\nsession info</system-reminder>' }] },
    { role: 'assistant', content: [{ type: 'text', text: '路上耽搁了一下。' }] },
    { content: [{ type: 'text', text: '是不是又下雨了' }], id: 'm2', source: { kind: 'user' } },
  ]
  assert.equal(classifyRequest({ pairs: PAIRS, index: 1 }, messages).verdict, 'match')
})

test('classifyRequest: a past assistant message with a reasoning block still matches on its text', () => {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: PAIRS[0].user }] },
    {
      role: 'assistant',
      content: [
        { type: 'reasoning', text: '（他大概等急了）先别慌，就说路上雨大。' },
        { type: 'text', text: PAIRS[0].assistant },
      ],
    },
    { role: 'user', content: [{ type: 'text', text: PAIRS[1].user }] },
  ]
  assert.equal(classifyRequest({ pairs: PAIRS, index: 1 }, messages).verdict, 'match')
})

test('classifyRequest: a user line that looks like runtime context is not filtered away', () => {
  // Exact suffix match runs before filtering, so a user-authored reminder-shaped
  // line still counts as the expected pair and cannot be dropped.
  const task = {
    pairs: [{ user: '<system-reminder> 我打字的时候喜欢加标签', assistant: '收到。' }],
    index: 0,
  }
  const messages = [{ content: [{ type: 'text', text: '<system-reminder> 我打字的时候喜欢加标签' }], id: 'm1' }]
  assert.equal(classifyRequest(task, messages).verdict, 'match')
})

test('classifyRequest: a same-text message in the wrong position is a mismatch, not a match', () => {
  // Two identical user lines; only the suffix may count as this turn.
  const messages = [
    { content: [{ type: 'text', text: '你今天怎么这么晚' }], id: 'm1' },
    { role: 'assistant', content: [{ type: 'text', text: '路上耽搁了一下。' }] },
    { content: [{ type: 'text', text: '你今天怎么这么晚' }], id: 'm2' },
    { role: 'assistant', content: [{ type: 'text', text: '别的话' }] },
  ]
  assert.equal(classifyRequest({ pairs: PAIRS, index: 0 }, messages).verdict, 'mismatch')
})

test('classifyRequest: a developer message after the expected user line still matches', () => {
  // Observed in a real session: the runtime context can trail the user line as a
  // developer row instead of a user reminder.
  const messages = [
    { role: 'developer', content: [{ type: 'text', text: '' }] },
    { content: [{ type: 'text', text: '你今天怎么这么晚' }], id: 'm1', source: { kind: 'user' } },
    { role: 'developer', content: [{ type: 'text', text: '' }] },
  ]
  assert.equal(classifyRequest({ pairs: PAIRS, index: 0 }, messages).verdict, 'match')
})

test('classifyRequest: a plain-text time-sampled context line after the user line still matches', () => {
  // Measured in a UI-created session: the trailing runtime context is not always
  // wrapped in <system-reminder>.
  const messages = [
    { role: 'user', content: [{ type: 'text', text: '<system-reminder>\nworkspace instructions</system-reminder>' }] },
    { role: 'user', content: [{ type: 'text', text: '<system-reminder>\nsession info</system-reminder>' }] },
    { content: [{ type: 'text', text: '你今天怎么这么晚' }], id: 'm1', source: { kind: 'user' } },
    {
      role: 'user',
      content: [{ type: 'text', text: 'Time sampled while preparing turn 1, step 1: 2026-11-26T21:28:00+08:00[Asia/Hong_Kong]' }],
    },
  ]
  assert.equal(classifyRequest({ pairs: PAIRS, index: 0 }, messages).verdict, 'match')
})

test('classifyRequest: an unrecognized trailing user line still fails closed', () => {
  const messages = [
    { content: [{ type: 'text', text: '你今天怎么这么晚' }], id: 'm1' },
    { role: 'user', content: [{ type: 'text', text: '我自己插一句' }] },
  ]
  assert.equal(classifyRequest({ pairs: PAIRS, index: 0 }, messages).verdict, 'mismatch')
})

test('presetFromText: parses role prefixes and continuation lines', () => {
  const text = ['用户: 回来了吗', '我: 刚到楼下', '助手: 上来吧', '  门没锁'].join('\n')
  const { preset, warnings } = presetFromText(text, { name: '回家' })
  assert.equal(preset.pairs.length, 1)
  assert.equal(preset.pairs[0].user, '回来了吗\n刚到楼下')
  assert.equal(preset.pairs[0].assistant, '上来吧\n门没锁')
  assert.equal(preset.handoffUser, null)
  assert.equal(warnings.length, 1, 'two consecutive user messages merge with a warning')
})

test('presetFromText: reports an unlabeled first line instead of guessing silently', () => {
  const { warnings } = presetFromText('随便说说\n助手: 嗯。')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /第一行没有角色标注/u)
})

test('presetFromText: drops a trailing user line with a warning', () => {
  const { preset, warnings } = presetFromText('用户: 一\n助手: 二\n用户: 三')
  assert.equal(preset.pairs.length, 1)
  assert.match(warnings.join(' '), /没有对应的助手回复/u)
})

test('presetFromJson: bare pair array becomes a preset', () => {
  const { preset, warnings } = presetFromJson([{ user: 'a', assistant: 'b' }])
  assert.equal(preset.pairs.length, 1)
  assert.equal(warnings.length, 1)
  assert.equal(preset.pairs[0].thinking, '')
})

test('validatePreset: thinking is optional, trimmed, typed and counted toward the total limit', () => {
  const legacy = validatePreset({ name: 'x', pairs: [{ user: 'a', assistant: 'b' }] })
  assert.deepEqual(legacy.pairs[0], { user: 'a', assistant: 'b', thinking: '' })
  const withThinking = validatePreset({
    name: 'x',
    pairs: [
      { user: 'a', assistant: 'b', thinking: '  他来了……先别抬头。  ' },
      { user: 'c', assistant: 'd', thinking: null },
    ],
  })
  assert.equal(withThinking.pairs[0].thinking, '他来了……先别抬头。')
  assert.equal(withThinking.pairs[1].thinking, '')
  assert.throws(
    () => validatePreset({ name: 'x', pairs: [{ user: 'a', assistant: 'b', thinking: 1 }] }),
    /thinking 必须是字符串/u,
  )
  assert.throws(
    () => validatePreset({ name: 'x', pairs: [{ user: 'a', assistant: 'b', thinking: '心里话' }] }, { maxChars: 4 }),
    /超过上限/u,
  )
  const summary = summarize(withThinking)
  assert.equal(summary.thinkingCount, 1)
  assert.equal(summary.charCount, 2 + 2 + [...withThinking.pairs[0].thinking].length)
})

test('presetFromJson: a preset object keeps thinking on import', () => {
  const { preset } = presetFromJson({
    name: 'x',
    pairs: [{ user: 'a', assistant: 'b', thinking: '（犹豫了一下）还是说出口吧。' }],
  })
  assert.equal(preset.pairs[0].thinking, '（犹豫了一下）还是说出口吧。')
})

test('validatePreset: rejects empty sides, empty pairs and oversized presets', () => {
  assert.throws(() => validatePreset({ name: 'x', pairs: [] }), /至少要有一对/u)
  assert.throws(() => validatePreset({ name: 'x', pairs: [{ user: ' ', assistant: 'b' }] }), /不能为空/u)
  assert.throws(() => validatePreset({ name: 'x', pairs: PAIRS }, { maxChars: 5 }), /超过上限/u)
})

test('validatePreset: keeps handoffUser single-line and derives open mode in the summary', () => {
  const open = validatePreset({ name: 'o', pairs: PAIRS, handoffUser: '那我上来了' })
  assert.equal(summarize(open).mode, 'open')
  const closed = validatePreset({ name: 'c', pairs: PAIRS })
  assert.equal(summarize(closed).mode, 'closed')
  assert.throws(() => validatePreset({ name: 'o', pairs: PAIRS, handoffUser: '一\n二' }), /单条消息/u)
})

test('store: upsert, list, remove and a .bak of the previous file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ai-voice-preset-'))
  const store = createStore({ dir })
  const first = validatePreset({ name: 'one', pairs: PAIRS })
  await store.upsert(first)
  await store.upsert(validatePreset({ name: 'two', pairs: PAIRS }))
  assert.deepEqual((await store.list()).map((preset) => preset.name), ['two', 'one'])
  assert.equal((await store.get(first.id)).name, 'one')
  assert.equal(await store.remove(first.id), true)
  assert.equal(await store.remove('missing'), false)
  assert.equal((await store.list()).length, 1)
  const files = await readdir(dir)
  assert.ok(files.includes('presets.json'), 'presets.json written')
  assert.ok(files.includes('presets.json.bak'), 'a backup of the previous state is kept')
})

test('store: a corrupt file is never overwritten', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ai-voice-preset-'))
  const file = join(dir, 'presets.json')
  await writeFile(file, '{ not json', 'utf8')
  const store = createStore({ dir })
  await assert.rejects(() => store.list(), /不是合法 JSON/u)
  await assert.rejects(() => store.upsert(validatePreset({ name: 'x', pairs: PAIRS })), /不是合法 JSON/u)
  assert.equal(await readFile(file, 'utf8'), '{ not json', 'the broken file keeps its bytes')
})

test('store: a newer schemaVersion is refused instead of guessed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ai-voice-preset-'))
  const file = join(dir, 'presets.json')
  await writeFile(file, JSON.stringify({ schemaVersion: 99, presets: [] }), 'utf8')
  const store = createStore({ dir })
  await assert.rejects(() => store.list(), /高于本插件支持的/u)
})
