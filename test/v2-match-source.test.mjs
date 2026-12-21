/**
 * Runtime-context classification for the request matcher.
 *
 * Role and `source.kind` decide what is Harness context. Text prefixes are only
 * a fallback for old fixtures/projections that carry no source kind. These
 * tests cover both the legacy plain-text matcher and the v2 expectedTail path.
 *
 * Run: node --test test/v2-match-source.test.mjs
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { classifyRequest, expectedSequence, isRuntimeContext, matchRequest } from '../match.js'

const REMINDER = '<system-reminder>\nCurrent DSH file policy: workspace-write.</system-reminder>'
const TIME = 'Time sampled while preparing turn 1, step 1: 2026-12-21T16:00:00+08:00[Asia/Hong_Kong]'

/** A one-block message fixture. */
function message(role, text, extra = {}) {
  return { ...(role === undefined ? {} : { role }), content: [{ type: 'text', text }], ...extra }
}

test('runtime context: system and developer rows are always context, regardless of source or text', () => {
  assert.equal(isRuntimeContext(message('system', 'ordinary words')), true)
  assert.equal(isRuntimeContext(message('developer', 'ordinary words', { source: { kind: 'user' } })), true)
  assert.equal(isRuntimeContext(message('system', REMINDER, { source: { kind: 'user' } })), true)
  assert.equal(isRuntimeContext(message('developer', '', { source: { kind: 'model' } })), true)
})

test('runtime context: assistant and tool rows are never dropped for a reminder-like prefix', () => {
  assert.equal(isRuntimeContext(message('assistant', REMINDER)), false)
  assert.equal(isRuntimeContext(message('assistant', TIME, { source: { kind: 'model', provider: 'p', model: 'm' } })), false)
  assert.equal(isRuntimeContext(message('assistant', REMINDER, { source: { kind: 'runtime-context' } })), false)
  assert.equal(isRuntimeContext(message('tool', TIME)), false)
  assert.equal(isRuntimeContext(message('tool', REMINDER, { toolCallId: 'call_1', source: { kind: 'tool', callId: 'call_1' } })), false)
  assert.equal(isRuntimeContext(message('tool', TIME, { source: { kind: 'user' } })), false)
})

test('runtime context: user-side projections with a source kind follow source.kind, not text', () => {
  // Real user input keeps its words even when they look exactly like injected context.
  assert.equal(isRuntimeContext(message('user', REMINDER, { source: { kind: 'user' } })), false)
  assert.equal(isRuntimeContext(message('user', TIME, { source: { kind: 'user' } })), false)
  assert.equal(isRuntimeContext(message(undefined, REMINDER, { id: 'm1', source: { kind: 'user' } })), false)
  // Non-user source kinds are runtime even when their text carries no prefix.
  assert.equal(isRuntimeContext(message('user', '工作区说明与时间上下文', { source: { kind: 'runtime-context' } })), true)
  assert.equal(isRuntimeContext(message('user', '某个插件注入的普通正文', { source: { kind: 'some-plugin' } })), true)
  assert.equal(isRuntimeContext(message('user', '', { source: { kind: 'unknown-extension' } })), true)
  assert.equal(isRuntimeContext(message(undefined, '角色卡注入', { id: 'm2', source: { kind: 'skill-invocation' } })), true)
  assert.equal(isRuntimeContext(message('user', TIME, { source: { kind: 'time-context' } })), true)
  assert.equal(isRuntimeContext(message('user', '空 kind', { source: { kind: '' } })), true)
})

test('runtime context: only messages without source.kind fall back to the historical prefixes', () => {
  // Legacy fixtures / role-less plain projections without source.kind.
  assert.equal(isRuntimeContext(message('user', REMINDER)), true)
  assert.equal(isRuntimeContext(message('user', TIME)), true)
  assert.equal(isRuntimeContext(message(undefined, REMINDER)), true)
  assert.equal(isRuntimeContext(message(undefined, TIME)), true)
  assert.equal(isRuntimeContext(message('user', REMINDER, { source: {} })), true)
  assert.equal(isRuntimeContext(message('user', TIME, { source: { kind: undefined } })), true)
  assert.equal(isRuntimeContext(message('user', REMINDER, { source: null })), true)
  assert.equal(isRuntimeContext(message('user', '我自己插一句')), false)
  assert.equal(isRuntimeContext(message(undefined, 'role-less plain text')), false)
  assert.equal(isRuntimeContext({ role: 'user', content: 'plain string content' }), false)
  assert.equal(isRuntimeContext(null), false)
})

test('v2 expectedTail: fallback filtering keeps prefixed user/assistant/tool text and drops sourced runtime rows', () => {
  const userText = '<system-reminder> 这是真实用户自己打的第一句'
  const assistantFirst = '<system-reminder> 助手正文第一段本来就这样开头'
  const assistantSecond = 'Time sampled while preparing turn 1, step 1: 助手正文里的时间戳句子'
  const toolText = 'Time sampled while preparing turn 9, step 9: 工具输出原文'
  const expectedTail = [
    { role: 'user', content: [{ type: 'text', text: userText }] },
    { role: 'assistant', content: [{ type: 'text', text: assistantFirst }, { type: 'text', text: assistantSecond }] },
    { role: 'tool', toolCallId: 'call_real', source: { kind: 'tool', callId: 'call_real' }, isError: false, content: [{ type: 'text', text: toolText }] },
  ]
  const task = { expectedTail, expectedUser: userText }
  const actual = [
    { role: 'system', source: { kind: 'user' }, content: [{ type: 'text', text: '系统提示即使来源标成 user 也不是对话' }] },
    { role: 'developer', content: [{ type: 'text', text: '普通开发者提示不带前缀' }] },
    { role: 'user', id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: userText }] },
    // New real shape: runtime reminder without either old text prefix.
    { role: 'user', id: 'ctx1', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '工作区上下文说明' }] },
    { role: 'assistant', id: 'a1', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: assistantFirst }, { type: 'text', text: assistantSecond }] },
    { role: 'tool', id: 't1', toolCallId: 'call_real', source: { kind: 'tool', callId: 'call_real' }, isError: false, content: [{ type: 'text', text: toolText }] },
    // Unknown plugin injection: ordinary text, non-user source kind.
    { role: 'user', id: 'inj1', source: { kind: 'unrecognized-plugin' }, content: [{ type: 'text', text: '未知插件插队的普通正文' }] },
    { role: 'user', id: 'inj2', source: { kind: 'goal' }, content: [{ type: 'text', text: TIME }] },
  ]
  assert.equal(classifyRequest(task, actual).verdict, 'match')
})

test('v2 expectedTail: lookalike assistant or tool rows are structural content, never dropped as reminders', () => {
  const userText = '真实用户这一轮的话'
  const task = { expectedTail: [{ role: 'user', content: [{ type: 'text', text: userText }] }], expectedUser: userText }
  assert.equal(classifyRequest(task, [message('user', userText)]).verdict, 'match')
  const strayAssistant = [message('user', userText), message('assistant', REMINDER, { source: { kind: 'model' } })]
  assert.equal(classifyRequest(task, strayAssistant).verdict, 'mismatch')
  const strayTool = [message('user', userText), message('tool', TIME, { source: { kind: 'tool', callId: 'call_x' } })]
  assert.equal(classifyRequest(task, strayTool).verdict, 'mismatch')
})

test('v2 expectedTail: ordinary unsourced user rows still fail closed; sourced non-user rows do not', () => {
  const userText = '真实用户这一轮的话'
  const expectedTail = [
    { role: 'user', content: [{ type: 'text', text: userText }] },
    { role: 'assistant', content: [{ type: 'text', text: '预设里的回复' }] },
  ]
  const task = { expectedTail, expectedUser: userText }
  const base = [message('user', userText, { source: { kind: 'user' } }), message('assistant', '预设里的回复', { source: { kind: 'model' } })]
  assert.equal(classifyRequest(task, base).verdict, 'match')
  // An ordinary unsourced user line typed in between/after is not runtime.
  assert.equal(classifyRequest(task, [...base, message('user', '用户自己又插了一句')]).verdict, 'mismatch')
  // A sourced non-user injection is runtime and is filtered in the fallback.
  assert.equal(classifyRequest(task, [base[0], message('user', '前台插件注入', { source: { kind: 'plugin-x' } }), base[1]]).verdict, 'match')
  // A real user row looks like a reminder but is still structural content.
  const remindUser = '<system-reminder> 用户真的这样打字'
  const remindTask = { expectedTail: [{ role: 'user', content: [{ type: 'text', text: remindUser }] }], expectedUser: remindUser }
  assert.equal(classifyRequest(remindTask, [message('user', remindUser, { source: { kind: 'user' } }), message('user', '运行时上下文没有前缀', { source: { kind: 'runtime-context' } })]).verdict, 'match')
})

test('legacy plain-text matcher keeps old fixtures and now survives prefixed assistant/user content in fallback', () => {
  const pairs = [
    { user: '<system-reminder> 我打字的时候喜欢加标签', assistant: '<system-reminder> 助手回复也这样开头' },
    { user: '第二句', assistant: '收到。' },
  ]
  assert.deepEqual(expectedSequence({ pairs, index: 0 }), [{ role: 'user', text: '<system-reminder> 我打字的时候喜欢加标签' }])
  // Old fieldless fixtures keep the prefix fallback.
  const oldTrailingReminder = [message('user', '旧 fixture 的用户行'), message('user', REMINDER)]
  assert.equal(classifyRequest({ pairs: [{ user: '旧 fixture 的用户行', assistant: '回复' }], index: 0 }, oldTrailingReminder).verdict, 'match')
  assert.equal(matchRequest({ pairs: [{ user: '旧 fixture 的用户行', assistant: '回复' }], index: 0 }, oldTrailingReminder).verdict, 'match')
  // Real sourced user projection with a prefixed literal line survives while trailing runtime rows are filtered.
  const firstTurn = [
    { content: [{ type: 'text', text: pairs[0].user }], id: 'm0', source: { kind: 'user' } },
    message('user', TIME, { id: 'm1' }),
  ]
  assert.equal(classifyRequest({ pairs, index: 0 }, firstTurn).verdict, 'match')
  const secondTurn = [
    { content: [{ type: 'text', text: pairs[0].user }], id: 'm0', source: { kind: 'user' } },
    message('user', '工作区上下文', { id: 'm1', source: { kind: 'runtime-context' } }),
    message('assistant', pairs[0].assistant, { source: { kind: 'model', provider: 'p', model: 'm' } }),
    { content: [{ type: 'text', text: pairs[1].user }], id: 'm2', source: { kind: 'user' } },
    message('user', TIME, { id: 'm3' }),
  ]
  assert.equal(classifyRequest({ pairs, index: 1 }, secondTurn).verdict, 'match')
  // A real user-sourced row that is not the expected content still fails closed.
  const hijacked = [message('user', '别的用户输入', { source: { kind: 'user' } })]
  assert.equal(classifyRequest({ pairs, index: 0 }, hijacked).verdict, 'not-ours')
})
