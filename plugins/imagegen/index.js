/**
 * imagegen.js — 生图 / 图生图 / 头像子插件（id: imagegen，order: 60）
 *
 * 生图协议（`credentials.gptImage.protocol`；环境变量 `QQ_IMAGEGEN_PROTOCOL` 优先）：
 *   · `openai-images`（默认）：`POST {base}/images/generations`（JSON 文生图）+
 *     `POST {base}/images/edits`（multipart 图生图；重复 `image` 字段 = 多张参考，顺序即传入顺序）。
 *     质量/尺寸字段在档位开启时随请求传递；中转站可能不支持或忽略，实际像素从结果图读取。
 *   · `openai-chat`：`POST {base}/chat/completions`（JSON，messages 里放文本 + 参考图 data URL）。
 *     兼容只提供 chat 出图能力的服务；优先使用通用 `openai-images`。
 *   同步站 / 异步任务站**自动兼容**，不用另选协议：响应里直接给图就下载；只给 `task_id` 就轮询
 *   `GET {base}/tasks/{id}`（`status=completed` 后取 `result.images[0].url`，超时沿用 `timeoutMs`）。
 *
 * 凭据纪律：**代码里不写死任何 apiKey / baseUrl** —— 实例配置 `credentials.gptImage`
 * （`bot.credentials` / `setup(bot, opts)` 的 `opts.credentials`）注入，或环境变量：
 *   QQ_IMAGEGEN_API_KEY / QQ_IMAGEGEN_BASE_URL / QQ_IMAGEGEN_MODEL。
 * 没配置时工具报"未配置生图凭据"的友好错误，不抛底层 401。
 *
 * 平台边界：生图快照写 `resolveTmpDir('imagegen')`（系统临时目录下专用子目录，Windows 可用）；
 * 参考图白名单用 `isInsidePath()`（Windows 反斜杠/大小写正确）；当前回合入站图只按精确临时文件登记例外；发送媒体用 `cqImage()`。
 *
 * 四条实测纪律（都对应踩过的坑，改代码前先读）：
 *   ① **冷却被挡 = 不生成、不排队**：冷却内再调直接返回 `{blocked:true,retryAfterMs,suggestedText}`；
 *      聊天工具由模型自己回一句，`/draw` 命令自行回一句后结束。
 *   ② **失败 = 到此为止**：工具侧**不重试、不改写提示词再调一次**；失败时本插件自己发一句
 *      `imageFail` 句池话术（零 token），外层命令不重复补话。
 *   ③ **冷却计的是触发次数（含失败）**：从触发那一刻起算，防上游抖动时反复打、反复花钱。
 *   ④ **「在画了」只在真正开始执行时发**：聊天工具和 `/draw` 都先发确认消息。
 */

import fs from 'node:fs'
import path from 'node:path'
import { detectImageMediaType, imagePixelSize, sanitizeSensitive } from '../../kernel/format.js'
import { loadSharp } from '../../platform/sharp.js'
import { DEFAULT_AVATAR_SUBDIR, isInsidePath, normForCompare, resolveTmpDir } from '../../platform/paths.js'
import { cqImage } from '../../platform/cq-file.js'

// 句池取不到时的兜底话（不带角色口吻，换人设也不会穿帮）
const FALLBACK_ACK = '在画了，稍等'
const FALLBACK_BUSY = '太频繁啦，等等再叫'
const FALLBACK_FAIL = '画失败了…等会儿再试'
const FAIL_DETAIL_LIMIT = 100

/** 错误细节只带给当前请求者；先过滤敏感字段，再按 100 个码点截断。 */
function failReplyText(line, reason, secrets = []) {
  let safe = String(reason || '').replace(/[\r\n]+/g, ' ').trim()
  safe = safe.replace(/https?:\/\/[^\s/@:]+:[^\s/@]+@/gi, 'https://[已隐去]@')
    .replace(/([?&](?:api[_-]?key|access[_-]?token|token|password|passwd|secret|authorization)=)[^&#\s]*/gi, '$1[已隐去]')
  for (const secret of secrets) {
    const value = String(secret || '')
    if (value) safe = safe.replaceAll(value, '[已隐去]')
  }
  safe = sanitizeSensitive(safe).text
  const detail = [...safe].slice(0, FAIL_DETAIL_LIMIT).join('')
  return detail ? `${line}（报错：${detail}）` : line
}

const IMG_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' }

/** 支持的生图协议（与 kernel/config-store.js 的校验口径一致） */
const PROTOCOLS = ['openai-images', 'openai-chat']

/** 生图错误统一带「当前协议」前缀：控制台/模型都能看出挂在哪条线上 */
function protocolError(protocol, message) {
  return new Error(`生图(${protocol}协议)失败：${message}`)
}

/**
 * 控制台的「额外请求字段」→ 对象。
 * 空/未填 = {}（完全不加字段，行为与旧版一致）；非法 JSON 直接报错（宁可不发，也不静默失效）。
 */
function parseExtraBody(raw) {
  const text = String(raw == null ? '' : raw).trim()
  if (!text || text === '{}') return {}
  let parsed
  try { parsed = JSON.parse(text) } catch (e) {
    throw new Error(`「额外请求字段」不是合法 JSON（${e.message}）：${text.slice(0, 120)}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('「额外请求字段」必须是 JSON 对象，例如 {"watermark": false}')
  }
  const out = {}
  for (const [k, v] of Object.entries(parsed)) {
    if (v === undefined) continue
    out[k] = v
  }
  return out
}

/** multipart 追加：对象/数组按 JSON 串，布尔用 'true'/'false'（与 OpenAI 兼容接口的习惯一致）。 */
function appendFormFields(form, extras) {
  for (const [k, v] of Object.entries(extras || {})) {
    if (v === undefined || v === null) continue
    const vals = Array.isArray(v) ? v : [v]
    for (const one of vals) {
      if (one === undefined || one === null) continue
      form.append(k, typeof one === 'object' ? JSON.stringify(one) : String(one))
    }
  }
}

let tmpSeq = 0

/** 生成快照存平台临时目录（用完由内核 best-effort 清理）；按真实文件头定扩展名 */
function saveBuf(buf, tmp) {
  const ext = IMG_EXT[detectImageMediaType(buf)] || 'png'
  const file = tmp?.file
    ? tmp.file('imagegen', `.${ext}`)
    : path.join(resolveTmpDir('imagegen'), `qq_imagegen_${Date.now()}_${++tmpSeq}.${ext}`)
  fs.writeFileSync(file, buf)
  return file
}

/** 带超时 fetch：生图/下载都是几十秒级，不限时会把整轮挂死 */
async function fetchWithTimeout(url, opts, timeoutMs, label) {
  try {
    return await fetch(url, { ...opts, signal: AbortSignal.timeout(Math.max(1000, Number(timeoutMs) || 240000)) })
  } catch (e) {
    if (e.name === 'TimeoutError' || e.name === 'AbortError') {
      throw new Error(`${label}超时 (${Math.round((Number(timeoutMs) || 240000) / 1000)}s)`)
    }
    throw e
  }
}

/** 上游失败时把可读原因挖出来（别把整页 HTML 甩给模型） */
async function throwImagegenError(res) {
  const raw = await res.text().catch(() => '')
  let emsg = ''
  try { emsg = JSON.parse(raw).error?.message || raw } catch { emsg = `HTTP ${res.status}` }
  throw new Error(String(emsg || `HTTP ${res.status}`).slice(0, 200))
}

/** 异步任务站：提交后只回 task_id，需轮询 `GET {base}/tasks/{id}` 直到出图（apib.ai 一类中转站） */
const TASK_POLL_MS = 3000
const TASK_DONE = new Set(['completed', 'succeeded', 'success', 'done', 'finished'])
const TASK_FAIL = new Set(['failed', 'error', 'cancelled', 'canceled', 'rejected', 'expired', 'timeout'])
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, Math.max(0, ms)) })

/** 任务状态 → 日志用的一行进度（带 progress 百分比时一起给） */
function taskProgress(item) {
  const status = String(item?.status || '').trim() || 'unknown'
  const n = Number(item?.progress)
  return Number.isFinite(n) ? `${status} ${Math.round(n)}%` : status
}

/** 任务响应里的图片引用：`result.images[0].url`（字符串或数组）/ `result.url` / 顶层 `url`/`b64_json` */
function extractTaskImage(item) {
  if (!item || typeof item !== 'object') return null
  const result = item.result && typeof item.result === 'object' ? item.result : item
  for (const one of Array.isArray(result.images) ? result.images : []) {
    const found = extractImageRef(one)
    if (found) return found
  }
  // 同步站的顶层直给形态：b64_json 可能是小图，不能套「≥256 字符才算 base64」的启发式
  if (typeof result.b64_json === 'string' && result.b64_json.trim()) return { kind: 'b64', data: result.b64_json }
  const direct = extractImageRef(result.url ?? result.image_url ?? null)
  if (direct) return direct
  return extractImageRef(result)
}

/**
 * 轮询异步任务直到出图（同步站根本走不到这里）。
 * 判据是**响应形态**（只有 task_id、没有图），不是配置 —— 同一协议的同步站/异步站自动兼容。
 * 总时限沿用生图超时 `timeoutMs`；超时错误带 task_id：任务通常已扣费，凭它还能去中转站后台捞图。
 * 轮询路径固定 `{base}/tasks/{id}`（apib.ai 实测）；别家路径不同时再补一条配置，不预先写。
 */
async function waitForTask({ base, apiKey, taskId, what, timeoutMs, log }) {
  const totalMs = Math.max(1000, Number(timeoutMs) || 240000)
  const url = `${base}/tasks/${encodeURIComponent(taskId)}`
  const headers = { authorization: `Bearer ${apiKey}` }
  const t0 = Date.now()
  const deadline = t0 + totalMs
  let lastStatus = 'submitted'
  for (;;) {
    const left = deadline - Date.now()
    if (left <= 0) {
      throw new Error(`${what}任务已提交但 ${Math.round(totalMs / 1000)}s 内未出图（task_id=${taskId}，最后状态 ${lastStatus}）；`
        + '上游通常已扣费，可到中转站后台按该 id 查图')
    }
    let item = {}
    try {
      const res = await fetchWithTimeout(url, { method: 'GET', headers }, Math.min(30000, Math.max(1000, left)), `${what}任务查询`)
      if (!res.ok) {
        const raw = await res.text().catch(() => '')
        throw new Error(`HTTP ${res.status}${raw ? `：${raw.slice(0, 120)}` : ''}`)
      }
      const data = await res.json()
      item = (data && Array.isArray(data.data) ? data.data[0] : data?.data) || data || {}
    } catch (e) {
      // 轮询期网络抖动不判死刑：下一轮再查（总时限兜底）；HTTP 错误直接失败，别空转到超时
      if (/^HTTP \d{3}/.test(String(e.message))) throw new Error(`${what}任务查询失败（task_id=${taskId}）：${e.message}`)
      log?.warn?.(`[生图] 任务轮询异常（task_id=${taskId}），稍后重试: ${e.message}`)
      await sleep(Math.min(TASK_POLL_MS, Math.max(0, deadline - Date.now())))
      continue
    }
    const status = String(item.status || '').trim().toLowerCase()
    lastStatus = taskProgress(item)
    if (TASK_FAIL.has(status)) {
      const reason = item.error?.message || item.error || item.message || item.fail_reason || '上游未给出原因'
      throw new Error(`${what}任务失败（task_id=${taskId}）：${String(reason).slice(0, 200)}`)
    }
    if (TASK_DONE.has(status)) {
      const found = extractTaskImage(item)
      if (!found) throw new Error(`${what}任务已完成但响应里没有图片（task_id=${taskId}）`)
      log?.info?.(`[生图] 异步任务完成 (${Date.now() - t0}ms, task_id=${taskId})`)
      return found
    }
    log?.info?.(`[生图] 异步任务轮询中 (${Math.round((Date.now() - t0) / 1000)}s, task_id=${taskId}, ${lastStatus})`)
    await sleep(Math.min(TASK_POLL_MS, Math.max(0, deadline - Date.now())))
  }
}

/**
 * 统一解析生图响应 → 本地图片路径（两条协议共用）：
 *   · 同步站：`data[0].{url|b64_json}` 直接出图，照旧下载/落盘；
 *   · 异步站：`data[0]` 只有 `status` + `task_id` → 轮询任务，完成后再取图（`result.images[0].url`）。
 */
async function imagegenResult(res, { what, timeoutMs, tmp, base, apiKey, log }) {
  if (!res.ok) await throwImagegenError(res)
  let data
  try { data = await res.json() } catch { throw new Error(`${what}响应不是 JSON（该中转站可能不支持 /images/* 出图）`) }
  const item = (Array.isArray(data?.data) ? data.data[0] : null)
  if (!item) throw new Error(`${what}响应无 data`)
  const immediate = extractTaskImage(item)
  if (immediate) return materializeImage(immediate, timeoutMs, tmp, what)
  const status = String(item.status || '').trim().toLowerCase()
  if (TASK_FAIL.has(status)) {
    throw new Error(`${what}任务失败：${String(item.error?.message || item.message || '上游未给出原因').slice(0, 200)}`)
  }
  const taskId = String(item.task_id || item.taskId || '').trim()
  if (!taskId) throw new Error(`无法取得图片内容（响应: ${JSON.stringify(item).slice(0, 200)}）`)
  log?.info?.(`[生图] ${what}走异步任务（task_id=${taskId}, ${taskProgress(item)}），轮询取图…`)
  const found = await waitForTask({ base, apiKey, taskId, what, timeoutMs, log })
  return materializeImage(found, timeoutMs, tmp, what)
}

/**
 * 从一个值里尽量宽容地挖出图片引用：data URI / markdown 图 / 裸 URL / 纯 base64。
 * 返回 `{kind:'b64', mediaType?, data}` 或 `{kind:'url', url}`；挖不到返回 null。
 */
function extractImageRef(value) {
  if (value == null) return null
  if (Array.isArray(value)) {
    // 有的中转站把地址包成数组：`url: ["https://…"]`
    for (const one of value) {
      const found = extractImageRef(one)
      if (found) return found
    }
    return null
  }
  if (typeof value === 'object') {
    // 常见形态：{ url } / { image_url: { url } } / { b64_json } / { data } / { image } / { text }
    for (const key of ['url', 'b64_json', 'data', 'image', 'image_url', 'content', 'text']) {
      if (!(key in value)) continue
      const found = extractImageRef(value[key])
      if (found) return found
    }
    return null
  }
  const text = String(value || '').trim()
  if (!text) return null
  // ① data URI（有些网关直接把图 base64 嵌进 content，甚至整条消息就是 data URI）
  const dataUri = /data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)/i.exec(text)
  if (dataUri) return { kind: 'b64', mediaType: dataUri[1].toLowerCase(), data: dataUri[2].replace(/\s+/g, '') }
  // ② markdown 图 `![alt](url)`
  const md = /!\[[^\]]*\]\(\s*([^)\s]+)\s*\)/i.exec(text)
  if (md) return extractImageRef(md[1])
  // ③ 裸 http(s) URL（chat 出图最常见的返回形态）
  const url = /https?:\/\/[^\s"'<>()]+/i.exec(text)
  if (url) return { kind: 'url', url: url[0] }
  // ④ 纯 base64 大块（没有 data URI 前缀的网关）
  if (/^[A-Za-z0-9+/=\r\n]{256,}$/.test(text)) return { kind: 'b64', data: text.replace(/\s+/g, '') }
  return null
}

/** 解析 chat/completions 响应里的图片：按宽容优先级逐个字段试 */
function extractChatImage(data) {
  if (!data || typeof data !== 'object') return null
  const choice = (Array.isArray(data.choices) ? data.choices[0] : null) || {}
  const message = choice.message && typeof choice.message === 'object' ? choice.message : {}
  // ① message.images[]（部分兼容层这么返回）
  for (const item of Array.isArray(message.images) ? message.images : []) {
    const found = extractImageRef(item)
    if (found) return found
  }
  // ② message.content：字符串（含 markdown/URL/data URI）或数组（image_url / image 项与文本片段）
  const content = message.content
  if (Array.isArray(content)) {
    for (const part of content) {
      const found = extractImageRef(part)
      if (found) return found
    }
  } else if (content != null) {
    const found = extractImageRef(content)
    if (found) return found
  }
  // ③ 有些网关直接回 data[0].{url,b64_json}（与 /images 同形）
  const fromData = extractImageRef(Array.isArray(data.data) ? data.data[0] : null)
  if (fromData) return fromData
  // ④ 兜底扫整个响应（极少见；已按上面优先级排除常见形态）
  return extractImageRef(data)
}

/** 把解析出来的图片引用落成本地快照（下载 URL / 解码 base64）；`label` 只用于报错前缀 */
async function materializeImage(found, timeoutMs, tmp, label) {
  if (found?.kind === 'b64') {
    const buf = Buffer.from(found.data, 'base64')
    if (!buf.length) throw new Error(`${label}响应里的 base64 图片为空`)
    return saveBuf(buf, tmp)
  }
  if (!found?.url) throw new Error(`${label}响应里没有可下载的图片地址`)
  const res = await fetchWithTimeout(found.url, { method: 'GET' }, timeoutMs, `${label}图片下载`)
  if (!res.ok) throw new Error(`${label}图片下载 HTTP ${res.status}`)
  const buf = Buffer.from(await res.arrayBuffer())
  const head = buf.subarray(0, 64).toString('utf8').trimStart().toLowerCase()
  if (!buf.length || head.startsWith('<')) throw new Error(`${label}下载到的内容不是图片（可能是 HTML/错误页）`)
  return saveBuf(buf, tmp)
}

/**
 * openai-chat 协议：`POST {base}/chat/completions`，参考图以 data URL 放进 user 消息。
 * 为什么需要：部分中转站只暴露 chat/completions 出图（models 里给的是 image 模型但走 chat 接口）。
 * 失败一律抛 `生图(openai-chat协议)失败：…`（调用方统一代答 + 禁止重试）。
 */
async function chatGenerate({ prompt, refs, size, extras = {}, timeoutMs, creds, tmp }) {
  const protocol = 'openai-chat'
  const base = String(creds.baseUrl || '').replace(/\/+$/, '')
  if (!base) throw new Error('未配置生图凭据：请设置环境变量 QQ_IMAGEGEN_BASE_URL / QQ_IMAGEGEN_API_KEY，或在实例配置 credentials.gptImage 里填')
  const content = [{ type: 'text', text: prompt }]
  for (const real of refs) {
    const buf = fs.readFileSync(real)
    const mediaType = detectImageMediaType(buf)
    content.push({ type: 'image_url', image_url: { url: `data:${mediaType};base64,${buf.toString('base64')}` } })
  }
  const body = { model: creds.model, stream: false, messages: [{ role: 'user', content }], ...(size ? { size } : {}), ...extras }
  const what = refs.length ? `图生图(${refs.length}张参考)` : '生图'
  let res
  try {
    res = await fetchWithTimeout(`${base}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${creds.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }, timeoutMs, `${what}(chat协议)`)
  } catch (e) {
    throw protocolError(protocol, e.message)
  }
  if (!res.ok) {
    let detail = `HTTP ${res.status}`
    try {
      const raw = await res.text()
      try { detail = JSON.parse(raw).error?.message || raw || detail } catch { detail = raw || detail }
    } catch { /* 读不到 body 就用状态码 */ }
    throw protocolError(protocol, `${what}请求失败：${String(detail).slice(0, 200)}`)
  }
  let data
  try { data = await res.json() } catch { throw protocolError(protocol, `${what}响应不是 JSON（该中转站可能不支持 chat 出图）`) }
  const found = extractChatImage(data)
  if (!found) {
    throw protocolError(protocol, `${what}响应里没找到图片（支持 content 里的 URL/markdown/data URI、message.images[]、data[0].{url,b64_json}）`)
  }
  return materializeImage(found, timeoutMs, tmp, `生图(${protocol}协议)`)
}

/** Validate image bytes without the MIME detector's non-image fallback. */
async function assertImageFile(file) {
  const buf = fs.readFileSync(file)
  const mediaType = detectImageMediaType(buf)
  const hasSignature = mediaType === 'image/png'
    ? buf.length >= 24 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    : mediaType === 'image/jpeg'
      ? buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff
      : mediaType === 'image/webp'
        ? buf.length >= 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP'
        : mediaType === 'image/gif' && buf.length >= 6 && (buf.subarray(0, 6).toString('ascii') === 'GIF87a' || buf.subarray(0, 6).toString('ascii') === 'GIF89a')
  if (!hasSignature) throw new Error(`参考图不是支持的图片文件: ${file}`)
  const sharp = loadSharp()
  if (sharp) {
    try {
      const meta = await sharp(buf, { limitInputPixels: false }).metadata()
      if (!['png', 'jpeg', 'webp', 'gif'].includes(String(meta.format || '').toLowerCase())) throw new Error('unsupported format')
    } catch {
      throw new Error(`参考图不是有效的图片文件: ${file}`)
    }
  }
}

/**
 * 参考图 / 头像白名单：只允许真实图片文件，且落在已发现的图片范围内（realpath 解析，软链穿不出去）。
 * 图生图会把文件发给第三方中转；允许角色参考图、头像、QQ 工作区、上传文件、专用 imagegen 临时目录及当前回合明确收到的图片快照。
 */
export function resolveAllowedImage(file, searchDirs, { dataDir, imagegenTmpDir, turnImagePaths = [] } = {}) {
  const raw = String(file ?? '').trim()
  const roots = [...new Set([...searchDirs, imagegenTmpDir].filter(Boolean).map((dir) => path.resolve(dir)))]
  // 仍接受相对数据目录的旧路径，但它必须落在许可的图片目录内。
  const candidates = path.isAbsolute(raw)
    ? [raw]
    : [...searchDirs, dataDir].filter(Boolean).map((dir) => path.resolve(dir, raw))
  const p = candidates.find((c) => fs.existsSync(c))
  if (!p) throw new Error(`图片文件不存在: ${raw}`)
  const real = fs.realpathSync(p)
  const isTurnImage = (Array.isArray(turnImagePaths) ? turnImagePaths : []).some((allowed) => {
    try { return normForCompare(fs.realpathSync(path.resolve(String(allowed)))) === normForCompare(real) }
    catch { return false }
  })
  if (!isTurnImage && !roots.some((root) => isInsidePath(root, real))) {
    throw new Error(`图片路径必须在白名单目录下（当前白名单：${roots.join(' / ')}）: ${file}`)
  }
  if (!fs.statSync(real).isFile()) throw new Error(`不是文件: ${file}`)
  return real
}

/** 按协议分派；未知协议给可读错误（带上当前值，便于控制台自检） */
async function gptGenerate(opts) {
  const protocol = String(opts?.creds?.protocol || 'openai-images')
  if (!PROTOCOLS.includes(protocol)) {
    throw new Error(`未知生图协议：${protocol}（可用 ${PROTOCOLS.join(' / ')}；改 credentials.gptImage.protocol 或环境变量 QQ_IMAGEGEN_PROTOCOL）`)
  }
  if (protocol === 'openai-chat') return chatGenerate(opts)
  return imagesGenerate(opts)
}

/**
 * openai-images 协议：文生图 JSON，图生图 multipart（重复 `image` 字段 = 多张参考，顺序即传入顺序）。
 * 图生图未显式指定尺寸时不传 size（沿用参考图比例）。
 */
async function imagesGenerate({ prompt, refs, size, extras = {}, timeoutMs, creds, tmp, log }) {
  const base = String(creds.baseUrl || '').replace(/\/+$/, '')
  if (!base) throw new Error('未配置生图凭据：请设置环境变量 QQ_IMAGEGEN_BASE_URL / QQ_IMAGEGEN_API_KEY，或在实例配置 credentials.gptImage 里填')
  const headers = { authorization: `Bearer ${creds.apiKey}` }
  if (!refs.length) {
    // 额外字段最后并进去：用户显式写的优先（比如关水印 {"watermark": false}）
    const body = { model: creds.model, prompt, n: 1, ...(size ? { size } : {}), ...extras }
    const res = await fetchWithTimeout(`${base}/images/generations`, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body),
    }, timeoutMs, '生图')
    return imagegenResult(res, { what: '生图', timeoutMs, tmp, base, apiKey: creds.apiKey, log })
  }
  const form = new FormData()
  form.append('model', creds.model)
  form.append('prompt', prompt)
  form.append('n', '1')
  // 仅在显式指定尺寸或 extraBody 配置时带 size；未指定时让上游沿用参考图比例。
  appendFormFields(form, extras)
  refs.forEach((real, i) => {
    const buf = fs.readFileSync(real)
    const mediaType = detectImageMediaType(buf)
    form.append('image', new Blob([buf], { type: mediaType }), `ref${i + 1}.${IMG_EXT[mediaType] || 'png'}`)
  })
  const what = refs.length > 1 ? `图生图(${refs.length}张参考)` : '图生图'
  // ⚠️ edits 只吃 multipart，不要给它加 content-type（浏览器/Node 会自己带 boundary）
  const res = await fetchWithTimeout(`${base}/images/edits`, { method: 'POST', headers, body: form }, timeoutMs, what)
  if (!res.ok) await throwImagegenError(res)
  return imagegenResult(res, { what, timeoutMs, tmp, base, apiKey: creds.apiKey, log })
}

/** 凭据解析：实例配置注入优先，其次环境变量；代码里永远没有明文 key / 默认 baseUrl */
function resolveCreds(injected) {
  const env = process.env
  const pick = (...names) => names.map((n) => env[n]).find((v) => v && String(v).trim())
  const gpt = injected?.gptImage || injected?.['gpt-image'] || injected?.gpt || {}
  return {
    // 协议：实例配置 > 环境变量 > 默认 openai-images（config-store 已做配置校验/环境变量覆盖，这里兜底）
    protocol: String(gpt.protocol || pick('QQ_IMAGEGEN_PROTOCOL') || 'openai-images').trim(),
    baseUrl: String(gpt.baseUrl || pick('QQ_IMAGEGEN_BASE_URL', 'OPENAI_BASE_URL') || ''),
    apiKey: String(gpt.apiKey || pick('QQ_IMAGEGEN_API_KEY', 'OPENAI_API_KEY') || ''),
    model: gpt.model || pick('QQ_IMAGEGEN_MODEL') || 'gpt-image-2',
  }
}

export default {
  id: 'imagegen',
  title: '生图 / 头像',
  order: 60,

  configSchema: {
    info: {
      type: 'info', group: '生图',
      text: '生图是可选能力：填好地址 / 模型 / API Key 后，模型就能在聊天里生成或修改图片。\n'
        + '· 协议怎么选：中转站兼容 /images/generations 与 /images/edits → 选「OpenAI 兼容 /images/*」（默认）；\n'
        + '  只提供 chat/completions 出图的（部分中转站）→ 选「OpenAI 兼容 chat/completions」。\n'
        + '· 同步站 / 异步任务站自动兼容，不用另选协议：提交后只回 task_id 的站会自动轮询取图。\n'
        + '· 地址填到 /v1 为止（例：https://relay.example/v1）；模型名以你的中转站为准。\n'
        + '· API Key 的优先级：环境变量 QQ_IMAGEGEN_API_KEY > 下面这个输入框。\n'
        + '· 没配置时生图工具会明确提示"未配置生图凭据"，不影响聊天；填完（离开输入框即保存）点「运维」页的「🖼 检查生图配置」验证。',
    },
    // 凭据归属「生图」页（属于 imagegen 插件）；存储路径仍是 credentials.gptImage.* → 旧配置 / 环境变量零迁移。
    protocol: {
      type: 'enum', group: '生图', label: '生图协议', default: 'openai-images',
      key: 'credentials.gptImage.protocol', configPath: ['credentials', 'gptImage', 'protocol'],
      options: [
        { value: 'openai-images', label: 'OpenAI 兼容 /images/*' },
        { value: 'openai-chat', label: 'OpenAI 兼容 chat/completions' },
      ],
      hint: '默认 openai-images；中转站只支持 chat 出图时选 openai-chat。环境变量 QQ_IMAGEGEN_PROTOCOL 优先于这里。',
    },
    baseUrl: {
      type: 'str', group: '生图', label: 'API 地址（填到 /v1）', default: '',
      key: 'credentials.gptImage.baseUrl', configPath: ['credentials', 'gptImage', 'baseUrl'],
      hint: '例：https://relay.example/v1 。环境变量 QQ_IMAGEGEN_BASE_URL 优先于这里。',
    },
    model: {
      type: 'str', group: '生图', label: '模型', default: 'gpt-image-2',
      key: 'credentials.gptImage.model', configPath: ['credentials', 'gptImage', 'model'],
      suggestions: ['gpt-image-2', 'gpt-image-1', 'dall-e-3', 'flux-1.1-pro', 'gemini-2.5-flash-image-preview'],
      hint: '模型名以你的中转站为准；环境变量 QQ_IMAGEGEN_MODEL 优先于这里。',
    },
    apiKey: {
      type: 'str', group: '生图', label: 'API Key', default: '', secret: true,
      key: 'credentials.gptImage.apiKey', configPath: ['credentials', 'gptImage', 'apiKey'],
      hint: '保存后只回显占位符；环境变量 QQ_IMAGEGEN_API_KEY 优先于这个输入框。',
    },
    enabled: { type: 'bool', default: true, group: '生图', label: '生图', hint: '开：群里叫它画图时调用生图模型出图并发出来；关：完全不出图。' },
    drawCommandEnabled: { type: 'bool', default: true, group: '生图', label: '/draw 命令', hint: '开：允许通过 /draw 直接生成或改图；关：禁用 /draw 命令，但不影响聊天中由模型调用生图工具。' },
    cooldownMs: { type: 'int', unit: '秒', scale: 1000, default: 60, group: '生图', label: '全局冷却', hint: '普通用户两次生图之间至少隔多久（所有群共用）；主人发起的生图免冷却，但仍不能同时生成多张。' },
    ackCooldownMs: { type: 'int', unit: '秒', scale: 1000, default: 30, group: '生图', label: '「在画了」冷却', hint: '普通生图工具同一会话几秒内只说一次；/draw 每次实际开始生图时都会提示。' },
    timeoutMs: { type: 'int', unit: '秒', scale: 1000, default: 240, group: '生图', label: '生图超时', hint: '单次生图最多等多久；超时就放弃并回一句失败说明。' },
    qualitySizeTiers: {
      type: 'bool', default: false, group: '生图', label: '画质档位（quality）',
      hint: '打开后工具可指定 quality（auto / low / medium / high / xhigh / max）；关闭时忽略 quality。\n'
        + '只有明确指定 size、比例或分辨率时才传 size；未指定时不传，由上游决定。文生图和图生图遵循同一规则；图生图未指定时自然沿用参考图比例。\n'
        + '2K 将 1K 宽高各翻倍；4K 按长边 3840 换算（16:9 → 3840x2160），出图更慢。尺寸参数的支持和遵循情况取决于中转站，完成后会回报图片实际像素尺寸。',
    },
    defaultQuality: {
      type: 'str', group: '生图', label: '默认画质（可手填）', default: '',
      suggestions: ['auto', 'low', 'medium', 'high', 'xhigh', 'max'],
      hint: '画质档位开启后，模型没有明确指定 quality 时使用这里的值；留空 = 不发送 quality，由上游决定。可从下拉建议选择 auto / low / medium / high / xhigh / max，也可手动填写中转站自定义值。',
    },
    extraBody: {
      type: 'text', group: '生图', label: '额外请求字段（JSON）', default: '',
      hint: '不同平台/中转站的请求字段不一样，这里可以自己补。写一个 JSON 对象，留空 = 不加任何额外字段。\n'
        + '· 文生图：并进 JSON 请求体（可覆盖 model/prompt/n/size；工具未明确尺寸时不添加 size）；\n'
        + '· 图生图：逐项追加为 multipart 字段（布尔/数字会转成字符串，数组 = 重复同名字段）；\n'
        + '· openai-chat 协议：并进 /chat/completions 的 JSON 顶层。\n'
        + '示例：关掉服务端水印（sensenova／商汤默认开）→ {"watermark": false}；\n'
        + '　　　别的平台要画质/风格 → {"quality": "hd", "style": "vivid"}。\n'
        + '注释这种写法不支持（不是合法 JSON 会直接报错、不发请求）。',
    },
    refDir: { type: 'str', default: 'qq-refs', group: '生图', label: '角色参考图目录', hint: '角色参考图放这个目录（图生图用）；留空 = <数据目录>/qq-refs。' },
    avatarDir: {
      type: 'str', default: DEFAULT_AVATAR_SUBDIR, group: '头像', label: '头像缓存目录',
      hint: '取群成员头像后的本地缓存目录（相对路径按数据目录解析；留空 = <数据目录>/qq_avatars）。缓存文件按 QQ 号命名，可随时手动删；磁盘紧张就换目录。',
    },
    avatarCacheHours: {
      type: 'int', unit: '小时', default: 24, group: '头像', label: '头像缓存时长',
      hint: '同一 QQ 的头像缓存多少小时后重新下载：调大 = 更省请求但头像更新慢；调小 = 更勤快但请求多。0 或负数按 24 处理。',
    },
  },

  setup(bot, opts = {}) {
    const cfg = bot.cfg
    const log = bot.log
    // 凭据每次调用现取：控制台「生图」页改完协议/地址/Key 后热生效，不用重启。
    // 优先级：bot.credentials（实例配置 live getter，热重载后指向新值）→ setup 第二参注入（兼容旧装配）→ 环境变量。
    const credsNow = () => resolveCreds(bot.credentials || opts.credentials || null)
    const refDirNow = () => String(cfg.refDir || '').trim() || path.join(String(bot.core?.dataDir || '.'), 'qq-refs')
    const avatarDirNow = () => String(cfg.avatarDir || '').trim() || path.join(String(bot.core?.dataDir || '.'), DEFAULT_AVATAR_SUBDIR)

    // 全局冷却：跨群 / 跨私聊 / 网页本地共用一个池子（旧 imageGenAt 的 'global' 键）
    let lastGenAt = 0
    let generating = false
    // 「在画了」按 target 冷却：同一会话 ackCooldownMs 内只应一声（旧 imageAckAt）
    const ackAt = new Map()

    // 面板单位是「秒」（如 60 / 120 / 240），若传入 <1000 则 ×1000 转为 ms；若已是 ms（≥1000）则原样用
    const toMs = (v, defMs) => {
      const n = Number(v)
      if (!Number.isFinite(n) || n <= 0) return defMs
      return n >= 1000 ? Math.round(n) : Math.round(n * 1000)
    }
    const cdMs = () => toMs(cfg.cooldownMs, 60000)
    const ackCdMs = () => toMs(cfg.ackCooldownMs, 30000)
    const timeoutMs = () => toMs(cfg.timeoutMs, 240000)
    // 额外请求字段：每次现读（控制台改完下一张就生效）；非法 JSON 由 parseExtraBody 抛清晰错误
    const extrasNow = () => parseExtraBody(cfg.extraBody)
    // 质量/尺寸档位总闸：关闭时忽略工具的 quality/size 档位参数；打开后按协议尽力发送给上游。
    // 具体中转站可能忽略/改写字段，实际尺寸始终从返回图片读取，不承诺上游严格遵循。
    const tiersOn = () => cfg.qualitySizeTiers === true
    const inCooldown = () => lastGenAt > 0 && Date.now() - lastGenAt < cdMs()

    // 句池取不到时按兜底句发 —— 不能因为句池文件坏了就沉默
    const pick = (...sections) => {
      for (const s of sections) {
        try {
          const v = bot.linesPool?.pick?.(s)
          if (v) return String(v)
        } catch { /* 句池异常不影响生图 */ }
      }
      return ''
    }

    /**
     * 发一句「在画了」（零 token、零步，免得模型为了说一声多占一步上下文）。
     * ⚠️ 只在 execute() 真调生图时调用：**不看用户文本** ——
     *    否则群里聊到「改图/生图」就被误应一声（线上事故，见文件头④）。
     */
    async function maybeAck(target, { force = false } = {}) {
      if (!/^(group|private):\d{1,12}$/.test(String(target || ''))) return
      const last = ackAt.get(target) || 0
      if (!force && Date.now() - last < ackCdMs()) return
      ackAt.set(target, Date.now())
      const line = pick('imagegenAck', 'imageAck') || FALLBACK_ACK
      try {
        await bot.deliver(target, line)
      } catch (e) {
        log.warn(`生图应答发送失败 (${target}): ${e.message}`)
      }
    }

    /**
     * 只有用户明确给出 size、比例或分辨率时才计算 size；没有明确要求就不传，交给上游默认。
     * 显式指定比例时保留精确画幅，不把 16:9、4:3、21:9 粗略压成 3:2 或 1:1。
     */
    const TIER_LONG_EDGE = { '1k': 1536, '2k': 3072, '4k': 3840 }
    const round16 = (n) => Math.max(16, Math.round(n / 16) * 16)
    /** 参考图真实比例 → 长边放到该档位，两边取 16 的倍数 */
    function sizeFromRef(buf, tier) {
      const px = imagePixelSize(buf)
      if (!px?.w || !px?.h) return null
      const scale = (TIER_LONG_EDGE[tier] || 1536) / Math.max(px.w, px.h)
      return `${round16(px.w * scale)}x${round16(px.h * scale)}`
    }
    function chooseSize(explicit, refs, resolution, aspectRatio) {
      const tier = String(resolution || '1k').trim().toLowerCase()
      if (!['1k', '2k', '4k'].includes(tier)) throw new Error('resolution 只支持 1k / 2k / 4k')
      const ratio = String(aspectRatio || '').trim().replaceAll('：', ':')
      const presets = {
        '1:1': [1024, 1024], '16:9': [1536, 864], '9:16': [864, 1536],
        '3:4': [864, 1152], '4:3': [1152, 864], '21:9': [1568, 672],
      }
      // 4K 按长边 3840 定死：不沿用 1K 翻倍（16:9 会到 6144x3456），避免出图过慢或被中转站拒。
      const presets4k = {
        '1:1': [3840, 3840], '16:9': [3840, 2160], '9:16': [2160, 3840],
        '3:4': [2880, 3840], '4:3': [3840, 2880], '21:9': [3840, 1648],
      }
      if (ratio && !presets[ratio]) throw new Error('aspect_ratio 只支持 16:9 / 9:16 / 3:4 / 4:3 / 1:1 / 21:9')
      const s = String(explicit || '').trim()
      if (s && (resolution || ratio)) throw new Error('size 与 resolution/aspect_ratio 不能同时指定')
      if (s) {
        if (!/^\d{2,4}x\d{2,4}$/.test(s)) throw new Error(`size 需形如 1024x1024，收到: "${s}"`)
        return s
      }
      if (ratio) {
        if (tier === '4k') return presets4k[ratio].join('x')
        return presets[ratio].map((n) => n * (tier === '2k' ? 2 : 1)).join('x')
      }
      if (refs.length) {
        try {
          const fromRef = sizeFromRef(fs.readFileSync(refs[0]), tier)
          if (fromRef) return fromRef
        } catch (e) {
          log.warn(`按参考图选尺寸失败(退回方图): ${e.message}`)
        }
      }
      if (tier === '4k') return '3840x3840'
      if (tier === '2k') return '2048x2048'
      return '1024x1024'
    }

    // ── 入口 ⓪：图片清单工具 list_images ────────────────────────────────────
    // 为什么不再每轮往 prompt 里塞图库清单（2026-10-26 主人要求）：
    //   `ev.hint` 会拼进**用户消息正文**，每轮都出现（库大时 300+ token），看着烦也白烧。
    //   改成按需查询：模型要画图/找图时自己调一次，平时 0 成本、0 噪音。
    const REF_EXT_RE = /\.(png|jpe?g|webp|gif)$/i
    const dataDirNow = () => String(bot.core?.dataDir || '.')
    const IMG_SCOPES = {
      refs: { label: '角色参考图', dir: () => refDirNow() },
      avatars: { label: '头像缓存', dir: () => avatarDirNow() },
      uploads: { label: 'QQ 发来的文件', dir: () => bot.shared?.uploadDir?.() || path.join(dataDirNow(), 'qq_uploads') },
      workspace: { label: 'QQ 工作区', dir: () => bot.core?.dsh?.qqWorkspacePath || path.join(dataDirNow(), 'workspace') },
    }
    const DEFAULT_SCOPES = ['refs', 'workspace', 'uploads', 'avatars']

    /** 递归列某个根下的图片（深度 ≤3，跳过隐藏目录/node_modules；最多扫 800 个文件）。 */
    const scanImages = (root, { limit, scanned = { n: 0 } }) => {
      const out = []
      const walk = (dir, depth) => {
        if (out.length >= limit || scanned.n >= 800) return
        let entries
        try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
        for (const ent of entries) {
          if (out.length >= limit || scanned.n >= 800) return
          const name = ent.name
          if (name.startsWith('.') || name === 'node_modules') continue
          const full = path.join(dir, name)
          let st
          try { st = fs.lstatSync(full) } catch { continue }
          if (st.isSymbolicLink()) continue
          if (st.isDirectory()) { if (depth < 3) walk(full, depth + 1); continue }
          if (!st.isFile() || !REF_EXT_RE.test(name)) continue
          scanned.n += 1
          out.push({ path: full, name, bytes: st.size })
        }
      }
      walk(root, 1)
      return out
    }

    /** 参考图目录里的图片名（给 generate_image 的报错文案用；只列文件名，不递归）。 */
    const refNamesNow = () => {
      try {
        return fs.readdirSync(refDirNow())
          .filter((n) => REF_EXT_RE.test(n))
          .filter((n) => { try { return fs.statSync(path.join(refDirNow(), n)).isFile() } catch { return false } })
          .sort((a, b) => a.localeCompare(b, 'zh'))
          .slice(0, 20)
      } catch { return [] }
    }

    bot.registerTool('list_images', {
      description:
        '列出本机白名单目录里的图片文件（角色参考图、QQ 工作区、QQ 发来的文件、头像缓存）。'
        + '想知道有哪些图可用、或用户提到某张图但你不知道文件名时，可以先调这个工具查；也可以直接用原生 filesystem 工具查看本机目录。'
        + '返回的 `path` 可以直接当 generate_image 的 image 参数（也支持只传文件名）。',
      parameters: {
        where: {
          type: 'string',
          description: '在哪个范围找：refs(角色参考图) / workspace(QQ 工作区) / uploads(QQ 发来的文件) / avatars(头像缓存) / all(全部，默认)',
        },
        dir: { type: 'string', description: '可选：子目录（相对所选范围，如 `stroke_anim`），留空 = 该范围根目录' },
        limit: { type: 'number', description: '最多返回几张（默认 30，最多 100）' },
      },
      execute: async (args = {}) => {
        const where = String(args.where || '').trim().toLowerCase()
        const limit = Math.max(1, Math.min(100, Math.floor(Number(args.limit) || 30)))
        const scopes = where && where !== 'all'
          ? (IMG_SCOPES[where] ? [where] : null)
          : DEFAULT_SCOPES
        if (!scopes) throw new Error(`where 只能是 ${['all', ...Object.keys(IMG_SCOPES)].join(' / ')}`)
        const roots = scopes.map((k) => {
          const base = IMG_SCOPES[k].dir()
          const sub = String(args.dir || '').trim()
          const target = sub ? path.resolve(base, sub) : path.resolve(base)
          if (!isInsidePath(path.resolve(base), fs.existsSync(target) ? (() => { try { return fs.realpathSync(target) } catch { return target } })() : target)) {
            throw new Error(`dir 不能跳出「${IMG_SCOPES[k].label}」目录: ${sub}`)
          }
          return { key: k, label: IMG_SCOPES[k].label, dir: target }
        })
        const scanned = { n: 0 }
        const items = []
        let truncated = false
        for (const r of roots) {
          const remaining = limit - items.length
          const found = scanImages(r.dir, { limit: remaining + 1, scanned })
          if (found.length > remaining) truncated = true
          for (const it of found.slice(0, remaining)) {
            let px = null
            try {
              if (it.bytes <= 8 * 1024 * 1024) {
                const buf = fs.readFileSync(it.path)
                const p = imagePixelSize(buf)
                if (p) px = `${p.w}x${p.h}`
              }
            } catch { /* 读不到就不给尺寸，不影响列清单 */ }
            items.push({ ...it, where: r.key, label: r.label, size: px })
          }
          if (truncated) break
        }
        log.info(`[图片] list_images ${where || 'all'}${args.dir ? `/${args.dir}` : ''} → ${items.length} 张${truncated ? '（已截断）' : ''}`)
        return {
          ok: true,
          count: items.length,
          truncated,
          items,
          note: truncated ? `只列了前 ${limit} 张，要更多就传更大的 limit 或指定 where/dir` : undefined,
        }
      },
    })

    const imageTool = {
      description:
        '按需生成或修改图片：不传 image = 文生图；传 image = 以参考图改图，多图按数组顺序。传 target 会将结果发到该会话。'
        + '没有明确尺寸或比例时不传 size，由上游决定；明确要求画幅、分辨率或像素尺寸时按要求传 size。手机壁纸按 9:16，桌面壁纸按 16:9。改图未指定尺寸时沿用参考图比例。'
        + '画质档位开关只控制 quality；控制台可设置默认 quality，模型明确指定时优先使用模型指定值；上游可能忽略尺寸，结果的 actualSize 是实际像素。'
        + '冷却拦截会返回 suggestedText：发送建议内容并结束本轮。工具错误若注明失败已代答，不补发、不重试。',
      parameters: {
        prompt: { type: 'string', required: true, description: '画面描述。用户已给出明确提示词时保留原文；自行拟写时忠实表达需求。' },
        image: {
          description: '图生图参考图：本地图片绝对路径，或文件名（如 `大肥鱼_三视图.jpg`）；只接受角色参考图、头像、QQ 工作区、入站文件或 imagegen 临时目录中的图片。'
            + '不知道有哪些图可用时先调 `list_images` 查；也可以直接用原生 filesystem 工具查看本机目录。'
            + '多张传字符串数组（按顺序 = 图1、图2）；不传就是文生图',
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
        },
        target: { type: 'string', description: '会话目标 group:123456 或 private:123456；传了就生成后直接发过去，不传只返回本地文件路径' },
        text: { type: 'string', description: '随图发送的一句说明文字，可选' },
        size: { type: 'string', description: '明确要求像素尺寸时传入（如 1024x1024）；不能和 resolution/aspect_ratio 同时传；未明确时不要传' },
        resolution: { type: 'string', enum: ['1k', '2k', '4k'], description: '明确要求 1K/2K/4K 时传 1k / 2k / 4k；未明确时不要传' },
        aspect_ratio: { type: 'string', enum: ['16:9', '9:16', '3:4', '4:3', '1:1', '21:9'], description: '明确指定画幅比例时传对应值；未明确时不要传' },
        quality: { type: 'string', enum: ['auto', 'low', 'medium', 'high', 'xhigh', 'max'], description: '画质档位开关开启且用户明确要求画质时传；GPT-Image-2.6 原生支持 auto / low / medium / high / xhigh / max；未指定时使用控制台默认画质或不传' },
      },

      async execute(args = {}) {
        return executeImage(args)
      },
    }

    function blockedImageResult(genTarget, { fromCommand = false, masterBypass = false } = {}) {
      if (!generating && (masterBypass || !inCooldown())) return null
      const left = Math.max(0, cdMs() - (Date.now() - lastGenAt))
      const suggestedText = pick('imagegenBusy', 'imageBusy') || FALLBACK_BUSY
      log.info(`[生图] ${generating ? '生成中' : `冷却中(还剩 ${Math.ceil(left / 1000)}s)`}: 本次不生成不入队${fromCommand ? ', 命令直接回话' : ', 交模型自己回'} (${genTarget || '无 target'})`)
      return {
        ok: true, blocked: true, replied: false, cooldownMs: cdMs(), retryAfterMs: left, suggestedText,
        note: (generating ? '上一张图仍在生成：' : `画图冷却中（还剩约 ${Math.ceil(left / 1000)} 秒）：`) + '本次**没生成、没入队**，本插件**没有**替你回话。'
          + '请**自己**用 mcp__qq__send_message 回一句（口吻参考 suggestedText，一两句、别解释机制），然后结束本轮；'
          + '**不要**再调 generate_image，也不要重试。',
      }
    }

    async function executeImage(args = {}, { fromCommand = false, masterBypass = false, commandImagePaths = [] } = {}) {
        if (!cfg.enabled) throw new Error('生图功能未启用 (imagegen.enabled=false)')
        const prompt = String(args.prompt ?? '').trim()
        if (!prompt) throw new Error('prompt 不能为空')
        const genTarget = String(args.target || '')
        const canReply = /^(group|private):\d{1,12}$/.test(genTarget)

        // image 可字符串（含逗号分隔多张）或数组；逐个过白名单（发往第三方中转，不能任意本地文件外流）
        const asRefList = (v) => {
          if (Array.isArray(v)) return v
          const raw = String(v ?? '').trim()
          if (!raw) return []
          // Windows 路径本身可能含逗号：整串能落到真实文件时按单张处理，别拆坏
          try { if (fs.existsSync(raw)) return [raw] } catch { /* ignore */ }
          return raw.split(/[\r\n,]+/)
        }
        const rawImgs = asRefList(args.image)
        const turn = fromCommand ? null : bot.currentTurn?.()
        const refDirs = DEFAULT_SCOPES.map((scope) => IMG_SCOPES[scope].dir())
        const refLib = refNamesNow()
        const refs = []
        for (const item of rawImgs.map((x) => String(x || '').trim()).filter(Boolean)) {
          try {
            const real = resolveAllowedImage(item, refDirs, {
              dataDir: dataDirNow(),
              imagegenTmpDir: bot.core?.tmp?.dir?.('imagegen'),
              turnImagePaths: fromCommand ? commandImagePaths : turn?.imagePaths,
            })
            await assertImageFile(real)
            refs.push(real)
          } catch (e) {
            // 路径不存在时把清单交回模型；内容无效时保留明确的图片错误。
            if (path.isAbsolute(item) || !/图片文件不存在/.test(String(e?.message || ''))) throw e
            const known = refLib.length ? `参考图目录里有：${refLib.join('、')}` : '参考图目录是空的'
            throw new Error(`找不到图片「${item}」（${known}）`
              + '；先调 list_images 看有哪些图，再挑文件名传给 image')
          }
        }
        // 同一张被重复列到时只上一次
        refs.splice(0, refs.length, ...new Set(refs))

        const creds = credsNow()
        if (!creds.apiKey || !creds.baseUrl) {
          throw new Error('未配置生图凭据：请设置环境变量 QQ_IMAGEGEN_BASE_URL / QQ_IMAGEGEN_API_KEY，或在实例配置 credentials.gptImage 里填')
        }
        const tiers = tiersOn()
        // 只有明确指定尺寸、比例或分辨率时才传 size；未指定时交给上游默认。
        const sizeRequested = Boolean(args.size || args.resolution || args.aspect_ratio)
        let size
        let quality
        let explicitQuality = ''
        if (sizeRequested) size = chooseSize(args.size, refs, args.resolution, args.aspect_ratio)
        if (tiers) {
          explicitQuality = String(args.quality ?? '').trim().toLowerCase()
          const configuredQuality = String(cfg.defaultQuality ?? '').trim()
          if (explicitQuality) {
            if (!['auto', 'low', 'medium', 'high', 'xhigh', 'max'].includes(explicitQuality)) throw new Error('quality 只支持 auto / low / medium / high / xhigh / max')
            quality = explicitQuality
          } else if (configuredQuality) {
            // 配置字段故意保留自由文本：不同中转站可能使用自己的质量值。
            quality = configuredQuality
          }
        }
        // 其它额外字段照旧；明确尺寸由工具计算，未明确尺寸时交给上游默认。
        const extraFields = extrasNow()
        const extras = {
          ...extraFields,
          // 显式工具参数优先；extraBody 中手写 quality 保留对控制台默认值的覆盖。
          ...(tiers && quality && (explicitQuality || !Object.prototype.hasOwnProperty.call(extraFields, 'quality')) ? { quality } : {}),
          ...(size ? { size } : {}),
        }
        // 未明确指定改图尺寸时，始终以参考图比例为准；不要让 extraBody.size 意外强制裁切。
        if (refs.length && !sizeRequested) delete extras.size

        // ① 全局冷却：被挡的**不生成、不排队、不代答**，只把「被挡 + 还剩多久 + 一句参考话」交回模型
        masterBypass = masterBypass || turn?.isMaster === true
        const blocked = blockedImageResult(genTarget, { fromCommand, masterBypass })
        if (blocked) return blocked
        // ② 冷却从**触发那一刻**起算、含失败 —— 防上游抖动时反复打、反复花钱
        lastGenAt = Date.now()
        generating = true
        try {
        if (canReply) await maybeAck(genTarget, { force: fromCommand })

        const t0 = Date.now()
        let file
        try {
          file = await gptGenerate({
            prompt, refs, size, extras, timeoutMs: timeoutMs(), creds, tmp: bot.core?.tmp, log,
          })
        } catch (e) {
          log.error(`[生图] ${refs.length ? '图生图' : '生图'}失败 (${Date.now() - t0}ms, prompt=${prompt.slice(0, 60)}): ${e.message}`)
          // ③ **失败就到此为止**：本插件自己如实说一句（零 token），错误同时保留失败细节与禁止重试提示。
          //    ⚠️ 这里**没有、也不要加**任何重试逻辑 —— 重试是模型自发行为，靠错误文案三处一起掐。
          if (canReply) {
            const failLine = pick('imagegenFail', 'imageFail') || FALLBACK_FAIL
            const userReason = /生图\([^)]*协议\)失败：/.test(String(e.message || ''))
              ? String(e.message).replace(/^生图\([^)]*协议\)失败：/, '')
              : String(e.message || '')
            await bot.deliver(genTarget, failReplyText(failLine, userReason, [creds.apiKey]))
              .catch((err) => log.warn(`生图失败应答发送失败 (${genTarget}): ${err.message}`))
            if (fromCommand) return { ok: false }
          }
          const rawReason = String(e.message || '')
          // 错误信息里带上「当前协议」（chat 协议自己已带前缀，别重复拼）
          const reason = /生图\([^)]*协议\)/.test(rawReason)
            ? rawReason.slice(0, 140)
            : `生图(${creds.protocol}协议)失败：${rawReason.slice(0, 140)}`
          const reported = new Error(`${reason}${canReply
            ? '｜本插件已尝试告知用户，本轮不要再发任何消息，也不要重试、不要改提示词再调一次'
            : '｜不要重试'}`)
          throw reported
        }

        const buf = fs.readFileSync(file)
        const px = imagePixelSize(buf)
        const out = {
          ok: true,
          file,
          bytes: buf.length,
          ms: Date.now() - t0,
          mode: refs.length ? 'edit' : 'generate',
          protocol: creds.protocol,
          ...(size ? { size } : {}),
          ...(tiers && quality ? { quality } : {}),
          refs: refs.length,
          actualSize: px ? `${px.w}x${px.h}` : null,
        }
        log.info(`[生图] (${out.protocol}) ${out.mode === 'edit' ? '图生图' : '生图'}完成 (${out.ms}ms, ${out.bytes}B, `
          + `请求尺寸=${size || '上游默认'}, 实际=${out.actualSize || '?'}${refs.length ? `, ref=${refs.join(' + ')}` : ''}, `
          + `${Object.keys(extras).length ? `额外字段=${Object.keys(extras).join(',')}, ` : ''}prompt=${prompt.slice(0, 60)}) → ${file}`)
        if (!canReply) return out

        const r = await bot.sendMedia(genTarget, cqImage(file), args.text ? String(args.text) : '')
        log.info(`[生图] 已发送 ${genTarget}`)
        return { ...out, target: genTarget, message_id: r?.messageId ?? r?.id ?? null }
        } finally {
          generating = false
        }
    }
    bot.registerTool('generate_image', imageTool)

    bot.registerCommand('draw', {
      background: true,
      permission: 'any',
      description: '直接生成图片：群聊同一条消息发送 @机器人 /draw 提示词；私聊可直接使用',
      async handler(ev) {
        if (ev.isGroup && !ev.mentionedSelf && !ev.wake) {
          ev.stopped = true
          ev.stopReason = 'imagegen:draw-requires-mention'
          return
        }
        if (!cfg.enabled) {
          ev.stopped = true
          ev.stopReason = 'imagegen:draw-disabled'
          await bot.deliver(ev.chatKey, '生图功能当前未启用')
          return
        }
        const match = String(ev.text || '').trim().match(/^\/draw(?:\s+([\s\S]*))?$/i)
        const prompt = String(match?.[1] || '').trim()
        ev.stopped = true
        ev.stopReason = 'imagegen:draw'
        if (cfg.drawCommandEnabled === false) {
          await bot.deliver(ev.chatKey, '/draw 命令当前已关闭')
          return
        }
        if (!prompt) {
          await bot.deliver(ev.chatKey, '用法：/draw 提示词')
          return
        }
        try {
          const earlyBlock = blockedImageResult(ev.chatKey, { fromCommand: true, masterBypass: ev.sender?.isMaster === true })
          if (earlyBlock) {
            await bot.deliver(ev.chatKey, earlyBlock.suggestedText)
            return
          }
          const image = await bot.prepareEventImages(ev)
          const result = await executeImage({ prompt, image, target: ev.chatKey }, {
            fromCommand: true,
            masterBypass: ev.sender?.isMaster === true,
            commandImagePaths: image,
          })
          if (result?.blocked && !result.replied) await bot.deliver(ev.chatKey, result.suggestedText || FALLBACK_BUSY)
        } catch (e) {
          // 上游生图失败已由执行器代答，这里只处理其他异常。
          await bot.deliver(ev.chatKey, failReplyText('⚠️ 生图暂时不可用', e?.message || '未知错误', [credsNow().apiKey]))
          log.warn(`/draw 失败 (${ev.chatKey}): ${e.message}`)
        }
      },
    })

    bot.registerTool('avatar', {
      description:
        '取某个群成员（或自己）的 QQ 头像：下载到本地，并把**头像图片本身一起放进工具结果**（你能直接看到，用它判断对方当前的样子）。'
        + '返回里的 path 可以直接当 generate_image 的 image 参数做图生图。'
        + 'user **优先给 QQ 号**；群会话里也可给群名片/昵称（按当前群成员表反查，昵称会变，号码更稳）。'
        + '凡是提到某人头像（长什么样、换没换、用他的头像画）就先取当次头像再看，**不要凭旧聊天印象或昵称猜**；'
        + '取不到就照实说取不到，别拿旧印象顶替。'
        + '对方说刚换了头像而你看的还是旧的，传 refresh:true 重新拉一次。',
      parameters: {
        target: { type: 'string', required: true, description: '哪个会话：group:<群号> 或 private:<QQ号>（通常填本轮会话，见开头 [QQ会话 …]）' },
        user: { type: 'string', required: true, description: '看谁：**优先 QQ 号**；群会话里也可给群名片/昵称' },
        refresh: { type: 'boolean', description: '对方刚换了头像时传 true：跳过本地缓存重新下载（默认 false，用 24 小时内缓存）' },
      },

      async execute(args = {}) {
        const target = String(args.target || '')
        const m = /^(group|private):(\d{1,12})$/.exec(target)
        if (!m) throw new Error(`target 格式错误: "${target}"，应为 group:<群号> 或 private:<QQ号>`)
        const raw = String(args.user || '').trim().replace(/^@/, '')
        if (!raw) throw new Error('user 不能为空（QQ 号，或群会话里的群名片/昵称）')

        if (typeof bot.onebot?.fetchAvatar !== 'function') throw new Error('头像服务未就绪')
        const avatar = await bot.onebot.fetchAvatar(target, raw, { fresh: args.refresh === true })
        // 内核把 imageFile 存成 DSH 附件、以 image 引用随结果返回 → 模型直接看到头像本身。
        return { ...avatar, imageFile: avatar.path }
      },
    })
  },
}
