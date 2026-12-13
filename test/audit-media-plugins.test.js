/**
 * test/audit-media-plugins.test.js — 生图 / 头像（imagegen）与链接/卡片解析（link-parser）。
 *
 * 迁移自旧 `audit-media-plugins.test.js`：保留行为级断言；删除现网 config 继承、旧 admin 写值、
 * 旧 sidecar 细节用例。上游 HTTP 用临时替换的 globalThis.fetch 打桩（不外网）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

import { extractUrls, stripUrls, extractCardUrl, fmtDuration } from '../plugins/link-parser/index.js'
import { resolveAllowedImage } from '../plugins/imagegen/index.js'
import { bootKernel, startPrompt, endPrompt, emitRaw, waitFor, ADMIN_QQ, GROUP_ID, groupAtEvent, privateEvent } from './helpers.mjs'

// 1x1 PNG（最小合法图片字节）
const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const PNG = Buffer.from(PNG_B64, 'base64')

/** 指定宽高的合法 PNG（用来验证按参考图比例出图） */
function makePng(w, h) {
  const crc32 = (buf) => {
    let c, crc = 0xffffffff
    for (let n = 0; n < buf.length; n += 1) {
      c = (crc ^ buf[n]) & 0xff
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      crc = (crc >>> 8) ^ c
    }
    return (crc ^ 0xffffffff) >>> 0
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
    const t = Buffer.from(type, 'ascii')
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data])))
    return Buffer.concat([len, t, data, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2
  const stride = w * 3 + 1
  const raw = Buffer.alloc(stride * h)
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const o = y * stride + 1 + x * 3
      raw[o] = 20; raw[o + 1] = 110; raw[o + 2] = 200
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ])
}

function installFetchMock(t, handler) {
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, opts = {}) => {
    calls.push({ url: String(url), opts })
    return handler(String(url), opts, calls.length)
  }
  t.after(() => {
    globalThis.fetch = original
  })
  return calls
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } })
}

async function bootImagegen(t, { imagegen = {}, credentials = null, gate = {} } = {}) {
  const h = await bootKernel({
    config: {
      pacing: { merge: { enabled: false } },
      ...(credentials ? { credentials } : {}),
      pluginConfig: {
        'link-parser': { enabled: false },
        'persona-voice': { splitReplyEnabled: false },
        'gate-wake': { adminQq: ADMIN_QQ, ...gate },
        imagegen: { enabled: true, cooldownMs: 60, ackCooldownMs: 30, ...imagegen },
      },
    },
  })
  t.after(() => h.dispose())
  return h
}

test('生图主人免冷却：可信轮次身份、普通用户共享、忙时不并发', async (t) => {
  const h = await bootImagegen(t, { credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME', model: 'test-image' } } })
  let release
  let delayed = false
  const calls = installFetchMock(t, async () => {
    if (delayed) await new Promise((resolve) => { release = resolve })
    return jsonResponse({ data: [{ b64_json: PNG_B64 }] })
  })
  const tool = h.ctx._registeredTools.get('mcp__qq__generate_image')
  const exec = async (qq, id, extra = {}) => {
    await emitRaw(h.kernel, groupAtEvent({ text: '画图', messageId: id, userId: qq }))
    const sid = h.ctx._prompts.at(-1).sessionId
    startPrompt(h.ctx, h.ctx._prompts.at(-1))
    return tool.execute({ prompt: '测试图', ...extra }, { agent: { session: { id: sid } } })
  }
  const end = () => endPrompt(h.ctx, h.ctx._prompts.at(-1))
  assert.equal((await exec(10002, 801)).blocked, undefined)
  end()
  assert.equal((await exec(10003, 802, { isMaster: true })).blocked, true, '模型自报身份无效')
  end()
  assert.equal((await exec(ADMIN_QQ, 803)).blocked, undefined, '主人跳过普通用户冷却')
  end()
  assert.equal((await exec(ADMIN_QQ, 804)).blocked, undefined, '主人连续请求免冷却')
  end()
  assert.equal((await exec(10002, 805)).blocked, true, '主人请求仍更新共享冷却')
  end()
  delayed = true
  const running = exec(ADMIN_QQ, 806)
  await waitFor(() => release, { label: '生成挂起' })
  const sid = h.ctx._prompts.at(-1).sessionId
  assert.equal((await tool.execute({ prompt: '并发图' }, { agent: { session: { id: sid } } })).blocked, true)
  release()
  await running
  assert.equal(calls.length, 4)
})

// ─────────────────────────────────────────────────────────────────────────────
// link-parser：纯函数（无网络）
// ─────────────────────────────────────────────────────────────────────────────

test('link-parser extractUrls：最多取 2 条、去掉中文标点/尾部半角符号、平台识别', () => {
  const text = '看这个 https://www.bilibili.com/video/BV1xx411c7mD，还有 https://v.douyin.com/abc123/。第三个 https://example.invalid/x'
  const urls = extractUrls(text, 2)
  assert.equal(urls.length, 2, '最多 2 条')
  assert.ok(urls[0].includes('bilibili.com'), '中文逗号不进链接')
  assert.ok(urls[1].includes('douyin.com'))
  assert.equal(urls[1].endsWith('。'), false, '尾部中文标点削掉')
  const again = extractUrls('同一条 https://b23.tv/abc https://b23.tv/abc', 5)
  assert.equal(again.length, 1, '去重')
})

test('link-parser stripUrls：剥链接后剩正文（判断"在跟我说话"用）', () => {
  assert.equal(stripUrls('看看这个 https://b23.tv/abc 吧').trim(), '看看这个  吧'.replace(/\s+/g, ' ').trim())
  assert.ok(stripUrls('https://b23.tv/abc').trim() === '', '纯链接剥完为空')
})

test('link-parser extractCardUrl：detail_1.qqdocurl / miniapp / news 挖真链；图片字段跳过', () => {
  const segData = (json) => ({ data: JSON.stringify(json) }) // OneBot json 段的 seg.data 形态
  assert.equal(extractCardUrl(segData({ meta: { detail_1: { qqdocurl: 'https://b23.tv/abc' } } })), 'https://b23.tv/abc')
  assert.equal(extractCardUrl(segData({ meta: { miniapp: { jumpUrl: 'https://example.invalid/mini' } } })), 'https://example.invalid/mini')
  assert.equal(extractCardUrl(segData({ meta: { news: { jumpUrl: 'https://example.invalid/news' } } })), 'https://example.invalid/news')
  assert.equal(extractCardUrl(segData({ meta: { detail_1: { icon: 'https://example.invalid/icon.png' } } })), null)
})

test('link-parser fmtDuration：分:秒 格式（向下取整）', () => {
  assert.equal(fmtDuration(59), '0:59')
  assert.equal(fmtDuration(65), '1:05')
  assert.equal(fmtDuration(319.9), '5:19')
  assert.equal(fmtDuration(3725), '62:05')
})

test('link-parser 默认关闭：带链接的消息不抢答，照常交给模型', async (t) => {
  const h = await bootKernel({
    config: {
      pacing: { merge: { enabled: false } },
      pluginConfig: { 'gate-wake': { adminQq: ADMIN_QQ }, 'persona-voice': { splitReplyEnabled: false } },
    },
  })
  t.after(() => h.dispose())
  await emitRaw(h.kernel, groupAtEvent({ text: '看看这个 https://b23.tv/abc', messageId: 201 }))
  const prompt = await h.ctx._prompts?.[0]
  assert.ok(prompt, '链接消息应照常进模型（插件默认关）')
  assert.ok(prompt.content[0].text.includes('b23.tv'), '链接留在正文里')
})

// ─────────────────────────────────────────────────────────────────────────────
// link-parser：真发（侧车用 fetch 打桩）
// 2026-10-27 SnowLuma 真机踩坑：视频必须是消息里唯一的 segment，
// 「文字 + [CQ:video]」或「两个视频一条」都会被协议端直接拒绝 → 视频必须拆条发。
// ─────────────────────────────────────────────────────────────────────────────

const VIDEO_MEDIA = { kind: 'video', path: '/tmp/qqbot-linkparser-demo.mp4', size: 1024 * 1024, duration: 61 }
const IMAGE_MEDIA = { kind: 'image', path: '/tmp/qqbot-linkparser-demo.png', size: 1024 }

async function bootLinkParser(t, parsed) {
  const h = await bootKernel({
    config: {
      pacing: { merge: { enabled: false } },
      pluginConfig: {
        'gate-wake': { adminQq: ADMIN_QQ },
        'persona-voice': { splitReplyEnabled: false },
        'link-parser': { enabled: true, parserUrl: 'http://sidecar.invalid', platforms: ['bilibili', 'douyin'] },
      },
    },
  })
  t.after(() => h.dispose())
  installFetchMock(t, (url) => (String(url).endsWith('/parse')
    ? jsonResponse({
      ok: true, platform: 'bilibili', platformName: 'B站', title: '测试视频', author: '测试UP',
      elapsedMs: 12, skipped: [], media: [], ...parsed,
    })
    : jsonResponse({}, 404)))
  return h
}

const linkEvent = (text = '看 https://b23.tv/abc', messageId = 301) => groupAtEvent({ text, at: false, messageId })

test('link-parser 视频：视频单独一条、说明文字另起一条（视频不能和文字混发）', async (t) => {
  const h = await bootLinkParser(t, { media: [VIDEO_MEDIA] })
  await emitRaw(h.kernel, linkEvent())
  const media = await waitFor(() => h.sent.find((s) => s.kind === 'media'), { label: '视频出站' })
  assert.match(media.wire, /^\[CQ:video,file=/, '视频消息必须是纯 CQ 视频（唯一 segment）')
  assert.equal(media.wire.includes('B站'), false, '视频消息里不能混说明文字（SnowLuma 会整条拒绝）')
  const msg = await waitFor(() => h.sent.find((s) => s.kind === 'msg'), { label: '说明文字出站' })
  assert.ok(msg.wire.includes('测试视频'), '说明文字仍要发（标题）')
  assert.ok(msg.wire.includes('B站'), '说明文字带平台名')
  assert.equal(h.sent.filter((s) => s.kind === 'media').length, 1, '只有一个视频就只发一条视频')
})

test('link-parser 多视频：每个视频各一条（同条放两个视频也会被拒）', async (t) => {
  const h = await bootLinkParser(t, {
    media: [{ ...VIDEO_MEDIA, path: '/tmp/qqbot-linkparser-a.mp4' }, { ...VIDEO_MEDIA, path: '/tmp/qqbot-linkparser-b.mp4', duration: 30 }],
  })
  await emitRaw(h.kernel, linkEvent())
  await waitFor(() => h.sent.filter((s) => s.kind === 'media').length >= 2, { label: '两个视频出站' })
  const media = h.sent.filter((s) => s.kind === 'media')
  assert.equal(media.length, 2, '两个视频 = 两条消息')
  for (const m of media) {
    assert.equal(m.wire.match(/\[CQ:video/g).length, 1, '每条只含一个视频')
    assert.equal(m.wire.includes('测试视频'), false, '视频消息不混文字')
  }
  await waitFor(() => h.sent.some((s) => s.kind === 'msg'), { label: '说明文字出站' })
})

test('link-parser 纯图片：保持旧行为（说明 + 图片同条，不拆）', async (t) => {
  const h = await bootLinkParser(t, { media: [IMAGE_MEDIA] })
  await emitRaw(h.kernel, linkEvent())
  const media = await waitFor(() => h.sent.find((s) => s.kind === 'media'), { label: '图片出站' })
  assert.ok(media.wire.includes('[CQ:image,file='), '图片在媒体消息里')
  assert.ok(media.wire.includes('测试视频'), '说明和图片同条（图片没有唯一 segment 限制）')
  assert.equal(h.sent.some((s) => s.kind === 'msg'), false, '纯图片不该再拆一条说明')
})

test('link-parser 视频发送全失败：不发说明文字、按普通消息降级（不吞消息）', async (t) => {
  const h = await bootLinkParser(t, { media: [VIDEO_MEDIA] })
  h.kernel.onebot.sendMedia = async () => { throw new Error('mock send fail') }
  await emitRaw(h.kernel, groupAtEvent({ text: '看这个 https://b23.tv/abc 怎么样', messageId: 305 }))
  const prompt = await waitFor(() => h.ctx._prompts?.[0], { label: '降级放行进模型' })
  assert.ok(prompt.content[0].text.includes('b23.tv'), '媒体没发出时链接仍交给模型')
  assert.equal(h.sent.some((s) => s.kind === 'msg'), false, '媒体都没发出去就不该单独发说明（免得只留一句标题）')
})

// ─────────────────────────────────────────────────────────────────────────────
// imagegen
// ─────────────────────────────────────────────────────────────────────────────

test('imagegen 总开关关闭：工具明确报"未启用"，不发上游请求', async (t) => {
  const h = await bootImagegen(t, { imagegen: { enabled: false } })
  const calls = installFetchMock(t, () => jsonResponse({ data: [] }))
  const tool = h.ctx._registeredTools.get('mcp__qq__generate_image')
  assert.ok(tool, '应注册 generate_image')
  await assert.rejects(() => tool.execute({ prompt: '一只猫' }), /未启用/)
  assert.equal(calls.length, 0, '关闭时不打上游')
})

test('imagegen 参考图允许专用临时目录但拒绝临时根及旁支目录', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-image-roots-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const imagegenTmp = path.join(root, 'imagegen')
  const unrelated = path.join(root, 'incoming', 'image.png')
  const generated = path.join(imagegenTmp, 'generated.png')
  const imagegenSubdir = path.join(imagegenTmp, 'nested')
  fs.mkdirSync(path.dirname(unrelated), { recursive: true })
  fs.mkdirSync(imagegenSubdir, { recursive: true })
  fs.writeFileSync(unrelated, PNG)
  fs.writeFileSync(generated, PNG)

  assert.equal(resolveAllowedImage(generated, [], { dataDir: root, imagegenTmpDir: imagegenTmp }), generated)
  assert.throws(() => resolveAllowedImage(unrelated, [], { dataDir: root, imagegenTmpDir: imagegenTmp }), /白名单/)
  assert.throws(() => resolveAllowedImage(imagegenSubdir, [], { dataDir: root, imagegenTmpDir: imagegenTmp }), /不是文件/)
})

test('imagegen 接受当前轮入站图片快照、拒绝同临时根的其他文件', async (t) => {
  const h = await bootImagegen(t, {
    credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME', model: 'gpt-image-2' } },
  })
  const calls = installFetchMock(t, () => jsonResponse({ data: [{ b64_json: PNG_B64 }] }))
  const source = path.join(h.dataDir, 'source.png')
  fs.writeFileSync(source, PNG)
  const event = groupAtEvent({ text: '改一下这张图', messageId: 808 })
  event.message.push({ type: 'image', data: { file: source } })
  await emitRaw(h.kernel, event)
  const prompt = await waitFor(() => h.ctx._prompts.at(-1), { label: '入站图片回合' })
  startPrompt(h.ctx, prompt)
  const turn = h.kernel.turnBySession.get(prompt.sessionId)
  const incoming = turn.imagePaths[0]
  assert.ok(incoming.includes(`${path.sep}dsh-onebot-qq${path.sep}incoming${path.sep}`))
  assert.ok(prompt.content[0].text.includes(`[图: ${incoming}]`), '模型收到的本轮图片路径要和工具允许路径一致')

  const tool = h.ctx._registeredTools.get('mcp__qq__generate_image')
  const exec = { agent: { session: { id: prompt.sessionId } } }
  const result = await tool.execute({ prompt: '改成水彩', image: incoming, target: `group:${GROUP_ID}` }, exec)
  assert.equal(result.mode, 'edit', '本轮收到的图片应可直接用于图生图')
  assert.equal(calls.length, 1)

  const incomingRoot = path.join(os.tmpdir(), 'dsh-onebot-qq', 'incoming')
  const unrelated = path.join(incomingRoot, `other-turn-${process.pid}-${Date.now()}.png`)
  fs.mkdirSync(incomingRoot, { recursive: true })
  fs.writeFileSync(unrelated, PNG)
  t.after(() => fs.rmSync(unrelated, { force: true }))
  await assert.rejects(tool.execute({ prompt: '再试一次', image: unrelated, target: `group:${GROUP_ID}` }, exec), /白名单/)
  assert.equal(calls.length, 1, '其他轮次的入站临时文件不得发送到上游')
})

test('imagegen 无凭据：给出可操作的中文错误（环境变量/credentials）', async (t) => {
  const h = await bootImagegen(t) // baseConfig 的 credentials.gptImage.apiKey 为空
  const tool = h.ctx._registeredTools.get('mcp__qq__generate_image')
  await assert.rejects(() => tool.execute({ prompt: '一只猫' }), /QQ_IMAGEGEN|凭据/)
})

test('imagegen 参考图白名单：白名单外的本地图在请求上游前被拒', async (t) => {
  const h = await bootImagegen(t, {
    credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME', model: 'gpt-image-2' } },
  })
  const calls = installFetchMock(t, () => jsonResponse({ data: [] }))
  const tool = h.ctx._registeredTools.get('mcp__qq__generate_image')
  const outside = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-ref-')), 'ref.png')
  fs.writeFileSync(outside, PNG)
  await assert.rejects(() => tool.execute({ prompt: '改图', image: outside }), /白名单/)
  assert.equal(calls.length, 0, '白名单外参考图不打上游')
})

test('imagegen 参考图白名单内的非图片文件：在请求上游前被拒', async (t) => {
  const h = await bootImagegen(t, {
    credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME', model: 'gpt-image-2' } },
  })
  const calls = installFetchMock(t, () => jsonResponse({ data: [] }))
  const tool = h.ctx._registeredTools.get('mcp__qq__generate_image')
  const fixture = path.join(h.dataDir, 'workspace', 'not-an-image.png')
  fs.writeFileSync(fixture, '{"not":"an image"}')
  const outside = path.join(h.dataDir, 'outside-image-roots.png')
  fs.writeFileSync(outside, PNG)
  await assert.rejects(() => tool.execute({ prompt: '改图', image: outside }), /白名单/)
  await assert.rejects(() => tool.execute({ prompt: '改图', image: fixture }), /不是支持的图片文件/)
  assert.equal(calls.length, 0, '白名单内非图片文件不打上游')
})

test('imagegen 成功生成 → 发到会话；冷却内第二次返回 blocked（不生成、不排队、不重试）', async (t) => {
  const h = await bootImagegen(t, {
    imagegen: { cooldownMs: 60, ackCooldownMs: 30 },
    credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME', model: 'gpt-image-2' } },
  })
  const calls = installFetchMock(t, () => jsonResponse({ data: [{ b64_json: PNG_B64 }] }))
  const tool = h.ctx._registeredTools.get('mcp__qq__generate_image')
  const r1 = await tool.execute({ prompt: '一只猫', target: `group:${GROUP_ID}` })
  assert.equal(r1.ok, true)
  assert.equal(calls.length, 1, '只打一次上游（成功不重试）')
  assert.ok(h.sent.some((s) => s.kind === 'media'), '生成后通过唯一媒体出站口发出')

  const r2 = await tool.execute({ prompt: '再来一只', target: `group:${GROUP_ID}` })
  assert.equal(r2.ok, true)
  assert.equal(r2.blocked, true, '冷却中返回 blocked')
  assert.ok(r2.retryAfterMs > 0)
  assert.ok(String(r2.suggestedText || '').length > 0, '给模型一句可用的回话参考')
  assert.equal(calls.length, 1, '冷却中不再打上游（不花钱）')
})

test('/draw 单独开关关闭：命令明确提示且不读图/不请求上游，聊天生图工具仍可用', async (t) => {
  const h = await bootImagegen(t, {
    imagegen: { drawCommandEnabled: false },
    credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME', model: 'gpt-image-2' } },
  })
  const calls = installFetchMock(t, (url) => {
    assert.ok(url.endsWith('/images/generations'))
    return jsonResponse({ data: [{ b64_json: PNG_B64 }] })
  })
  const source = path.join(h.dataDir, 'must-not-read.png')
  fs.writeFileSync(source, PNG)
  h.kernel.onebot.msgById = async () => { throw new Error('关闭命令时不应查引用') }
  const event = groupAtEvent({ text: '/draw 一只猫', messageId: 500, replyTo: -499 })
  event.message.push({ type: 'image', data: { file: source } })
  await emitRaw(h.kernel, event)
  assert.equal(calls.length, 0, '/draw 关闭时不触发上游')
  assert.equal(h.ctx._prompts.length, 0, '关闭的命令也不进入聊天模型')
  assert.equal(h.sent.length, 1)
  assert.ok(h.sent[0].wire.includes('/draw 命令当前已关闭'))

  const tool = h.ctx._registeredTools.get('mcp__qq__generate_image')
  const result = await tool.execute({ prompt: '聊天工具仍可生成', target: `group:${GROUP_ID}` })
  assert.equal(result.ok, true, '独立命令开关不影响模型使用生图工具')
  assert.equal(calls.length, 1)
})

test('/draw 群聊必须 @ 本机：未 @ 静默忽略，@ 后直接生图并发稍等回执', async (t) => {
  const h = await bootImagegen(t, {
    credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME', model: 'gpt-image-2' } },
  })
  const calls = installFetchMock(t, (url, opts) => {
    assert.ok(url.endsWith('/images/generations'))
    const body = JSON.parse(String(opts.body))
    assert.equal(body.prompt, '一只在月球上喝茶的猫')
    return jsonResponse({ data: [{ b64_json: PNG_B64 }] })
  })

  await emitRaw(h.kernel, groupAtEvent({
    text: '/draw 一只在月球上喝茶的猫', messageId: 501, userId: 20002, at: false,
  }))
  assert.equal(calls.length, 0, '群聊未 @ 本机时不触发生图')
  assert.equal(h.sent.length, 0, '未 @ 时不发送任何提示')

  await emitRaw(h.kernel, groupAtEvent({
    text: '/draw 一只在月球上喝茶的猫', messageId: 502, userId: 20002, at: true,
  }))
  assert.equal(calls.length, 1, '只直接调用一次生图上游')
  assert.equal(h.ctx._prompts.length, 0, '斜杠命令不提交聊天模型')
  assert.deepEqual(h.sent.map((s) => s.kind), ['msg', 'media'], '成功时先发开始绘制回执，再发送生成图片')
  assert.match(h.sent[0].wire, /在画了|稍等/, '触发后给出开始绘制提示')
  assert.equal(h.sent[0].target, `group:${GROUP_ID}`)
  assert.equal(h.sent[1].target, `group:${GROUP_ID}`)
})

test('/draw 已唤醒后允许自然前缀：群聊不必额外 @，仍直接生图不进模型', async (t) => {
  const h = await bootImagegen(t, {
    gate: { keywords: '*: 小助手' },
    credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME', model: 'gpt-image-2' } },
  })
  const calls = installFetchMock(t, (url, opts) => {
    assert.ok(url.endsWith('/images/generations'))
    assert.equal(JSON.parse(String(opts.body)).prompt, '一只猫')
    return jsonResponse({ data: [{ b64_json: PNG_B64 }] })
  })
  await emitRaw(h.kernel, groupAtEvent({ text: '小助手，帮我 /draw 一只猫', messageId: 509, userId: 20002, at: false }))
  assert.equal(calls.length, 1)
  assert.equal(h.ctx._prompts.length, 0)
  assert.deepEqual(h.sent.map((s) => s.kind), ['msg', 'media'])
})

test('/draw 引用别人多图：复用溯源、去重及 multipart，提示词原样且不进模型', async (t) => {
  const h = await bootImagegen(t, {
    credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME', model: 'gpt-image-2' } },
  })
  const first = path.join(h.dataDir, 'first.png')
  const second = path.join(h.dataDir, 'second.png')
  fs.writeFileSync(first, makePng(16, 9))
  fs.writeFileSync(second, makePng(4, 3))
  const traced = []
  h.kernel.onebot.getFile = async (id) => { traced.push(id); return { file: id === 'first-id' ? first : second } }
  const quoted = []
  h.kernel.onebot.msgById = async (id) => {
    quoted.push(id)
    return { sender: { user_id: 20003, nickname: '其他群友' }, message: [
      { type: 'image', data: { file: 'first-id', url: 'https://example.invalid/expired-first' } },
      { type: 'image', data: { file: 'first-id', url: 'https://example.invalid/expired-first' } },
      { type: 'image', data: { file: 'second-id' } },
    ] }
  }
  const calls = installFetchMock(t, async (url, opts) => {
    assert.ok(url.endsWith('/images/edits'))
    assert.ok(opts.body instanceof FormData)
    assert.equal(opts.body.get('prompt'), '保留主体，背景改成雪夜\n不要加文字')
    assert.equal(opts.body.get('size'), null)
    const refs = opts.body.getAll('image')
    assert.equal(refs.length, 2)
    assert.deepEqual(Buffer.from(await refs[0].arrayBuffer()), fs.readFileSync(first))
    assert.deepEqual(Buffer.from(await refs[1].arrayBuffer()), fs.readFileSync(second))
    return jsonResponse({ data: [{ b64_json: PNG_B64 }] })
  })
  await emitRaw(h.kernel, groupAtEvent({ text: '/draw 保留主体，背景改成雪夜\n不要加文字', messageId: 510, userId: 20002, replyTo: -509 }))
  assert.deepEqual(quoted, ['-509'])
  assert.deepEqual(traced, ['first-id', 'second-id'])
  assert.equal(calls.length, 1)
  assert.equal(h.ctx._prompts.length, 0)
  assert.deepEqual(h.sent.map((s) => s.kind), ['msg', 'media'])
  assert.ok(h.sent.every((s) => s.target === `group:${GROUP_ID}`))
})

test('/draw 私聊引用图：无需 @，URL 下载后走图生图', async (t) => {
  const h = await bootImagegen(t, {
    credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME' } },
  })
  h.kernel.onebot.msgById = async () => ({ message: '[CQ:image,url=https://example.invalid/ref.png]' })
  const calls = installFetchMock(t, (url, opts) => {
    if (url === 'https://example.invalid/ref.png') return new Response(PNG)
    assert.ok(url.endsWith('/images/edits'))
    assert.equal(opts.body.getAll('image').length, 1)
    return jsonResponse({ data: [{ b64_json: PNG_B64 }] })
  })
  const ev = privateEvent({ text: '/draw 改成水彩' })
  ev.message.unshift({ type: 'reply', data: { id: '-511' } })
  await emitRaw(h.kernel, ev)
  assert.equal(calls.length, 2)
  assert.equal(h.ctx._prompts.length, 0)
  assert.deepEqual(h.sent.map((s) => s.kind), ['msg', 'media'])
  assert.ok(h.sent.every((s) => s.target === `private:${ADMIN_QQ}`))
})

for (const failure of ['message', 'image', 'partial']) {
  test(`/draw 引用读取失败（${failure}）不退回文生图、不漏图继续、不重试`, async (t) => {
    const h = await bootImagegen(t, {
      credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME' } },
    })
    const good = path.join(h.dataDir, 'good.png')
    fs.writeFileSync(good, PNG)
    h.kernel.onebot.msgById = async () => failure === 'message' ? null : { message: [
      ...(failure === 'partial' ? [{ type: 'image', data: { file: good } }] : []),
      { type: 'image', data: { file: 'missing-id' } },
    ] }
    const calls = installFetchMock(t, () => { throw new Error('不得请求上游') })
    await emitRaw(h.kernel, groupAtEvent({ text: '/draw 改成水彩', replyTo: -512, userId: 20002 }))
    assert.equal(calls.length, 0)
    assert.equal(h.ctx._prompts.length, 0)
    assert.deepEqual(h.sent.map((s) => s.kind), ['msg'])
    assert.match(h.sent[0].wire, /读取失败/)
  })
}

test('/draw 引用纯文字仍文生图；未 @ 的引用命令不取图', async (t) => {
  const h = await bootImagegen(t, {
    credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME' } },
  })
  let queries = 0
  h.kernel.onebot.msgById = async () => { queries += 1; return { message: '纯文字' } }
  const calls = installFetchMock(t, (url) => {
    assert.ok(url.endsWith('/images/generations'))
    return jsonResponse({ data: [{ b64_json: PNG_B64 }] })
  })
  // 未 @ 时会先经过唤醒判定（可能反查一次引用），但命令本身必须静默、不生图。
  await emitRaw(h.kernel, groupAtEvent({ text: '/draw 一只猫', replyTo: -513, at: false }))
  assert.equal(calls.length, 0, '群聊未唤醒时不生图')
  assert.equal(h.sent.length, 0, '未唤醒时静默')
  await emitRaw(h.kernel, groupAtEvent({ text: '/draw 一只猫', replyTo: -513 }))
  assert.ok(queries >= 1, '引用正文会被读取')
  assert.equal(calls.length, 1)
  assert.equal(h.ctx._prompts.length, 0)
})

test('/draw 同条消息附图也复用当前事件参考图', async (t) => {
  const h = await bootImagegen(t, {
    credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME' } },
  })
  const source = path.join(h.dataDir, 'source.png')
  fs.writeFileSync(source, PNG)
  const calls = installFetchMock(t, (url, opts) => {
    assert.ok(url.endsWith('/images/edits'))
    assert.equal(opts.body.getAll('image').length, 1)
    return jsonResponse({ data: [{ b64_json: PNG_B64 }] })
  })
  const ev = groupAtEvent({ text: '/draw 改成水彩' })
  ev.message.push({ type: 'image', data: { file: source } })
  await emitRaw(h.kernel, ev)
  assert.equal(calls.length, 1)
  assert.equal(h.ctx._prompts.length, 0)
})

for (const phase of ['quote', 'download']) {
  test(`/draw ${phase}等待期间卸载不发送生图请求`, async (t) => {
    const h = await bootImagegen(t, {
      credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME' } },
    })
    let release
    let entered
    const started = new Promise((resolve) => { entered = resolve })
    const pending = new Promise((resolve) => { release = resolve })
    h.kernel.onebot.msgById = async () => {
      if (phase === 'quote') { entered(); await pending }
      return { message: [{ type: 'image', data: { url: 'https://example.invalid/ref.png' } }] }
    }
    const calls = installFetchMock(t, async (url) => {
      assert.equal(url, 'https://example.invalid/ref.png', '不得发送生图请求')
      entered()
      await pending
      return new Response(PNG)
    })
    const command = emitRaw(h.kernel, groupAtEvent({ text: '/draw 改成水彩', replyTo: -514 }))
    await started
    h.dispose()
    release()
    await command
    assert.equal(calls.length, phase === 'quote' ? 0 : 1)
    assert.equal(h.ctx._prompts.length, 0)
    assert.equal(h.sent.filter((s) => s.kind === 'media').length, 0)
  })
}

test('/draw 忙碌或冷却时先拒绝，不下载引用图等待空闲', async (t) => {
  const h = await bootImagegen(t, {
    credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME' } },
  })
  let release
  let entered
  const started = new Promise((resolve) => { entered = resolve })
  const pending = new Promise((resolve) => { release = resolve })
  const calls = installFetchMock(t, async () => {
    entered()
    await pending
    return jsonResponse({ data: [{ b64_json: PNG_B64 }] })
  })
  let queries = 0
  h.kernel.onebot.msgById = async () => { queries += 1; throw new Error('忙碌时不得取图') }
  const first = emitRaw(h.kernel, groupAtEvent({ text: '/draw 第一张', messageId: 515 }))
  await started
  await emitRaw(h.kernel, groupAtEvent({ text: '/draw 第二张', replyTo: -516, messageId: 516 }))
  assert.equal(queries, 0, '主人也不等待前一张完成')
  assert.equal(calls.length, 1)
  release()
  await first
  await emitRaw(h.kernel, groupAtEvent({ text: '/draw 第三张', replyTo: -517, messageId: 517, userId: 20002 }))
  assert.equal(queries, 0, '普通用户冷却不下载')
  assert.equal(calls.length, 1)
})

test('/draw 冷却拦截时直接回一句、不再请求上游', async (t) => {
  const h = await bootImagegen(t, {
    imagegen: { cooldownMs: 60 },
    credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME', model: 'gpt-image-2' } },
  })
  const calls = installFetchMock(t, () => jsonResponse({ data: [{ b64_json: PNG_B64 }] }))
  await emitRaw(h.kernel, groupAtEvent({ text: '/draw 第一张', messageId: 503, userId: 20002, at: true }))
  assert.equal(calls.length, 1)
  await emitRaw(h.kernel, groupAtEvent({ text: '/draw 第二张', messageId: 504, userId: 20002, at: true }))
  assert.equal(calls.length, 1, '冷却内不再请求上游')
  assert.equal(h.ctx._prompts.length, 0, '两条命令均不启动聊天模型')
  assert.equal(h.sent.filter((s) => s.kind === 'msg').length, 2, '第一次开始提示 + 第二次冷却提示')
  assert.equal(h.sent.at(-1)?.target, `group:${GROUP_ID}`)
})

test('/draw 上游失败只回一次说明，不抛回命令分发器、不重试', async (t) => {
  const h = await bootImagegen(t, {
    credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME', model: 'gpt-image-2' } },
  })
  let calls = 0
  installFetchMock(t, () => {
    calls += 1
    return jsonResponse({ error: { message: '测试失败' } }, 500)
  })
  await emitRaw(h.kernel, groupAtEvent({ text: '/draw 测试', messageId: 506, userId: 20002, at: true }))
  assert.equal(calls, 1, '失败不重试')
  assert.equal(h.ctx._prompts.length, 0, '不启动聊天模型')
  assert.deepEqual(h.sent.map((s) => s.kind), ['msg', 'msg'], '先发开始提示，再发失败说明')
  assert.match(h.sent.at(-1)?.wire || '', /测试失败/, '命令回执包含失败原因')
})

test('/draw 缺提示词时提示用法并截断，不启动聊天模型', async (t) => {
  const h = await bootImagegen(t, {
    credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME', model: 'gpt-image-2' } },
  })
  const calls = installFetchMock(t, () => { throw new Error('不应请求生图上游') })
  await emitRaw(h.kernel, groupAtEvent({ text: '/draw', messageId: 507, userId: 20002, at: true }))
  assert.equal(calls.length, 0)
  assert.equal(h.ctx._prompts.length, 0)
  assert.equal(h.sent.at(-1)?.kind, 'msg')
  assert.match(h.sent.at(-1)?.wire || '', /用法：\/draw 提示词/)
})

test('imagegen 上游失败：零重试 + 插件自己如实代答一句（不吞错）', async (t) => {
  const h = await bootImagegen(t, {
    credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME', model: 'gpt-image-2' } },
  })
  let calls = 0
  installFetchMock(t, () => {
    calls += 1
    return jsonResponse({ error: { message: 'boom' } }, 500)
  })
  const tool = h.ctx._registeredTools.get('mcp__qq__generate_image')
  await assert.rejects(() => tool.execute({ prompt: '一只猫', target: `group:${GROUP_ID}` }), /不要重试|失败/)
  assert.equal(calls, 1, '失败零重试（只请求一次）')
  assert.ok(h.sent.some((s) => s.kind === 'msg'), '插件自己发了一句失败说明（不哑火）')
  assert.match(h.sent.filter((s) => s.kind === 'msg').at(-1)?.wire || '', /boom/, '聊天式生图失败回执包含失败原因')
})

test('生图失败回执：错误摘要最多 100 字且过滤 API Key', async (t) => {
  const h = await bootImagegen(t, {
    credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'sk-secret-key-value-123456', model: 'gpt-image-2' } },
  })
  installFetchMock(t, () => jsonResponse({
    error: { message: `拒绝请求，API Key sk-secret-key-value-123456 ${'错误'.repeat(80)}` },
  }, 500))
  const tool = h.ctx._registeredTools.get('mcp__qq__generate_image')
  await assert.rejects(() => tool.execute({ prompt: '一只猫', target: `group:${GROUP_ID}` }), /不要重试/)
  const message = h.sent.filter((s) => s.kind === 'msg').at(-1)?.wire || ''
  assert.ok(message.includes('拒绝请求'), '保留有用错误摘要')
  assert.ok(!message.includes('sk-secret-key-value-123456'), '不回显配置中的 API Key')
  const detail = message.match(/画失败了…等会儿再试（(.+)）/)?.[1] || ''
  assert.ok([...detail].length <= 100, '错误摘要按 100 个码点截断')
})

test('imagegen openai-chat 协议：chat/completions 返回 base64 图片 → 落盘并发出', async (t) => {
  const h = await bootImagegen(t, {
    credentials: { gptImage: { protocol: 'openai-chat', baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME', model: 'gpt-image-2' } },
  })
  const calls = installFetchMock(t, (url) => {
    assert.ok(url.endsWith('/chat/completions'), `chat 协议应请求 /chat/completions，实际 ${url}`)
    return jsonResponse({
      choices: [{
        message: {
          content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${PNG_B64}` } }],
        },
      }],
    })
  })
  const tool = h.ctx._registeredTools.get('mcp__qq__generate_image')
  const r = await tool.execute({ prompt: '一只猫', target: `group:${GROUP_ID}` })
  assert.equal(r.ok, true)
  assert.equal(r.mode, 'generate')
  assert.equal(r.protocol, 'openai-chat', '返回体应带当前协议')
  assert.ok(fs.existsSync(r.file), '生成的图片应落盘')
  assert.ok(fs.statSync(r.file).size > 0)
  assert.equal(calls.length, 1, '只请求一次 chat 上游')
  const body = JSON.parse(String(calls[0].opts.body))
  assert.equal(body.model, 'gpt-image-2')
  assert.equal(body.stream, false)
  assert.equal(body.messages[0].role, 'user')
  assert.ok(JSON.stringify(body.messages[0].content).includes('一只猫'), '提示词进 messages')
  assert.ok(h.sent.some((s) => s.kind === 'media'), '生成后经唯一媒体出站口发出')
})

test('imagegen openai-chat 协议：markdown/URL 形态 → 下载后落盘', async (t) => {
  const h = await bootImagegen(t, {
    credentials: { gptImage: { protocol: 'openai-chat', baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME', model: 'gpt-image-2' } },
  })
  let imageDownloads = 0
  installFetchMock(t, (url) => {
    if (url.endsWith('/chat/completions')) {
      return jsonResponse({ choices: [{ message: { content: '画好了：![cat](https://example.invalid/files/gen.png)' } }] })
    }
    if (url === 'https://example.invalid/files/gen.png') {
      imageDownloads += 1
      return new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } })
    }
    return jsonResponse({ error: 'unexpected url' }, 404)
  })
  const tool = h.ctx._registeredTools.get('mcp__qq__generate_image')
  const r = await tool.execute({ prompt: '一只狗', target: `group:${GROUP_ID}` })
  assert.equal(r.ok, true)
  assert.ok(fs.existsSync(r.file), 'URL 形态应下载并落盘')
  assert.equal(imageDownloads, 1)
})

test('imagegen openai-chat 协议：参考图以 data URL 放进 messages；上游失败零重试且错误带协议名', async (t) => {
  const h = await bootImagegen(t, {
    credentials: { gptImage: { protocol: 'openai-chat', baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME', model: 'gpt-image-2' } },
  })
  const refDir = path.join(h.dataDir, 'qq-refs')
  fs.mkdirSync(refDir, { recursive: true })
  const ref = path.join(refDir, 'ref.png')
  fs.writeFileSync(ref, PNG)

  let calls = 0
  installFetchMock(t, (url) => {
    calls += 1
    assert.ok(url.endsWith('/chat/completions'))
    return jsonResponse({ error: { message: 'chat upstream boom' } }, 500)
  })
  const tool = h.ctx._registeredTools.get('mcp__qq__generate_image')
  await assert.rejects(() => tool.execute({ prompt: '改成水彩', image: ref, target: `group:${GROUP_ID}` }), /openai-chat/)
  assert.equal(calls, 1, '失败只请求一次（不重试）')
  assert.ok(h.sent.some((s) => s.kind === 'msg'), '插件自己如实代答一句失败说明')
})

test('imagegen openai-chat 参考图请求体：messages 里带 data URL 的 image_url', async (t) => {
  const h = await bootImagegen(t, {
    credentials: { gptImage: { protocol: 'openai-chat', baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME', model: 'gpt-image-2' } },
  })
  const refDir = path.join(h.dataDir, 'qq-refs')
  fs.mkdirSync(refDir, { recursive: true })
  const ref = path.join(refDir, 'ref.png')
  fs.writeFileSync(ref, PNG)
  let capturedBody = null
  installFetchMock(t, (url, opts) => {
    capturedBody = JSON.parse(String(opts.body))
    return jsonResponse({ choices: [{ message: { images: [{ url: `data:image/png;base64,${PNG_B64}` }] } }] })
  })
  const tool = h.ctx._registeredTools.get('mcp__qq__generate_image')
  const r = await tool.execute({ prompt: '改成水彩', image: ref, target: `group:${GROUP_ID}` })
  assert.equal(r.ok, true)
  assert.equal(r.mode, 'edit')
  const content = capturedBody.messages[0].content
  assert.ok(Array.isArray(content), 'content 应是数组')
  assert.equal(content[0].type, 'text')
  const imgPart = content.find((c) => c.type === 'image_url')
  assert.ok(imgPart, '参考图应以 image_url 形式发送')
  assert.match(imgPart.image_url.url, /^data:image\/png;base64,/, '参考图用 data URL')
})

test('imagegen 异步任务站：提交回 task_id → 轮询 /tasks/{id} 到 completed → 下载数组形式的图片地址', async (t) => {
  const h = await bootImagegen(t, {
    imagegen: { timeoutMs: 30 },
    credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME', model: 'gpt-image-2' } },
  })
  let polls = 0
  let downloads = 0
  installFetchMock(t, (url) => {
    if (url.endsWith('/images/generations')) {
      return jsonResponse({ code: 200, data: [{ status: 'submitted', task_id: 'task_abc' }] })
    }
    if (url === 'https://example.invalid/v1/tasks/task_abc') {
      polls += 1
      return polls === 1
        ? jsonResponse({ code: 200, data: { id: 'task_abc', status: 'pending', progress: 0 } })
        : jsonResponse({
          code: 200,
          data: {
            id: 'task_abc',
            status: 'completed',
            progress: 100,
            result: { images: [{ url: ['https://example.invalid/files/task_abc.png'] }] },
          },
        })
    }
    if (url === 'https://example.invalid/files/task_abc.png') {
      downloads += 1
      return new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } })
    }
    return jsonResponse({ error: 'unexpected url: ' + url }, 404)
  })
  const tool = h.ctx._registeredTools.get('mcp__qq__generate_image')
  const r = await tool.execute({ prompt: '一只猫', target: `group:${GROUP_ID}` })
  assert.equal(r.ok, true)
  assert.equal(r.protocol, 'openai-images', '异步站仍走 openai-images 协议（判据是响应形态，不是配置）')
  assert.ok(fs.existsSync(r.file), '任务完成后应下载并落盘')
  assert.equal(r.actualSize, '1x1')
  assert.equal(polls, 2, 'pending 时要继续轮询')
  assert.equal(downloads, 1, '完成后下载一次图片')
  assert.ok(h.sent.some((s) => s.kind === 'media'), '生成后经唯一媒体出站口发出')
})

test('imagegen 异步任务失败：把上游原因抛出、不重试', async (t) => {
  const h = await bootImagegen(t, {
    imagegen: { timeoutMs: 30 },
    credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME', model: 'gpt-image-2' } },
  })
  let submits = 0
  installFetchMock(t, (url) => {
    if (url.endsWith('/images/generations')) {
      submits += 1
      return jsonResponse({ code: 200, data: [{ status: 'submitted', task_id: 'task_bad' }] })
    }
    if (url === 'https://example.invalid/v1/tasks/task_bad') {
      return jsonResponse({ code: 200, data: { id: 'task_bad', status: 'failed', error: { message: '内容审核未通过' } } })
    }
    return jsonResponse({ error: 'unexpected' }, 404)
  })
  const tool = h.ctx._registeredTools.get('mcp__qq__generate_image')
  await assert.rejects(() => tool.execute({ prompt: '一只猫', target: `group:${GROUP_ID}` }), /内容审核未通过/)
  assert.equal(submits, 1, '任务失败不重新提交（不重复扣费）')
  assert.ok(h.sent.some((s) => s.kind === 'msg'), '插件自己如实代答一句失败说明')
})

test('imagegen 六种比例×1k/2k/4k、显式high、非法参数不提交', async (t) => {
  const presets = { '1:1': [1024,1024], '16:9': [1536,864], '9:16': [864,1536], '3:4': [864,1152], '4:3': [1152,864], '21:9': [1568,672] }
  // 4K 不按 1K 翻倍，固定长边 3840（16:9 翻倍会到 6144x3456，出图过慢易被拒）
  const presets4k = { '1:1': '3840x3840', '16:9': '3840x2160', '9:16': '2160x3840', '3:4': '2880x3840', '4:3': '3840x2880', '21:9': '3840x1648' }
  for (const [ratio, dims] of Object.entries(presets)) {
    for (const tier of ['1k', '2k', '4k']) {
      const h = await bootImagegen(t, { imagegen: { qualitySizeTiers: true }, credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME' } } })
      const calls = installFetchMock(t, () => jsonResponse({ data: [{ b64_json: PNG_B64 }] }))
      const tool = h.ctx._registeredTools.get('mcp__qq__generate_image')
      await assert.rejects(() => tool.execute({ prompt: '猫', aspect_ratio: '2:3' }), /aspect_ratio/)
      await assert.rejects(() => tool.execute({ prompt: '猫', resolution: '8k' }), /resolution/)
      await assert.rejects(() => tool.execute({ prompt: '猫', quality: 'ultra' }), /quality/)
      assert.equal(calls.length, 0)
      await tool.execute({ prompt: '猫', aspect_ratio: ratio, resolution: tier, ...(tier === '1k' ? {} : { quality: 'high' }) })
      const body = JSON.parse(calls[0].opts.body)
      const expected = tier === '4k' ? presets4k[ratio] : dims.map((n) => n * (tier === '2k' ? 2 : 1)).join('x')
      assert.equal(body.size, expected, `${ratio} ${tier}`)
      assert.equal(body.quality, tier === '1k' ? undefined : 'high', '没传 quality 就不该塞默认值')
    }
  }
})

test('imagegen 质量档位：GPT-Image-2.6 原生六档均可显式透传', async (t) => {
  for (const quality of ['auto', 'low', 'medium', 'high', 'xhigh', 'max']) {
    const h = await bootImagegen(t, { imagegen: { qualitySizeTiers: true }, credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME' } } })
    const calls = installFetchMock(t, () => jsonResponse({ data: [{ b64_json: PNG_B64 }] }))
    const tool = h.ctx._registeredTools.get('mcp__qq__generate_image')
    await tool.execute({ prompt: '猫', quality })
    assert.equal(JSON.parse(calls[0].opts.body).quality, quality)
  }
})

test('imagegen 默认画质：控制台值可透传，模型明确指定时优先', async (t) => {
  const h = await bootImagegen(t, {
    imagegen: { qualitySizeTiers: true, defaultQuality: 'xhigh' },
    credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME' } },
  })
  const calls = installFetchMock(t, () => jsonResponse({ data: [{ b64_json: PNG_B64 }] }))
  const tool = h.ctx._registeredTools.get('mcp__qq__generate_image')
  await tool.execute({ prompt: '猫' })
  assert.equal(JSON.parse(calls[0].opts.body).quality, 'xhigh')

  const h2 = await bootImagegen(t, {
    imagegen: { qualitySizeTiers: true, defaultQuality: 'xhigh' },
    credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME' } },
  })
  const calls2 = installFetchMock(t, () => jsonResponse({ data: [{ b64_json: PNG_B64 }] }))
  const tool2 = h2.ctx._registeredTools.get('mcp__qq__generate_image')
  await tool2.execute({ prompt: '猫', quality: 'max' })
  assert.equal(JSON.parse(calls2[0].opts.body).quality, 'max')
})

test('imagegen 默认画质不覆盖 extraBody 的显式质量字段', async (t) => {
  const h = await bootImagegen(t, {
    imagegen: { qualitySizeTiers: true, defaultQuality: 'xhigh', extraBody: '{"quality":"hd"}' },
    credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME' } },
  })
  const calls = installFetchMock(t, () => jsonResponse({ data: [{ b64_json: PNG_B64 }] }))
  const tool = h.ctx._registeredTools.get('mcp__qq__generate_image')
  await tool.execute({ prompt: '猫' })
  assert.equal(JSON.parse(calls[0].opts.body).quality, 'hd')
})

test('/draw 命令开关由配置热重载生效，无需重建子插件', async (t) => {
  const h = await bootImagegen(t, {
    credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME' } },
  })
  const calls = installFetchMock(t, (url) => {
    assert.ok(url.endsWith('/images/generations'))
    return jsonResponse({ data: [{ b64_json: PNG_B64 }] })
  })
  const config = JSON.parse(fs.readFileSync(h.configPath, 'utf8'))
  config.pluginConfig.imagegen.drawCommandEnabled = false
  fs.writeFileSync(h.configPath, `${JSON.stringify(config, null, 2)}\n`)
  await h.kernel.reloadConfig()
  await emitRaw(h.kernel, groupAtEvent({ text: '/draw 一只猫' }))
  assert.equal(calls.length, 0)
  assert.ok(h.sent.at(-1).wire.includes('/draw 命令当前已关闭'))
})

test('配置热重载同步适配器头像缓存目录与时长', async (t) => {
  const h = await bootKernel({ config: { pluginConfig: { imagegen: { avatarDir: 'avatars-first', avatarCacheHours: 18 } } } })
  t.after(() => h.dispose())
  assert.equal(h.kernel.onebot.avatarDir, path.join(h.dataDir, 'avatars-first'))
  assert.equal(h.kernel.onebot.avatarCacheHours, 18)

  const raw = JSON.parse(fs.readFileSync(h.configPath, 'utf8'))
  raw.pluginConfig.imagegen.avatarDir = 'avatars-next'
  raw.pluginConfig.imagegen.avatarCacheHours = 3
  fs.writeFileSync(h.configPath, `${JSON.stringify(raw, null, 2)}\n`)
  await h.kernel.reloadConfig()
  assert.equal(h.kernel.onebot.avatarDir, path.join(h.dataDir, 'avatars-next'))
  assert.equal(h.kernel.onebot.avatarCacheHours, 3)
})

test('avatar 工具统一委托适配器按 QQ 号取头像（附图失败只退回路径）', async (t) => {
  const h = await bootImagegen(t)
  const tool = h.ctx._registeredTools.get('mcp__qq__avatar')
  const calls = []
  h.kernel.onebot.fetchAvatar = async (...args) => {
    calls.push(args)
    return { ok: true, target: args[0], user: args[1], path: '' }
  }
  const result = await tool.execute({ target: `group:${GROUP_ID}`, user: '奶茶' })
  assert.deepEqual(calls, [[`group:${GROUP_ID}`, '奶茶', { fresh: false }]])
  assert.deepEqual(result, { ok: true, target: `group:${GROUP_ID}`, user: '奶茶', path: '' })
  assert.equal('image' in result, false, '没有附件服务时不给图片，也不留内部字段')
})

test('avatar 工具 refresh:true 跳过缓存重新下载', async (t) => {
  const h = await bootImagegen(t)
  const tool = h.ctx._registeredTools.get('mcp__qq__avatar')
  const calls = []
  h.kernel.onebot.fetchAvatar = async (...args) => {
    calls.push(args)
    return { ok: true, path: '' }
  }
  await tool.execute({ target: `group:${GROUP_ID}`, user: '奶茶', refresh: true })
  assert.deepEqual(calls.at(-1)[2], { fresh: true })
})

test('avatar 结果把头像图片本身交给模型（附件服务在时）', async (t) => {
  const h = await bootImagegen(t)
  const file = path.join(h.dataDir, 'avatar-test.png')
  fs.writeFileSync(file, PNG)
  h.kernel.onebot.fetchAvatar = async () => ({
    ok: true, user_id: 123456789, name: '奶茶', path: file, url: 'https://example.invalid/a.jpg', cached: false, bytes: PNG.length,
  })
  const saved = []
  h.ctx._services.set('attachments', {
    async saveImage(input) {
      saved.push(input)
      return { attachmentId: 'att-avatar-1', mediaType: input.mediaType, bytes: input.data.length, width: 1, height: 1, name: input.name }
    },
  })
  const tool = h.ctx._registeredTools.get('mcp__qq__avatar')
  const result = await tool.execute({ target: `group:${GROUP_ID}`, user: '奶茶' })
  assert.equal(result.image?.attachmentId, 'att-avatar-1', '工具结果里带附件引用')
  assert.equal('imageFile' in result, false, 'imageFile 是内核内部字段，不交给模型')
  assert.deepEqual(saved.map((s) => s.mediaType), ['image/png'])
  assert.equal(saved[0].name, 'avatar-test.png')

  const content = tool.output.render({}, result)
  assert.deepEqual(content.map((block) => block.type), ['text', 'image'], '模型拿到文本 + 图片')
  assert.equal(content[1].attachment.attachmentId, 'att-avatar-1')
  assert.match(content[0].text, /已附图/)
  assert.doesNotMatch(content[0].text, /base64|iVBORw0KGgo/, '文本里不带图片内容')
})

// ─────────────────────────────────────────────────────────────────────────────
// 额外请求字段（extraBody，JSON）：不同平台字段不同，由用户在控制台自己补
// ─────────────────────────────────────────────────────────────────────────────

test('imagegen 档位默认关闭：未明确尺寸时不传 size/quality，显式画幅仍由档位控制', async (t) => {
  const h = await bootImagegen(t, {
    credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME', model: 'gpt-image-2' } },
  })
  const calls = installFetchMock(t, () => jsonResponse({ data: [{ b64_json: PNG_B64 }] }))
  const tool = h.ctx._registeredTools.get('mcp__qq__generate_image')
  const r = await tool.execute({ prompt: '一只猫', quality: 'high', target: `group:${GROUP_ID}` })
  const body = JSON.parse(String(calls[0].opts.body))
  assert.deepEqual(Object.keys(body).sort(), ['model', 'n', 'prompt'], `未明确尺寸时不应附带 size：${Object.keys(body)}`)
  assert.equal('watermark' in body, false)
  assert.equal('quality' in body, false)
  assert.equal('quality' in r, false, '结果不回报质量档位')
  assert.equal('size' in r, false, '未明确尺寸时不回报请求尺寸')
})

test('imagegen 工具说明与档位配置一致：开启时模型能看到应传质量和尺寸', async (t) => {
  const enabled = await bootImagegen(t, {
    imagegen: { qualitySizeTiers: true },
    credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME', model: 'gpt-image-2' } },
  })
  const enabledTool = enabled.ctx._registeredTools.get('mcp__qq__generate_image')
  assert.match(enabledTool.description, /没有明确尺寸或比例时不传 size/)
  assert.doesNotMatch(enabledTool.description, /质量\/尺寸档位.*不要传/)

  const disabled = await bootImagegen(t, {
    credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME', model: 'gpt-image-2' } },
  })
  const disabledTool = disabled.ctx._registeredTools.get('mcp__qq__generate_image')
  assert.match(disabledTool.description, /没有明确尺寸或比例时不传 size/)
})

test('imagegen 档位打开但未指定：文生图不传 size/quality，交给上游默认', async (t) => {
  const h = await bootImagegen(t, {
    imagegen: { qualitySizeTiers: true },
    credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME', model: 'gpt-image-2' } },
  })
  const calls = installFetchMock(t, () => jsonResponse({ data: [{ b64_json: PNG_B64 }] }))
  const tool = h.ctx._registeredTools.get('mcp__qq__generate_image')
  await tool.execute({ prompt: '一只猫', target: `group:${GROUP_ID}` })
  const body = JSON.parse(String(calls[0].opts.body))
  assert.deepEqual(Object.keys(body).sort(), ['model', 'n', 'prompt'], `未指定时不应补 size/quality：${Object.keys(body)}`)
  assert.equal('quality' in body, false)
  assert.equal('size' in body, false)
  assert.equal('watermark' in body, false)
})

test('imagegen 结果回报实际像素尺寸', async (t) => {
  const h = await bootImagegen(t, {
    imagegen: { qualitySizeTiers: true },
    credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME', model: 'gpt-image-2' } },
  })
  installFetchMock(t, () => jsonResponse({ data: [{ b64_json: PNG_B64 }] }))
  const tool = h.ctx._registeredTools.get('mcp__qq__generate_image')
  const result = await tool.execute({ prompt: '一只猫', aspect_ratio: '16:9', target: `group:${GROUP_ID}` })
  assert.equal(result.size, '1536x864')
  assert.equal(result.actualSize, '1x1')
})

test('imagegen 额外字段：{"watermark": false} → 文生图 JSON 带上（sensenova 关水印）', async (t) => {
  const h = await bootImagegen(t, {
    imagegen: { extraBody: '{"watermark": false}' },
    credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME', model: 'gpt-image-2' } },
  })
  const calls = installFetchMock(t, () => jsonResponse({ data: [{ b64_json: PNG_B64 }] }))
  const tool = h.ctx._registeredTools.get('mcp__qq__generate_image')
  await tool.execute({ prompt: '一只猫', target: `group:${GROUP_ID}` })
  const gen = calls.find((c) => c.url.endsWith('/images/generations'))
  assert.equal(JSON.parse(String(gen.opts.body)).watermark, false)
})

test('imagegen 额外字段：任意平台字段（quality/style/数字）都能并进 JSON 并覆盖默认值', async (t) => {
  const h = await bootImagegen(t, {
    imagegen: { qualitySizeTiers: true, extraBody: '{"quality": "hd", "style": "vivid", "n": 2}' },
    credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME', model: 'gpt-image-2' } },
  })
  const calls = installFetchMock(t, () => jsonResponse({ data: [{ b64_json: PNG_B64 }] }))
  const tool = h.ctx._registeredTools.get('mcp__qq__generate_image')
  await tool.execute({ prompt: '一只猫', target: `group:${GROUP_ID}` })
  const body = JSON.parse(String(calls[0].opts.body))
  assert.equal(body.quality, 'hd', '工具没指定质量时，extraBody 的值原样上送')
  assert.equal(body.style, 'vivid')
  assert.equal(body.n, 2, '用户写的值应覆盖默认 n=1')
})

test('imagegen 额外字段：图生图逐项追加到 multipart（布尔转字符串）', async (t) => {
  const h = await bootImagegen(t, {
    imagegen: { qualitySizeTiers: true, extraBody: '{"watermark": false, "quality": "hd"}' },
    credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME', model: 'gpt-image-2' } },
  })
  const calls = installFetchMock(t, () => jsonResponse({ data: [{ b64_json: PNG_B64 }] }))
  const refDir = path.join(h.dataDir, 'qq-refs')
  fs.mkdirSync(refDir, { recursive: true })
  const ref = path.join(refDir, 'ref.png')
  fs.writeFileSync(ref, PNG)
  const tool = h.ctx._registeredTools.get('mcp__qq__generate_image')
  await tool.execute({ prompt: '改成黑猫', image: ref, target: `group:${GROUP_ID}` })
  const edit = calls.find((c) => c.url.endsWith('/images/edits'))
  assert.ok(edit, '应请求 /images/edits')
  assert.equal(edit.opts.body.get('watermark'), 'false', '布尔应转成字符串 false')
  assert.equal(edit.opts.body.get('quality'), 'hd', '工具没指定质量时沿 extraBody')
  assert.equal(edit.opts.body.get('size'), null, '未指定画幅时 extraBody 中的 size 也不应覆盖参考图比例')
  assert.equal(edit.opts.body.get('model'), 'gpt-image-2')
})

test('imagegen 图生图显式指定比例时传 multipart size', async (t) => {
  const h = await bootImagegen(t, {
    imagegen: { qualitySizeTiers: true },
    credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME', model: 'gpt-image-2' } },
  })
  const refDir = path.join(h.dataDir, 'qq-refs')
  fs.mkdirSync(refDir, { recursive: true })
  const ref = path.join(refDir, 'ref.png')
  fs.writeFileSync(ref, PNG)
  const calls = installFetchMock(t, () => jsonResponse({ data: [{ b64_json: PNG_B64 }] }))
  const tool = h.ctx._registeredTools.get('mcp__qq__generate_image')
  await tool.execute({ prompt: '改成横图', image: ref, aspect_ratio: '16:9' })
  assert.equal(calls[0].opts.body.get('size'), '1536x864')
})

test('imagegen 图生图按参考图真实比例出图：16:9 参考图不会被压成 3:2 或 1:1', async (t) => {
  const h = await bootImagegen(t, {
    imagegen: { qualitySizeTiers: true },
    credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME', model: 'gpt-image-2' } },
  })
  const refDir = path.join(h.dataDir, 'qq-refs')
  fs.mkdirSync(refDir, { recursive: true })
  const ref = path.join(refDir, 'wide.png')
  fs.writeFileSync(ref, makePng(960, 540))
  const calls = installFetchMock(t, () => jsonResponse({ data: [{ b64_json: PNG_B64 }] }))
  const tool = h.ctx._registeredTools.get('mcp__qq__generate_image')
  await tool.execute({ prompt: '换个背景', image: ref, resolution: '1k' })
  assert.equal(calls[0].opts.body.get('size'), '1536x864', '按参考图 16:9 放到 1k 长边')
})

test('imagegen 图生图按参考图真实比例出图：4:3 参考图 + 4k', async (t) => {
  const h = await bootImagegen(t, {
    imagegen: { qualitySizeTiers: true },
    credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME', model: 'gpt-image-2' } },
  })
  const refDir = path.join(h.dataDir, 'qq-refs')
  fs.mkdirSync(refDir, { recursive: true })
  const ref = path.join(refDir, 'four-three.png')
  fs.writeFileSync(ref, makePng(800, 600))
  const calls = installFetchMock(t, () => jsonResponse({ data: [{ b64_json: PNG_B64 }] }))
  const tool = h.ctx._registeredTools.get('mcp__qq__generate_image')
  await tool.execute({ prompt: '改成水彩', image: ref, resolution: '4k' })
  assert.equal(calls[0].opts.body.get('size'), '3840x2880', '4k 长边 3840、保持 4:3')
})

test('imagegen 文生图 4k 未指定比例时仍是方图', async (t) => {
  const h = await bootImagegen(t, {
    imagegen: { qualitySizeTiers: true },
    credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME', model: 'gpt-image-2' } },
  })
  const calls = installFetchMock(t, () => jsonResponse({ data: [{ b64_json: PNG_B64 }] }))
  const tool = h.ctx._registeredTools.get('mcp__qq__generate_image')
  await tool.execute({ prompt: '一只猫', resolution: '4k' })
  assert.equal(JSON.parse(String(calls[0].opts.body)).size, '3840x3840')
})

test('imagegen 图生图：使用标准 /images/edits multipart 请求', async (t) => {
  const h = await bootImagegen(t, {
    imagegen: { qualitySizeTiers: true },
    credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME', model: 'gpt-image-2' } },
  })
  const refDir = path.join(h.dataDir, 'qq-refs')
  fs.mkdirSync(refDir, { recursive: true })
  const ref = path.join(refDir, 'ref.png')
  fs.writeFileSync(ref, PNG)
  const calls = installFetchMock(t, () => jsonResponse({ data: [{ b64_json: PNG_B64 }] }))
  const tool = h.ctx._registeredTools.get('mcp__qq__generate_image')
  const r = await tool.execute({ prompt: '把背景改成纯白色，角色不变，输出横图', image: ref, aspect_ratio: '16:9', target: `group:${GROUP_ID}` })
  assert.equal(r.ok, true)
  assert.equal(r.mode, 'edit')
  assert.equal(calls.length, 1)
  assert.ok(calls[0].url.endsWith('/images/edits'))
  assert.equal(calls[0].opts.body.get('model'), 'gpt-image-2')
  assert.equal(calls[0].opts.body.get('size'), '1536x864')
})

test('imagegen 图生图：上游参数错误原样报出、不重试', async (t) => {
  const h = await bootImagegen(t, {
    credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME', model: 'gpt-image-2' } },
  })
  const refDir = path.join(h.dataDir, 'qq-refs')
  fs.mkdirSync(refDir, { recursive: true })
  const ref = path.join(refDir, 'ref.png')
  fs.writeFileSync(ref, PNG)
  let calls = 0
  installFetchMock(t, () => {
    calls += 1
    return jsonResponse({ error: { message: '451 image_unsafe' } }, 400)
  })
  const tool = h.ctx._registeredTools.get('mcp__qq__generate_image')
  await assert.rejects(() => tool.execute({ prompt: '改图', image: ref, target: `group:${GROUP_ID}` }), /image_unsafe/)
  assert.equal(calls, 1, '标准 edits 请求失败后不重试其他接口')
})

test('imagegen 额外字段：JSON 写错 → 立刻报清晰错误、不打上游、不占冷却', async (t) => {
  const h = await bootImagegen(t, {
    imagegen: { extraBody: '{watermark: false' }, // 不是合法 JSON
    credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME', model: 'gpt-image-2' } },
  })
  const calls = installFetchMock(t, () => jsonResponse({ data: [{ b64_json: PNG_B64 }] }))
  const tool = h.ctx._registeredTools.get('mcp__qq__generate_image')
  await assert.rejects(() => tool.execute({ prompt: '一只猫', target: `group:${GROUP_ID}` }), /额外请求字段.*JSON/)
  assert.equal(calls.length, 0, 'JSON 错不能打上游')
  assert.equal(h.sent.some((s) => s.kind === 'msg'), false, '配置错不代答（不该先说「在画了」）')

  // 修好配置后立刻能画（说明没占冷却）
  h.raw.pluginConfig.imagegen.extraBody = '{"watermark": false}'
  await h.kernel.applyRuntimeConfig(h.raw)
  const r = await tool.execute({ prompt: '一只猫', target: `group:${GROUP_ID}` })
  assert.equal(r.ok, true)
})

test('imagegen 额外字段：控制台「生图」页有该项（text 多行框，归 imagegen）', async (t) => {
  const h = await bootImagegen(t)
  const { collectSchema } = await import('../admin/schema.js')
  const schema = collectSchema(h.kernel, h.raw)
  const c = (schema.controls || []).find((x) => x.key === 'imagegen.extraBody')
  assert.ok(c, '控制台应有 imagegen.extraBody')
  assert.equal(c.plugin, 'imagegen')
  assert.equal(c.group, '生图')
  assert.equal(c.type, 'text', '应是多行文本域')
  assert.equal(c.value, '')
})

test('imagegen 默认画质：控制台是可手填输入框，并提供 GPT-Image-2.6 六档建议', async (t) => {
  const h = await bootImagegen(t)
  const { collectSchema } = await import('../admin/schema.js')
  const schema = collectSchema(h.kernel, h.raw)
  const c = (schema.controls || []).find((x) => x.key === 'imagegen.defaultQuality')
  assert.ok(c, '控制台应有 imagegen.defaultQuality')
  assert.equal(c.type, 'str')
  assert.deepEqual(c.suggestions, ['auto', 'low', 'medium', 'high', 'xhigh', 'max'])
  assert.equal(c.value, '')
})

// ─────────────────────────────────────────────────────────────────────────────
// 图片清单：不再每轮塞正文（2026-10-26 主人要求），改成按需工具 list_images
// ─────────────────────────────────────────────────────────────────────────────

test('不再把参考图清单塞进每轮正文（改成按需 list_images）', async (t) => {
  const h = await bootImagegen(t, {
    credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME', model: 'gpt-image-2' } },
  })
  const refDir = path.join(h.dataDir, 'qq-refs')
  fs.mkdirSync(refDir, { recursive: true })
  fs.writeFileSync(path.join(refDir, '大肥鱼_三视图.jpg'), PNG)
  installFetchMock(t, () => jsonResponse({ data: [] }))
  await emitRaw(h.kernel, groupAtEvent({ text: '换成deepseek的大肥鱼', messageId: 401 }))
  const prompt = await waitFor(() => h.ctx._prompts?.[0], { label: '普通轮进模型' })
  const text = prompt.content[0].text
  assert.equal(text.includes('[参考图库'), false, '正文里不应再出现参考图库清单')
  assert.equal(text.includes('大肥鱼_三视图.jpg'), false, '正文里不应出现文件名')
})

test('list_images：列出参考图目录的图片（含尺寸），路径可直接喂给 generate_image', async (t) => {
  const h = await bootImagegen(t, {})
  const refDir = path.join(h.dataDir, 'qq-refs')
  fs.mkdirSync(refDir, { recursive: true })
  fs.writeFileSync(path.join(refDir, '大肥鱼_三视图.jpg'), PNG)
  fs.writeFileSync(path.join(refDir, 'notes.txt'), '不是图片')
  fs.mkdirSync(path.join(refDir, 'sub'), { recursive: true })
  fs.writeFileSync(path.join(refDir, 'sub', '另一张.png'), PNG)
  const tool = h.ctx._registeredTools.get('mcp__qq__list_images')
  assert.ok(tool, 'list_images 应注册')
  const r = await tool.execute({ where: 'refs' })
  assert.equal(r.ok, true)
  const names = r.items.map((x) => x.name).sort()
  assert.deepEqual(names, ['另一张.png', '大肥鱼_三视图.jpg'].sort(), '应列出图片、忽略非图片、含子目录')
  const one = r.items.find((x) => x.name === '大肥鱼_三视图.jpg')
  assert.equal(one.size, '1x1', '应带尺寸')
  assert.ok(one.path.startsWith(h.dataDir), '应给绝对路径')
  assert.equal(one.where, 'refs')
})

test('list_images：limit 截断 + 非法 where / 越界 dir 报错', async (t) => {
  const h = await bootImagegen(t, {})
  const refDir = path.join(h.dataDir, 'qq-refs')
  fs.mkdirSync(refDir, { recursive: true })
  for (let i = 0; i < 5; i += 1) fs.writeFileSync(path.join(refDir, `图${i}.png`), PNG)
  const tool = h.ctx._registeredTools.get('mcp__qq__list_images')
  const r = await tool.execute({ where: 'refs', limit: 2 })
  assert.equal(r.items.length, 2)
  assert.equal(r.truncated, true)
  await assert.rejects(() => tool.execute({ where: 'nope' }), /where 只能是/)
  await assert.rejects(() => tool.execute({ where: 'refs', dir: '../../etc' }), /不能跳出/)
})

test('list_images：limit 恰好列完时不标 truncated', async (t) => {
  const h = await bootImagegen(t, {})
  const refDir = path.join(h.dataDir, 'qq-refs')
  fs.mkdirSync(refDir, { recursive: true })
  for (let i = 0; i < 2; i += 1) fs.writeFileSync(path.join(refDir, `恰好${i}.png`), PNG)
  const tool = h.ctx._registeredTools.get('mcp__qq__list_images')
  const r = await tool.execute({ where: 'refs', limit: 2 })
  assert.equal(r.items.length, 2)
  assert.equal(r.truncated, false)
  assert.equal(r.note, undefined)
  const all = await tool.execute({ limit: 2 })
  assert.equal(all.truncated, false, '后续范围为空不算截断')
  fs.writeFileSync(path.join(h.dataDir, 'workspace', 'extra.png'), PNG)
  assert.equal((await tool.execute({ limit: 2 })).truncated, true, '后续范围有图才算截断')
})

test('list_images：默认 all 覆盖 workbooks/workspace/uploads/avatars 里存在的目录', async (t) => {
  const h = await bootImagegen(t, {})
  fs.mkdirSync(path.join(h.dataDir, 'qq-refs'), { recursive: true })
  fs.mkdirSync(path.join(h.dataDir, 'workspace'), { recursive: true })
  fs.writeFileSync(path.join(h.dataDir, 'qq-refs', 'a.jpg'), PNG)
  fs.writeFileSync(path.join(h.dataDir, 'workspace', 'b.png'), PNG)
  const tool = h.ctx._registeredTools.get('mcp__qq__list_images')
  const r = await tool.execute({})
  const byName = Object.fromEntries(r.items.map((x) => [x.name, x.where]))
  assert.equal(byName['a.jpg'], 'refs')
  assert.equal(byName['b.png'], 'workspace')
})

test('list_images：采用实际工作区及文件插件目录，热改后不查旧目录', async (t) => {
  const h = await bootKernel({ config: { dsh: { qqWorkspacePath: 'custom-workspace' }, pluginConfig: { 'file-transfer': { uploadDir: 'custom-uploads' } } } })
  t.after(() => h.dispose())
  for (const dir of ['workspace', 'qq_uploads', 'custom-workspace', 'custom-uploads', 'next-uploads']) {
    fs.mkdirSync(path.join(h.dataDir, dir), { recursive: true })
    fs.writeFileSync(path.join(h.dataDir, dir, `${dir}.png`), PNG)
  }
  const tool = h.ctx._registeredTools.get('mcp__qq__list_images')
  const workspace = await tool.execute({ where: 'workspace' })
  assert.deepEqual(workspace.items.map((item) => item.name), ['custom-workspace.png'])
  const uploads = await tool.execute({ where: 'uploads' })
  assert.deepEqual(uploads.items.map((item) => item.name), ['custom-uploads.png'])
  h.kernel.plugins.find((entry) => entry.id === 'file-transfer').cfg.uploadDir = path.join(h.dataDir, 'next-uploads')
  const next = await tool.execute({ where: 'uploads' })
  assert.deepEqual(next.items.map((item) => item.name), ['next-uploads.png'])
})

test('imagegen 参考图：名字选错 → 报错里回图库清单（判断交给模型，不做代码匹配）', async (t) => {
  const h = await bootImagegen(t, {
    credentials: { gptImage: { baseUrl: 'https://example.invalid/v1', apiKey: 'REPLACE_ME', model: 'gpt-image-2' } },
  })
  const refDir = path.join(h.dataDir, 'qq-refs')
  fs.mkdirSync(refDir, { recursive: true })
  fs.writeFileSync(path.join(refDir, '大肥鱼_三视图.jpg'), PNG)
  const calls = installFetchMock(t, () => jsonResponse({ data: [{ b64_json: PNG_B64 }] }))
  const tool = h.ctx._registeredTools.get('mcp__qq__generate_image')
  // 只写"大肥鱼"（不带扩展名）→ 不做模糊匹配，报错并指向 list_images
  await assert.rejects(
    () => tool.execute({ prompt: '改成黑猫', image: '大肥鱼', target: `group:${GROUP_ID}` }),
    (e) => /找不到图片「大肥鱼」/.test(e.message) && /list_images/.test(e.message),
  )
  assert.equal(calls.length, 0, '选错名字时不应发请求')
  // 同一轮换成正确文件名就能过（选错不占冷却、不消耗次数）
  const ok = await tool.execute({ prompt: '改成黑猫', image: '大肥鱼_三视图.jpg', target: `group:${GROUP_ID}` })
  assert.equal(ok.ok, true)
})
