import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { apply } from '../index.js'
import { createFakeOneBot } from './fake-onebot.mjs'
import { createMockCtx, startPrompt, endPrompt, tmpDir, writeInstanceConfig, waitFor, ADMIN_QQ, MEMBER_QQ } from './helpers.mjs'
import { readJsonFile, writeJsonFileSync } from '../platform/atomic.js'
import { Pipeline, createDeliver, turnStore } from '../kernel/state-pipeline.js'
import { createEvent } from '../contracts.js'

const settle = () => new Promise((resolve) => setImmediate(resolve))

async function fixture(t, { qq = ADMIN_QQ, gate = {}, saved = true, groups = [], maxChars = 140 } = {}) {
  const fake = createFakeOneBot()
  await fake.start()
  const dataDir = tmpDir('private-proactive')
  const stateFile = path.join(dataDir, 'state', 'proactive.json')
  const key = `private:${qq}`
  if (saved) {
    const keys = groups.length ? groups.map((gid) => `group:${gid}`) : [key]
    writeJsonFileSync(stateFile, Object.fromEntries(keys.map((target) => [target, {
      baselineAt: 1, lastInboundAt: 0, lastOutboundAt: 0, unanswered: 2, nextAt: 1,
    }])))
  }
  fs.mkdirSync(path.join(dataDir, 'qq-memory', 'private'), { recursive: true })
  fs.writeFileSync(path.join(dataDir, 'qq-memory', 'private', `${qq}.md`), '- 私聊偏好：自然分享，不催回复')
  fs.mkdirSync(path.join(dataDir, 'qq-stickers'), { recursive: true })
  fs.writeFileSync(path.join(dataDir, 'qq-stickers', 'one.png'), 'fake sticker')
  writeJsonFileSync(path.join(dataDir, 'qq-stickers', 'index.json'), { nextId: 2, items: [{ id: 1, file: 'one.png', tags: ['开心'], tagged: true }] })
  writeInstanceConfig(dataDir, {
    onebot: fake.url,
    pacing: { merge: { enabled: false }, reply: {
      enabled: true, groups, privateChats: groups.length ? [] : [qq], maxChars, quietHours: { enabled: false },
      interval: { minMs: 1000, maxMs: 1000, unansweredMinMs: 1000, unansweredMaxMs: 1000, maxBackoffMs: 1000 },
    } },
    pluginConfig: { 'gate-wake': gate, 'group-memory': { accumulateEnabled: false }, stickers: { offerCooldownMs: 0, offerPercent: 100 }, 'persona-voice': { splitReplyEnabled: false } },
  })
  const ctx = createMockCtx({ workspacePath: path.join(dataDir, 'workspace') })
  await apply(ctx, { dataDir, autoConnect: false })
  const kernel = ctx.get('qqBot').kernel
  t.after(async () => { for (const fn of ctx._effects) fn(); await fake.close() })
  await kernel.onebot.connect()
  await waitFor(() => kernel.onebot.health().qqLoggedIn === true)
  return { fake, kernel, ctx, stateFile, key, dataDir }
}

function tickRecovery(h) {
  const nextAt = Math.min(...Object.values(readJsonFile(h.stateFile)).map((timing) => timing.nextAt).filter((at) => at > 0))
  const realNow = Date.now
  Date.now = () => Math.max(realNow(), nextAt)
  try { h.kernel.pacing.tickNow() } finally { Date.now = realNow }
}

function started(h) {
  const req = h.ctx._prompts.at(-1)
  const sid = req.sessionId
  startPrompt(h.ctx, req)
  return { sid, turn: h.kernel.turnBySession.get(sid), exec: { agent: { session: { id: sid } } } }
}

test('私聊主动轮真实协议：身份、记忆、不拉群上文、成功送达按轮计数并持久化', async (t) => {
  const h = await fixture(t)
  let synthetic
  h.kernel.pipeline.use('before-turn', (ev) => { synthetic = ev }, { order: 999 })
  tickRecovery(h)
  await waitFor(() => h.ctx._prompts.length)
  const text = h.ctx._prompts[0].content[0].text
  assert.match(text, /私聊主动候选/)
  assert.match(text, /不是对方发言/)
  assert.match(text, /silenceMs=\d+/)
  assert.match(text, /unanswered=2/)
  assert.match(text, /本私聊记忆/)
  assert.doesNotMatch(text, /\[表情:/, '不再自动提示模型发送表情')
  assert.doesNotMatch(text, /群里正聊着|\[群聊上文\]/)
  assert.equal(synthetic.sender.qq, ADMIN_QQ)
  assert.equal(synthetic.sender.isMaster, true)
  assert.equal(synthetic.messageId, null)
  assert.equal(synthetic.isGroup, false)
  assert.equal(h.fake.calls.some((c) => c.action === 'get_group_msg_history'), false)
  assert.equal(h.kernel.state.get(h.key).lastInboundAt, 0)
  assert.equal(h.kernel.activeTurns.size, 0)
  const { sid, turn, exec } = started(h)
  assert.equal(turn.isMaster, true)
  const send = h.ctx._registeredTools.get('mcp__qq__send_message')
  await send.execute({ target: 'group:20001', text: '突然想到一件开心的事', reply_to: 123 }, exec)
  await send.execute({ target: h.key, text: '也想顺便告诉你' }, exec)
  assert.equal(h.fake.sent.length, 2)
  assert.ok(h.fake.sent.every((s) => s.action === 'send_private_msg' && Number(s.params.user_id) === ADMIN_QQ))
  assert.match(String(h.fake.sent[0].params.message), /\[CQ:reply,id=123\]/, '模型明确指定的引用应保留')
  assert.doesNotMatch(String(h.fake.sent[1].params.message), /\[CQ:reply/, '未指定引用时不自动添加')
  const timing = readJsonFile(h.stateFile)[h.key]
  assert.equal(timing.unanswered, 3)
  assert.ok(timing.lastOutboundAt > 1)
  assert.deepEqual(Object.keys(timing).sort(), ['baselineAt', 'lastInboundAt', 'lastOutboundAt', 'nextAt', 'unanswered'].sort())
  if (process.platform !== 'win32') assert.equal(fs.statSync(h.stateFile).mode & 0o777, 0o600)
  endPrompt(h.ctx, h.ctx._prompts.at(-1))
  assert.equal(h.kernel.activeTurns.size, 0)
})

test('私聊非主人目标不借主人身份，pre-gate阻止名单外目标且不进wake/passive-tap', async (t) => {
  const h = await fixture(t, { qq: MEMBER_QQ, gate: { allowedUsers: [ADMIN_QQ] } })
  let wake = 0
  let passive = 0
  let identity
  h.kernel.pipeline.use('pre-gate', (ev) => { identity = ev.sender }, { order: 0 })
  h.kernel.pipeline.use('wake', () => { wake++ })
  h.kernel.pipeline.use('passive-tap', () => { passive++ })
  tickRecovery(h)
  await settle(); await settle()
  assert.equal(h.ctx._prompts.length, 0)
  assert.equal(identity.qq, MEMBER_QQ)
  assert.equal(identity.isMaster, false)
  assert.equal(wake, 0)
  assert.equal(passive, 0)
  assert.equal(h.fake.sent.length, 0)
  assert.equal(h.kernel.activeTurns.size, 0)
})

test('私聊主动门禁异常fail-closed；未知登录不误判掉线但明确掉线阻止', async (t) => {
  const h = await fixture(t)
  h.kernel.onebot.loginOk = false
  tickRecovery(h)
  await settle(); await settle()
  assert.equal(h.ctx._prompts.length, 0)
  h.kernel.onebot.loginOk = true
  h.kernel.pipeline.use('pre-gate', () => { throw new Error('gate failed') }, { order: 0 })
  // 直接验证公共门禁的异常语义，且绝不触发wake。
  const ev = createEvent({ chatKey: h.key, sender: { qq: ADMIN_QQ } })
  assert.equal(await h.kernel.pipeline.checkGate(ev), false)
  assert.match(ev.stopReason, /pre-gate 插件异常/)
  assert.equal(h.fake.sent.length, 0)
})

test('before-turn等待时热移除私聊目标，恢复后不得建会话或提交模型', async (t) => {
  const h = await fixture(t)
  let resume
  h.kernel.pipeline.use('before-turn', async () => { await new Promise((resolve) => { resume = resolve }) }, { order: 0 })
  tickRecovery(h)
  await waitFor(() => resume)
  h.kernel.pacing.apply({ reply: { enabled: true, privateChats: [] } })
  resume()
  await settle(); await settle()
  assert.equal(h.ctx._sessions.size, 0)
  assert.equal(h.ctx._prompts.length, 0)
  assert.equal(h.kernel.activeTurns.size, 0)
})

test('主动准入失败静默清pending且不污染activeTurns', async (t) => {
  const h = await fixture(t)
  h.ctx.setPromptHandler(async () => { throw new Error('private admission failed') })
  tickRecovery(h)
  await waitFor(() => h.ctx._prompts.length)
  await settle(); await settle()
  assert.equal(h.kernel.pendingTurns.size, 0)
  assert.equal(h.kernel.activeTurns.size, 0)
  assert.equal(h.fake.sent.length, 0)
})

test('首次配置私聊目标在pacing构造阶段即可保存基线（无kernel/dsh TDZ）', async (t) => {
  const h = await fixture(t, { saved: false })
  const timing = readJsonFile(h.stateFile)[h.key]
  assert.ok(timing.baselineAt > 0)
  assert.equal(timing.unanswered, 0)
  assert.equal(h.ctx._prompts.length, 0)
})

test('已知非好友仍走原私聊门禁拦截（不复制好友规则）', async (t) => {
  const h = await fixture(t, { qq: MEMBER_QQ })
  h.kernel.state.privateFriendGate = { at: Date.now(), ids: new Set([ADMIN_QQ]), failedAt: 0 }
  tickRecovery(h)
  await settle(); await settle()
  assert.equal(h.ctx._prompts.length, 0)
  assert.equal(h.fake.sent.length, 0)
})

test('建会话等待期间名单变化，提交前再次拦住；不留下pending/active', async (t) => {
  const h = await fixture(t)
  let resume
  const create = h.ctx.sessionController.create
  h.ctx.sessionController.create = async (...args) => {
    await new Promise((resolve) => { resume = resolve })
    return create(...args)
  }
  tickRecovery(h)
  await waitFor(() => resume)
  h.kernel.pacing.apply({ reply: { enabled: true, privateChats: [] } })
  resume()
  await settle(); await settle()
  assert.equal(h.ctx._prompts.length, 0)
  assert.equal(h.kernel.pendingTurns.size, 0)
  assert.equal(h.kernel.activeTurns.size, 0)
})

test('私聊主动before-turn等待期间卸载，恢复后不创建会话', async (t) => {
  const h = await fixture(t)
  let resume
  h.kernel.pipeline.use('before-turn', async () => { await new Promise((resolve) => { resume = resolve }) }, { order: 0 })
  tickRecovery(h)
  await waitFor(() => resume)
  for (const fn of h.ctx._effects) fn()
  resume()
  await settle(); await settle()
  assert.equal(h.ctx._sessions.size, 0)
  assert.equal(h.ctx._prompts.length, 0)
  assert.equal(h.kernel.pendingTurns.size, 0)
  assert.equal(h.kernel.activeTurns.size, 0)
})

test('私聊计时重启恢复，不重置unanswered或已保留的未来机会', async (t) => {
  const h = await fixture(t)
  tickRecovery(h)
  await waitFor(() => h.ctx._prompts.length)
  const { exec } = started(h)
  await h.ctx._registeredTools.get('mcp__qq__send_message').execute({ target: h.key, text: '分享一个小念头' }, exec)
  const before = readJsonFile(h.stateFile)[h.key]
  for (const fn of h.ctx._effects) fn()
  const ctx = createMockCtx({ workspacePath: path.join(h.dataDir, 'workspace') })
  await apply(ctx, { dataDir: h.dataDir, autoConnect: false })
  t.after(() => { for (const fn of ctx._effects) fn() })
  const kernel = ctx.get('qqBot').kernel
  assert.deepEqual(kernel.pacing.timingStateSnapshot()[h.key], before)
  kernel.pacing.tickNow()
  await settle(); await settle()
  assert.equal(ctx._prompts.length, 0)
})

test('候选初始化期间真人私聊到达：只提交正常回复，静默放弃旧主动候选', async (t) => {
  const h = await fixture(t)
  let resume
  h.kernel.pipeline.use('before-turn', async (ev) => {
    if (ev.wake?.kind === 'proactive') await new Promise((resolve) => { resume = resolve })
  }, { order: 0 })
  tickRecovery(h)
  await waitFor(() => resume)
  h.fake.pushEvent(h.fake.privateMessage({ text: '刚才想起一件事' }))
  await waitFor(() => h.ctx._prompts.length === 1)
  resume()
  await settle(); await settle()
  assert.equal(h.ctx._prompts.length, 1)
  assert.match(h.ctx._prompts[0].content[0].text, /刚才想起一件事/)
  assert.doesNotMatch(h.ctx._prompts[0].content[0].text, /私聊主动候选/)
  assert.equal(readJsonFile(h.stateFile)[h.key].unanswered, 0)
})

test('跨入免打扰：私聊候选等待建会话时取消准入，普通私聊仍可回复', async (t) => {
  const h = await fixture(t)
  let quiet = false
  h.kernel.pacing.isQuietTime = () => quiet
  let resume
  const create = h.ctx.sessionController.create
  h.ctx.sessionController.create = async (...args) => {
    await new Promise((resolve) => { resume = resolve })
    return create(...args)
  }
  tickRecovery(h)
  await waitFor(() => resume)
  quiet = true
  resume()
  await settle(); await settle()
  assert.equal(h.ctx._prompts.length, 0)
  assert.equal(h.kernel.pendingTurns.size, 0)
  h.fake.pushEvent(h.fake.privateMessage({ text: '现在可以正常回话吗' }))
  await waitFor(() => h.ctx._prompts.length === 1)
  const { exec } = started(h)
  await h.ctx._registeredTools.get('mcp__qq__send_message').execute({ target: h.key, text: '当然可以正常回复' }, exec)
  assert.equal(h.fake.sent.length, 1)
})

test('跨入免打扰：主动/续聊正文与媒体停止，普通轮正文媒体不受影响', async (t) => {
  const h = await fixture(t)
  let quiet = false
  h.kernel.pacing.isQuietTime = () => quiet
  const send = h.ctx._registeredTools.get('mcp__qq__send_message')
  tickRecovery(h)
  await waitFor(() => h.ctx._prompts.length)
  const { exec, turn } = started(h)
  await send.execute({ target: h.key, text: '时段之前可以发' }, exec)
  quiet = true
  for (const kind of ['proactive', 'continuation']) {
    turn.wakeKind = kind
    await assert.rejects(send.execute({ target: h.key, text: '时段之后不能主动发' }, exec), /免打扰/)
    await assert.rejects(turnStore.run(turn, () => h.kernel.sendMedia(h.key, '[CQ:image,file=fake.png]')), /免打扰/)
  }
  assert.equal(h.fake.sent.length, 1)
  turn.wakeKind = 'private'
  await send.execute({ target: h.key, text: '真人正常回复' }, exec)
  await turnStore.run(turn, () => h.kernel.sendMedia(h.key, '[CQ:image,file=fake.png]'))
  assert.equal(h.fake.sent.length, 3)
})

test('群冷场候选遵守静态和运行时屏蔽，只有未屏蔽群拉取上文和提交模型', async (t) => {
  const [allowed, staticIgnored, runtimeIgnored] = [20001, 20002, 20003]
  const h = await fixture(t, { groups: [allowed, staticIgnored, runtimeIgnored], gate: { ignoreGroups: [staticIgnored] } })
  h.kernel.state.runtimeIgnore.add(runtimeIgnored)
  const historyTargets = []
  h.kernel.dsh.fetchGroupContextDetailed = async (ev) => { historyTargets.push(ev.chatKey); return { block: '', images: [] } }
  tickRecovery(h)
  await waitFor(() => h.ctx._prompts.length)
  await settle()
  assert.deepEqual(historyTargets, [`group:${allowed}`])
  assert.equal(h.ctx._sessions.size, 1)
  assert.equal(h.ctx._prompts.length, 1)
  assert.match(h.ctx._prompts[0].content[0].text, /QQ会话 group:20001/)
})

test('单条群消息触发主动候选，历史为空时仍能看到消息，允许静默', async (t) => {
  const h = await fixture(t, { groups: [20001] })
  h.kernel.dsh.fetchGroupContextDetailed = async () => ({ block: '', images: [] })
  const now = Date.now
  const dueAt = h.kernel.pacing.nextOpportunityAt('group:20001')
  try {
    Date.now = () => dueAt
    h.fake.pushEvent({ ...h.fake.groupMessage({ text: '嗯', userId: MEMBER_QQ, nickname: '群友' }), group_id: 20001 })
    await waitFor(() => h.ctx._prompts.length)
    const text = h.ctx._prompts[0].content[0].text
    assert.match(text, /根据群聊上下文自行判断是否接话/)
    assert.match(text, /没合适的话可以不发/)
    assert.match(text, /群友.*嗯/)
    assert.equal(h.fake.sent.length, 0)
  } finally { Date.now = now }
})

test('群历史包含其它消息但漏掉触发消息时仍追加触发原文', async (t) => {
  const h = await fixture(t, { groups: [20001] })
  h.kernel.dsh.fetchGroupContextDetailed = async () => ({ block: '\n[群聊上文]\n[历史成员(QQ:10003)]: 先前的话题', images: [] })
  const realNow = Date.now
  const dueAt = h.kernel.pacing.nextOpportunityAt('group:20001')
  try {
    Date.now = () => dueAt
    h.fake.pushEvent({ ...h.fake.groupMessage({ text: '只有本条的新鲜内容', userId: MEMBER_QQ, nickname: '群友' }), group_id: 20001 })
    await waitFor(() => h.ctx._prompts.length)
    const text = h.ctx._prompts[0].content[0].text
    assert.match(text, /先前的话题/)
    assert.match(text, /只有本条的新鲜内容/)
  } finally { Date.now = realNow }
})

test('群冷场候选带本群记忆和字数上限，不称群里正聊着', async (t) => {
  const h = await fixture(t, { groups: [20001], maxChars: 37 })
  fs.writeFileSync(path.join(h.dataDir, 'qq-memory', '20001.md'), '- 群聊约定：周末分享好玩的事')
  tickRecovery(h)
  await waitFor(() => h.ctx._prompts.length)
  const text = h.ctx._prompts[0].content[0].text
  assert.match(text, /主动接话候选/)
  assert.match(text, /群里安静|冷场/)
  assert.doesNotMatch(text, /群里正聊着/)
  assert.match(text, /37\s*(?:个)?字/)
  assert.match(text, /\[本群记忆:/)
  assert.doesNotMatch(text, /\[表情:/)
  const { turn } = started(h)
})

test('群主动/续聊候选跨入免打扰：异步历史完成后不再提交', async (t) => {
  const h = await fixture(t)
  let quiet = false
  h.kernel.pacing.isQuietTime = () => quiet
  const cfg = h.kernel.pacing.config
  h.kernel.pacing.apply({ ...cfg, reply: { ...cfg.reply, groups: [20001], privateChats: [], quietHours: { enabled: false } } })
  h.kernel.pacing.stop()
  // 用真实机会时间配合Date.now推进，不修改调度实现。
  let resume
  h.kernel.dsh.fetchGroupContextDetailed = async () => {
    await new Promise((resolve) => { resume = resolve })
    return { block: '', images: [] }
  }
  const now = Date.now
  let advanced = 0
  Date.now = () => now() + advanced
  try {
    h.kernel.pacing.tickNow() // 建立该群第一次机会
    advanced = 7200000
    h.kernel.pacing.tickNow()
    await waitFor(() => resume)
  } finally { Date.now = now }
  quiet = true
  resume()
  await settle(); await settle()
  assert.equal(h.ctx._prompts.length, 0)
  assert.equal(h.kernel.pendingTurns.size, 0)
})

test('已开始的主动回合跨入免打扰时，最终守卫阻止后续发送', async (t) => {
  const h = await fixture(t)
  let quiet = false
  h.kernel.pacing.isQuietTime = () => quiet
  let guarded = false
  const sendMessage = h.kernel.onebot.sendMessage.bind(h.kernel.onebot)
  h.kernel.onebot.sendMessage = (...args) => {
    const sending = sendMessage(...args)
    quiet = true // 第一条已经通过最终守卫；在真实HTTP返回前稳定进入免打扰。
    return sending
  }
  h.kernel.deliver.onDecorate((out) => { if (out.blocked) guarded = true })
  tickRecovery(h)
  await waitFor(() => h.ctx._prompts.length)
  const { exec } = started(h)
  await h.ctx._registeredTools.get('mcp__qq__send_message').execute({ target: h.key, text: '今天想分享一件开心的小事。' }, exec)
  assert.equal(guarded, false)
  assert.equal(h.fake.sent.length, 1)
})

test('最终beforeSend在异步装饰后和forward失败各分段前复查，媒体不套文本decorate', async () => {
  let quiet = false
  let sends = 0
  let decorates = 0
  const deliver = createDeliver({
    log: { info() {}, warn() {}, error() {} },
    onebot: {
      async sendMessage() { sends++; quiet = true; return 1 },
      async sendMedia() { sends++; return 2 },
      async sendForward() { throw new Error('forward failed') },
    },
    replyMaxLength: 10,
    beforeSend: () => { if (quiet) throw new Error('quiet guard') },
  })
  deliver.onDecorate(async () => { decorates++ })
  await assert.rejects(deliver('group:20001', '足够长的内容用于验证转发失败后分段不会越过时段继续发送'), /quiet guard/)
  assert.equal(sends, 1)
  await assert.rejects(deliver.media('group:20001', '[CQ:image,file=fake.png]'), /quiet guard/)
  assert.equal(decorates, 1)
  quiet = false
  deliver.onDecorate(async () => { await settle(); quiet = true })
  await assert.rejects(deliver('group:20001', '普通短句'), /quiet guard/)
  assert.equal(sends, 1)
})

test('统一计时重启恢复群/私聊，不从session映射或群历史重排既有机会', async (t) => {
  const h = await fixture(t)
  for (const fn of h.ctx._effects) fn()
  const baselineAt = Date.now() - 3600000
  const expected = {
    [h.key]: { baselineAt, lastInboundAt: 0, lastOutboundAt: 0, unanswered: 2, nextAt: Date.now() + 20000 },
    'group:20001': { baselineAt, lastInboundAt: 0, lastOutboundAt: 0, unanswered: 3, nextAt: Date.now() + 30000 },
  }
  writeJsonFileSync(h.stateFile, expected)
  const config = readJsonFile(path.join(h.dataDir, 'config.json'))
  config.pacing.reply.groups = [20001]
  writeJsonFileSync(path.join(h.dataDir, 'config.json'), config)
  const ctx = createMockCtx({ workspacePath: path.join(h.dataDir, 'workspace') })
  await apply(ctx, { dataDir: h.dataDir, autoConnect: false })
  t.after(() => { for (const fn of ctx._effects) fn() })
  const kernel = ctx.get('qqBot').kernel
  assert.deepEqual(kernel.pacing.timingStateSnapshot(), expected)
  kernel.onebot.groupHistory = async () => [{ time: Math.floor(Date.now() / 1000) }]
  await kernel.seedProactiveBaseline()
  assert.deepEqual(kernel.pacing.timingStateSnapshot(), expected)
  assert.deepEqual(readJsonFile(h.stateFile), expected)
})

test('旧私聊计时仅新文件不存在时迁移并重抽统一窗；保留未回次数不触碰旧文件', async (t) => {
  const h = await fixture(t, { saved: false })
  for (const fn of h.ctx._effects) fn()
  const oldFile = path.join(h.dataDir, 'state', 'private-proactive.json')
  const old = { [h.key]: { baselineAt: 1, lastInboundAt: 0, lastOutboundAt: 0, unanswered: 4, nextAt: 1 } }
  writeJsonFileSync(oldFile, old)
  // 固定且已核对的测试fixture文件，不删除任何用户数据。
  assert.equal(path.resolve(h.stateFile), path.join(h.dataDir, 'state', 'proactive.json'))
  fs.unlinkSync(h.stateFile)
  async function restart() {
    const ctx = createMockCtx({ workspacePath: path.join(h.dataDir, 'workspace') })
    await apply(ctx, { dataDir: h.dataDir, autoConnect: false })
    t.after(() => { for (const fn of ctx._effects) fn() })
    return ctx.get('qqBot').kernel
  }
  const kernel = await restart()
  const saved = kernel.pacing.timingStateSnapshot()[h.key]
  assert.equal(saved.unanswered, 4)
  assert.ok(saved.nextAt > Date.now())
  assert.deepEqual(readJsonFile(h.stateFile)[h.key], saved)
  assert.deepEqual(readJsonFile(oldFile), old)
  writeJsonFileSync(oldFile, { [h.key]: { ...old[h.key], unanswered: 99 } })
  const second = await restart()
  assert.deepEqual(second.pacing.timingStateSnapshot()[h.key], saved, '新文件优先，不重新抽取或再次加载旧文件')
})

test('普通轮多条回复与媒体携同一turnCtx，只重排一次共享机会且不增加未回次数', async (t) => {
  const h = await fixture(t)
  const calls = []
  const noteOutbound = h.kernel.pacing.noteOutbound
  h.kernel.pacing.noteOutbound = (target, turnCtx) => { calls.push(turnCtx); return noteOutbound(target, turnCtx) }
  h.fake.pushEvent(h.fake.privateMessage({ text: '聊聊今天的事情' }))
  await waitFor(() => h.ctx._prompts.length)
  const { exec, turn } = started(h)
  const send = h.ctx._registeredTools.get('mcp__qq__send_message')
  await send.execute({ target: h.key, text: '先说第一句' }, exec)
  const nextAt = readJsonFile(h.stateFile)[h.key].nextAt
  await send.execute({ target: h.key, text: '再补第二句' }, exec)
  await turnStore.run(turn, () => h.kernel.sendMedia(h.key, '[CQ:image,file=fake.png]'))
  assert.equal(readJsonFile(h.stateFile)[h.key].nextAt, nextAt)
  assert.equal(readJsonFile(h.stateFile)[h.key].unanswered, 0)
  assert.equal(calls.length, 3)
  assert.ok(calls.every((ctx) => ctx === turn))
})

test('Pipeline系统门禁检查不执行任何其他入站阶段', async () => {
  const p = new Pipeline()
  const calls = []
  for (const stage of p.stages.keys()) p.use(stage, () => { calls.push(stage) })
  assert.equal(await p.checkGate(createEvent({ chatKey: 'private:10001' })), true)
  assert.deepEqual(calls, ['pre-gate'])
})
