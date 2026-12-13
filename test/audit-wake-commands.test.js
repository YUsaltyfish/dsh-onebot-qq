/**
 * test/audit-wake-commands.test.js — 门禁 / 唤醒 / 基础命令 / 发图白名单 / 入站文件。
 *
 * 迁移自旧 `audit-wake-commands.test.js`（42 项）：保留行为级断言；删除：
 *   · 站点 config 继承（读生产机配置）与 legacy 回落用例；
 *   · 旧 admin-bridge 写值用例（改由 admin 存储测试覆盖）；
 *   · dsh-ops-gate 外部插件用例。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  bootKernel, emitRaw, tapInbound, waitFor,
  ADMIN_QQ, GROUP_ID, MEMBER_QQ, groupAtEvent,
} from './helpers.mjs'

const OTHER_QQ = 30001
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function boot(t, { gate = {}, overrides = {}, config = {} } = {}) {
  const h = await bootKernel({
    config: {
      ...config,
      archive: config.archive || { enabled: false, dir: 'logs/qq_chat' },
      pacing: { merge: { enabled: false }, ...(config.pacing || {}) },
      pluginConfig: {
        'link-parser': { enabled: false },
        'persona-voice': { splitReplyEnabled: false },
        'gate-wake': { adminQq: ADMIN_QQ, ...gate },
        ...(config.pluginConfig || {}),
      },
      ...overrides,
    },
  })
  t.after(() => h.dispose())
  const tap = tapInbound(h.kernel)
  return { ...h, tap }
}

function memberGroupEvent(text, { id = 1, qq = OTHER_QQ } = {}) {
  return {
    post_type: 'message',
    message_type: 'group',
    group_id: GROUP_ID,
    user_id: qq,
    message_id: id,
    sender: { user_id: qq, nickname: '群友' },
    message: [{ type: 'text', data: { text } }],
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 门禁
// ─────────────────────────────────────────────────────────────────────────────

test('GATE-1 四级门禁优先级：黑名单 > 群屏蔽(含 runtimeIgnore) > 群白名单 > 全局白名单；热改立即生效', async (t) => {
  const h = await boot(t, {
    gate: {
      groupUserBlocklist: `${GROUP_ID}:${OTHER_QQ}`,
      ignoreGroups: [GROUP_ID],
      groupUserAllowlist: `${GROUP_ID}:${ADMIN_QQ}`,
      allowedUsers: [ADMIN_QQ],
    },
  })
  const run = async () => {
    await emitRaw(h.kernel, memberGroupEvent('随便聊聊'))
    return h.tap.last()
  }
  const gw = h.kernel.plugins.find((p) => p.id === 'gate-wake').cfg

  let ev = await run()
  assert.equal(ev.stopReason, 'gate-wake:blocklist', '① 黑名单最高优先')
  assert.equal(ev.stopped, true)
  assert.equal(ev.wake, null)

  gw.groupUserBlocklist = ''
  ev = await run()
  assert.equal(ev.stopReason, 'gate-wake:ignore-group', '② 群屏蔽生效')

  gw.ignoreGroups = []
  ev = await run()
  assert.equal(ev.stopReason, 'gate-wake:group-allowlist', '③ 群白名单外被拦')

  gw.groupUserAllowlist = ''
  ev = await run()
  assert.equal(ev.stopReason, 'gate-wake:allowed-users', '④ 全局白名单兜底')

  gw.allowedUsers = []
  ev = await run()
  assert.equal(ev.stopReason, 'gate-wake:not-woken', '都放行 → 只是没被叫（不是被门禁拦）')
})

test('GATE-2 黑名单拦下后 passive-tap 不执行：不写留档、不触发 prompt', async (t) => {
  const archiveDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-arch-')), 'qq_chat')
  const h = await boot(t, {
    gate: { groupUserBlocklist: `${GROUP_ID}:${OTHER_QQ}` },
    config: { archive: { enabled: true, dir: archiveDir } },
  })
  await emitRaw(h.kernel, memberGroupEvent('你好', { id: 7 }))
  await sleep(40)
  assert.equal(fs.existsSync(path.join(archiveDir, `group_${GROUP_ID}.jsonl`)), false, '黑名单消息不写留档')
  assert.equal(h.ctx._prompts.length, 0)
})

test('GATE-2b 空文本入站留档带 kind：表情段与通知事件可分辨（2026-11-22 修）', async (t) => {
  const archiveDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-arch-')), 'qq_chat')
  const h = await boot(t, { config: { archive: { enabled: true, dir: archiveDir } } })
  await emitRaw(h.kernel, {
    post_type: 'message',
    message_type: 'group',
    group_id: GROUP_ID,
    user_id: OTHER_QQ,
    message_id: 9001,
    sender: { user_id: OTHER_QQ, nickname: '群友', card: '' },
    message: [{ type: 'face', data: { id: '1' } }],
  })
  await emitRaw(h.kernel, {
    post_type: 'notice',
    notice_type: 'notify',
    sub_type: 'poke',
    group_id: GROUP_ID,
    user_id: OTHER_QQ,
    target_id: GROUP_ID,
  })
  await sleep(60)
  const rows = fs.readFileSync(path.join(archiveDir, `group_${GROUP_ID}.jsonl`), 'utf8')
    .trim().split('\n').map((line) => JSON.parse(line))
  assert.equal(rows.length, 2, '两条空文本入站都要留档')
  assert.equal(rows[0].kind, 'segment:face', '表情段标成 segment:face')
  assert.equal(rows[1].kind, 'notice:notify/poke', '戳一戳标成 notice:notify/poke')
  assert.equal(rows[0].text, '', '旧字段不动')
})

test('GATE-3 主人豁免：群/全局白名单外放行；黑名单/屏蔽群照拦', async (t) => {
  const h = await boot(t, { gate: { allowedUsers: [MEMBER_QQ], groupUserAllowlist: `${GROUP_ID}:${MEMBER_QQ}` } })
  await emitRaw(h.kernel, groupAtEvent({ text: '你好', userId: ADMIN_QQ, messageId: 1 }))
  assert.equal(h.tap.last().stopped, false, '主人在白名单外仍放行')
  assert.ok(h.tap.last().wake, '主人 @ 唤醒')

  const h2 = await boot(t, { gate: { groupUserBlocklist: `${GROUP_ID}:${ADMIN_QQ}` } })
  await emitRaw(h2.kernel, groupAtEvent({ text: '你好', userId: ADMIN_QQ, messageId: 2 }))
  assert.equal(h2.tap.last().stopReason, 'gate-wake:blocklist', '主人也在黑名单下被拦')
})

test('GATE-4 runtimeIgnore：运行时屏蔽群立即生效（与兼容网关/控制台共享）', async (t) => {
  const h = await boot(t)
  const runtime = h.kernel.state.runtimeIgnore
  assert.ok(runtime, 'gate-wake 应在共享 state 上挂 runtimeIgnore')
  runtime.add(GROUP_ID)
  await emitRaw(h.kernel, groupAtEvent({ text: '你好', messageId: 3 }))
  assert.equal(h.tap.last().stopReason, 'gate-wake:ignore-group')
  runtime.remove(GROUP_ID)
  await emitRaw(h.kernel, groupAtEvent({ text: '你好', messageId: 4 }))
  assert.notEqual(h.tap.last().stopReason, 'gate-wake:ignore-group', '解除后恢复')
})

// ─────────────────────────────────────────────────────────────────────────────
// 唤醒
// ─────────────────────────────────────────────────────────────────────────────

test('WAKE-A @本机+正文 → wake=at，进模型且 prompt 带正文', async (t) => {
  const h = await boot(t)
  await emitRaw(h.kernel, groupAtEvent({ text: '今天天气怎么样', messageId: 10 }))
  assert.equal(h.tap.last().wake.kind, 'at')
  const prompt = await waitFor(() => h.ctx._prompts[0], { label: '进模型' })
  assert.ok(prompt.content[0].text.includes('今天天气怎么样'))
})

test('WAKE-A2/B 纯 @ 无正文 → 罐头话秒回；等待期补的正文并进同一轮', async (t) => {
  const h = await boot(t, { config: { pacing: { merge: { enabled: true, waitMs: 200 } } } })
  await emitRaw(h.kernel, {
    post_type: 'message',
    message_type: 'group',
    group_id: GROUP_ID,
    user_id: MEMBER_QQ,
    message_id: 11,
    sender: { user_id: MEMBER_QQ, nickname: '群友' },
    message: [{ type: 'at', data: { qq: '999999' } }],
  })
  const ack = await waitFor(() => h.sent[0], { label: '独立的呼叫应答' })
  assert.ok(ack.wire.includes('[CQ:reply,id=11]'), '应答引用呼叫消息')
  assert.equal(h.ctx._prompts.length, 0, '等待期内还没进模型')

  await emitRaw(h.kernel, memberGroupEvent('今天天气怎么样', { id: 12, qq: MEMBER_QQ }))
  const prompt = await waitFor(() => h.ctx._prompts[0], { label: '等待期补正文进模型' })
  assert.ok(prompt.content[0].text.includes('今天天气怎么样'), '补发的正文并进同一轮')
  const wakeEvent = h.tap.events.find((e) => e.messageId === 11)
  assert.equal(wakeEvent.wake.kind, 'at', '这一轮的唤醒仍是那条纯 @')
})

for (const { label, kind, options } of [
  { label: '纯 @', kind: 'at', options: {} },
  { label: '纯呼名', kind: 'keyword', options: { at: false, text: '小助手呀' } },
  { label: '纯引用', kind: 'quote', options: { at: false, replyTo: -30 } },
]) {
  test(`WAKE-ACK ${label} 先开合批槽，慢应答不挡补发正文`, { timeout: 8000 }, async (t) => {
    const h = await boot(t, {
      gate: { keywords: '*: 小助手' },
      config: { pacing: { merge: { enabled: true, waitMs: 60_000 } } },
    })
    const chatKey = `group:${GROUP_ID}`
    const sending = Promise.withResolvers()
    const release = Promise.withResolvers()
    t.after(() => release.resolve())
    h.kernel.onebot.msgById = async () => ({
      sender: { user_id: h.kernel.onebot.selfId }, message: '本机器人的上一条消息',
    })
    const send = h.kernel.onebot.sendMessage
    h.kernel.onebot.sendMessage = async (target, wire) => {
      sending.resolve({ target, wire, busy: h.kernel.pacing.busy(chatKey) })
      await release.promise
      return send(target, wire)
    }

    const call = emitRaw(h.kernel, groupAtEvent({ text: '', messageId: -31, userId: MEMBER_QQ, ...options }))
    try {
      const attempt = await sending.promise
      assert.equal(attempt.target, chatKey)
      assert.match(attempt.wire, /\[CQ:reply,id=-31\]/)
      assert.equal(attempt.busy, true, '发送前已开等待槽')
      assert.equal(h.tap.last().wake.kind, kind)
      await call
      await emitRaw(h.kernel, memberGroupEvent('补发的正文', { id: 32, qq: MEMBER_QQ }))
      assert.equal(h.ctx._prompts.length, 0, '等待槽尚未封批')
      await h.kernel.pacing.flush(chatKey)
      assert.equal(h.sent.length, 0, '应答还在等协议端')
      assert.equal(h.ctx._prompts.length, 1)
      assert.match(h.ctx._prompts[0].content[0].text, /补发的正文/)
    } finally {
      release.resolve()
      await call
    }
    await waitFor(() => h.sent.length === 1, { label: '独立应答发出' })
  })
}

test('WAKE-ACK 发送失败只记日志，同群同一人从尝试开始去重 20 秒', { timeout: 8000 }, async (t) => {
  const h = await boot(t)
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const sending = Promise.withResolvers()
  const release = Promise.withResolvers()
  t.after(() => release.resolve())
  const attempts = []
  const warned = Promise.withResolvers()
  t.mock.method(h.kernel.log, 'warn', (text) => {
    if (text.includes('呼叫应答发送失败')) warned.resolve(text)
  })
  const send = h.kernel.onebot.sendMessage
  h.kernel.onebot.sendMessage = async (target, wire) => {
    attempts.push({ target, wire })
    if (attempts.length === 1) {
      sending.resolve()
      await release.promise
      throw new Error('模拟协议端发送失败')
    }
    return send(target, wire)
  }
  const call = (id, { userId = MEMBER_QQ, groupId = GROUP_ID } = {}) => emitRaw(h.kernel, {
    ...groupAtEvent({ text: '', messageId: id, userId }), group_id: groupId,
  })

  const first = call(41)
  try {
    await sending.promise
    await first
    await call(42)
    assert.equal(attempts.length, 1, '应答仍在发送时也去重')
    assert.equal(h.ctx._prompts.length, 2, '两次呼叫均准入')
  } finally {
    release.resolve()
    await first
  }
  assert.match(await warned.promise, /模拟协议端发送失败/)
  t.mock.timers.tick(19_999)
  await call(43)
  assert.equal(attempts.length, 1, '失败后也保留原去重窗口')
  assert.equal(h.ctx._prompts.length, 3)
  assert.equal(h.sent.length, 0, '发送失败没有额外回执')

  await call(44, { userId: OTHER_QQ })
  await call(45, { groupId: GROUP_ID + 1 })
  t.mock.timers.tick(1)
  await call(46)
  assert.deepEqual(attempts.map(({ target, wire }) => [target, wire.match(/id=(\d+)/)?.[1]]), [
    [`group:${GROUP_ID}`, '41'], [`group:${GROUP_ID}`, '44'], [`group:${GROUP_ID + 1}`, '45'], [`group:${GROUP_ID}`, '46'],
  ])
  assert.equal(h.ctx._prompts.length, 6)
})

for (const [label, stop] of [
  ['重置', (h) => h.kernel.resetLine(`group:${GROUP_ID}`)],
  ['卸载', (h) => h.dispose()],
]) {
  test(`WAKE-ACK 等待出站装饰时${label}，旧应答不发送`, { timeout: 8000 }, async (t) => {
    const h = await boot(t, { config: { pacing: { merge: { enabled: true, waitMs: 60_000 } } } })
    const entered = Promise.withResolvers()
    const release = Promise.withResolvers()
    t.after(() => release.resolve())
    h.kernel.deliver.onDecorate(async (out) => {
      if (out.replyTo !== 51) return
      entered.resolve()
      await release.promise
    })
    const call = emitRaw(h.kernel, groupAtEvent({ text: '', messageId: 51, userId: MEMBER_QQ }))
    await entered.promise
    try {
      await stop(h)
    } finally {
      release.resolve()
      await call
    }
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(h.sent.length, 0)
    assert.equal(h.ctx._prompts.length, 0)
  })
}

test('WAKE-C 唤醒词+内容一条发完 → keyword 唤醒，不开窗口', async (t) => {
  const h = await boot(t, { gate: { keywords: '*: 小助手' } })
  await emitRaw(h.kernel, memberGroupEvent('小助手 帮我看看这个', { id: 13 }))
  assert.equal(h.tap.last().wake.kind, 'keyword')
  assert.ok(String(h.tap.last().wake.keyword).includes('小助手'))
  await waitFor(() => h.ctx._prompts[0], { label: 'keyword 唤醒进模型' })
})

test('WAKE-U 人设唤醒词与配置全局词合并生效（默认人设「大肥鱼」+ 配置「小助手」都能唤醒）', async (t) => {
  // keywordCooldownMs=0：两次命中别被关键词冷却挡掉（本用例只验词表合并）
  const h = await boot(t, { gate: { keywords: '*: 小助手', keywordCooldownMs: 0 } })
  // ① 默认人设自带的唤醒词（personas/蓝色大肥鱼.wake.txt → 大肥鱼）仍生效
  await emitRaw(h.kernel, memberGroupEvent('大肥鱼 在吗', { id: 15 }))
  assert.equal(h.tap.last().wake.kind, 'keyword')
  assert.ok(String(h.tap.last().wake.keyword).includes('大肥鱼'))
  // ② 控制台配置的全局词也同时生效（不再被"人设覆盖"吞掉）
  await emitRaw(h.kernel, memberGroupEvent('小助手 看下这个', { id: 16 }))
  assert.equal(h.tap.last().wake.kind, 'keyword')
  assert.ok(String(h.tap.last().wake.keyword).includes('小助手'))
  // ③ 人设文件的词表能被唤醒来源正确报告（合并态）
  const src = h.kernel.shared?.readWakeWords?.source?.()
  assert.ok(src, '应有唤醒词来源快照')
  assert.equal(src.from, 'persona+config', '人设词 + config 词应合并')
  assert.ok(src.effectiveGlobal.includes('大肥鱼') && src.effectiveGlobal.includes('小助手'))
})

test('WAKE-U2 状态快照：唤醒词分列 config / 人设（控制台「填空+添加」据此渲染，可删与只读分开）', async (t) => {
  const h = await boot(t, { gate: { keywords: '*: 小助手' } })
  const src = h.kernel.shared?.readWakeWords?.source?.()
  assert.ok(src, 'status.wake 的来源快照应可用（控制台编辑用）')
  assert.deepEqual(src.cfgGlobal, ['小助手'], 'config 词表可编辑')
  assert.ok(src.persona.includes('大肥鱼'), '人设文件词表只读展示')
  assert.ok(src.effectiveGlobal.includes('小助手') && src.effectiveGlobal.includes('大肥鱼'), '合并后都生效')
})

test('WAKE-S @别人但正文含唤醒词 → 按内容唤醒（不因 @ 别人漏唤醒）', async (t) => {
  const h = await boot(t, { gate: { keywords: '*: 小助手' } })
  await emitRaw(h.kernel, {
    post_type: 'message',
    message_type: 'group',
    group_id: GROUP_ID,
    user_id: MEMBER_QQ,
    message_id: 14,
    sender: { user_id: MEMBER_QQ, nickname: '群友' },
    message: [
      { type: 'at', data: { qq: String(OTHER_QQ) } },
      { type: 'text', data: { text: '小助手 你觉得呢' } },
    ],
  })
  assert.equal(h.tap.last().wake.kind, 'keyword')
})

test('WAKE-D/E 引用本机消息 → quote 唤醒；引用别人 → 不越界', async (t) => {
  const h = await boot(t)
  h.kernel.onebot.msgById = async (id) => ({ message_id: Number(id), sender: { user_id: 999999, nickname: '测试机器人' }, message: '我上一条' })
  await emitRaw(h.kernel, {
    post_type: 'message',
    message_type: 'group',
    group_id: GROUP_ID,
    user_id: MEMBER_QQ,
    message_id: 15,
    sender: { user_id: MEMBER_QQ, nickname: '群友' },
    message: [{ type: 'reply', data: { id: '900' } }, { type: 'text', data: { text: '接着说' } }],
  })
  assert.equal(h.tap.last().wake.kind, 'quote')

  const h2 = await boot(t)
  h2.kernel.onebot.msgById = async (id) => ({ message_id: Number(id), sender: { user_id: OTHER_QQ, nickname: '别人' }, message: '别人说的' })
  await emitRaw(h2.kernel, {
    post_type: 'message',
    message_type: 'group',
    group_id: GROUP_ID,
    user_id: MEMBER_QQ,
    message_id: 16,
    sender: { user_id: MEMBER_QQ, nickname: '群友' },
    message: [{ type: 'reply', data: { id: '901' } }, { type: 'text', data: { text: '接着说' } }],
  })
  assert.equal(h2.ctx._prompts.length, 0, '引用别人不唤醒')
})

test('WAKE-POKE 被戳：回戳；戳别人不理会', async (t) => {
  const h = await boot(t)
  const pokes = []
  h.kernel.onebot.poke = async (chatKey, qq) => {
    pokes.push({ chatKey, qq })
    return true
  }
  await emitRaw(h.kernel, {
    post_type: 'notice',
    notice_type: 'notify',
    sub_type: 'poke',
    group_id: GROUP_ID,
    user_id: MEMBER_QQ,
    target_id: 999999,
  })
  await waitFor(() => pokes.length === 1, { label: '回戳' })
  assert.equal(h.tap.last().stopReason, 'gate-wake:poke')

  await emitRaw(h.kernel, {
    post_type: 'notice',
    notice_type: 'notify',
    sub_type: 'poke',
    group_id: GROUP_ID,
    user_id: MEMBER_QQ,
    target_id: OTHER_QQ,
  })
  await sleep(30)
  assert.equal(pokes.length, 1, '戳别人不回戳')
})

test('WAKE-RECALL 引用本机消息 + 「撤回」：单条撤回成功即回执，且同一条只试一次', async (t) => {
  const h = await boot(t)
  const recalled = []
  h.kernel.onebot.recall = async (id) => {
    recalled.push(Number(id))
    return { ok: true }
  }
  // 被引消息必须是本机自己发的：selfId 由 stubNapcat 设成 999999
  h.kernel.onebot.msgById = async (id) => ({
    message_id: Number(id), sender: { user_id: h.kernel.onebot.selfId, nickname: '测试机器人' }, message: '我上一条',
  })
  const recallEvent = (id, text = '撤回这条') => ({
    post_type: 'message',
    message_type: 'group',
    group_id: GROUP_ID,
    user_id: MEMBER_QQ,
    message_id: id,
    sender: { user_id: MEMBER_QQ, nickname: '群友' },
    message: [{ type: 'reply', data: { id: '777' } }, { type: 'text', data: { text } }],
  })
  await emitRaw(h.kernel, recallEvent(20))
  await waitFor(() => recalled.length === 1, { label: '撤回一次' })
  assert.deepEqual(recalled, [777])
  assert.equal(h.tap.last().stopReason, 'gate-wake:recall')
  await emitRaw(h.kernel, recallEvent(21))
  await sleep(40)
  assert.deepEqual(recalled, [777], '同一条只试一次（批量重试会刷爆群）')
})

test('WAKE-RECALL 只撤本机自己的话，且只认「撤回」：引用别人的 / 说「撤销工具」都不动', async (t) => {
  const h = await boot(t)
  const recalled = []
  h.kernel.onebot.recall = async (id) => {
    recalled.push(Number(id))
    return { ok: true }
  }
  const reply = (id, text) => ({
    post_type: 'message',
    message_type: 'group',
    group_id: GROUP_ID,
    user_id: MEMBER_QQ,
    message_id: id,
    sender: { user_id: MEMBER_QQ, nickname: '群友' },
    message: [{ type: 'reply', data: { id: '888' } }, { type: 'text', data: { text } }],
  })

  // ① 引用的不是本机消息（2026-11-09 线上事故原样复现：技术描述里带「撤销」也不算）
  h.kernel.onebot.msgById = async (id) => ({ message_id: Number(id), sender: { user_id: OTHER_QQ, nickname: '别人' }, message: '别人上一条' })
  await emitRaw(h.kernel, reply(30, '检查失败 → 撤销工具 → 再次触发 assemble() → 无限循环'))
  await emitRaw(h.kernel, reply(31, '撤回这条'))
  await sleep(60)
  assert.deepEqual(recalled, [], '引用别人的消息，说撤回也不撤')

  // ② 引用的是本机消息，但只说了「撤销」→ 关键词闸拦下
  h.kernel.onebot.msgById = async (id) => ({ message_id: Number(id), sender: { user_id: h.kernel.onebot.selfId }, message: '我上一条' })
  await emitRaw(h.kernel, reply(32, '这个撤销工具的逻辑有问题'))
  await sleep(60)
  assert.deepEqual(recalled, [], '没明确说「撤回」就不撤')

  // ③ 引用本机消息 + 明确说「撤回」→ 正常撤（单测里「撤回」子串也算明确要求）
  await emitRaw(h.kernel, reply(33, '这条撤回一下'))
  await waitFor(() => recalled.length === 1, { label: '本机消息撤回一次' })
  assert.deepEqual(recalled, [888])
})

// ─────────────────────────────────────────────────────────────────────────────
// 命令
// ─────────────────────────────────────────────────────────────────────────────

test('CMD-1 /help：任意人可用，从命令表动态生成，零 token（群聊需先被叫到）', async (t) => {
  const h = await boot(t)
  await emitRaw(h.kernel, groupAtEvent({ text: '/help', messageId: 30, userId: MEMBER_QQ }))
  await waitFor(() => h.sent.length === 1, { label: '/help 回复' })
  const text = h.sent[0].wire
  for (const cmd of ['/status', '/reset', '/cancel', '/history']) assert.ok(text.includes(cmd), `应列出 ${cmd}`)
  assert.equal(h.ctx._prompts.length, 0, '/help 不进模型')

  // 群聊没被叫到：命令行也不执行（统一要求唤醒）
  await emitRaw(h.kernel, memberGroupEvent('/help', { id: 300 }))
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(h.sent.length, 1, '未唤醒的群聊 /help 不响应')
  assert.equal(h.tap.last().stopReason, 'gate-wake:not-woken')
})

test('CMD-1b 已唤醒后自然识别命令：前缀不必严格，未唤醒仍不扫描', async (t) => {
  const h = await boot(t)
  await emitRaw(h.kernel, groupAtEvent({ text: '帮我看看 /help，谢谢', messageId: 301, userId: MEMBER_QQ, at: true }))
  await waitFor(() => h.sent.length === 1, { label: '自然前缀 /help 回复' })
  assert.ok(h.sent[0].wire.includes('/status'), '自然前缀命令仍走动态帮助')
  assert.equal(h.ctx._prompts.length, 0, '自然命令不进模型')
  assert.equal(h.tap.last().stopReason, 'commands:help')

  await emitRaw(h.kernel, memberGroupEvent('群里有人讨论 /help 的用法', { id: 302, qq: MEMBER_QQ }))
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(h.sent.length, 1, '未唤醒时不扫描正文中的命令')
  assert.equal(h.ctx._prompts.length, 0, '未唤醒的命令讨论不进模型')
  assert.equal(h.tap.last().stopReason, 'gate-wake:not-woken')
})

test('CMD-1c 命令边界：中文可直接贴，URL / 路径里的命令不误触', async (t) => {
  const h = await boot(t, { gate: { keywords: '*: 小助手' } })
  // 中文紧贴唤醒词（线上真实写法）
  await emitRaw(h.kernel, memberGroupEvent('小助手/help', { id: 303, qq: MEMBER_QQ }))
  await waitFor(() => h.sent.length === 1, { label: '中文紧贴 /help 回复' })
  assert.ok(h.sent[0].wire.includes('/status'))
  assert.equal(h.ctx._prompts.length, 0)
  assert.equal(h.tap.last().stopReason, 'commands:help')

  // URL / 路径里的同名片段不算命令：不触发命令、不发回执
  for (const [i, text] of ['小助手 https://example.com/help', '小助手 file/help'].entries()) {
    await emitRaw(h.kernel, memberGroupEvent(text, { id: 305 + i, qq: MEMBER_QQ }))
    await new Promise((resolve) => setTimeout(resolve, 80))
    assert.notEqual(h.tap.last().stopReason, 'commands:help', `不应误触命令：${text}`)
    assert.equal(h.sent.length, 1, `不应有命令回执：${text}`)
  }
})

test('CMD-2 非主人调用主人命令一律被拒', async (t) => {
  const h = await boot(t)
  for (const cmd of ['/status', '/reset', '/resetall confirm', '/cancel', '/quota']) {
    await emitRaw(h.kernel, groupAtEvent({ text: cmd, messageId: 31, userId: MEMBER_QQ }))
  }
  await waitFor(() => h.sent.length >= 5, { label: '拒绝回执' })
  for (const s of h.sent) assert.ok(s.wire.includes('只有主人'), `应拒绝：${s.wire}`)
  assert.equal(h.ctx._prompts.length, 0)
})

test('CMD-3 /status 主人：显示本线会话', async (t) => {
  const h = await boot(t)
  await emitRaw(h.kernel, groupAtEvent({ text: '你好', messageId: 32 }))
  await waitFor(() => h.ctx._prompts[0], { label: '先建会话' })
  await emitRaw(h.kernel, groupAtEvent({ text: '/status', messageId: 33 }))
  await waitFor(() => h.sent.length >= 1, { label: '/status 回执' })
  assert.ok(h.sent.at(-1).wire.includes('状态'))
  assert.ok(h.sent.at(-1).wire.includes('群聊'), '显示聊天类型（chatKey 里的号码会被出口脱敏，别断言原串）')
})

test('CMD-4 /reset：归档旧会话 + 删映射；下一条消息开新会话', async (t) => {
  const h = await boot(t)
  await emitRaw(h.kernel, groupAtEvent({ text: '你好', messageId: 40 }))
  const first = await waitFor(() => h.kernel.dsh.sessions?.get?.(`group:${GROUP_ID}`), { label: '建会话' })
  await emitRaw(h.kernel, groupAtEvent({ text: '/reset', messageId: 41 }))
  await waitFor(() => h.ctx._workspaceRegistry.archived.length > 0, { label: '归档旧会话' })
  assert.deepEqual(h.ctx._workspaceRegistry.archived, [first])
  assert.equal(h.kernel.dsh.sessions?.get?.(`group:${GROUP_ID}`), undefined, '映射已删')
  await emitRaw(h.kernel, groupAtEvent({ text: '新话题', messageId: 42 }))
  const second = await waitFor(() => h.kernel.dsh.sessions?.get?.(`group:${GROUP_ID}`), { label: '新会话' })
  assert.notEqual(second, first, '重新开新会话')
})

test('CMD-5 /resetall：不带 confirm 只提示不动；confirm 后归档并清空', async (t) => {
  const h = await boot(t)
  await emitRaw(h.kernel, groupAtEvent({ text: '你好', messageId: 50 }))
  await waitFor(() => h.kernel.dsh.sessions?.get?.(`group:${GROUP_ID}`), { label: '建会话' })
  await emitRaw(h.kernel, groupAtEvent({ text: '/resetall', messageId: 51 }))
  await waitFor(() => h.sent.length >= 1, { label: '提示' })
  assert.ok(h.sent.at(-1).wire.includes('/resetall confirm'))
  assert.ok(h.kernel.dsh.sessions?.get?.(`group:${GROUP_ID}`), '不带 confirm 不删映射')
  await emitRaw(h.kernel, groupAtEvent({ text: '/resetall confirm', messageId: 52 }))
  await waitFor(() => h.ctx._workspaceRegistry.archived.length > 0, { label: 'confirm 后归档' })
  assert.equal(h.kernel.dsh.sessions?.get?.(`group:${GROUP_ID}`), undefined)
})

test('CMD-7 /history：群历史进 prompt 并放行进模型；命令后正题不被吃掉', async (t) => {
  const h = await boot(t)
  h.kernel.onebot.groupHistory = async () => [
    { message_id: 901, time: Math.floor(Date.now() / 1000) - 60, sender: { user_id: OTHER_QQ, nickname: '群友' }, message: [{ type: 'text', data: { text: '之前聊到火锅' } }] },
  ]
  await emitRaw(h.kernel, groupAtEvent({ text: '/history 10 你觉得哪家好吃', messageId: 53 }))
  const prompt = await waitFor(() => h.ctx._prompts[0], { label: '/history 进模型' })
  const text = prompt.content[0].text
  assert.ok(text.includes('之前聊到火锅'), '历史进 prompt')
   assert.ok(text.includes(`群友(QQ:${OTHER_QQ}): 之前聊到火锅`), '历史行必须带 QQ 号，避免同名归属错误')
  assert.ok(text.includes('哪家好吃'), '命令后的正题保留')
})

// ─────────────────────────────────────────────────────────────────────────────
// 发图白名单 / 入站文件
// ─────────────────────────────────────────────────────────────────────────────

test('FILE-1 send_image 白名单：外部绝对路径被拒；白名单内文件可发（走唯一媒体出站口）', async (t) => {
  const allowDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-allow-'))
  const h = await boot(t, { config: { pluginConfig: { 'file-transfer': { imageWhitelist: [allowDir] } } } })
  const sendImage = h.ctx._registeredTools.get('mcp__qq__send_image')
  assert.ok(sendImage, '应注册 send_image')
  const outside = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-outside-')), 'a.png')
  fs.writeFileSync(outside, 'x')
  await assert.rejects(() => sendImage.execute({ target: `group:${GROUP_ID}`, file: outside }), /白名单/i)
  const inside = path.join(allowDir, 'ok.png')
  fs.writeFileSync(inside, 'x')
  const before = h.sent.length
  const r = await sendImage.execute({ target: `group:${GROUP_ID}`, file: inside })
  assert.equal(r.ok, true)
  assert.equal(h.sent.length, before + 1, '白名单内图片经唯一出站口发出')
  assert.equal(h.sent.at(-1).kind, 'media')
})

test('FILE-2 QQ 只收不发文件：只注册 send_image，没有发文件工具', async (t) => {
  const h = await boot(t)
  const names = [...h.ctx._registeredTools.keys()]
  assert.ok(names.includes('mcp__qq__send_image'))
  assert.equal(names.some((n) => /send_file|upload_file/.test(n)), false)
})

test('FILE-3 入站文件落盘：文件名带时间戳前缀防覆盖', async (t) => {
  const h = await boot(t)
  const uploadDir = path.join(h.dataDir, 'qq_uploads')
  fs.mkdirSync(uploadDir, { recursive: true })
  fs.writeFileSync(path.join(uploadDir, 'incoming.txt'), 'hello')
  h.kernel.onebot.getFile = async () => ({ file: path.join(uploadDir, 'incoming.txt') })
  await emitRaw(h.kernel, {
    post_type: 'message',
    message_type: 'private',
    user_id: MEMBER_QQ,
    message_id: 60,
    sender: { user_id: MEMBER_QQ, nickname: '网友' },
    message: [{ type: 'file', data: { file_id: 'f1', name: 'a.txt', file_size: 5, url: '' } }],
  })
  await sleep(80)
  const saved = fs.readdirSync(uploadDir).filter((n) => n !== 'incoming.txt')
  assert.ok(saved.length >= 1, `入站文件应落盘：${fs.readdirSync(uploadDir).join(',')}`)
  assert.match(saved[0], /^\d{8,}/, '文件名带时间戳前缀防覆盖')
})

// ── 文件与图片页（file-transfer）新增控制项 ─────────────────────────
function privateFileEvent(files, { id = 61, qq = MEMBER_QQ } = {}) {
  return {
    post_type: 'message',
    message_type: 'private',
    user_id: qq,
    message_id: id,
    sender: { user_id: qq, nickname: '网友' },
    message: files.map((f) => ({
      type: 'file',
      data: { file_id: f.file_id || 'f', name: f.name, file_size: f.size || 0, url: f.url || '' },
    })),
  }
}

test('FILE-4 单个文件大小上限：超限不下载、不落盘，hint 如实说明', async (t) => {
  const h = await boot(t, { config: { pluginConfig: { 'file-transfer': { maxFileMB: 1 } } } })
  const uploadDir = path.join(h.dataDir, 'qq_uploads')
  fs.mkdirSync(uploadDir, { recursive: true })
  const big = path.join(h.dataDir, 'big.bin')
  fs.writeFileSync(big, Buffer.alloc(1200 * 1024))
  await emitRaw(h.kernel, privateFileEvent([{ name: 'big.bin', size: 1200 * 1024, url: big }]))
  await sleep(80)
  const hint = (h.tap.last()?.hint || []).join('\n')
  assert.match(hint, /超过上限/)
  assert.equal(fs.readdirSync(uploadDir).length, 0, '超限文件不应落盘')
})

test('FILE-5 总开关关闭：不收入站文件、send_image 拒绝发图', async (t) => {
  const h = await boot(t, { config: { pluginConfig: { 'file-transfer': { enabled: false } } } })
  const uploadDir = path.join(h.dataDir, 'qq_uploads')
  fs.mkdirSync(uploadDir, { recursive: true })
  const f = path.join(h.dataDir, 'x.txt')
  fs.writeFileSync(f, 'hello')
  h.kernel.onebot.getFile = async () => ({ file: f })
  await emitRaw(h.kernel, privateFileEvent([{ name: 'x.txt', size: 5 }], { id: 62 }))
  await sleep(80)
  assert.equal(fs.readdirSync(uploadDir).length, 0, '开关关闭时不应落盘')
  const tool = h.ctx._registeredTools.get('mcp__qq__send_image')
  assert.ok(tool && typeof tool.execute === 'function', 'send_image 应已注册')
  await assert.rejects(() => tool.execute({ target: 'private:10001', file: f }), /未启用/)
})

test('FILE-6 单条消息文件数上限：只处理前 N 个并提示', async (t) => {
  const h = await boot(t, { config: { pluginConfig: { 'file-transfer': { maxFilesPerMsg: 2 } } } })
  const uploadDir = path.join(h.dataDir, 'qq_uploads')
  fs.mkdirSync(uploadDir, { recursive: true })
  const src = path.join(h.dataDir, 'src.txt')
  fs.writeFileSync(src, 'x')
  h.kernel.onebot.getFile = async () => ({ file: src })
  await emitRaw(h.kernel, privateFileEvent([
    { name: 'a.txt', size: 1, url: src },
    { name: 'b.txt', size: 1, url: src },
    { name: 'c.txt', size: 1, url: src },
  ], { id: 63 }))
  await sleep(120)
  assert.equal(fs.readdirSync(uploadDir).length, 2, `应只落盘 2 个，实际 ${fs.readdirSync(uploadDir).length}`)
  const hint = (h.tap.last()?.hint || []).join('\n')
  assert.match(hint, /只处理前 2 个/)
})

test('FILE-7 启动清理过期入站文件（保留 keepDays 天，默认 7）', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-ft-'))
  const uploadDir = path.join(dataDir, 'qq_uploads')
  fs.mkdirSync(uploadDir, { recursive: true })
  const oldFile = path.join(uploadDir, 'old.txt')
  const newFile = path.join(uploadDir, 'new.txt')
  fs.writeFileSync(oldFile, 'old')
  fs.writeFileSync(newFile, 'new')
  const tenDaysAgo = (Date.now() - 10 * 24 * 3600 * 1000) / 1000
  fs.utimesSync(oldFile, tenDaysAgo, tenDaysAgo)
  const h = await bootKernel({ dataDir })
  t.after(() => h.dispose())
  assert.equal(fs.existsSync(oldFile), false, '超过 7 天的入站文件应被清理')
  assert.equal(fs.existsSync(newFile), true, '未过期的文件应保留')
})

// ── 下载策略：默认「被叫才下」 ───────────────────────────────────
function groupFileEvent(files, { at = false, id = 64, qq = MEMBER_QQ } = {}) {
  const message = []
  if (at) message.push({ type: 'at', data: { qq: '999999' } })
  message.push({ type: 'text', data: { text: '看下这个文件' } })
  for (const f of files) {
    message.push({
      type: 'file',
      data: { file_id: f.file_id || 'f', name: f.name, file_size: f.size || 0, url: f.url || '' },
    })
  }
  return {
    post_type: 'message',
    message_type: 'group',
    group_id: GROUP_ID,
    user_id: qq,
    message_id: id,
    sender: { user_id: qq, nickname: '群友' },
    message,
  }
}

test('FILE-8 群聊没叫它 → 默认不下载（被叫才下）', async (t) => {
  const h = await boot(t)
  const uploadDir = path.join(h.dataDir, 'qq_uploads')
  fs.mkdirSync(uploadDir, { recursive: true })
  const src = path.join(h.dataDir, 'src.txt')
  fs.writeFileSync(src, 'x')
  h.kernel.onebot.getFile = async () => ({ file: src })
  await emitRaw(h.kernel, groupFileEvent([{ name: 'x.txt', size: 1, url: src }], { at: false }))
  await sleep(120)
  assert.equal(h.tap.last()?.wake, null, '没叫它 = 不唤醒')
  assert.equal(fs.readdirSync(uploadDir).length, 0, '没叫它的群消息不应下载文件')
})

test('FILE-9 群里 @ 它 + 文件 → 落盘并写进 hint', async (t) => {
  const h = await boot(t)
  const uploadDir = path.join(h.dataDir, 'qq_uploads')
  fs.mkdirSync(uploadDir, { recursive: true })
  const src = path.join(h.dataDir, 'src.txt')
  fs.writeFileSync(src, 'x')
  h.kernel.onebot.getFile = async () => ({ file: src })
  await emitRaw(h.kernel, groupFileEvent([{ name: 'y.txt', size: 1, url: src }], { at: true, id: 65 }))
  await sleep(150)
  assert.equal(fs.readdirSync(uploadDir).length, 1, '被 @ 时应下载文件')
  const hint = (h.tap.last()?.hint || []).join('\n')
  assert.match(hint, /\[文件: /, 'hint 应告诉模型文件落盘路径')
})

test('FILE-10 策略改成「过门禁都下」→ 没叫它也落盘（passive-tap）', async (t) => {
  const h = await boot(t, { config: { pluginConfig: { 'file-transfer': { downloadPolicy: 'all' } } } })
  const uploadDir = path.join(h.dataDir, 'qq_uploads')
  fs.mkdirSync(uploadDir, { recursive: true })
  const src = path.join(h.dataDir, 'src.txt')
  fs.writeFileSync(src, 'x')
  h.kernel.onebot.getFile = async () => ({ file: src })
  await emitRaw(h.kernel, groupFileEvent([{ name: 'z.txt', size: 1, url: src }], { at: false, id: 66 }))
  await sleep(150)
  assert.equal(fs.readdirSync(uploadDir).length, 1, '「都下」策略下没叫也会落盘')
})

test('WAKE-RECALL 撤回失败：不把 协议端原始报错回显到群里（2026-10-23 事故回归）', async (t) => {
  const h = await boot(t)
  // 撤回只对本机自己发的消息生效，得先让被引消息是「本机说的」
  h.kernel.onebot.msgById = async (id) => ({ message_id: Number(id), sender: { user_id: h.kernel.onebot.selfId }, message: '我上一条' })
  h.kernel.onebot.recall = async () => ({
    ok: false,
    raw: 'Timeout: NTEvent serviceAndMethod:NodeIKernelMsgService/recallMsg ListenerName:NodeIKernelMsgListener/onMsgInfoListUpdate EventRet:\n{"result":7,"errMsg":"decode failed!"}',
    msg: '撤回失败: Timeout: NTEvent serviceAndMethod:NodeIKernelMsgService/recallMsg EventRet:\n{"result":7,"errMsg":"decode failed!"}',
  })
  await emitRaw(h.kernel, {
    post_type: 'message',
    message_type: 'group',
    group_id: GROUP_ID,
    user_id: MEMBER_QQ,
    message_id: 31,
    sender: { user_id: MEMBER_QQ, nickname: '群友' },
    message: [{ type: 'reply', data: { id: '778' } }, { type: 'text', data: { text: '撤回这条' } }],
  })
  await waitFor(() => h.sent.length >= 1, { label: '撤回失败回执' })
  const wire = h.sent.at(-1).wire
  assert.ok(wire.includes('撤回没成功'), `应给人话回执：${wire}`)
  for (const bad of ['NTEvent', 'EventRet', 'decode failed', 'recallMsg', 'onMsgInfoListUpdate']) {
    assert.equal(wire.includes(bad), false, `不应回显内部报错：${bad}`)
  }
})

test('CMD-7b /history 上限 500：请求条数被夹到 500，默认仍是 50', async (t) => {
  const h = await boot(t)
  const asked = []
  h.kernel.onebot.groupHistory = async (gid, count) => {
    asked.push(count)
    return [{ message_id: 902, time: Math.floor(Date.now() / 1000) - 60, sender: { user_id: OTHER_QQ, nickname: '群友' }, message: [{ type: 'text', data: { text: '历史一条' } }] }]
  }
  await emitRaw(h.kernel, groupAtEvent({ text: '/history 9999', messageId: 61 }))
  await waitFor(() => asked.length >= 1, { label: '/history 上限' })
  assert.equal(asked[0], 502, `超过上限应夹到 500（请求 500+2），实际 ${asked[0]}`)

  await emitRaw(h.kernel, groupAtEvent({ text: '/history', messageId: 62 }))
  await waitFor(() => asked.length >= 2, { label: '/history 默认' })
  assert.equal(asked[1], 52, `不带参数应默认 50（请求 50+2），实际 ${asked[1]}`)

  for (const [i, invalid] of ['0', '-5', '1.5'].entries()) {
    await emitRaw(h.kernel, groupAtEvent({ text: `/history ${invalid}`, messageId: 63 + i }))
    await waitFor(() => h.sent.some(s => s.wire.includes('条数必须是正整数')))
    assert.equal(asked.length, 2, '无效条数不请求协议端')
    h.sent.length = 0
  }
  await emitRaw(h.kernel, groupAtEvent({ text: '/history 看看2026年的话题', messageId: 66 }))
  await waitFor(() => asked.length === 3)
  assert.equal(asked[2], 52, '不能把问题里的数字当成条数')
})

test('send_message 的 sticker 参数：插件没装/没开 → 如实说被忽略；装了 → 走 shared 钩子发出', async (t) => {
  const h = await boot(t)
  const send = h.ctx._registeredTools.get('mcp__qq__send_message')
  h.kernel.dsh.sessions.set(`group:${GROUP_ID}`, 'sid-x')
  const r1 = await send.execute({ target: `group:${GROUP_ID}`, text: '正文一句', sticker: '无语' }, { agent: { session: { id: 'sid-x' } } })
  assert.equal(r1.ok, true)
  // 默认 boot 里 stickers 插件在但库是空的：sticker 会说没挑到（不是静默吞掉参数）
  assert.equal(r1.sticker?.ok, false, '挑不到表情包时应如实报')
  assert.ok(String(r1.sticker?.reason || '').length > 0, '要给一句原因')

  const sent = []
  h.kernel.shared.stickerSend = async ({ target, query }) => {
    sent.push({ target, query })
    return { ok: true, pick: { id: 1 } }
  }
  const r2 = await send.execute({ target: `group:${GROUP_ID}`, text: '再来一句', sticker: '#1' }, { agent: { session: { id: 'sid-x' } } })
  assert.deepEqual(r2.sticker, { ok: true, pick: { id: 1 } }, '装了就走 shared 钩子')
  assert.deepEqual(sent, [{ target: `group:${GROUP_ID}`, query: '#1' }])
})

test('send_message 同回合幂等：同一条正文重复调用只真发一次（2026-11-23 修）', async (t) => {
  // 来历：模型曾在一次回复里给出两个相同的 send_message 调用，拆条只吃到其中一个，
  // 另一份整段落成「拆好的 3 段之外又冒出一条全文」。按未拆分的整段正文判重。
  const h = await boot(t)
  const send = h.ctx._registeredTools.get('mcp__qq__send_message')
  const chat = `group:${GROUP_ID}`
  h.kernel.dsh.sessions.set(chat, 'sid-dedupe')
  h.kernel.turnBySession.set('sid-dedupe', { chatKey: chat })
  const exec = { agent: { session: { id: 'sid-dedupe' } } }
  const longText = '咱不怕换壳子，怕的是换完之后说话的不是咱，汝也听不出差别来。'
  const r1 = await send.execute({ target: `group:${GROUP_ID}`, text: longText }, exec)
  const r2 = await send.execute({ target: `group:${GROUP_ID}`, text: longText }, exec)
  assert.equal(r1.ok, true)
  assert.equal(r1.duplicate, undefined, '第一次正常发')
  assert.equal(r2.duplicate, true, '第二次同文调用被幂等挡住')
  assert.equal(r2.message_id, r1.message_id, '返回上一条 message_id，模型不会以为没发出去')
  const stickerCalls = []
  h.kernel.shared.stickerSend = async ({ target, query }) => {
    stickerCalls.push({ target, query })
    return { ok: true }
  }
  const duplicateWithSticker = await send.execute({ target: chat, text: longText, sticker: '#5' }, exec)
  assert.equal(duplicateWithSticker.duplicate, true, '重复正文仍然被挡')
  assert.deepEqual(duplicateWithSticker.sticker, { ok: true }, '重复正文不应吞掉显式要求的表情')
  assert.deepEqual(stickerCalls, [{ target: chat, query: '#5' }])
  assert.equal('stickerNote' in duplicateWithSticker, false, '不再重复提示模型追加表情')
  assert.equal(h.sent.filter((s) => s.kind === 'msg').length, 1, '只真发一条正文')

  // 不同正文照常发
  const r3 = await send.execute({ target: `group:${GROUP_ID}`, text: '换一句完全不一样的话。' }, exec)
  assert.equal(r3.ok, true)
  assert.equal(h.sent.filter((s) => s.kind === 'msg').length, 2)

  // 短反应不算重复：真人会连说「嗯。」
  const r4 = await send.execute({ target: `group:${GROUP_ID}`, text: '嗯。' }, exec)
  const r5 = await send.execute({ target: `group:${GROUP_ID}`, text: '嗯。' }, exec)
  assert.equal(r4.duplicate, undefined)
  assert.equal(r5.duplicate, undefined, '短句不拦')

  // 换一轮（新 turnCtx）后，同样的长句可以再发（判重只在回合内）
  h.kernel.dsh.sessions.set(chat, 'sid-dedupe-2')
  h.kernel.turnBySession.set('sid-dedupe-2', { chatKey: chat })
  const r6 = await send.execute({ target: chat, text: longText }, { agent: { session: { id: 'sid-dedupe-2' } } })
  assert.equal(r6.ok, true, '跨回合不拦')
  assert.equal(r6.duplicate, undefined)
})

test('send_message 去重集成：并发、自动拆条、撤回成功与失败', async (t) => {
  const h = await boot(t, { config: { pluginConfig: {
    'persona-voice': { splitReplyEnabled: true, splitReplyProbability: 100, splitReplyDelayMs: 0.01 },
  } } })
  const send = h.ctx._registeredTools.get('mcp__qq__send_message')
  const recall = h.ctx._registeredTools.get('mcp__qq__recall')
  const chat = `group:${GROUP_ID}`
  h.kernel.dsh.sessions.set(chat, 'sid-dedupe-integration')
  h.kernel.turnBySession.set('sid-dedupe-integration', { chatKey: chat })
  const exec = { agent: { session: { id: 'sid-dedupe-integration' } } }
  const first = '今天准备试做一盘饼干。'
  const second = '烤箱需要提前预热十分钟。'
  const text = first + second
  const [r1, r2, r3] = await Promise.all([
    send.execute({ target: chat, text }, exec),
    send.execute({ target: chat, text }, exec),
    send.execute({ target: chat, text: first }, exec),
  ])
  assert.equal(r2.duplicate, true)
  assert.equal(r3.duplicate, true)
  await waitFor(() => h.sent.filter((s) => s.kind === 'msg').length === 2)
  h.kernel.onebot.recall = async () => ({ ok: false, msg: 'denied' })
  await assert.rejects(recall.execute({ message_id: r1.message_id }, exec), /denied/)
  assert.equal((await send.execute({ target: chat, text }, exec)).duplicate, true)
  h.kernel.onebot.recall = async () => ({ ok: true })
  await recall.execute({ message_id: r1.message_id }, exec)
  assert.equal((await send.execute({ target: chat, text: first }, exec)).duplicate, true, '撤回首条不解锁整批正文')
  h.kernel.shared.stickerSend = async ({ target, query }) => ({ ok: true, target, query })
  const rewritten = await send.execute({ target: chat, text: '今天打算烤一盘饼干。预热烤箱十分钟。', sticker: '#8' }, exec)
  assert.equal(rewritten.duplicate, true, '换措辞仍被批次限制拦下')
  assert.deepEqual(rewritten.sticker, { ok: true, target: chat, query: '#8' }, '批次锁只限制正文')
  assert.equal(r1.split, true)
  assert.equal(r1.status, 'sent')
  assert.equal(r1.parts.length, 2)
  assert.ok(r1.parts.every((p) => p.status === 'sent' && p.message_id))
  assert.equal(h.sent.filter((s) => s.kind === 'msg').length, 2)
  h.kernel.turnBySession.set('sid-dedupe-integration', { chatKey: chat })
  assert.equal((await send.execute({ target: chat, text: first }, exec)).duplicate, undefined, '下一轮正常发送')
})

test('WAKE-NOTICE 无身份 notice（点赞 profile_like / bot_offline）：不建会话、不进模型、不留出站', async (t) => {
  const h = await boot(t)
  // 2026-10-25 13:57 事故原样：OneBot 的点赞通知只有 operator_id，没有 user_id/group_id
  await emitRaw(h.kernel, {
    post_type: 'notice',
    notice_type: 'notify',
    sub_type: 'profile_like',
    operator_id: MEMBER_QQ,
    operator_nick: '群友',
    times: 1,
    time: Math.floor(Date.now() / 1000),
  })
  await emitRaw(h.kernel, { post_type: 'notice', notice_type: 'bot_offline', user_id: 123456789 })
  await sleep(150)
  assert.equal(h.ctx._prompts.length, 0, 'notice 不进模型')
  assert.equal(h.ctx._sessions.size, 0, '不建 DSH 会话（曾经的 private:undefined）')
  assert.equal(h.sent.length, 0, '不产生出站')
})

test('normalizeEvent：无 user_id/group_id 的 notice 直接丢；正常 poke/入群不受影响', async () => {
  const { normalizeEvent } = await import('../kernel/format.js')
  assert.equal(normalizeEvent({ post_type: 'notice', notice_type: 'notify', sub_type: 'profile_like', operator_id: 1 }, 123456789), null)
  assert.equal(normalizeEvent({ post_type: 'notice', notice_type: 'bot_offline' }, 123456789), null)
  const poke = normalizeEvent({ post_type: 'notice', notice_type: 'notify', sub_type: 'poke', group_id: GROUP_ID, user_id: MEMBER_QQ, target_id: 123456789 }, 123456789)
  assert.ok(poke, '群戳一戳仍要进管线（intercept 回戳）')
  assert.equal(poke.chatKey, `group:${GROUP_ID}`)
  const inc = normalizeEvent({ post_type: 'notice', notice_type: 'group_increase', group_id: GROUP_ID, user_id: MEMBER_QQ }, 123456789)
  assert.ok(inc, '入群通知仍要进管线（group-welcome 用）')
})
