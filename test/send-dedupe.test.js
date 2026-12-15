import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createTurnSendDedupe } from '../kernel/send-dedupe.js'
import { createDeliver } from '../kernel/state-pipeline.js'

const first = '今天准备试做一盘饼干。'
const second = '烤箱需要提前预热十分钟。'
const setup = () => {
  const dedupe = createTurnSendDedupe(), turn = {}, calls = []
  const send = (text, target = 'group:10001', ctx = turn) => dedupe.send(ctx, target, text, async () => {
    calls.push(text)
    return { messageId: calls.length, target }
  })
  return { dedupe, turn, calls, send }
}

test('去重：全文后完整句、句后全文；新内容和句中子串不吞', async () => {
  const h = setup()
  await h.send(first + second)
  assert.equal((await h.send(first)).duplicate, true)
  assert.equal((await h.send(second)).duplicate, true)
  assert.equal((await h.send('需要提前预热十分钟。')).duplicate, undefined)
  assert.equal((await h.send(first + '明天再换另一种配方。')).duplicate, undefined)
  const reverse = setup()
  await reverse.send(first); await reverse.send(second)
  assert.equal((await reverse.send(first + second)).duplicate, true)
})

test('去重：并发同文和全文/句只发送一次', async () => {
  const h = setup()
  const results = await Promise.all([h.send(first + second), h.send(first + second), h.send(first)])
  assert.equal(h.calls.length, 1)
  assert.deepEqual(results.map((r) => r.messageId), [1, 1, 1])
  assert.equal(results[1].duplicate, true)
  assert.equal(results[2].duplicate, true)
})

test('去重：失败不留记录、并发队列失败后恢复、无消息id不留记录', async () => {
  const h = setup()
  const failed = h.dedupe.send(h.turn, 'group:10001', first, async () => { throw new Error('offline') })
  const next = h.send(first)
  await assert.rejects(failed, /offline/)
  assert.equal((await next).duplicate, undefined)
  const other = setup()
  await other.dedupe.send(other.turn, 'group:10001', first, async () => ({ messageId: null }))
  assert.equal((await other.send(first)).duplicate, undefined)
})

test('去重：空白/零宽归一、短句/跨轮/跨目标不拦', async () => {
  const h = setup()
  await h.send('hello  world。')
  assert.equal((await h.send('hello\u200b world。')).duplicate, true)
  assert.equal((await h.send('hello world。', 'group:20002')).duplicate, undefined)
  assert.equal((await h.send('hello world。', 'group:10001', {})).duplicate, undefined)
  await h.send('嗯。'); await h.send('嗯。')
  assert.equal(h.calls.length, 5)
})

test('去重：成功撤回的id可重发，其他消息仍去重', async () => {
  const h = setup()
  const sent = await h.send(first)
  await h.send(second)
  h.dedupe.forget(h.turn, sent.messageId)
  assert.equal((await h.send(first)).duplicate, undefined)
  assert.equal((await h.send(second)).duplicate, true)
})

test('单次出站：长文调用一次发送；相同内容仍由同轮去重', async () => {
  let calls = 0
  const text = `${first}${second}`
  const deliver = createDeliver({
    onebot: { sendMessage: async () => { calls += 1; return calls } },
    log: { info() {}, warn() {}, error() {} },
  })
  const dedupe = createTurnSendDedupe(), turn = {}
  const send = () => dedupe.send(turn, 'private:10001', text,
    () => deliver('private:10001', text, { turnCtx: turn }))

  const result = await send()
  assert.equal(calls, 1)
  assert.equal(result.text, text)
  assert.equal(result.split, undefined)
  assert.equal(result.parts, undefined)
  assert.equal((await send()).duplicate, true)
  assert.equal(calls, 1)
})
