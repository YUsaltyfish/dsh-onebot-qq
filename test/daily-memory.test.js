import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createDailyAccumulator, normalizeManagedDocument } from '../plugins/group-memory/daily.js'
import { memoryModelSelection } from '../plugins/group-memory/model.js'
import { nextDailyAt, selectInteractions, sourceId, applyOperations } from '../plugins/group-memory/daily.js'

test('memory model selection inherits blank and rejects incomplete pairs', () => {
  assert.equal(memoryModelSelection({}), undefined)
  assert.throws(() => memoryModelSelection({ accumulateModelProvider: 'opencode-go' }), /同时填写/)
  assert.throws(() => memoryModelSelection({ accumulateModel: 'deepseek-v4.1-flash' }), /同时填写/)
  assert.deepEqual(memoryModelSelection({ accumulateModelProvider: ' opencode-go ', accumulateModel: 'deepseek-v4.1-flash' }), { provider: 'opencode-go', model: 'deepseek-v4.1-flash' })
})

test('daily task passes dedicated route and retries same sources after model failure', async (t) => {
  let fail = true
  const h = fixture(t, async (req, acc) => {
    assert.deepEqual(req.modelSelection, { provider: 'opencode-go', model: 'deepseek-v4.1-flash' })
    if (fail) throw new Error('model unavailable')
    acc.submit({ target: 'group:123456', operations: '[]' })
    return {}
  }, { accumulateModelProvider: 'opencode-go', accumulateModel: 'deepseek-v4.1-flash' })
  const ts = h.acc.status().baselineAt + 1
  h.append([row(ts, 1, 'hello'), row(ts + 1, 2, 'reply', { dir: 'out', triggerMsgId: 1 })])
  assert.equal((await h.run()).failed.length, 1)
  fail = false
  assert.equal((await h.run()).calls, 1)
  assert.equal((await h.run()).calls, 0)
})

test('daily schedule uses explicit timezone, next fixed time, DST and rejects invalid input', () => {
  assert.equal(new Date(nextDailyAt(Date.parse('2026-11-10T20:01:00Z'))).toISOString(), '2026-11-11T20:00:00.000Z')
  assert.equal(new Date(nextDailyAt(Date.parse('2026-11-10T19:59:00Z'))).toISOString(), '2026-11-10T20:00:00.000Z')
  assert.throws(() => nextDailyAt(Date.now(), '25:00'))
  assert.throws(() => nextDailyAt(Date.now(), '04:00', 'invalid'))
  assert.ok(nextDailyAt(Date.parse('2026-03-08T06:00:00Z'), '02:30', 'America/New_York') > Date.parse('2026-03-08T06:00:00Z'))
})
const row = (ts, messageId, text, extra = {}) => ({ ts, messageId, text, dir: 'in', ...extra })
function fixture(t, runner, cfg = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'daily-memory-'))
  t.after(() => { assert.ok(dir.startsWith(os.tmpdir())); fs.rmSync(dir, { recursive: true, force: true }) })
  const archive = path.join(dir, 'archive'), memory = path.join(dir, 'memory')
  fs.mkdirSync(archive)
  let acc
  const prompts = []
  const build = () => createDailyAccumulator({ bot: { core: { archive: { dir: archive } }, dsh: { async runIsolatedTask(req) { prompts.push(req.prompt); return runner(req, { submit: (args) => acc.submit({ batchId: /batchId="([^"]+)"/.exec(req.prompt)[1], ...args }) }) } } }, cfg, log: { warn() {} }, dataDirOf: () => dir, memoryDirOf: () => memory, invalidateMemoryOf() {} })
  acc = build()
  return { dir, archive, memory, prompts, get acc() { return acc }, restart() { acc = build() }, run: () => acc.sync({ confirm: true }), append(rows, id = '123456') { fs.appendFileSync(path.join(archive, `group_${id}.jsonl`), rows.map(JSON.stringify).join('\n') + '\n') } }
}
function sourceFromPrompt(prompt) { return [...prompt.matchAll(/"sourceId":"([a-f0-9]+)"/g)].map((m) => m[1]) }

test('only bot-linked interactions and direct quote ancestors, never background whole group', () => {
  const rows = [row(1, 1, 'background'), row(2, 2, 'quoted'), row(3, 3, 'wake', { replyTo: 2 }), row(4, 4, 'noise'), row(5, 5, 'answer', { dir: 'out', triggerMsgId: 3 })]
  assert.deepEqual(selectInteractions(rows).map((r) => r.messageId), [2, 3, 5])
  assert.deepEqual(selectInteractions(rows, true).map((r) => r.messageId), [2, 3, 5])
})

test('first run baseline avoids old history; singleton task per chat, source IDs/timestamps, no-new idempotent restart', async (t) => {
  const h = fixture(t, async ({ prompt }, acc) => {
    const target = /本任务仅属于 ([^，]+)/.exec(prompt)[1]
    assert.equal((prompt.match(/本任务仅属于/g) || []).length, 1)
    acc.submit({ target, operations: '[]' })
    return { text: '' }
  })
  const baseline = h.acc.status().baselineAt
  h.append([row(baseline - 1000, 1, 'OLD'), row(baseline - 500, 2, 'old answer', { dir: 'out', triggerMsgId: 1 })])
  assert.equal((await h.run()).calls, 0)
  for (const [id, text] of [['123456', 'chatA'], ['234567', 'chatB']]) h.append([row(baseline + 1, 3, text), row(baseline + 2, 4, 'answer', { dir: 'out', triggerMsgId: 3 })], id)
  assert.equal((await h.run()).calls, 2)
  const chatAPrompt = h.prompts.find((prompt) => prompt.includes('本任务仅属于 group:123456'))
  assert.doesNotMatch(chatAPrompt, /OLD|chatB/)
  assert.match(chatAPrompt, /timestamp/)
  assert.equal(sourceFromPrompt(chatAPrompt).length, 2)
  h.restart()
  assert.equal((await h.run()).calls, 0)
})

test('large chat volume is split into sequential chunks that each advance progress', async (t) => {
  let n = 0
  const h = fixture(t, async ({ prompt }, acc) => {
    assert.match(prompt, /【本会话互动来源】/)
    n++
    acc.submit({ target: 'group:123456', operations: JSON.stringify([{ op: 'add', section: 'stable', text: `第${n}块记忆`, sourceIds: [sourceFromPrompt(prompt)[0]] }]) })
    return {}
  })
  const base = h.acc.status().baselineAt
  const rows = []
  for (let i = 0; i < 400; i++) {
    rows.push(row(base + i * 2, 1000 + i, '长消息'.repeat(60), { dir: 'in' }))
    rows.push(row(base + i * 2 + 1, 5000 + i, '回复', { dir: 'out', triggerMsgId: 1000 + i }))
  }
  h.append(rows)
  const r = await h.run()
  assert.ok(r.calls > 1, `应分块处理，实际 ${r.calls} 次`)
  assert.equal(r.pending.length, 0)
  assert.deepEqual(r.updated, ['123456'])
  // 所有块都推进了进度：再跑不应有新的调用
  assert.equal((await h.run()).calls, 0)
})

test('memory file cap gates the saved document: over-cap result retries once with a compaction hint', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'daily-cap-'))
  t.after(() => { assert.ok(dir.startsWith(os.tmpdir())); fs.rmSync(dir, { recursive: true, force: true }) })
  const archive = path.join(dir, 'archive'), memory = path.join(dir, 'memory')
  fs.mkdirSync(archive)
  fs.mkdirSync(memory)
  fs.writeFileSync(path.join(memory, '123456.md'), '# 对话记忆\n\n<!-- qq-memory-managed -->\n\n## 稳定记忆\n\n## 近期记忆\n\n## 约定与承诺\n\n<!-- qq-memory-v1:{"entries":[],"processed":[],"nextId":1} -->\n')
  const prompts = []
  let attempt = 0
  const acc = createDailyAccumulator({
    bot: { core: { archive: { dir: archive } }, dsh: { async runIsolatedTask(req) {
      prompts.push(req.prompt)
      attempt++
      const batch = /batchId="([^"]+)"/.exec(req.prompt)[1]
      const digestSource = /"sourceId":"([a-f0-9]+)"/.exec(req.prompt)[1]
      const text = attempt === 1 ? '很长的记忆内容'.repeat(2000) : '精简记忆'
      acc.submit({ batchId: batch, target: 'group:123456', operations: JSON.stringify([{ op: 'add', section: 'stable', text, sourceIds: [digestSource] }]) })
      return {}
    } } },
    cfg: {}, log: { warn() {} }, dataDirOf: () => dir, memoryDirOf: () => memory, invalidateMemoryOf() {}, maxBytesOf: () => 2000,
  })
  const base = acc.status().baselineAt
  fs.appendFileSync(path.join(archive, 'group_123456.jsonl'), [row(base + 1, 1, 'hi'), row(base + 2, 2, 'reply', { dir: 'out', triggerMsgId: 1 })].map(JSON.stringify).join('\n') + '\n')
  const r = await acc.sync({ confirm: true })
  assert.equal(r.calls, 2, 'one compaction retry')
  assert.equal(r.updated.length, 1)
  assert.equal(r.pending.length, 0)
  assert.match(prompts[1], /【上一轮超限】/)
  const saved = fs.readFileSync(path.join(memory, '123456.md'), 'utf8')
  assert.match(saved, /精简记忆/)
})

test('manual write during model run is retained and does not acknowledge sources', async (t) => {
  let interfere = true
  const h = fixture(t, async (_, acc) => {
    if (interfere) { fs.mkdirSync(h.memory, { recursive: true }); fs.writeFileSync(path.join(h.memory, '123456.md'), '# manual edit\n') }
    acc.submit({ target: 'group:123456', operations: '[]' }); return {}
  })
  const ts = h.acc.status().baselineAt + 1
  h.append([row(ts, 1, 'wake'), row(ts + 1, 2, 'answer', { dir: 'out', triggerMsgId: 1 })])
  assert.match((await h.run()).failed[0].detail, /revision changed/)
  assert.equal(fs.readFileSync(path.join(h.memory, '123456.md'), 'utf8'), '# manual edit\n')
  interfere = false
  assert.equal((await h.run()).failed.length, 0)
  assert.match(fs.readFileSync(path.join(h.memory, '123456.md'), 'utf8'), /manual edit/)
})

test('operations validate sources and IDs, update/remove stable entries, expire recent not promises', () => {
  const now = Date.now(), sources = new Set(['s'])
  let doc = { entries: [], processed: [], legacy: '' }
  assert.throws(() => applyOperations(doc, [{ op: 'add', text: 'x', section: 'stable', sourceIds: ['foreign'] }], sources, now))
  doc = applyOperations(doc, [{ op: 'add', id: 'stable1', text: 'likes tea', section: 'stable', sourceIds: ['s'] }, { op: 'add', id: 'recent1', text: 'travelling', section: 'recent', sourceIds: ['s'] }, { op: 'add', id: 'promise1', text: 'send guide', section: 'promises', sourceIds: ['s'] }], sources, now)
  doc = applyOperations(doc, [{ op: 'update', id: 'stable1', text: 'likes coffee', section: 'stable', sourceIds: ['s'] }], sources, now)
  assert.equal(doc.entries[0].text, 'likes coffee')
  doc = applyOperations(doc, [], sources, now + 15 * 86400000)
  assert.deepEqual(doc.entries.map((e) => e.id), ['stable1', 'promise1'])
  doc = applyOperations(doc, [{ op: 'remove', id: 'promise1', sourceIds: ['s'] }], sources, now)
  assert.deepEqual(doc.entries.map((e) => e.id), ['stable1'])
})

test('new entries get short numeric IDs that are never reused after removal', () => {
  const now = Date.now(), sources = new Set(['s'])
  let doc = { entries: [], processed: [], legacy: '' }
  doc = applyOperations(doc, [{ op: 'add', text: 'first', section: 'stable', sourceIds: ['s'] }, { op: 'add', text: 'second', section: 'recent', sourceIds: ['s'] }], sources, now)
  assert.deepEqual(doc.entries.map((e) => e.id), ['1', '2'])
  doc = applyOperations(doc, [{ op: 'remove', id: '1', sourceIds: ['s'] }], sources, now)
  doc = applyOperations(doc, [{ op: 'add', text: 'third', section: 'stable', sourceIds: ['s'] }], sources, now)
  assert.deepEqual(doc.entries.map((e) => e.id), ['2', '3'], 'deleted IDs must not be reused')
  assert.ok(Number(doc.nextId) >= 4)
})

test('progress is idempotent per state and no-new run succeeds without replay', async (t) => {
  const h = fixture(t, async ({ prompt }, acc) => {
    acc.submit({ target: 'group:123456', operations: JSON.stringify([{ op: 'add', id: 'm1', section: 'stable', text: 'prefers concise', sourceIds: [sourceFromPrompt(prompt)[0]] }]) }); return {}
  })
  const ts = h.acc.status().baselineAt + 1
  h.append([row(ts, 1, 'wake'), row(ts + 1, 2, 'answer', { dir: 'out', triggerMsgId: 1 })])
  assert.equal((await h.run()).updated.length, 1)
  // 正文文件不再带来源回执（回执只在 state），避免文件被撑大
  const saved = fs.readFileSync(path.join(h.memory, '123456.md'), 'utf8')
  assert.doesNotMatch(saved, /"processed":\[[^\]]*[a-f0-9]{64}/, 'footer must not embed source receipts')
  // 同一批素材不会重复处理
  assert.equal((await h.run()).calls, 0)
  assert.equal(sourceId(row(ts, 1, 'wake')).length, 64)
})

const progressFile = (h) => path.join(h.dir, 'state', 'group-memory-daily.json')
const memoryFile = (h) => path.join(h.memory, '123456.md')
const storedProgress = (h) => JSON.parse(fs.readFileSync(progressFile(h), 'utf8')).groups['123456']
const footerOf = (raw) => JSON.parse(/<!-- qq-memory-v1:(\{[^\n]*\}) -->\s*$/.exec(raw)[1])

function failNextRename(t, file, when = () => true) {
  const rename = fs.renameSync
  let failed = false
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (!failed && to === file && when(from)) {
      failed = true
      throw new Error('模拟写入中断')
    }
    return rename(from, to)
  })
}

function receiptFixture(t) {
  const h = fixture(t, async ({ prompt }, acc) => {
    const target = /本任务仅属于 ([^，]+)/.exec(prompt)[1]
    acc.submit({ target, operations: JSON.stringify([
      { op: 'add', section: 'stable', text: '一条合成记忆', sourceIds: sourceFromPrompt(prompt) },
    ]) })
  })
  const ts = h.acc.status().baselineAt + 1
  h.append([row(ts, 1, '合成输入'), row(ts + 1, 2, '合成回复', { dir: 'out', triggerMsgId: 1 })])
  return h
}

for (const phase of ['预写回执', '替换正文']) {
  test(`记忆${phase}失败后，重启只重试未写入的批次`, async (t) => {
    const h = receiptFixture(t)
    if (phase === '预写回执') {
      failNextRename(t, progressFile(h), (from) => Boolean(JSON.parse(fs.readFileSync(from, 'utf8')).groups['123456']?.pendingCommit))
    } else {
      failNextRename(t, memoryFile(h))
    }
    const failed = await h.run()
    assert.match(failed.failed[0].detail, /模拟写入中断/)
    assert.equal(fs.existsSync(memoryFile(h)), false)
    assert.equal(Boolean(storedProgress(h)?.pendingCommit), phase === '替换正文')
    h.restart()
    assert.equal((await h.run()).calls, 1)
    assert.deepEqual(sourceFromPrompt(h.prompts[1]), sourceFromPrompt(h.prompts[0]))
    assert.deepEqual(storedProgress(h).seen, sourceFromPrompt(h.prompts[0]))
    assert.equal(storedProgress(h).pendingCommit, undefined)
    assert.equal((fs.readFileSync(memoryFile(h), 'utf8').match(/一条合成记忆/g) || []).length, 1)
    assert.equal((await h.run()).calls, 0)
  })
}

for (const edit of ['控制台保留批次号', '外部改写丢失批次号']) {
  test(`写入成功后进度保存失败，${edit}时按回执恢复`, async (t) => {
    const h = receiptFixture(t)
    failNextRename(t, progressFile(h), (from) => fs.existsSync(memoryFile(h))
      && !JSON.parse(fs.readFileSync(from, 'utf8')).groups['123456']?.pendingCommit)
    const failed = await h.run()
    assert.match(failed.failed[0].detail, /模拟写入中断/)
    const receipt = storedProgress(h).pendingCommit
    const raw = fs.readFileSync(memoryFile(h), 'utf8')
    assert.equal(footerOf(raw).lastBatchId, receipt.batchId)
    assert.deepEqual(receipt.sourceIds, sourceFromPrompt(h.prompts[0]))
    assert.equal(storedProgress(h).seen, undefined)
    assert.throws(() => h.acc.submit({ batchId: receipt.batchId, target: 'group:123456', operations: '[]' }), /No active/)

    const visible = '# 对话记忆\n\n## 稳定记忆\n- [1] 保留我的手工编辑\n'
    const edited = edit === '控制台保留批次号' ? normalizeManagedDocument(visible, raw) : visible
    fs.writeFileSync(memoryFile(h), edited)
    const ts = h.acc.status().baselineAt + 3
    h.append([row(ts, 3, '另一群输入'), row(ts + 1, 4, '另一群回复', { dir: 'out', triggerMsgId: 3 })], '234567')
    h.restart()
    const result = await h.run()
    assert.equal(result.calls, 1, '只有其他会话进入模型')
    assert.deepEqual(result.updated, ['234567'])
    assert.equal(fs.readFileSync(memoryFile(h), 'utf8'), edited)
    if (edit === '控制台保留批次号') {
      assert.equal(footerOf(edited).lastBatchId, receipt.batchId)
      assert.deepEqual(result.pending, [])
      assert.deepEqual(storedProgress(h).seen, receipt.sourceIds)
      assert.equal(storedProgress(h).pendingCommit, undefined)
    } else {
      assert.match(result.pending[0].reason, /核对正文和历史版本/)
      assert.equal(result.pending[0].gid, '123456')
      assert.deepEqual(storedProgress(h).pendingCommit, receipt)
      assert.equal(storedProgress(h).seen, undefined)
    }
    assert.equal((await h.run()).calls, 0)
  })
}

test('旧页脚来源在下一次提交迁入进度，空操作不改已提交的正文', async (t) => {
  const h = fixture(t, async (_, acc) => {
    acc.submit({ target: 'group:123456', operations: '[]' })
  })
  const ts = h.acc.status().baselineAt + 1
  const interactions = (id) => [row(ts + id, id, '输入'), row(ts + id + 1, id + 1, '回复', { dir: 'out', triggerMsgId: id })]
  const oldRows = interactions(1)
  const oldSources = oldRows.map(sourceId)
  const visible = '# 对话记忆\n\n<!-- qq-memory-managed -->\n\n## 稳定记忆\n- [1] 旧版条目\n'
  const legacy = `${visible}\n<!-- qq-memory-v1:${JSON.stringify({ entries: [], processed: oldSources })} -->\n`
  const edited = normalizeManagedDocument(visible, legacy)
  assert.deepEqual(footerOf(edited).processed, oldSources)
  fs.mkdirSync(h.memory, { recursive: true })
  fs.writeFileSync(memoryFile(h), edited)
  h.append(oldRows)
  h.append(interactions(3))
  assert.equal((await h.run()).calls, 1)
  assert.deepEqual(sourceFromPrompt(h.prompts[0]), interactions(3).map(sourceId))
  const saved = fs.readFileSync(memoryFile(h), 'utf8')
  assert.equal(footerOf(saved).processed, undefined)
  assert.ok(footerOf(saved).lastBatchId)
  assert.deepEqual(storedProgress(h).seen, [...oldSources, ...interactions(3).map(sourceId)])
  h.append(interactions(5))
  assert.equal((await h.run()).calls, 1)
  assert.equal(fs.readFileSync(memoryFile(h), 'utf8'), saved)
  assert.equal((await h.run()).calls, 0)
})

test('old stable and unexpired recent entries are retained without new interactions', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'daily-forget-'))
  t.after(() => { assert.ok(dir.startsWith(os.tmpdir())); fs.rmSync(dir, { recursive: true, force: true }) })
  const archive = path.join(dir, 'archive'), memory = path.join(dir, 'memory')
  fs.mkdirSync(archive); fs.mkdirSync(memory)
  const old = new Date(Date.now() - 10 * 86400000).toISOString()
  const entries = [
    { id: '1', section: 'stable', text: '旧印象', sourceIds: [], updatedAt: old, expiresAt: null },
    { id: '2', section: 'recent', text: '近期共同经历', sourceIds: [], updatedAt: old, expiresAt: new Date(Date.now() + 86400000).toISOString() },
  ]
  fs.writeFileSync(path.join(memory, '123456.md'), [
    '# 对话记忆', '', '<!-- qq-memory-managed -->', '', '## 稳定记忆', '- [1] 旧印象', '', '## 近期记忆', '- [2] 近期共同经历', '', '## 约定与承诺', '',
    `<!-- qq-memory-v1:${JSON.stringify({ entries, nextId: 3 })} -->`, '',
  ].join('\n'))
  const acc = createDailyAccumulator({
    bot: { core: { archive: { dir: archive } }, dsh: { async runIsolatedTask() { return {} } } },
    cfg: {}, log: { warn() {}, info() {} }, dataDirOf: () => dir, memoryDirOf: () => memory, invalidateMemoryOf() {},
  })
  const r = await acc.sync({ confirm: true })
  assert.equal(r.forgotten, undefined)
  const saved = fs.readFileSync(path.join(memory, '123456.md'), 'utf8')
  assert.match(saved, /旧印象/)
  assert.match(saved, /近期共同经历/)
})
