import test from 'node:test'
import assert from 'node:assert/strict'
import { createAdminEndpoints } from '../admin/endpoints.js'
import { turnStore } from '../kernel/state-pipeline.js'
import { bootKernel, emitRaw, groupAtEvent, privateEvent, startPrompt, waitFor, GROUP_ID, MEMBER_QQ } from './helpers.mjs'

const groupKey = `group:${GROUP_ID}`
const waitMs = 10_000
const promptText = (request) => request.content[0].text
const historyRow = (message_id, text, time = Math.floor(Date.now() / 1000)) => ({
  message_id, time, sender: { user_id: MEMBER_QQ, nickname: '群友' }, message: text,
})

async function fixture(t, merge = false) {
  const h = await bootKernel({ config: {
    pacing: { merge: { enabled: merge, waitMs }, reply: { enabled: false } },
    outbound: { groupContextCount: 5 },
    pluginConfig: { 'gate-wake': { callAck: false }, stickers: { enabled: false }, 'group-memory': { accumulateEnabled: false } },
  } })
  t.after(h.dispose)
  // 像 WS 回调一样，前一帧返回的 Promise 仍挂起时也可接收后一帧。
  h.receive = (raw) => Promise.all([...h.kernel.onebot.handlers].map((handler) => handler(raw)))
  return h
}

function groupMessage(text, messageId, options = {}) {
  return groupAtEvent({ text, messageId, ...options })
}

function contextBlock(request) {
  return promptText(request).split('[群聊上文]\n')[1] || ''
}

test('同群按收包顺序唤醒，独立引用查询和其他会话可并行', async (t) => {
  const h = await fixture(t)
  const slowQuote = Promise.withResolvers()
  t.after(() => slowQuote.resolve())
  const reads = []
  const wakes = []
  h.kernel.onebot.msgById = async (id) => {
    reads.push(String(id))
    if (String(id) === '-90') await slowQuote.promise
    return { sender: { user_id: h.kernel.onebot.selfId }, message: `引用 ${id}` }
  }
  h.kernel.pipeline.use('wake', (ev) => wakes.push([ev.messageId, ev.wake?.kind]), { order: 90 })
  const first = h.receive(groupMessage('先来的引用', -11, { at: false, replyTo: -90 }))
  const second = h.receive(groupMessage('后来的引用', -12, { at: false, replyTo: -91 }))
  const other = h.receive(privateEvent({ text: '另一条会话先完成', messageId: 13 }))
  try {
    await other
    await waitFor(() => reads.length === 2, { label: '两条引用并行反查' })
    assert.deepEqual(reads, ['-90', '-91'])
    assert.deepEqual(wakes, [[13, 'private']])
    assert.equal(h.ctx._prompts.length, 1)
  } finally {
    slowQuote.resolve()
    await Promise.all([first, second])
  }
  assert.deepEqual(wakes, [[13, 'private'], [-11, 'quote'], [-12, 'quote']])
  assert.deepEqual(reads, ['-90', '-91'], '唤醒、被引正文与转发复用同一次反查')
  assert.match(promptText(h.ctx._prompts[1]), /本条消息ID -11/)
  assert.match(promptText(h.ctx._prompts[2]), /本条消息ID -12/)
})

test('群旧批次先封批，入站不等历史与 DSH 准入，后轮从已提交游标续读', async (t) => {
  const h = await fixture(t, true)
  const slowHistory = Promise.withResolvers()
  const slowAdmission = Promise.withResolvers()
  const rows = [
    historyRow(-900, '第一条上文'), historyRow(-10, '第一问'), historyRow(310, '合批补充'),
    historyRow(-901, '第二条上文'), historyRow(-1, '第二问'), historyRow(-77, '第三问'),
  ]
  let historyReads = 0
  h.kernel.onebot.groupHistory = async () => {
    if (++historyReads === 1) await slowHistory.promise
    return rows
  }
  h.ctx.setPromptHandler(async (req) => {
    if (promptText(req).includes('本条消息ID -10')) await slowAdmission.promise
  })
  await h.receive(groupMessage('第一问', -10))
  await h.receive(groupMessage('合批补充', 310, { at: false, userId: MEMBER_QQ }))
  await h.receive(groupMessage('第二问', -1))
  const third = h.receive(groupMessage('第三问', -77))
  try {
    await waitFor(() => historyReads === 1)
    assert.equal(h.ctx._prompts.length, 0)
    slowHistory.resolve()
    await waitFor(() => h.ctx._prompts.length === 1)
    assert.equal(historyReads, 1)
    assert.equal(h.kernel.state.get(groupKey).lastContextId, null, 'DSH 尚未确认准入')
    const [first] = h.ctx._prompts
    assert.match(promptText(first), /第一问.*\n.*合批补充/)
    assert.match(contextBlock(first), /第一条上文/)
    assert.doesNotMatch(contextBlock(first), /第一问|合批补充|第二条上文/)
  } finally {
    slowHistory.resolve()
    slowAdmission.resolve()
    await third
  }
  const [first, second, last] = h.ctx._prompts
  assert.equal(historyReads, 3)
  assert.match(contextBlock(second), /第二条上文/)
  assert.doesNotMatch(contextBlock(second), /第一条上文|合批补充/)
  assert.doesNotMatch(contextBlock(last), /第二问|第二条上文/)
  assert.equal(h.kernel.state.get(groupKey).lastContextId, '-77')
  startPrompt(h.ctx, first)
  assert.deepEqual(h.kernel.activeTurns.get(groupKey).interactionMessageIds, [-10, 310])
})

test('拒绝准入保留未提交上文，已接收后被 DSH 丢弃则不重放', async (t) => {
  const h = await fixture(t)
  h.kernel.onebot.groupHistory = async () => [
    historyRow(1, '待提交上文'), historyRow(2, '准入被拒的消息'),
    historyRow(3, '已接受的消息'), historyRow(4, '下一轮上下文'), historyRow(5, '下一次触发'),
  ]
  const submit = h.ctx.sessionController.prompt
  h.ctx.sessionController.prompt = async (req) => {
    if (promptText(req).includes('本条消息ID 2')) return { accepted: false }
    return submit(req)
  }
  await h.receive(groupMessage('准入被拒的消息', 2))
  assert.equal(h.kernel.state.get(groupKey).lastContextId, null)
  assert.equal(h.kernel.pendingTurns.size, 0)
  await h.receive(groupMessage('已接受的消息', 3))
  const [accepted] = h.ctx._prompts
  assert.match(contextBlock(accepted), /待提交上文/)
  assert.match(contextBlock(accepted), /准入被拒的消息/)
  h.ctx.emit('agent/inbox/discarded', {
    agent: { session: { id: accepted.sessionId } },
    message: { source: { kind: 'user', rpcId: accepted.requestId } },
  })
  assert.equal(h.kernel.pendingTurns.size, 0)
  await h.receive(groupMessage('下一次触发', 5))
  const next = contextBlock(h.ctx._prompts[1])
  assert.match(next, /下一轮上下文/)
  assert.doesNotMatch(next, /待提交上文|准入被拒的消息|已接受的消息/)
})

test('控制台重置隔离延迟返回的上文，仍允许新会话先提交', async (t) => {
  const h = await fixture(t)
  const oldHistory = Promise.withResolvers()
  const reading = Promise.withResolvers()
  let calls = 0
  h.kernel.onebot.groupHistory = async () => {
    if (++calls === 1) { reading.resolve(); return oldHistory.promise }
    return [historyRow(72, '重置后的上文'), historyRow(73, '新会话')]
  }
  const stale = h.receive(groupMessage('旧回合', 71))
  await reading.promise
  try {
    const api = createAdminEndpoints({ kernel: h.kernel, log: h.kernel.log })
    const reset = await api.handle('action', { id: 'reset-session', chat: groupKey })
    assert.equal(reset.ok, true, reset.error)
    await h.receive(groupMessage('新会话', 73))
    assert.equal(h.ctx._prompts.length, 1)
    assert.match(contextBlock(h.ctx._prompts[0]), /重置后的上文/)
  } finally {
    oldHistory.resolve([historyRow(70, '旧历史'), historyRow(71, '旧回合')])
    await stale
  }
  assert.equal(h.ctx._sessions.size, 1, '旧轮从未创建会话')
  assert.equal(h.ctx._prompts.length, 1)
  assert.equal(h.kernel.state.get(groupKey).lastContextId, '73')
})

test('/reset 丢弃等待槽，已收包而排在命令之后的消息进入新会话', async (t) => {
  const h = await fixture(t, true)
  const beforeReset = await h.kernel.dsh.ensureSession(groupKey)
  await h.receive(groupMessage('等待中的旧消息', 81))
  const reset = h.receive(groupMessage('/reset', 82))
  const next = h.receive(groupMessage('重置之后紧接着发来的消息', 83))
  await Promise.all([reset, next])
  await h.kernel.pacing.flush(groupKey)
  assert.deepEqual(h.ctx._workspaceRegistry.archived, [beforeReset])
  assert.equal(h.ctx._prompts.length, 1)
  assert.notEqual(h.ctx._prompts[0].sessionId, beforeReset)
  assert.match(promptText(h.ctx._prompts[0]), /本条消息ID 83/)
  assert.doesNotMatch(promptText(h.ctx._prompts[0]), /等待中的旧消息/)
})

test('清空全部使慢建会话任务失效，迟到归档不覆盖新映射', async (t) => {
  const h = await fixture(t)
  const creation = Promise.withResolvers()
  const creating = Promise.withResolvers()
  const create = h.ctx.sessionController.create
  let calls = 0
  let oldSid
  h.ctx.sessionController.create = async (req) => {
    const result = await create(req)
    if (++calls === 1) {
      oldSid = result.sessionId
      creating.resolve()
      await creation.promise
    }
    return result
  }
  const stale = h.receive(groupMessage('创建卡住的旧消息', 91))
  await creating.promise
  try {
    const api = createAdminEndpoints({ kernel: h.kernel, log: h.kernel.log })
    const cleared = await api.handle('action', { id: 'clear-qq-sessions', confirm: true })
    assert.equal(cleared.ok, true, cleared.error)
    await h.receive(groupMessage('创建新线', 92))
    assert.equal(h.ctx._prompts.length, 1)
    assert.notEqual(h.ctx._prompts[0].sessionId, oldSid)
  } finally {
    creation.resolve()
    await stale
  }
  assert.deepEqual(h.ctx._workspaceRegistry.archived, [oldSid])
  assert.equal(h.kernel.dsh.sessionOf(groupKey), h.ctx._prompts[0].sessionId)
  assert.equal(h.ctx._prompts.length, 1)
})

test('重置截住已准入旧轮的迟到出站及游标提交', async (t) => {
  const h = await fixture(t)
  const admission = Promise.withResolvers()
  const entered = Promise.withResolvers()
  h.kernel.onebot.groupHistory = async () => [historyRow(101, '历史'), historyRow(102, '旧请求')]
  h.ctx.setPromptHandler(async (req) => {
    startPrompt(h.ctx, req)
    entered.resolve()
    await admission.promise
  })
  const incoming = emitRaw(h.kernel, groupMessage('旧请求', 102))
  await entered.promise
  const oldTurn = h.kernel.activeTurns.get(groupKey)
  try {
    await h.kernel.resetLine(groupKey)
    assert.equal(h.kernel.pendingTurns.size, 0)
    assert.equal(h.kernel.activeTurns.size, 0)
    const send = h.ctx._registeredTools.get('mcp__qq__send_message')
    await assert.rejects(send.execute({ target: groupKey, text: '迟到工具' }, { agent: { session: { id: oldTurn.sessionId } } }), /不属于/)
    await assert.rejects(turnStore.run(oldTurn, () => h.kernel.sendMedia(groupKey, '[CQ:image,file=old.png]')), /已重置/)
    await assert.rejects(h.kernel.deliver(groupKey, '迟到正文', { turnCtx: oldTurn }), /已重置/)
  } finally {
    admission.resolve()
    await incoming
  }
  assert.equal(h.kernel.state.get(groupKey).lastContextId, null)
  assert.equal(h.sent.length, 0)
})

test('未唤醒插话的钩子按封批准入顺序执行，收包无须等待', { timeout: 8000 }, async (t) => {
  const h = await fixture(t)
  const reading = Promise.withResolvers()
  const history = Promise.withResolvers()
  t.after(() => history.resolve([]))
  const hooks = []
  h.kernel.onebot.groupHistory = async () => {
    reading.resolve()
    return history.promise
  }
  h.kernel.pipeline.use('before-turn', (ev) => hooks.push(ev.messageId), { order: 999 })
  const first = h.receive(groupMessage('慢历史', 111))
  await reading.promise
  try {
    await h.receive(groupMessage('期间插话', 112, { at: false }))
    assert.deepEqual(hooks, [])
  } finally {
    history.resolve([])
    await first
  }
  await waitFor(() => hooks.length === 2)
  assert.deepEqual(hooks, [111, 112])
})

test('before-turn 排除尾条时，群上文游标只推进到最终合批的消息', async (t) => {
  const h = await fixture(t, true)
  const rows = [historyRow(121, '唤醒正文'), historyRow(122, '被排除的尾条'), historyRow(123, '下一问')]
  let reads = 0
  h.kernel.onebot.groupHistory = async () => { reads += 1; return rows }
  h.kernel.pipeline.use('before-turn', (ev) => {
    if (ev.messageId === 122) ev.stopped = true
  }, { order: 999 })
  await h.receive(groupMessage('唤醒正文', 121))
  await h.receive(groupMessage('被排除的尾条', 122, { at: false }))
  await h.kernel.pacing.flush(groupKey)
  assert.equal(h.kernel.state.get(groupKey).lastContextId, '121')
  assert.doesNotMatch(promptText(h.ctx._prompts[0]), /被排除的尾条/)
  assert.equal(reads, 1, '最终成员从原历史快照重算')
  await h.receive(groupMessage('下一问', 123))
  assert.match(contextBlock(h.ctx._prompts[1]), /被排除的尾条/)
})

test('上次游标不在历史窗口里时，区分同一秒的新消息和已读消息', async (t) => {
  const h = await fixture(t)
  const time = Math.floor(Date.now() / 1000)
  let rows = [historyRow(131, '已读的上文', time), historyRow(-132, '首轮', time)]
  h.kernel.onebot.groupHistory = async () => rows
  await h.receive(groupMessage('首轮', -132))
  rows = [historyRow(131, '已读的上文', time), historyRow(133, '同秒新增', time), historyRow(-4, '第二轮', time)]
  await h.receive(groupMessage('第二轮', -4))
  assert.match(contextBlock(h.ctx._prompts[1]), /同秒新增/)
  assert.doesNotMatch(contextBlock(h.ctx._prompts[1]), /已读的上文/)
  assert.equal(h.kernel.state.get(groupKey).lastContextId, '-4')
})

test('控制台重置释放旧入站，拦截旧钩子出站并跳过已排队的消息', { timeout: 8000 }, async (t) => {
  const h = await fixture(t)
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  t.after(() => release.resolve())
  h.kernel.pipeline.use('intercept', async (ev) => {
    if (ev.messageId !== 141) return
    entered.resolve()
    await release.promise
    await h.kernel.deliver(ev.chatKey, '旧拦截器的迟到回复')
  }, { order: 0 })
  const old = h.receive(groupMessage('旧事件', 141))
  await entered.promise
  const queued = h.receive(groupMessage('旧队列里的事件', 142))
  try {
    await h.kernel.resetLine(groupKey)
    await h.receive(groupMessage('新队列先走', 143))
    assert.equal(h.ctx._prompts.length, 1)
    assert.match(promptText(h.ctx._prompts[0]), /本条消息ID 143/)
  } finally {
    release.resolve()
    await Promise.all([old, queued])
  }
  assert.equal(h.ctx._prompts.length, 1)
  assert.equal(h.sent.length, 0)
})
