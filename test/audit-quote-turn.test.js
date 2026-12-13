/**
 * 回归：引用目标必须绑定到「真正在跑的那一轮 DSH 回合」。
 *
 * 历史 bug：A 聊完一轮后 B/C 唤醒机器人，回复却引用了 A。
 * 根因是锚在 prompt admission 时就被 pop，出站只能回退 activeTurns / 最后一个提交的回合。
 * 现在出站由真实 user/message 的 source.rpcId 匹配 prompt.requestId；不按队首猜归属。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { Pipeline, currentTurn, turnStore } from '../kernel/state-pipeline.js'
import { createTurnContext } from '../contracts.js'
import { bootKernel, startPrompt, endPrompt, emitRaw, groupAtEvent, waitFor, ADMIN_QQ, GROUP_ID } from './helpers.mjs'

const quiet = { info() {}, debug() {}, warn() {}, error() {} }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function boot(t, { quoteAfterMsgs = 1 } = {}) {
  const h = await bootKernel({
    config: {
      pacing: { merge: { enabled: false } },
      outbound: { quoteAfterMsgs },
      pluginConfig: {
        'link-parser': { enabled: false },
        'persona-voice': { splitReplyEnabled: false, quoteEnforce: false },
        'gate-wake': { adminQq: ADMIN_QQ },
      },
    },
  })
  t.after(() => h.dispose())
  return h
}

test('出站引用跟随真实 user/message：A 生成中 B/C 已提交，A 仍引 A；轮末才换人', async (t) => {
  const h = await boot(t)
  const send = h.ctx._registeredTools.get('mcp__qq__send_message')
  const prompts = []
  h.ctx.setPromptHandler(async (req) => {
    prompts.push(req)
  })

  // A 唤醒并 admission（注意：不触发 turn/start —— 模拟 DSH 还没开始跑）
  await emitRaw(h.kernel, groupAtEvent({ text: 'A', messageId: 1001 }))
  await waitFor(() => prompts.length >= 1, { label: 'A prompt' })
  const sid = prompts[0].sessionId

  // A 还没开始跑时，B/C 也提交了（旧实现会把映射覆盖成 C）
  await emitRaw(h.kernel, groupAtEvent({ text: 'B', messageId: 1002 }))
  await emitRaw(h.kernel, groupAtEvent({ text: 'C', messageId: 1003 }))
  await waitFor(() => prompts.length >= 3, { label: 'B/C prompt' })

  // A 的回合真正开始 → 工具执行应认 A
  startPrompt(h.ctx, prompts[0])
  await send.execute({ target: `group:${GROUP_ID}`, text: 'reply-A' }, { agent: { session: { id: sid } } })
  assert.ok(h.sent.at(-1).wire.includes('[CQ:reply,id=1001]'), `A 回复应引 A：${h.sent.at(-1).wire}`)

  // A 轮结束解除绑定，B 开始后回复引 B。
  endPrompt(h.ctx, prompts[0])
  startPrompt(h.ctx, prompts[1])
  await send.execute({ target: `group:${GROUP_ID}`, text: 'reply-B' }, { agent: { session: { id: sid } } })
  assert.ok(h.sent.at(-1).wire.includes('[CQ:reply,id=1002]'), `B 回复应引 B：${h.sent.at(-1).wire}`)

  // B 轮结束；C 开始，先来一条 D 插话再回
  endPrompt(h.ctx, prompts[1])
  startPrompt(h.ctx, prompts[2])
  await emitRaw(h.kernel, groupAtEvent({ text: 'D', messageId: 1004, at: false }))
  await sleep(20)
  await send.execute({ target: `group:${GROUP_ID}`, text: 'reply-C' }, { agent: { session: { id: sid } } })
  assert.ok(h.sent.at(-1).wire.includes('[CQ:reply,id=1003]'), `C 回复应引 C：${h.sent.at(-1).wire}`)

  // C 轮结束；之后普通命令/出站没有回合上下文 → 不许再挂旧引用
  endPrompt(h.ctx, prompts[2])
  await emitRaw(h.kernel, groupAtEvent({ text: '/help', messageId: 1005 }))
  await waitFor(() => h.sent.length >= 4, { label: '/help 回复' })
  assert.equal(h.sent.at(-1).wire.includes('[CQ:reply'), false, `/help 不应引用上一轮：${h.sent.at(-1).wire}`)
})

test('超过五轮排队及长回合：引用只认本轮，不被队列容量或TTL挤掉', async (t) => {
  const h = await boot(t)
  const send = h.ctx._registeredTools.get('mcp__qq__send_message')
  for (let i = 0; i < 7; i += 1) {
    await emitRaw(h.kernel, groupAtEvent({ text: `消息${i}`, messageId: 3001 + i }))
  }
  await waitFor(() => h.ctx._prompts.length === 7, { label: '七轮准入' })
  const sid = h.ctx._prompts[0].sessionId
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  startPrompt(h.ctx, h.ctx._prompts[0])
  t.mock.timers.tick(6 * 60000)
  await send.execute({ target: `group:${GROUP_ID}`, text: '长回合回复' }, { agent: { session: { id: sid } } })
  assert.match(h.sent.at(-1).wire, /\[CQ:reply,id=3001\]/)
  assert.equal(h.kernel.turnBySession.get(sid).triggerMsgId, 3001)
  endPrompt(h.ctx, h.ctx._prompts[0])
  assert.equal(h.kernel.turnBySession.has(sid), false)
  startPrompt(h.ctx, h.ctx._prompts[1])
  await send.execute({ target: `group:${GROUP_ID}`, text: '下一轮回复' }, { agent: { session: { id: sid } } })
  assert.match(h.sent.at(-1).wire, /\[CQ:reply,id=3002\]/)
})

test('准入失败后清理待启动回合，且不占用本线', async (t) => {
  const h = await boot(t)
  h.ctx.setPromptHandler(async () => { throw new Error('boom') })
  await emitRaw(h.kernel, groupAtEvent({ text: '失败', messageId: 2001 }))
  await waitFor(() => h.sent.length >= 1, { label: '错误兜底出站' })
  const sid = h.ctx._prompts[0].sessionId
  assert.equal(h.kernel.pendingTurns.has(sid), false)
  assert.equal(h.kernel.turnBySession.has(sid), false)
  assert.equal(h.kernel.activeTurns.has(`group:${GROUP_ID}`), false)
})

for (const quoteAfterMsgs of [2, 0]) {
  test(`出站按唤醒后的插话数应用自动引用门槛 ${quoteAfterMsgs}`, async (t) => {
    const h = await boot(t, { quoteAfterMsgs })
    const target = `group:${GROUP_ID}`
    await emitRaw(h.kernel, groupAtEvent({ text: '唤醒', messageId: 2101 }))
    const req = h.ctx._prompts[0]
    startPrompt(h.ctx, req)
    const send = h.ctx._registeredTools.get('mcp__qq__send_message')
    const exec = { agent: { session: { id: req.sessionId } } }

    await emitRaw(h.kernel, groupAtEvent({ text: '第一次插话', messageId: 2102, at: false }))
    await send.execute({ target, text: '第一句回复' }, exec)
    assert.doesNotMatch(h.sent.at(-1).wire, /\[CQ:reply/)

    await emitRaw(h.kernel, groupAtEvent({ text: '第二次插话', messageId: 2103, at: false }))
    await send.execute({ target, text: '第二句回复' }, exec)
    if (quoteAfterMsgs === 0) assert.doesNotMatch(h.sent.at(-1).wire, /\[CQ:reply/)
    else assert.match(h.sent.at(-1).wire, /\[CQ:reply,id=2101\]/)
    endPrompt(h.ctx, req)
  })
}

test('真实输入按 requestId 非 FIFO 选轮：先 C 再 A/B，各自引用不串位', async (t) => {
  const h = await boot(t)
  for (const [i, text] of ['A', 'B', 'C'].entries()) await emitRaw(h.kernel, groupAtEvent({ text, messageId: 9001 + i }))
  await emitRaw(h.kernel, groupAtEvent({ text: '插话', messageId: 9004, at: false }))
  const send = h.ctx._registeredTools.get('mcp__qq__send_message')
  const sid = h.ctx._prompts[0].sessionId
  assert.equal(new Set(h.ctx._prompts.map((req) => req.requestId)).size, 3, '每个 admission 必须有唯一 requestId')
  for (const index of [2, 0, 1]) {
    const req = h.ctx._prompts[index]
    startPrompt(h.ctx, req)
    assert.equal(h.kernel.turnBySession.get(sid).triggerMsgId, 9001 + index)
    await send.execute({ target: `group:${GROUP_ID}`, text: `实际轮 ${index}` }, { agent: { session: { id: sid } } })
    assert.match(h.sent.at(-1).wire, new RegExp(`\\[CQ:reply,id=${9001 + index}\\]`))
    endPrompt(h.ctx, req)
  }
  assert.equal(h.kernel.pendingTurns.has(sid), false)
})

test('取消排队中的 B 后，C 和 D 仍按真实输入绑定', async (t) => {
  const h = await boot(t)
  const target = `group:${GROUP_ID}`
  for (const [i, text] of ['A', 'B', 'C', 'D'].entries()) {
    await emitRaw(h.kernel, groupAtEvent({ text, messageId: 6001 + i }))
  }
  await waitFor(() => h.ctx._prompts.length === 4, { label: 'A/B/C/D 准入' })
  const [a, b, c, d] = h.ctx._prompts
  const sid = a.sessionId
  const send = h.ctx._registeredTools.get('mcp__qq__send_message')
  const exec = { agent: { session: { id: sid } } }
  startPrompt(h.ctx, a, { turn: 41 })
  const queuedB = { role: 'user', id: 'queued-B', source: { kind: 'user', rpcId: b.requestId }, content: b.content }
  h.ctx.emit('session/event', { id: sid }, {
    type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [queuedB] },
  })
  h.ctx.emit('session/event', { id: sid }, {
    type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' },
  })
  h.ctx.emit('agent/inbox/discarded', { agent: { session: { id: sid } }, message: queuedB })
  assert.equal(h.kernel.turnBySession.get(sid).triggerMsgId, 6001, '取消 B 不影响正在跑的 A')
  assert.equal((h.kernel.pendingTurns.get(sid) || []).some((turn) => turn.triggerMsgId === 6002), false, '取消的 B 不留 pending')
  endPrompt(h.ctx, a)
  startPrompt(h.ctx, c, { turn: 42 })
  await send.execute({ target, text: '实际回复 C' }, exec)
  assert.match(h.sent.at(-1).wire, /\[CQ:reply,id=6003\]/)
  assert.equal(h.kernel.turnBySession.get(sid).triggerMsgId, 6003)
  endPrompt(h.ctx, c)
  startPrompt(h.ctx, d, { turn: 43 })
  await emitRaw(h.kernel, groupAtEvent({ text: 'D 后插话', messageId: 6005, at: false }))
  await send.execute({ target, text: '实际回复 D' }, exec)
  assert.match(h.sent.at(-1).wire, /\[CQ:reply,id=6004\]/)
  endPrompt(h.ctx, d)
  assert.equal(h.kernel.pendingTurns.has(sid), false)
})

for (const source of [{ kind: 'user', rpcId: 'GUI-unrelated-request' }, { kind: 'user' }]) {
  test(`GUI 未知输入不偷取 pending、不自动引用或使用旧 ALS（rpcId=${source.rpcId || 'missing'}）`, async (t) => {
    const h = await boot(t)
    const target = `group:${GROUP_ID}`
    await emitRaw(h.kernel, groupAtEvent({ text: 'QQ 待处理', messageId: 7001 }))
    await emitRaw(h.kernel, groupAtEvent({ text: '旁观插话', messageId: 7002, at: false }))
    const req = h.ctx._prompts[0]
    const sid = req.sessionId
    h.ctx.emit('session/event', { id: sid }, { type: 'turn/start', data: { turn: 81 } })
    assert.equal(h.kernel.turnBySession.has(sid), false, 'start 本身不得绑定 FIFO 队首')
    h.ctx.emit('session/event', { id: sid }, {
      type: 'user/message', data: { role: 'user', id: 'GUI-message', source, content: [{ type: 'text', text: 'GUI 输入' }] },
    })
    assert.equal(h.kernel.turnBySession.has(sid), false)
    assert.equal(h.kernel.pendingTurns.get(sid).length, 1, '未知 GUI 输入不能消费 QQ pending')
    const stale = createTurnContext({ chatKey: target, isGroup: true, messageId: 999, wake: { kind: 'at' }, sender: { qq: 1 }, _scratch: {} })
    const send = h.ctx._registeredTools.get('mcp__qq__send_message')
    await turnStore.run(stale, () => send.execute({ target, text: 'GUI 回复' }, { agent: { session: { id: sid } } }))
    assert.doesNotMatch(h.sent.at(-1).wire, /\[CQ:reply/)
    h.ctx.emit('session/event', { id: sid }, { type: 'turn/end', data: { turn: 81, reason: 'completed' } })
    startPrompt(h.ctx, req, { turn: 82 })
    await send.execute({ target, text: 'QQ 正常回复' }, { agent: { session: { id: sid } } })
    assert.match(h.sent.at(-1).wire, /\[CQ:reply,id=7001\]/)
    endPrompt(h.ctx, req)
  })
}

test('真实 turn 坐标隔离结束事件：迟到的旧 end 不清除新轮', async (t) => {
  const h = await boot(t)
  for (const [i, text] of ['A', 'B', 'C'].entries()) await emitRaw(h.kernel, groupAtEvent({ text, messageId: 8001 + i }))
  const [a, b] = h.ctx._prompts
  const sid = a.sessionId
  startPrompt(h.ctx, a, { turn: 91 })
  endPrompt(h.ctx, a)
  startPrompt(h.ctx, b, { turn: 92 })
  endPrompt(h.ctx, a)
  assert.equal(h.kernel.turnBySession.get(sid).triggerMsgId, 8002, '旧 turn=91 end 不应清除 turn=92')
  await h.ctx._registeredTools.get('mcp__qq__send_message').execute({ target: `group:${GROUP_ID}`, text: 'B 回复' }, { agent: { session: { id: sid } } })
  assert.match(h.sent.at(-1).wire, /\[CQ:reply,id=8002\]/)
  endPrompt(h.ctx, b)
  assert.equal(h.kernel.turnBySession.has(sid), false)
})

// ─────────────────────────────────────────────────────────────────────────────
// 2026-11-05 回归：ALS 泄漏导致排队轮全部引用第一轮唤醒
// 根因：Pipeline.run 把 terminal 包在 turnStore.run 里 → pacing.submit 在其中排等待槽定时器
//       → Node 定时器 / DSH agent 长期循环继承旧 store → 排队轮的工具认成第一轮。
// ─────────────────────────────────────────────────────────────────────────────

test('Pipeline.run 的 terminal 不在 ALS 里跑（切断等待槽定时器/DSH 循环继承旧上下文）', async () => {
  const pipeline = new Pipeline({ log: quiet })
  const ev = {
    chatKey: 'private:1', isGroup: false, sender: { qq: 1 }, text: 'x',
    wake: { kind: 'private' }, hint: [], _scratch: {}, images: [],
  }
  let seen = 'unset'
  await pipeline.run(ev, () => { seen = currentTurn() })
  assert.equal(seen, null, 'terminal 执行时不应带任何 turnCtx 的 ALS store')
  assert.ok(ev.turnCtx, 'TurnContext 仍要挂到事件上供后续使用')
})

test('排队轮引用：工具执行时残留的旧 ALS 不能抢走本轮身份', async (t) => {
  const h = await boot(t)
  const send = h.ctx._registeredTools.get('mcp__qq__send_message')
  await emitRaw(h.kernel, groupAtEvent({ text: 'A', messageId: 4001 }))
  await waitFor(() => h.ctx._prompts.length >= 1, { label: 'A prompt' })
  const sid = h.ctx._prompts[0].sessionId
  startPrompt(h.ctx, h.ctx._prompts[0])
  // 本轮期间群里又插了一句 → 满足自动引用阈值（arrivals ≥ 1）
  await emitRaw(h.kernel, groupAtEvent({ text: '插话', messageId: 4002, at: false }))

  // 模拟 DSH agent 循环里残留的"上一轮"上下文
  const stale = createTurnContext({
    chatKey: `group:${GROUP_ID}`, isGroup: true, messageId: 999,
    wake: { kind: 'at' }, sender: { qq: 1 }, _scratch: {},
  })
  await turnStore.run(stale, () => send.execute(
    { target: `group:${GROUP_ID}`, text: '回复' },
    { agent: { session: { id: sid } } },
  ))
  assert.match(h.sent.at(-1).wire, /\[CQ:reply,id=4001\]/, `应引本轮 4001，实际：${h.sent.at(-1).wire}`)
})

test('等待槽排队：连续多轮各自引用自己的唤醒，不串到第一轮', async (t) => {
  const h = await bootKernel({
    config: {
      pacing: { merge: { enabled: true, waitMs: 40 } },
      outbound: { quoteAfterMsgs: 1 },
      pluginConfig: {
        'link-parser': { enabled: false },
        'persona-voice': { splitReplyEnabled: false, quoteEnforce: false },
        'gate-wake': { adminQq: ADMIN_QQ },
      },
    },
  })
  t.after(() => h.dispose())
  const send = h.ctx._registeredTools.get('mcp__qq__send_message')
  for (const [i, text] of ['第一问', '第二问', '第三问'].entries()) {
    await emitRaw(h.kernel, groupAtEvent({ text, messageId: 5001 + i }))
  }
  await waitFor(() => h.ctx._prompts.length >= 3, { label: '三轮准入' })
  // 三轮之后群里又来一句 → 每轮都比基线多出插话，满足自动引用阈值
  await emitRaw(h.kernel, groupAtEvent({ text: '插一句', messageId: 5004, at: false }))
  const sid = h.ctx._prompts[0].sessionId
  for (let i = 0; i < 3; i += 1) {
    startPrompt(h.ctx, h.ctx._prompts[i])
    await send.execute({ target: `group:${GROUP_ID}`, text: `回复${i}` }, { agent: { session: { id: sid } } })
    assert.match(
      h.sent.at(-1).wire,
      new RegExp(`\\[CQ:reply,id=${5001 + i}\\]`),
      `第 ${i + 1} 轮应引自己的唤醒，实际：${h.sent.at(-1).wire}`,
    )
    endPrompt(h.ctx, h.ctx._prompts[i])
  }
})
