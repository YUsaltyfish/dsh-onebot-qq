/**
 * test/audit-voice-spontaneous.test.js — 出站钩子链 / 句池 / 主动接话轮。
 *
 * 迁移自旧 `audit-voice-spontaneous.test.js`：保留行为级断言；删除旧实现顺序快照、站点自检对照。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { bootKernel, startPrompt, endPrompt, emitRaw, waitFor, ADMIN_QQ, GROUP_ID, MEMBER_QQ, groupAtEvent, privateEvent } from './helpers.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function boot(t, { config = {}, pacing = null } = {}) {
  const h = await bootKernel({
    config: {
      pacing: pacing || { merge: { enabled: false }, reply: { quietHours: { enabled: false } } },
      ...config,
      pluginConfig: {
        'link-parser': { enabled: false },
        'persona-voice': {},
        'gate-wake': { adminQq: ADMIN_QQ },
        ...(config.pluginConfig || {}),
      },
    },
  })
  t.after(() => h.dispose())
  return h
}

test('人设插件不改模型指定的引用：触发消息与更早消息都照常引用', async (t) => {
  const h = await boot(t)
  const send = h.ctx._registeredTools.get('mcp__qq__send_message')
  h.ctx.setPromptHandler(async (req) => {
    // 真机链路：DSH start → 对应请求 user/message 绑定本轮 → 工具执行 → end
    startPrompt(h.ctx, req)
    await send.execute({ target: `group:${GROUP_ID}`, text: '回复刚来的那条', reply_to: 88 }, { agent: { session: { id: req.sessionId } } })
    endPrompt(h.ctx, req)
  })
  // 本轮 triggerMsgId 由入站消息（88）决定
  h.kernel.activeTurns.set(`group:${GROUP_ID}`, null)

  await emitRaw(h.kernel, groupAtEvent({ text: '触发', messageId: 88 }))
  await waitFor(() => h.sent.length >= 1, { label: '第一次出站' })
  assert.ok(h.sent.at(-1).wire.includes('[CQ:reply,id=88]'), '显式引用刚触发消息应保留')

  h.ctx.setPromptHandler(async (req) => {
    startPrompt(h.ctx, req)
    await send.execute({ target: `group:${GROUP_ID}`, text: '回复更早那条', reply_to: 77 }, { agent: { session: { id: req.sessionId } } })
    endPrompt(h.ctx, req)
  })
  // 新一轮：消息 89，turnCtx.triggerMsgId=89，显式引用 77 ≠ 触发消息 → 保留
  await emitRaw(h.kernel, groupAtEvent({ text: '触发2', messageId: 89 }))
  await waitFor(() => h.sent.length >= 2, { label: '第二次出站' })
  assert.ok(h.sent.at(-1).wire.includes('[CQ:reply,id=77]'), '引用更早的旧消息应保留')
})

test('人设插件不拆模型回复：多句正文仍单次完整出站', async (t) => {
  const h = await boot(t)
  const send = h.ctx._registeredTools.get('mcp__qq__send_message')
  const text = '好呀，这个我知道。今天天气不错，适合出去玩，要不要一起？'
  h.ctx.setPromptHandler(async (req) => {
    await send.execute({ target: `group:${GROUP_ID}`, text }, { agent: { session: { id: req.sessionId } } })
  })
  await emitRaw(h.kernel, groupAtEvent({ text: '在吗', messageId: 101 }))
  await waitFor(() => h.sent.length >= 1, { label: '单次出站' })
  await sleep(80)
  assert.equal(h.sent.length, 1)
  assert.equal(h.sent[0].wire, text)
})

test('主动接话轮硬约束：不自动 @、保留显式引用、不套长文卡片（代码强制，不靠提示词）', async (t) => {
  const h = await boot(t)
  const turnCtx = { wakeKind: 'proactive', chatKey: `group:${GROUP_ID}`, triggerMsgId: null }
  const r = await h.kernel.deliver(`group:${GROUP_ID}`, '[AT:qq=555555] 随口插一句', { replyTo: 50, turnCtx })
  assert.equal(r.ats.length, 0, '主动接话剥掉 @')
  assert.equal(r.replyTo, 50, '引用按显式参数保留')
  assert.equal(h.sent.at(-1).wire.includes('[CQ:at'), false)
  assert.equal(h.sent.at(-1).wire.includes('[CQ:reply,id=50]'), true)
})

test('句池三级回落：人设 .lines.txt → _默认.lines.txt → 内置兜底；改文件立刻生效（热读）', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-voice-'))
  const personaDir = path.join(dataDir, 'personas')
  fs.mkdirSync(personaDir, { recursive: true })
  fs.writeFileSync(path.join(personaDir, 'tester.lines.txt'), '## poke\n专属戳一戳\n')
  fs.writeFileSync(path.join(personaDir, '_默认.lines.txt'), '## poke\n底池戳\n')

  const h = await bootKernel({
    dataDir,
    config: {
      pacing: { merge: { enabled: false } },
      pluginConfig: {
        'link-parser': { enabled: false },
        'persona-voice': { personaDir: 'personas', activePersona: 'tester', splitReplyEnabled: false },
        'gate-wake': { adminQq: ADMIN_QQ },
      },
    },
  })
  t.after(() => h.dispose())
  h.kernel.onebot.poke = async () => false // 回戳不可用 → 用句池回一句

  const poke = (qq, id) => ({
    post_type: 'notice',
    notice_type: 'notify',
    sub_type: 'poke',
    group_id: GROUP_ID,
    user_id: qq,
    target_id: 999999,
  })
  await emitRaw(h.kernel, poke(50001, 1))
  await waitFor(() => h.sent.length === 1, { label: '人设句池' })
  assert.ok(h.sent[0].wire.includes('专属戳一戳'), `应走人设句池：${h.sent[0].wire}`)

  // 热读：改文件后下一条立刻生效（mtime/size 变化）
  await sleep(20)
  fs.writeFileSync(path.join(personaDir, 'tester.lines.txt'), '## poke\n改过的戳一戳\n')
  await emitRaw(h.kernel, poke(50002, 2))
  await waitFor(() => h.sent.length === 2, { label: '热读后' })
  assert.ok(h.sent[1].wire.includes('改过的戳一戳'), `句池应热读：${h.sent[1].wire}`)

  // 去掉人设句池 → 回落共享底池
  fs.unlinkSync(path.join(personaDir, 'tester.lines.txt'))
  await emitRaw(h.kernel, poke(50003, 3))
  await waitFor(() => h.sent.length === 3, { label: '底池回落' })
  assert.ok(h.sent[2].wire.includes('底池戳'), `人设缺节应回落底池：${h.sent[2].wire}`)
})

test('两条线并发：工具按 DSH 会话 id 认线，target 写错时按会话纠正（不串线）', async (t) => {
  const h = await boot(t)
  const send = h.ctx._registeredTools.get('mcp__qq__send_message')
  const sessions = []
  h.ctx.setPromptHandler(async (req) => {
    sessions.push(req.sessionId)
    // 真机链路：turn/start 绑定本轮（私聊），工具才能按会话纠正 target
    startPrompt(h.ctx, req)
    // 模型把 target 写成了群，但本轮其实是私聊会话 → 工具应按会话纠正
    await send.execute({ target: `group:${GROUP_ID}`, text: '我是私聊回复' }, { agent: { session: { id: req.sessionId } } })
    endPrompt(h.ctx, req)
  })
  await emitRaw(h.kernel, privateEvent({ text: '私聊一句', messageId: 110 }))
  await waitFor(() => h.sent.length >= 1, { label: '私聊出站' })
  assert.equal(h.sent.at(-1).target, `private:${ADMIN_QQ}`, '按会话纠正 target，不串到群里')
})

test('插件热关：persona-voice.enabled=false → pick() 返回空，调用方回落各自内置兜底句', async (t) => {
  const h = await boot(t, {
    config: {
      pluginConfig: {
        'persona-voice': { enabled: false },
        'gate-wake': { adminQq: ADMIN_QQ },
      },
    },
  })
  h.kernel.onebot.poke = async () => false
  const persona = h.kernel.plugins.find((p) => p.id === 'persona-voice')
  assert.equal(persona.cfg.enabled, false)
  const pick = h.kernel.shared.linesPool?.pick
  assert.equal(typeof pick, 'function', '共享槽仍在（访问器），只是内部禁用')
  assert.equal(pick('poke'), '', '热关后句池不返回内容（插件的裁决）')
  // gate-wake 的入口照旧能回一句：回落到它自己的内置兜底句
  await emitRaw(h.kernel, {
    post_type: 'notice',
    notice_type: 'notify',
    sub_type: 'poke',
    group_id: GROUP_ID,
    user_id: MEMBER_QQ,
    target_id: 999999,
  })
  await waitFor(() => h.sent.length >= 1, { label: 'poke 兜底句' })
  assert.ok(String(h.sent[0].wire).trim().length > 0, '句池关闭不哑火（gate-wake 内置兜底）')
})
