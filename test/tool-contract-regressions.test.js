import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import stickers from '../plugins/stickers/index.js'
import commands from '../plugins/commands/index.js'
import welcome from '../plugins/group-welcome/index.js'
import { createDeliver } from '../kernel/state-pipeline.js'

const log = { info() {}, warn() {}, debug() {}, error() {} }

function stickerFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-tool-contract-'))
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(root)), fs.realpathSync(os.tmpdir()))
    fs.rmSync(root, { recursive: true, force: true })
  })
  const dir = path.join(root, 'stickers')
  fs.mkdirSync(dir)
  const items = Array.from({ length: 150 }, (_, i) => {
    const id = i + 1
    const file = `${id}.png`
    fs.writeFileSync(path.join(dir, file), 'fixture')
    return { id, file, tagged: i >= 50, tags: i >= 50 ? ['cat'] : [], ts: id }
  })
  fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({ nextId: 151, items }))
  const tools = {}, sent = [], turn = { chatKey: 'group:20001' }
  const bot = {
    cfg: { enabled: true, collect: false, dir, maxPerTurn: 3 }, log,
    core: { dataDir: root }, shared: {}, state: {}, onebot: {},
    on() {}, registerTool(name, tool) { tools[name] = tool },
    currentTurn() { return turn },
    async sendMedia(target, body, caption) { sent.push({ target, body, caption }) },
  }
  stickers.setup(bot)
  return { bot, tools, sent, turn }
}

test('send_sticker forwards text as caption; omitted and shared-hook captions stay empty', async t => {
  const h = stickerFixture(t)
  const caption = '一句说明 [CQ:at,qq=123456789] password=fixture'
  assert.equal((await h.tools.send_sticker.execute({ query: '#1', text: caption })).ok, true)
  assert.equal(h.sent[0].caption, caption, 'sanitization stays in the unique sendMedia outlet')
  assert.equal(h.sent[0].target, h.turn.chatKey)
  await h.tools.send_sticker.execute({ query: '#2' })
  await h.bot.shared.stickerSend({ target: h.turn.chatKey, query: '#3', turnCtx: h.turn })
  assert.deepEqual(h.sent.map(s => s.caption), [caption, '', ''])
})

test('sticker tools share the per-turn cap across concurrent sends and release failed attempts', async t => {
  const h = stickerFixture(t)
  h.bot.cfg.maxPerTurn = 1
  assert.equal((await h.tools.send_sticker.execute({ query: '#999' })).ok, false)
  const [first, second] = await Promise.all([
    h.tools.send_sticker.execute({ query: '#1' }),
    h.bot.shared.stickerSend({ target: h.turn.chatKey, query: '#2', turnCtx: h.turn }),
  ])
  assert.equal(first.ok, true)
  assert.equal(second.ok, false)
  assert.equal(h.sent.length, 1)
  assert.equal(h.turn.stickersSent, 1)
})

test('sticker_catalog clamps total merged unique rows to 1..100, default 30', async t => {
  const h = stickerFixture(t)
  for (const [limit, maximum] of [[undefined, 30], [1, 1], [30, 30], [0, 1], [-5, 1], [2.9, 2], [10000, 100], [Infinity, 100], [NaN, 30]]) {
    const result = await h.tools.sticker_catalog.execute({ limit })
    assert.equal(result.stats.ok, true)
    const rows = result.catalog.split('\n').filter(Boolean)
    assert.equal(rows.length, maximum, `limit=${limit}`)
    const ids = rows.map(row => row.match(/^#\d+/)?.[0])
    assert.equal(new Set(ids).size, rows.length, 'fresh and shelf rows must not duplicate IDs')
  }
})

function commandFixture(enabled) {
  const registered = new Map(), sent = [], history = []
  const bot = {
    cfg: { enabled }, log,
    registerCommand(name, definition) { registered.set(name, definition) },
    async deliver(target, text) { sent.push({ target, text }) },
    onebot: { async groupHistory(...args) { history.push(args); return [] } },
  }
  commands.setup(bot)
  return { bot, registered, sent, history }
}

function commandEvent(text) {
  return { chatKey: 'group:20001', groupId: 20001, isGroup: true, text, hint: [] }
}

test('commands disabled at setup have no effects; live enable and disable gate existing handlers', async () => {
  const h = commandFixture(false)
  for (const name of ['help', 'history']) {
    const ev = commandEvent(`/${name}`)
    await h.registered.get(name).handler(ev, [])
    assert.deepEqual(ev, commandEvent(`/${name}`))
  }
  assert.deepEqual(h.sent, [])
  assert.deepEqual(h.history, [])
  h.bot.cfg.enabled = true
  await h.registered.get('help').handler(commandEvent('/help'), [])
  assert.equal(h.sent.length, 1)
  h.bot.cfg.enabled = false
  const ev = commandEvent('/history 10')
  await h.registered.get('history').handler(ev, ['10'])
  assert.deepEqual(ev, commandEvent('/history 10'))
  assert.deepEqual(h.history, [])
})

test('commands enabled by default preserve help behavior', async () => {
  const h = commandFixture(undefined)
  const ev = commandEvent('/help')
  await h.registered.get('help').handler(ev, [])
  assert.equal(h.sent.length, 1)
  assert.equal(ev.stopped, true)
})

test('welcome model hint uses supported body AT marker without duplicate restrictions', async () => {
  const hooks = {}, states = new Map(), disposers = [], sent = []
  const bot = {
    cfg: { enabled: true, groups: ['*'], mode: 'model', modelMinGapMs: 0, modelFallback: false }, log,
    state: { get(key) { if (!states.has(key)) states.set(key, { _scratch: {} }); return states.get(key) } },
    onebot: { async memberInfo() { return { nickname: 'Newcomer' } }, async groupList() { return [] } },
    on(stage, fn) { hooks[stage] = fn }, onDispose(fn) { disposers.push(fn) },
    onAfterSend() {}, async deliver() {}, async sendMedia() {},
  }
  welcome.setup(bot)
  try {
    const ev = { chatKey: 'group:20001', groupId: 20001, isGroup: true, hint: [], sender: { qq: 40001 },
      _scratch: { notice: { type: 'group_increase', userId: 40001 } } }
    await hooks.intercept(ev)
    const task = ev.hint.find(hint => hint.startsWith('[入群欢迎任务:'))
    assert.ok(task.includes('[AT:qq=40001]'))
    assert.equal(/at_qq|只发一次|别提问|别调其他工具|别发表情包/.test(task), false)
    const marker = task.match(/\[AT:qq=\d+\]/)[0]
    const deliver = createDeliver({ onebot: { async sendMessage(target, wire) { sent.push({ target, wire }); return 1 } }, log })
    await deliver(ev.chatKey, `${marker} 欢迎新人`)
    assert.ok(sent[0].wire.includes('[CQ:at,qq=40001]'))
    assert.ok(sent[0].wire.includes('欢迎新人'))
  } finally {
    disposers.forEach(dispose => dispose())
  }
})
