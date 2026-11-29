import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bootKernel, GROUP_ID } from './helpers.mjs'
import fileTransfer from '../plugins/file-transfer/index.js'

const execOf = id => ({ agent: { session: { id } } })
const tool = (h, name) => {
  const registered = h.ctx._registeredTools.get(`mcp__qq__${name}`)
  assert.ok(registered, `${name} must be a real registered tool`)
  return registered
}
async function boot(t) {
  const h = await bootKernel({ config: { pacing: { merge: { enabled: false } } } })
  t.after(h.dispose)
  return h
}
test('failed plugin setup rolls back tools registered before the error', async t => {
  const originalSetup = fileTransfer.setup
  fileTransfer.setup = function (bot) {
    bot.registerTool('setup_failure_fixture', {
      description: 'fixture',
      parameters: {},
      execute: async () => ({ ok: true }),
    })
    throw new Error('fixture setup failure')
  }
  let h
  try {
    h = await bootKernel({ config: { pacing: { merge: { enabled: false } } } })
  } finally {
    fileTransfer.setup = originalSetup
  }
  t.after(h.dispose)
  assert.ok(h.kernel.pluginErrors.has('file-transfer'))
  assert.equal(h.kernel.toolDefs.has('setup_failure_fixture'), false)
  assert.equal(h.ctx._registeredTools.has('mcp__qq__setup_failure_fixture'), false)
})

function track(t, h, name) {
  let calls = 0
  let lastArgs = null
  t.mock.method(h.kernel.toolDefs.get(name), 'execute', async (args) => {
    calls++
    lastArgs = args
    return { ok: true }
  })
  return { calls: () => calls, args: () => lastArgs }
}

test('current mapped session may call QQ tools, unknown session cannot borrow explicit target', async t => {
  const h = await boot(t)
  const tracked = track(t, h, 'send_message')
  const chat = `group:${GROUP_ID}`
  const other = 'group:20002'
  const sid = await h.kernel.dsh.ensureSession(chat)
  const registered = tool(h, 'send_message')
  await registered.execute({ target: chat, text: 'fixture' }, execOf(sid))
  assert.equal(tracked.calls(), 1)
  assert.equal(tracked.args().target, chat)
  // Session 映射仍然有效时，即使没有 active turn，也不能跨 target。
  h.kernel.turnBySession.delete(sid)
  await registered.execute({ target: other, text: 'fixture' }, execOf(sid))
  assert.equal(tracked.calls(), 2)
  assert.equal(tracked.args().target, chat)
  await assert.rejects(registered.execute({ target: chat, text: 'fixture' }, execOf('unowned-fixture-session')), /不属于当前 QQ 插件/)
  await assert.rejects(registered.execute({ target: chat, text: 'fixture' }, {}), /不属于当前 QQ 插件/)
  assert.equal(tracked.calls(), 2)
  h.kernel.dsh.forgetSession(chat)
  await assert.rejects(registered.execute({ target: chat, text: 'fixture' }, execOf(sid)), /不属于当前 QQ 插件/)
  assert.equal(tracked.calls(), 2)
})

test('recall only allows current QQ line outbound messages', async t => {
  const h = await boot(t)
  const chat = `group:${GROUP_ID}`
  const other = 'group:20002'
  const sid = await h.kernel.dsh.ensureSession(chat)
  const otherSid = await h.kernel.dsh.ensureSession(other)
  const send = tool(h, 'send_message')
  const recall = tool(h, 'recall')
  const exec = execOf(sid)
  const sent = await send.execute({ target: chat, text: 'recall fixture message' }, exec)
  const recalled = []
  h.kernel.onebot.recall = async (id) => { recalled.push(Number(id)); return { ok: true } }

  await assert.rejects(recall.execute({ message_id: sent.message_id }, execOf(otherSid)), /当前 QQ 会话中本机器人发出的消息/)
  assert.deepEqual(recalled, [])
  await recall.execute({ message_id: sent.message_id }, exec)
  assert.deepEqual(recalled, [sent.message_id])
  await assert.rejects(recall.execute({ message_id: sent.message_id }, exec), /当前 QQ 会话中本机器人发出的消息/)
})

test('recall ownership expires after the supported recall window', async t => {
  const h = await boot(t)
  const chat = `group:${GROUP_ID}`
  const sid = await h.kernel.dsh.ensureSession(chat)
  const send = tool(h, 'send_message')
  const recall = tool(h, 'recall')
  const exec = execOf(sid)
  const sent = await send.execute({ target: chat, text: 'expire recall fixture' }, exec)
  const recalled = []
  h.kernel.onebot.recall = async (id) => { recalled.push(Number(id)); return { ok: true } }
  const now = Date.now
  Date.now = () => now() + 121_000
  try {
    await assert.rejects(recall.execute({ message_id: sent.message_id }, exec), /当前 QQ 会话中本机器人发出的消息/)
    assert.deepEqual(recalled, [], '过期 owner 不应触达协议端')
  } finally {
    Date.now = now
  }
})

test('maintenance identity is deny-send / allow-append, ordinary mapped identity cannot append', async t => {
  const h = await boot(t)
  const sent = track(t, h, 'send_message')
  const appended = track(t, h, 'memory_append')
  const sid = 'maintenance-fixture'
  h.kernel.maintSessionIds.add(sid)
  await assert.rejects(tool(h, 'send_message').execute({ target: `group:${GROUP_ID}`, text: 'fixture' }, execOf(sid)), /后台任务只允许/)
  await tool(h, 'memory_append').execute({ target: `group:${GROUP_ID}`, points: '- fixture' }, execOf(sid))
  assert.equal(sent.calls(), 0)
  assert.equal(appended.calls(), 1)
  const ordinary = await h.kernel.dsh.ensureSession(`group:${GROUP_ID}`)
  await assert.rejects(tool(h, 'memory_append').execute({ target: `group:${GROUP_ID}`, points: '- fixture' }, execOf(ordinary)), /只能由后台任务/)
  assert.equal(appended.calls(), 1)
})

test('old closures reject after dispose and new boot rejects old maintenance identity despite disjoint Sets', async t => {
  const old = await boot(t)
  const oldSid = 'old-generation-maintenance-fixture'
  old.kernel.maintSessionIds.add(oldSid)
  const oldSend = tool(old, 'send_message')
  const oldAppend = tool(old, 'memory_append')
  const oldSent = track(t, old, 'send_message')
  const oldAppended = track(t, old, 'memory_append')
  old.dispose()
  assert.equal(old.kernel.maintSessionIds.has(oldSid), true, 'dispose must not revoke unfinished maintenance identity')
  const args = { target: `group:${GROUP_ID}`, text: 'fixture', group_id: String(GROUP_ID), points: '- fixture' }
  for (const registered of [oldSend, oldAppend]) {
    await assert.rejects(registered.execute(args, execOf(oldSid)), /已卸载/)
    await assert.rejects(registered.execute(args, {}), /已卸载/)
  }
  assert.equal(oldSent.calls(), 0)
  assert.equal(oldAppended.calls(), 0)

  const current = await boot(t)
  assert.notEqual(current.kernel.maintSessionIds, old.kernel.maintSessionIds)
  assert.equal(current.kernel.maintSessionIds.has(oldSid), false)
  const currentSent = track(t, current, 'send_message')
  const currentAppended = track(t, current, 'memory_append')
  const currentSid = await current.kernel.dsh.ensureSession(`group:${GROUP_ID}`)
  for (const name of ['send_message', 'memory_append']) {
    await assert.rejects(tool(current, name).execute(args, execOf(oldSid)), /不属于当前 QQ 插件/)
  }
  await tool(current, 'send_message').execute({ target: `group:${GROUP_ID}`, text: 'fixture' }, execOf(currentSid))
  assert.equal(currentSent.calls(), 1)
  assert.equal(currentAppended.calls(), 0)
  // Even a newly legitimate session cannot revive a disposed generation's closure.
  await assert.rejects(oldSend.execute({ target: `group:${GROUP_ID}`, text: 'fixture' }, execOf(currentSid)), /已卸载/)
  assert.equal(oldSent.calls(), 0)
})
