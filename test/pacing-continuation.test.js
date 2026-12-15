import test from 'node:test'
import assert from 'node:assert/strict'
import { createPacing } from '../kernel/pacing.js'
import { bootKernel, emitRaw, groupAtEvent, waitFor, GROUP_ID, MEMBER_QQ } from './helpers.mjs'

function setup() {
  let now = Date.now()
  const p = createPacing({ log: { info() {}, debug() {}, warn() {} }, state: { get: () => ({}) }, clock: () => now })
  const reply = { enabled: true, groups: [100], silenceEnabled: false, quietHours: { enabled: false }, continuation: { enabled: true, delayMs: 70000 } }
  p.apply({ reply })
  const ev = (messageId, qq = 12) => ({ chatKey: 'group:100', groupId: 100, isGroup: true, sender: { qq }, messageId, text: '嗯', stopReason: 'gate-wake:not-woken', _scratch: {} })
  const wake = (id, qq) => p.noteWake({ ...ev(id, qq), wake: { kind: 'keyword' } })
  wake(1)
  return { p, reply, ev, wake, advance: ms => { now += ms } }
}

test('仅同群同人，排除引用、点名别人、重复消息和冷却', () => {
  const { p, ev } = setup()
  for (const x of [ev(2, 13), { ...ev(2), chatKey: 'group:101' }, { ...ev(2), replyToId: 3 }, { ...ev(2), text: '@12345 好' }, { ...ev(2), stopReason: 'gate-wake:keyword-cooldown' }]) assert.equal(p.takeContinuation(x), false)
  const next = ev(3)
  assert.equal(p.takeContinuation(next), true)
  assert.equal(next.wake.kind, 'continuation')
  assert.equal(p.takeContinuation(ev(3)), false)
})

test('实际回复续期，旧回合不能延长新发言人的窗口，无消息不回看', () => {
  const { p, ev, wake, advance } = setup()
  let count = 0
  p.start({ onProactiveTurn: () => { count++ } })
  advance(20000)
  p.noteReplySent('group:100', { triggerMsgId: 1 })
  advance(60000)
  assert.ok(p.takeContinuation(ev(2)))
  wake(3, 13)
  assert.equal(p.takeContinuation(ev(4)), false)
  advance(30000)
  p.noteReplySent('group:100', { triggerMsgId: 2 })
  advance(41000)
  p.tickNow()
  assert.equal(p.takeContinuation(ev(5, 13)), false)
  assert.equal(count, 0)
  p.stop()
})

for (const patch of [{ enabled: false }, { continuation: { enabled: false } }, { groups: [] }]) {
  test(`关闭后再启用不恢复旧窗口 ${JSON.stringify(patch)}`, () => {
    const { p, reply, ev } = setup()
    p.apply({ reply: { ...reply, ...patch } })
    p.apply({ reply })
    assert.equal(p.takeContinuation(ev(2)), false)
  })
}

test('呼名无自动答应，合批内只处理一次，模型未回复时同人补充可入队', async t => {
  const h = await bootKernel({ config: { pacing: { merge: { enabled: true, waitMs: 80 }, reply: { enabled: true, groups: [GROUP_ID], quietHours: { enabled: false }, continuation: { enabled: true, delayMs: 70000 } } }, pluginConfig: { 'gate-wake': { keywords: ['小测试'] } } } })
  t.after(h.dispose)
  const send = (messageId, text) => emitRaw(h.kernel, groupAtEvent({ text, messageId, at: false, userId: MEMBER_QQ }))
  await send(601, '小测试')
  await send(602, '第一句补充')
  await waitFor(() => h.ctx._prompts.length === 1)
  assert.match(h.ctx._prompts[0].content[0].text, /第一句补充/)
  assert.equal(h.sent.length, 0)
  await send(603, '你是笨蛋')
  await waitFor(() => h.ctx._prompts.length === 2)
  const prompt = h.ctx._prompts[1].content[0].text
  assert.match(prompt, /本条消息ID 603/)
  assert.match(prompt, /续聊候选/)
  assert.ok(prompt.includes(`QQ:${MEMBER_QQ}`))
  assert.match(prompt, /你是笨蛋/)
})
