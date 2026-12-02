import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import plugin from '../plugins/random-meme/index.js'
import { cqImage } from '../platform/cq-file.js'
import { collectSchema } from '../admin/schema.js'
import { createAdminEndpoints } from '../admin/endpoints.js'
import { bootKernel, emitRaw, groupAtEvent, privateEvent, tapInbound, MEMBER_QQ } from './helpers.mjs'

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-random-meme-'))
  t.after(() => {
    assert.ok(dir.startsWith(path.join(os.tmpdir(), 'qq-random-meme-')))
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return dir
}
function harness(t, cfg = {}) {
  const dir = fixture(t)
  const states = new Map()
  const sent = [], texts = [], commands = new Map()
  const bot = {
    cfg: { enabled: true, dir, ...cfg }, core: { dataDir: dir },
    state: { get(key) { if (!states.has(key)) states.set(key, { _scratch: {} }); return states.get(key) } },
    log: { info() {}, warn() {} },
    registerCommand(name, def) { commands.set(name, def) },
    async sendMedia(target, body, caption) { sent.push({ target, body, caption }) },
    async deliver(target, text) { texts.push({ target, text }) },
  }
  plugin.setup(bot)
  const run = (over = {}) => commands.get('随机梗图').handler({
    isGroup: true, mentionedSelf: true, chatKey: 'group:20001', text: '/随机梗图', ...over,
  })
  return { dir, bot, states, sent, texts, run, commands }
}

for (const ext of ['gif', 'png', 'jpg', 'jpeg', 'webp', 'GIF']) {
  test(`原文件引用：${ext} 不转码、不复制、不裁剪`, async (t) => {
    const h = harness(t)
    const file = path.join(h.dir, `原图,[test].${ext}`)
    const bytes = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(3 * 1024 * 1024, 17)])
    fs.writeFileSync(file, bytes)
    await h.run()
    assert.deepEqual(h.sent, [{ target: 'group:20001', body: cqImage(file), caption: undefined }])
    assert.deepEqual(fs.readFileSync(file), bytes)
    assert.equal(fs.readdirSync(h.dir).length, 1)
    assert.equal(h.texts.length, 0)
  })
}

test('只有注册的指令可触发；已唤醒后自然前缀可用，未唤醒仍静默', async (t) => {
  const h = harness(t)
  fs.writeFileSync(path.join(h.dir, 'a.gif'), 'GIF89a')
  assert.deepEqual([...h.commands.keys()], ['随机梗图'])
  for (const over of [{ mentionedSelf: false }]) {
    const ev = { isGroup: true, chatKey: 'group:20001', text: '/随机梗图', ...over }
    await h.commands.get('随机梗图').handler(ev)
    assert.equal(ev.stopped, true)
  }
  assert.equal(h.sent.length + h.texts.length, 0)
  await h.run({ text: '/随机梗图 2' })
  assert.match(h.texts[0].text, /不带参数/)
  assert.equal(h.sent.length, 0)
  await h.commands.get('随机梗图').handler({ isGroup: true, mentionedSelf: false, wake: { kind: 'keyword' }, chatKey: 'group:20001', text: '/随机梗图' })
  assert.equal(h.sent.length, 1, '已唤醒后命令 handler 允许不带 @')
  await h.run({ isGroup: false, mentionedSelf: false, chatKey: 'private:10001' })
  assert.equal(h.sent.length, 2)
})

test('自然语句里的尾随语气词不影响发图；显式数字参数仍提示用法', async (t) => {
  const h = harness(t)
  fs.writeFileSync(path.join(h.dir, 'a.gif'), 'GIF89a')
  for (const [i, text] of ['/随机梗图 呗', '/随机梗图 吧谢谢', '/随机梗图，来一张'].entries()) {
    await h.run({ text, chatKey: `group:3000${i}` })
  }
  assert.equal(h.sent.length, 3, '尾随语气词不拦截')
  assert.equal(h.texts.length, 0)
  await h.run({ text: '/随机梗图 2' })
  assert.match(h.texts[0].text, /不带参数/)
  assert.equal(h.sent.length, 3)
})

test('目录动态读取、只根层普通图片；热改开关和目录', async (t) => {
  const h = harness(t)
  const next = path.join(h.dir, 'next')
  fs.mkdirSync(next)
  fs.writeFileSync(path.join(next, 'a.gif'), 'GIF89a')
  fs.writeFileSync(path.join(h.dir, 'note.txt'), 'not an image')
  fs.writeFileSync(path.join(h.dir, 'archive.zip'), 'not an image')
  // Windows创建软链可能需要额外权限；Linux验收目录逃逸。
  if (process.platform !== 'win32') fs.symlinkSync(path.join(next, 'a.gif'), path.join(h.dir, 'linked.gif'))
  await h.run()
  assert.equal(h.sent.length, 0)
  assert.match(h.texts[0].text, /没有可发送/)
  fs.writeFileSync(path.join(h.dir, 'new.png'), 'new image')
  await h.run({ chatKey: 'group:20002' })
  assert.equal(h.sent[0].body, cqImage(path.join(h.dir, 'new.png')))
  h.bot.cfg.enabled = false
  await h.run({ chatKey: 'group:20003' })
  assert.equal(h.sent.length, 1)
  assert.match(h.texts.at(-1).text, /未启用/)
  h.bot.cfg.enabled = true
  h.bot.cfg.dir = 'next'
  await h.run({ chatKey: 'group:20004' })
  assert.equal(h.sent.at(-1).body, cqImage(path.join(next, 'a.gif')))
})

test('固定5秒会话冷却，发送中锁定，其他会话独立，reset状态可恢复', async (t) => {
  const h = harness(t)
  t.mock.method(Date, 'now', () => 10000)
  fs.writeFileSync(path.join(h.dir, 'a.gif'), 'GIF89a')
  await h.run()
  await h.run()
  assert.equal(h.sent.length, 1)
  assert.equal(h.texts.length, 0)
  t.mock.method(Date, 'now', () => 15000)
  await h.run()
  assert.equal(h.sent.length, 2)
  let release
  h.bot.sendMedia = async (target, body) => {
    h.sent.push({ target, body })
    await new Promise((resolve) => { release = resolve })
  }
  t.mock.method(Date, 'now', () => 20000)
  const pending = h.run()
  t.mock.method(Date, 'now', () => 30000)
  await h.run()
  assert.equal(h.sent.length, 3, '超过冷却也不能并发上传')
  release()
  await pending
  h.bot.sendMedia = async (target, body) => { h.sent.push({ target, body }) }
  await h.run({ chatKey: 'private:10001', isGroup: false })
  assert.equal(h.sent.length, 4)
  h.states.get('group:20001')._scratch = {}
  await h.run()
  assert.equal(h.sent.length, 5)
})

test('目录异常与上传未确认只提示一次，不泄露路径、不重试，忙碌状态释放', async (t) => {
  const h = harness(t)
  h.bot.cfg.dir = path.join(h.dir, 'missing')
  await h.run()
  assert.equal(h.sent.length, 0)
  assert.equal(h.texts.length, 1)
  assert.ok(!h.texts[0].text.includes(h.dir))
  h.bot.cfg.dir = h.dir
  fs.writeFileSync(path.join(h.dir, 'a.png'), 'image')
  let calls = 0
  h.bot.sendMedia = async () => { calls++; throw new Error(`timeout ${h.dir}`) }
  await h.run({ chatKey: 'group:20002' })
  assert.equal(calls, 1)
  assert.equal(h.texts.length, 2)
  assert.match(h.texts.at(-1).text, /未自动重试/)
  assert.equal(h.states.get('group:20002')._scratch['random-meme:send'].busy, false)
})

test('真实内核命令管线：自动装配、唤醒后自然命令、屏蔽门禁、无模型调用', async (t) => {
  const dataDir = fixture(t)
  fs.mkdirSync(path.join(dataDir, '梗图'))
  const file = path.join(dataDir, '梗图', 'a.gif')
  fs.writeFileSync(file, 'GIF89a')
  const h = await bootKernel({ dataDir, config: {
    pacing: { merge: { enabled: false } },
    pluginConfig: {
      'private-friend-gate': { enabled: false },
      'gate-wake': { keywords: '*: 小助手', keywordCooldownMs: 0 },
    },
  } })
  t.after(() => h.dispose())
  const tap = tapInbound(h.kernel)
  assert.ok(h.kernel.plugins.some((p) => p.id === 'random-meme'))
  await emitRaw(h.kernel, groupAtEvent({ text: '群里讨论 /随机梗图 的用法', at: false, userId: MEMBER_QQ }))
  assert.equal(tap.last().stopReason, 'gate-wake:not-woken', '未唤醒时不识别命令子串')
  await emitRaw(h.kernel, groupAtEvent({ text: '小助手，帮我 /随机梗图', at: false, userId: MEMBER_QQ, messageId: 5002 }))
  assert.equal(h.sent.length, 1, '唤醒词加自然前缀可直接执行')
  assert.equal(h.sent[0].kind, 'media')
  assert.equal(h.sent[0].wire, cqImage(file))
  await emitRaw(h.kernel, privateEvent({ text: '/随机梗图', userId: MEMBER_QQ }))
  assert.equal(h.sent.length, 2)
  const blocked = groupAtEvent({ text: '/随机梗图', messageId: 5004, userId: MEMBER_QQ })
  blocked.group_id = 20002
  h.kernel.plugins.find((p) => p.id === 'gate-wake').cfg.ignoreGroups = ['20002']
  await emitRaw(h.kernel, blocked)
  assert.equal(h.sent.length, 2)
  assert.equal(h.ctx._prompts.length, 0)
})

test('控制台schema仅开关/目录，通用保存热更新真实插件，目录与开关均生效', async (t) => {
  const dataDir = fixture(t)
  const h = await bootKernel({ dataDir })
  t.after(() => h.dispose())
  const schema = collectSchema(h.kernel)
  assert.ok(schema.groups.some((g) => g.name === '随机梗图'))
  const controls = schema.controls.filter((c) => c.plugin === 'random-meme')
  assert.deepEqual(controls.map((c) => c.key), ['random-meme.enabled', 'random-meme.dir'])
  const api = createAdminEndpoints({ kernel: h.kernel, log: { info() {}, warn() {} } })
  const next = path.join(dataDir, 'changed')
  fs.mkdirSync(next)
  const file = path.join(next, 'new.png')
  fs.writeFileSync(file, 'image')
  await api.set({ key: 'random-meme.dir', value: 'changed' })
  const entry = h.kernel.plugins.find((p) => p.id === 'random-meme')
  assert.equal(entry.cfg.dir, next)
  await emitRaw(h.kernel, privateEvent({ text: '/随机梗图' }))
  assert.equal(h.sent.at(-1).wire, cqImage(file))
  await api.set({ key: 'random-meme.enabled', value: false })
  assert.equal(entry.cfg.enabled, false)
  await emitRaw(h.kernel, privateEvent({ text: '/随机梗图', messageId: 6002 }))
  assert.equal(h.sent.filter((s) => s.kind === 'media').length, 1)
  assert.match(h.sent.at(-1).wire, /未启用/)
})
