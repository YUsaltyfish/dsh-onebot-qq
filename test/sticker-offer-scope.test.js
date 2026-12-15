/**
 * test/sticker-offer-scope.test.js — 表情不再随机占用回合提示，显式调用仍可用。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import stickers from '../plugins/stickers/index.js'

function boot(t, cfg = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-sticker-offer-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const items = [
    { id: 1, hash: 'h1', file: '1.png', tags: ['无语'], tagged: true, blocked: false, uses: 0, lastUsed: 0, ts: 1 },
    { id: 2, hash: 'h2', file: '2.png', tags: ['夸人'], tagged: true, blocked: false, uses: 0, lastUsed: 0, ts: 2 },
  ]
  for (const it of items) fs.writeFileSync(path.join(dir, it.file), Buffer.alloc(2048, 1))
  fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({ items, nextId: 3 }))
  const hooks = {}
  const tools = new Map()
  const sent = []
  const turns = new Map()
  let activeTurn = null
  const bot = {
    cfg: { enabled: true, dir, maxPerTurn: 1, ...cfg },
    core: { dataDir: dir }, shared: {}, state: {}, onebot: {},
    log: Object.fromEntries(['info', 'warn', 'debug', 'error'].map((k) => [k, () => {}])),
    on: (stage, fn) => { hooks[stage] = fn },
    registerTool: (name, tool) => tools.set(name, tool),
    currentTurn: (target) => (target ? turns.get(target) : null) || activeTurn,
    sendMedia: async (target, media, caption) => { sent.push({ target, media, caption }) },
  }
  stickers.setup(bot)
  return { dir, hooks, tools, sent, turns, bot, setActiveTurn: (turn) => { activeTurn = turn } }
}

test('表情不再随机往 before-turn 注入提示（即使库有图、概率配置为 100）', (t) => {
  const h = boot(t, { offerPercent: 100, stickerEnabled: true })
  assert.equal(h.hooks['before-turn'], undefined, '插件不应注册随机表情回合提示')
})

test('显式 send_sticker 仍可发送，并与 send_message 共用每轮上限', async (t) => {
  const h = boot(t, { maxPerTurn: 1 })
  const send = h.tools.get('send_sticker')
  assert.ok(send, '应保留显式 send_sticker 工具')
  const turn = { chatKey: 'private:10001' }
  h.turns.set(turn.chatKey, turn)
  h.setActiveTurn(turn)

  const first = await send.execute({ query: '#1' })
  assert.equal(first.ok, true)
  assert.equal(h.sent.length, 1)
  assert.equal(turn.stickersSent, 1)

  const second = await h.bot.shared.stickerSend({ target: turn.chatKey, query: '#2', turnCtx: turn })
  assert.equal(second.ok, false)
  assert.match(second.reason, /上限/)
})
