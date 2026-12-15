/**
 * kernel/pacing.js — 回复节奏：**静默合批** + **主动接话**。
 *
 * 一块是时间维度、一块是"要不要自己开口"，都只有内核知道：
 *   · 等待槽：唤醒消息先压 `pacing.merge.waitMs`（默认 5 秒）再入站 —— 私聊合批（窗口内
 *     所有消息并入并刷新计时）、群聊排队（唤醒各自成轮，窗口内非唤醒消息并入当前轮）。
 *     非唤醒消息只并入当前打开的槽，永远不单独成轮；机器人正在回答时唤醒直接排队。
 *   · 主动接话：没人叫也偶尔接一句。一次"机会"= 最多一轮模型调用；
 *     到点后等下一条未唤醒消息，或在群冷场时发起一轮；是否回复只由模型按上下文判断。
 *
 * 纪律：
 *   · 本模块**不发消息**（出站只有 deliver，由内核那一侧负责），也不碰 prompt。
 *   · 参数全部来自实例配置的 `pacing.reply` / `pacing.merge`（控制台可改，热生效）。
 *   · 主动接话轮 `wake.kind='proactive'`，不代模型 @ 用户；模型明确指定的引用按原样发送。
 *   · **默认不启用主动接话**（配置里 `pacing.reply.enabled` 默认 false）：不启用时不装调度定时器、
 *     也不起念；只有显式开启后才 start/apply 起来。
 *
 * 频率口径（控制台/文档只认这一种，别再搞第二套算法）：
 *   群聊/私聊共用 interval 随机窗；每次安排只抽一次并持久化 nextAt。
 *   真实发送才累加未回，真人私聊/明确群唤醒重置；普通群消息不重排。
 */

const HOUR = 3600000
const clamp01 = (v) => Math.max(0, Math.min(1, Number(v) || 0))
const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d)

/** 主动接话默认参数：配置缺键时用它（与 config-store v2 的默认配置对齐，改默认值只改这里） */
export const REPLY_DEFAULTS = {
  enabled: false,            // 默认关：不装调度、不起念
  interval: { minMs: 3600000, maxMs: 14400000, unansweredMinMs: 14400000,
    unansweredMaxMs: 36000000, maxBackoffMs: 86400000 },
  silenceEnabled: true,      // 冷场找话：关 = 只在群里有新消息时才可能接话（不定时找话）
  topicWindowMs: 600000,     // 群聊进入冷场找话前需安静多久（10 分钟）
  maxChars: 140,             // 主动接话建议字数（写入提示；超长只记日志，不截断）
  groups: [],                // 允许主动接话的群号（数组或 {"群号": true} 对象都认）
  quietHours: { enabled: true, start: '23:00', end: '08:00', timeZone: 'Asia/Shanghai' },
  privateChats: [],          // 允许主动问候的 QQ 数字数组；与群共用 enabled 总闸
  continuation: {
    enabled: false,          // 总开关（默认关；跟主动接话一起受 pacing.reply.enabled 总闸管）
    delayMs: 120000,         // 同人续聊有效期（默认 2 分钟）
  },
}

/**
 * 合批默认参数（与 config-store v2 的默认配置对齐）。
 * 语义只有一条：**唤醒消息先压 `waitMs`，等待期内到达的消息并进同一轮**。
 *   · 私聊 = 合批：窗口内每条唤醒都并入并刷新计时（debounce），安静 waitMs 后一次入站；
 *   · 群聊 = 排队：唤醒消息各自独立成轮；窗口内又来唤醒 → 当前槽立即发车、新唤醒开新槽；
 *   · 非唤醒消息只并入当前槽，永远不单独成轮；机器人正在回答时唤醒直接排队（不合批）。
 */
export const MERGE_DEFAULTS = {
  enabled: true,
  waitMs: 5000,           // 唤醒后等多久再入站（等待期内的消息并进同一轮）
  loadImages: true,       // 合批后由内核统一载入全部消息的图片；关闭时仅首条
}

/** 合并文本里的发送人前缀：`[昵称(QQ:号)]`（群里分辨谁说的；私聊同格式便于模型对齐） */
function senderTag(ev) {
  const name = String(ev?.sender?.card || ev?.sender?.name || '').trim() || String(ev?.sender?.qq || '?')
  const qq = String(ev?.sender?.qq || '').trim()
  return qq ? `[${name}(QQ:${qq})]` : `[${name}]`
}

/** 被合并消息的一行正文：正文保留 `[图片]` 占位；图片描述另交内核统一载入。 */
function mergedLine(ev) {
  const text = String(ev?.text || '').trim()
  const hasImg = (Array.isArray(ev?.images) && ev.images.length > 0)
    || (Array.isArray(ev?.imageParts) && ev.imageParts.length > 0)
  if (!text && !hasImg) return ''
  const body = text || '[图片]'
  return `${senderTag(ev)}: ${body}${hasImg && text ? ' [图片]' : ''}`
}

/** Pure shared quiet-hours check. Invalid configuration falls back to safe defaults.
 * config is reply.quietHours; start=end means all day. endAt is an epoch millisecond.
 */
export function quietHoursStatus(config = {}, now = Date.now()) {
  const defaults = REPLY_DEFAULTS.quietHours
  const validTime = (value) => /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(String(value))
  const start = validTime(config?.start) ? config.start : defaults.start
  const end = validTime(config?.end) ? config.end : defaults.end
  let timeZone = config?.timeZone || defaults.timeZone
  let formatter
  const makeFormatter = (zone) => new Intl.DateTimeFormat('en-GB', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  })
  try {
    if (/^[+-]/.test(timeZone)) throw new RangeError('Expected an IANA time zone')
    formatter = makeFormatter(timeZone)
  } catch {
    timeZone = defaults.timeZone
    formatter = makeFormatter(timeZone)
  }
  const partsAt = (at) => Object.fromEntries(formatter.formatToParts(at)
    .filter((part) => part.type !== 'literal').map((part) => [part.type, Number(part.value)]))
  const ts = Number(now)
  const local = partsAt(ts)
  const minutes = local.hour * 60 + local.minute
  const toMinutes = (value) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3))
  const from = toMinutes(start)
  const until = toMinutes(end)
  const enabled = config?.enabled !== false
  const active = enabled && (from === until || (from < until
    ? minutes >= from && minutes < until : minutes >= from || minutes < until))
  let endAt = null
  if (active) {
    const nextDay = from === until || (from > until && minutes >= from)
    const localEnd = Date.UTC(local.year, local.month - 1, local.day + (nextDay ? 1 : 0),
      Math.floor(until / 60), until % 60)
    endAt = ts + (localEnd - Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, local.second))
    // Resolve the local wall-clock boundary across timezone offset/DST changes.
    for (let i = 0; i < 4; i += 1) {
      const p = partsAt(endAt)
      const delta = localEnd - Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)
      if (!delta) break
      endAt += delta
    }
    endAt = Math.floor(endAt / 1000) * 1000
  }
  return { active, enabled, start, end, timeZone, endAt }
}

/** 把实例配置的 `pacing` 段归一成"每块都齐全"的配置（数组/对象两种群号写法都认） */
function normalize(rawPacing) {
  const p = rawPacing && typeof rawPacing === 'object' ? rawPacing : {}
  const r = p.reply && typeof p.reply === 'object' ? p.reply : {}
  const groups = {}
  if (Array.isArray(r.groups)) {
    for (const g of r.groups) if (String(g || '').trim()) groups[String(g).trim()] = true
  } else if (r.groups && typeof r.groups === 'object') {
    for (const [g, on] of Object.entries(r.groups)) if (on === true) groups[String(g)] = true
  }
  const m = p.merge && typeof p.merge === 'object' ? p.merge : {}
  return {
    reply: {
      ...REPLY_DEFAULTS,
      ...Object.fromEntries(Object.entries(r).filter(([k]) => !['groups', 'weights', 'privatePolicy', 'hourlyMax', 'minGapMs', 'coldSilenceMs', 'topicMinMsgs', 'sensitivity'].includes(k))),
      continuation: { ...REPLY_DEFAULTS.continuation, ...(r.continuation && typeof r.continuation === 'object' ? r.continuation : {}) },
      groups,
      quietHours: { ...REPLY_DEFAULTS.quietHours, ...(r.quietHours && typeof r.quietHours === 'object' ? r.quietHours : {}) },
      privateChats: [...new Set((Array.isArray(r.privateChats) ? r.privateChats : [])
        .filter((id) => /^\d{1,12}$/.test(String(id)) && Number.isSafeInteger(Number(id)) && Number(id) > 0)
        .map((id) => String(Number(id))))],
      interval: (() => {
        const values = Object.fromEntries(Object.entries(REPLY_DEFAULTS.interval).map(([k, fallback]) =>
          [k, Math.max(1, num(r.interval?.[k], fallback))]))
        values.maxMs = Math.max(values.minMs, values.maxMs)
        values.unansweredMaxMs = Math.max(values.unansweredMinMs, values.unansweredMaxMs)
        return values
      })(),
    },
    merge: { ...MERGE_DEFAULTS, ...m },
  }
}

/**
 * @param {{log?: object, state: object}} deps
 *   state — ChatState（用它的 map / get()，不新开一套会话状态）
 */
export function createPacing({ log = console, state, clock = null, random = Math.random,
  timingState = null, onTimingStateChange = null, privateState = {}, onPrivateStateChange = null }) {
  // clock：自检用（可传函数/对象把"现在"钉住）；运行时一律真实时间
  const nowMs = () => {
    const v = typeof clock === 'function' ? Number(clock()) : (clock && typeof clock.now === 'function' ? Number(clock.now()) : NaN)
    return Number.isFinite(v) ? v : Date.now()
  }
  let cfg = normalize(null)
  let lastLogged = ''
  let timer = null
  let onProactiveTurn = null
  let isBusy = () => false
  const timings = new Map()
  const sentTurns = new WeakSet()
  const sentTurnIds = new Set()
  const replyTurns = new WeakSet()
  const replyTurnIds = new Set()
  const notifyTiming = onTimingStateChange || onPrivateStateChange
  let timingBatchDepth = 0
  let timingDirty = false
  const recoveryInitializedKeys = new Set()
  const recoveryCandidates = new Set()
  // Only timing metadata crosses the persistence boundary, never ChatState/text/session mappings.
  for (const [key, saved] of Object.entries(timingState || privateState || {})) {
    if (!/^(private|group):\d{1,12}$/.test(key) || !saved || typeof saved !== 'object') continue
    const timing = Object.fromEntries(['baselineAt', 'lastInboundAt', 'lastOutboundAt', 'unanswered', 'nextAt']
      .map((k) => [k, saved[k] === null && k === 'nextAt' ? null : Math.max(0, num(saved[k], 0))]))
    if (saved.recovery === true) timing.recovery = true
    timings.set(key, timing)
  }

  function timingStateSnapshot() {
    return Object.fromEntries([...timings].map(([key, timing]) => {
      const saved = Object.fromEntries(['baselineAt', 'lastInboundAt', 'lastOutboundAt', 'unanswered', 'nextAt']
        .map((field) => [field, timing[field]]))
      if (timing.recovery === true) saved.recovery = true
      return [key, saved]
    }))
  }

  function flushTimingChange() {
    if (typeof notifyTiming !== 'function') return
    try {
      Promise.resolve(notifyTiming(timingStateSnapshot()))
        .catch((e) => log.error(`[主动接话] 计时保存失败: ${e.message}`))
    } catch (e) { log.error(`[主动接话] 计时保存失败: ${e.message}`) }
  }

  function timingChanged() {
    if (timingBatchDepth) { timingDirty = true; return }
    flushTimingChange()
  }

  function batchTimingChanges(fn) {
    timingBatchDepth += 1
    try { return fn() } finally {
      timingBatchDepth -= 1
      if (!timingBatchDepth && timingDirty) {
        timingDirty = false
        flushTimingChange()
      }
    }
  }

  function timingOf(key) {
    if (!timings.has(key)) timings.set(key,
      { baselineAt: nowMs(), lastInboundAt: 0, lastOutboundAt: 0, unanswered: 0, nextAt: 0 })
    return timings.get(key)
  }

  const isPrivate = (key) => /^private:\d+$/.test(key)
  const allowedPrivateIds = () => [...cfg.reply.privateChats]
  const allowed = (key) => isPrivate(key)
    ? allowedPrivateIds().includes(key.slice(8))
    : allowedGroups().has(key.replace(/^group:/, ''))
  const busy = (key) => slots.has(key) || isBusy(key)
  const privateSilence = (key, now) => {
    const t = timingOf(key)
    const st = state.get(key)
    return Math.max(0, now - Math.max(t.baselineAt, t.lastInboundAt, t.lastOutboundAt,
      Number(st.lastInboundAt) || 0, Number(st.lastSendAt) || 0))
  }

  // ── 合批 ────────────────────────────────────────────────────
  // 等待槽：chatKey → { evs: 待入站事件, at: 开槽时刻, timer, run }
  const slots = new Map()
  // ── 主动接话 ────────────────────────────────────────────────
  const opp = new Map()      // chatKey → { dueAt }
  const fired = []           // 最近主动接话事件 [{ at, chatKey, gid, reason, sent }]

  /** 当前生效的群集合（Set<群号字符串>） */
  function allowedGroups() {
    return new Set(Object.keys(cfg.reply.groups || {}))
  }

  /** 记录一条入站（内核在最前面调；必须在管线之前） */
  function noteInbound(ev) {
    const key = String(ev?.chatKey ?? '')
    if (!key) return
    const ts = Number(ev.time) > 0 ? Number(ev.time) : nowMs()
    const st = state.get(key)
    const human = !ev.notice && !ev._scratch?.notice
      && !['proactive', 'continuation', 'welcome'].includes(ev.wake?.kind)
    if (!human) return
    st.lastInboundAt = ts
    if (allowed(key) || timings.has(key)) {
      const t = timingOf(key)
      t.lastInboundAt = Math.max(t.lastInboundAt, ts)
      if (isPrivate(key) && ev.sender?.qq) { t.unanswered = 0; t.resetAt = ts; schedule(key, ts) }
    }
  }

  /** 记录一条出站（内核的 afterSend 调） */
  function seenTurn(token, objects, ids) {
    if (!token) return false
    const object = typeof token === 'object'
    const set = object ? objects : ids
    if (set.has(token)) return true
    set.add(token)
    if (!object && ids.size > 1000) ids.delete(ids.values().next().value)
    return false
  }

  function noteOutbound(target, turnToken = null) {
    const key = String(target ?? '')
    if (!key) return
    if (!allowed(key) && !timings.has(key)) return
    const t = timingOf(key)
    t.lastOutboundAt = nowMs()
    const synthetic = ['proactive', 'continuation', 'welcome', 'command', 'system'].includes(turnToken?.wakeKind)
    if (turnToken?.wakeKind && !synthetic && !seenTurn(turnToken, replyTurns, replyTurnIds)) schedule(key, nowMs())
    else timingChanged()
  }

  /** 主动接话轮里真的发出了一条 → 记在最近事件上（控制台"最近"里显示已接） */
  function markSent(chatKey, turnToken = null) {
    const objectToken = turnToken && typeof turnToken === 'object'
    if (turnToken && (objectToken ? sentTurns.has(turnToken) : sentTurnIds.has(turnToken))) return
    const event = [...fired].reverse().find((e) => e.chatKey === chatKey)
    if (!event || event.sent || nowMs() - event.at >= 10 * 60000) return
    if (turnToken) {
      if (objectToken) sentTurns.add(turnToken)
      else {
        sentTurnIds.add(turnToken)
        if (sentTurnIds.size > 1000) sentTurnIds.delete(sentTurnIds.values().next().value)
      }
    }
    event.sent = true
    const t = timingOf(chatKey)
    if ((t.resetAt || 0) <= event.at) t.unanswered += 1
    schedule(chatKey, nowMs())
  }

  function sample(min, max) {
    return Math.round(min + (max - min) * clamp01(random()))
  }

  function randomGap(key, normal = false) {
    const interval = cfg.reply.interval
    const count = normal ? 0 : timingOf(key).unanswered
    if (!count) return sample(interval.minMs, interval.maxMs)
    const factor = 2 ** Math.min(30, count - 1)
    return sample(Math.min(interval.maxBackoffMs / 2, interval.unansweredMinMs * factor),
      Math.min(interval.maxBackoffMs, interval.unansweredMaxMs * factor))
  }

  function daytimeTarget(key, target) {
    const q = quietHoursStatus(cfg.reply.quietHours, target)
    if (!q.active) return target
    if (q.start === q.end) return null
    // Draw once after the quiet boundary. If that draw is nighttime too, project its
    // offset into the following daylight span instead of drawing forever.
    const candidate = q.endAt + randomGap(key, true)
    const next = quietHoursStatus(cfg.reply.quietHours, candidate)
    if (!next.active) return candidate
    const [sh, sm] = q.start.split(':').map(Number)
    const [eh, em] = q.end.split(':').map(Number)
    const daylightMs = ((sh * 60 + sm - eh * 60 - em + 1440) % 1440) * 60000
    return next.endAt + Math.min(daylightMs - 1, Math.max(1, (candidate - q.endAt) % daylightMs))
  }

  function setNext(key, nextAt, recovery = false) {
    const o = opp.get(key) || {}
    o.dueAt = nextAt
    opp.set(key, o)
    const timing = timingOf(key)
    timing.nextAt = nextAt
    if (recovery) {
      timing.recovery = true
      recoveryCandidates.add(key)
    } else {
      delete timing.recovery
      recoveryCandidates.delete(key)
    }
    timingChanged()
    return o
  }

  function setRecoveryNext(key, nextAt) {
    return setNext(key, nextAt, true)
  }

  function schedule(key, from = nowMs()) {
    return setNext(key, daytimeTarget(key, from + randomGap(key)))
  }

  const isQuietTime = () => quietHoursStatus(cfg.reply.quietHours, nowMs()).active

  /** Normalize a saved/nighttime target once, never redraw on every tick. */
  function deferQuietOpportunity(key, o, now) {
    const current = quietHoursStatus(cfg.reply.quietHours, now)
    if (o.dueAt !== null) {
      const target = current.active && o.dueAt <= now ? now : o.dueAt
      const nextAt = daytimeTarget(key, target)
      if (nextAt !== o.dueAt) {
        const recovery = timingOf(key).recovery === true || recoveryCandidates.has(key)
        setNext(key, nextAt, recovery)
      }
    }
    return current.active
  }

  function deferQuietOpportunities(now) {
    for (const [key, o] of opp) deferQuietOpportunity(key, o, now)
  }

  /** 某群的"下一次机会"状态（懒创建；开机后第一次随机错开，避免重启瞬间一起开口） */
  function oppOf(chatKey) {
    let o = opp.get(chatKey)
    if (!o) {
      const t = timingOf(chatKey)
      if (t.nextAt === null || t.nextAt > 0) {
        o = { dueAt: t.nextAt }
        opp.set(chatKey, o)
      } else o = schedule(chatKey)
    }
    if (timingOf(chatKey).recovery === true) recoveryCandidates.add(chatKey)
    deferQuietOpportunity(chatKey, o, nowMs())
    return o
  }

  function due(chatKey, now) {
    const { dueAt } = oppOf(chatKey)
    return dueAt !== null && now >= dueAt
  }

  /** 真正起一轮主动接话：先记账（防止模型/失败反复触发），再交给内核起回合 */
  function fire(chatKey, gid, reason, topic) {
    const o = oppOf(chatKey)
    const now = nowMs()
    if (deferQuietOpportunity(chatKey, o, now)) return
    const privateChat = isPrivate(chatKey)
    const silenceMs = privateSilence(chatKey, now)
    const unanswered = timingOf(chatKey).unanswered
    schedule(chatKey, now)
    const payload = { chatKey, groupId: privateChat ? null : gid, isGroup: !privateChat,
      userId: privateChat ? chatKey.slice(8) : null, reason, silenceMs, unanswered }
    fired.push({ at: now, ...payload, sent: false })
    while (fired.length > 30) fired.shift()
    log.info(`[主动接话] ${chatKey} 起候选（${reason === 'silence' ? '冷场找话' : '群聊新消息'}，交模型判断）`)
    if (typeof onProactiveTurn !== 'function') return
    const signal = state.get(chatKey).resetController?.signal
    Promise.resolve()
      .then(() => {
        if (signal?.aborted) return
        if (isQuietTime()) { deferQuietOpportunity(chatKey, o, nowMs()); return }
        return onProactiveTurn(payload, topic)
      })
      .catch((e) => log.error(`[主动接话] 起回合失败 ${chatKey}: ${e.stack || e.message}`))
  }

  /**
   * 一条**没唤醒机器人**的群消息进来后：共享随机机会到期时，交给模型判断是否接话。
   * 内核在管线跑完后调（有 wake 的消息不进来，避免被叫时同时主动插话）。
   */
  function consider(ev) {
    if (!proactiveEnabled()) return
    if (!ev?.isGroup || ev.wake || ev.stopped || ev.notice || ev._scratch?.notice) return
    const key = String(ev.chatKey ?? '')
    if (!key) return
    const gid = String(ev.groupId ?? key.replace(/^group:/, ''))
    if (!allowedGroups().has(gid)) return
    const now = nowMs()
    const o = oppOf(key)
    if (isQuietTime()) { deferQuietOpportunity(key, o, now); return }
    if (busy(key)) return // 包括等待合批的唤醒，不能抢
    if (contPending(key)) return // 已经有续聊排队，别抢同一时刻
    if (due(key, now)) fire(key, gid, 'topic', mergedLine(ev))
  }

  /** 关闭冷场找话后，只有群聊新消息能触发主动候选。 */
  const silenceOn = () => cfg.reply.silenceEnabled !== false

  // 连续对话由真实新消息触发，不使用评分或定时回看。
  const cont = new Map()
  const windowMs = () => num(cfg.reply.continuation.delayMs, 120000)

  function noteWake(ev) {
    const key = String(ev?.chatKey ?? '')
    if (!key || !ev?.isGroup || !proactiveEnabled() || ev.notice || ev._scratch?.notice) return
    if (!['at', 'quote', 'keyword', 'followup', 'monitor'].includes(String(ev?.wake?.kind ?? ''))) return
    const gid = String(ev.groupId ?? key.replace(/^group:/, ''))
    if (!allowedGroups().has(gid)) return
    const t = timingOf(key)
    t.unanswered = 0
    t.resetAt = nowMs()
    schedule(key)
    cont.delete(key)
    if (cfg.reply.continuation.enabled && !isQuietTime() && Number(ev.sender?.qq) > 0) {
      cont.set(key, { gid, qq: String(ev.sender.qq), trigger: ev.messageId, until: nowMs() + windowMs() })
    }
  }

  function noteReplySent(chatKey, turnCtx) {
    const c = cont.get(String(chatKey))
    if (c && c.trigger != null && c.trigger === turnCtx?.triggerMsgId && !isQuietTime()) c.until = nowMs() + windowMs()
  }

  function contPending(key) {
    const c = cont.get(key)
    return Boolean(c && nowMs() < c.until && !isQuietTime())
  }

  // 仅处理已过门禁、未被合批吸收的真实群消息。
  function takeContinuation(ev) {
    if (!ev.isGroup || ev.wake || ev.stopped || ev._scratch?.notice || ev.replyToId != null
      || ev.stopReason !== 'gate-wake:not-woken' || /@(?:\d+|全体成员|all)/.test(ev.text || '')) return false
    const key = String(ev.chatKey)
    const c = cont.get(key)
    if (!c || c.qq !== String(ev.sender?.qq) || c.trigger === ev.messageId || !contPending(key)) return false
    c.trigger = ev.messageId
    ev.wake = { kind: 'continuation', reason: 'continuation' }
    ev.stopReason = null
    ev._scratch.silentFailure = true
    log.info(`[连续对话] ${key} 同一人补充消息，交给模型判断是否接话`)
    return true
  }

  function spaceRecoveryTargets(now, dispatchedKey) {
    const pending = [...recoveryCandidates]
      .filter((key) => key !== dispatchedKey && allowed(key))
      .map((key) => ({ key, dueAt: oppOf(key).dueAt }))
      .filter((item) => Number.isFinite(item.dueAt))
      .sort((a, b) => a.dueAt - b.dueAt || a.key.localeCompare(b.key))
    let previous = now
    for (const item of pending) {
      const nextAt = Math.max(item.dueAt, previous + 60000)
      if (nextAt !== item.dueAt) setRecoveryNext(item.key, nextAt)
      previous = nextAt
    }
  }

  /** 冷场：到点了、群又安静够久 → 直接起一轮"找话"（不等消息） */
  function tickSilence(now) {
    if (!proactiveEnabled() || !onProactiveTurn) return
    if (isQuietTime()) {
      for (const gid of allowedGroups()) oppOf(`group:${gid}`)
      deferQuietOpportunities(now)
      return
    }
    const targets = [
      ...[...allowedGroups()].map((id) => [`group:${id}`, id]),
      ...allowedPrivateIds().map((id) => [`private:${id}`, id]),
    ]
    targets.sort((a, b) => {
      const ar = recoveryCandidates.has(a[0]), br = recoveryCandidates.has(b[0])
      if (ar !== br) return ar ? -1 : 1
      if (ar) return oppOf(a[0]).dueAt - oppOf(b[0]).dueAt || a[0].localeCompare(b[0])
      return 0
    })
    for (const [key, id] of targets) {
      const privateChat = isPrivate(key)
      if (!privateChat && now - Number(state.get(key).lastInboundAt || 0)
        < Math.max(60000, num(cfg.reply.topicWindowMs, 600000))) continue
      if (busy(key) || contPending(key)) continue // 等待槽/续聊均先让路
      if (!due(key, now)) continue
      const recovering = recoveryCandidates.has(key)
      if (recovering) {
        // 先把后续目标的最早时刻写入同一份状态，再消费当前机会。
        // 停机期间经过多个到期点时，也保持真实启动间隔至少一分钟。
        batchTimingChanges(() => {
          spaceRecoveryTargets(now, key)
          fire(key, id, 'silence')
        })
        continue
      }
      fire(key, id, 'silence')
    }
  }

  /** 冷场找话定时器 */
  function tick() {
    const now = nowMs()
    deferQuietOpportunities(now)
    if (silenceOn()) tickSilence(now)
  }

  /**
   * 装好回调并按需启动调度：**主动接话默认关**（`enabled:false`）时只记回调、不装定时器，
   * 免得"关着却每 30s 空跑一次"。配置热改成开启后 apply() 会重新 start。
   */
  function start(opts = {}) {
    if (typeof opts.onProactiveTurn === 'function') onProactiveTurn = opts.onProactiveTurn
    if (typeof opts.isBusy === 'function') isBusy = opts.isBusy
    if (timer) clearInterval(timer)
    timer = null
    if (!proactiveEnabled()) return null
    deferQuietOpportunities(nowMs())
    if (!silenceOn()) return null
    timer = setInterval(() => {
      try { tick() } catch (e) { log.error(`[主动接话] tick 异常: ${e.message}`) }
    }, 30000)
    timer.unref?.()
    return timer
  }

  function stop() {
    if (timer) clearInterval(timer)
    timer = null
    for (const slot of slots.values()) if (slot.timer) clearTimeout(slot.timer)
    slots.clear()
  }

  // ── 等待槽（合批/排队） ─────────────────────────────────────
  /**
   * 请求入站（唤醒消息才会进来）：
   *   · 私聊 = 合批：窗口内每条唤醒都并入并刷新计时（debounce），安静 waitMs 后一次入站；
   *   · 群聊 = 排队：唤醒消息各自独立成轮；窗口内又来唤醒 → 当前槽立即发车、新唤醒开新槽；
   *   · 机器人正在回复时：唤醒直接交给 serialize 排队（不合批、不等待）。
   * @param {object} ev 已唤醒事件（ev.wake 有值）
   * @param {(ev:object)=>Promise} run 真正执行的入口
   * @param {(events:object[], merge:Function)=>Promise} [prepare] 封批后的准备与准入
   */
  function submit(ev, run, prepare) {
    const c = cfg.merge
    const kind = ev?.wake?.kind
    // 主动接话轮与入群欢迎轮是"系统自己发起的轮"，不和群友消息合批
    if (!ev) return run(ev)
    const key = String(ev.chatKey)
    const direct = () => prepare ? prepare([ev], () => ev) : run(ev)
    if (!c.enabled || kind === 'proactive' || kind === 'welcome') {
      flush(key)
      return direct()
    }
    if (isBusy(key)) {
      // 忙时不合批（直接排队）。但已经攒着等待槽的唤醒必须**先发车**再走这条，
      // 否则后到的唤醒会插队先入站（A 等 5 秒、B 立刻跑 → 回答顺序颠倒）。
      if (slots.has(key)) flush(key)
      return direct()
    }
    let slot = slots.get(key)
    if (slot && ev.isGroup) {
      // 群聊：唤醒消息独立成轮 —— 当前槽立即发车，这条另开新槽
      flush(key)
      slot = null
    }
    if (!slot) {
      slot = { evs: [], at: nowMs(), timer: null, run }
      slots.set(key, slot)
    }
    slot.evs.push(ev)
    slot.run = run
    slot.prepare = prepare
    if (slot.timer) clearTimeout(slot.timer)
    const wait = Math.max(0, num(c.waitMs, 5000))
    if (wait <= 0) return flush(key)
    const timeout = setTimeout(() => {
      // 定时器只登记封批。已到达的同线消息先完成节奏决策，准入仍在入站队列外。
      const seal = () => { if (slots.get(key)?.timer === timeout) flush(key) }
      if (state.serializeIngress) state.serializeIngress(key, seal)
      else seal()
    }, wait)
    slot.timer = timeout
    timeout.unref?.()
    return undefined
  }

  /**
   * 非唤醒消息：只并入已经打开的等待槽（合批），**永远不单独成轮**。
   * 没有槽就返回 false（这条只留在群上文里，不排队、不成轮）。
   */
  function collect(ev) {
    if (!cfg.merge.enabled || !ev) return false
    const slot = slots.get(String(ev.chatKey))
    if (!slot) return false
    slot.evs.push(ev)
    return true
  }

  function takeSlot(key) {
    const slot = slots.get(key)
    if (!slot) return
    slots.delete(key)
    if (slot.timer) clearTimeout(slot.timer)
    return slot
  }

  /** 封批并在当前调用栈登记回合。准备完成后，merge 用源消息的最终内容拼正文和附件。 */
  function flush(chatKey) {
    const key = String(chatKey)
    const slot = takeSlot(key)
    if (!slot) return
    const evs = slot.evs
    const ids = evs.flatMap((ev) => ev.messageId == null ? [] : [String(ev.messageId)])
    for (const ev of evs) {
      ev._scratch ||= {}
      ev._scratch.mergedIds = ids
    }
    const loadImages = cfg.merge.loadImages !== false
    const merge = (events = evs) => mergeBatch(events, loadImages, slot.at)
    const onError = (e) => log.error(`[合批] 执行失败 ${key}: ${e.stack || e.message}`)
    try {
      const task = slot.prepare ? slot.prepare(evs, merge) : slot.run(merge())
      return Promise.resolve(task).catch(onError)
    } catch (e) {
      onError(e)
    }
  }

  function mergeBatch(evs, loadImages, openedAt) {
    const base = evs[0]
    base._scratch ||= {}
    if (evs.length > 1) {
      // 正文 = 唤醒消息 + 后续各条 `[昵称(QQ:号)]: 内容`（正文留图占位，附件另收）
      const lines = evs.slice(1).map(mergedLine).filter(Boolean)
      base._scratch.turnExtras = {
        ...(base._scratch.turnExtras || {}),
        interactionMessageIds: [...new Set(evs.map((e) => e.messageId).filter((id) => id != null))],
      }
      base.text = [String(base.text || '').trim(), ...lines].filter(Boolean).join('\n')
      const hints = []
      for (const e of evs) for (const h of (e.hint || [])) if (!hints.includes(h)) hints.push(h)
      base.hint = hints
      // Snapshot before changing base: never retain a reference back to the event itself.
      // Loading and final attachment-number/source hints belong to the kernel loader.
      const selected = loadImages ? evs : [base]
      const imageEvents = selected.map((e) => ({
        sender: { qq: e.sender?.qq ?? null, name: e.sender?.name || '', card: e.sender?.card || '' },
        messageId: e.messageId ?? null,
        images: (Array.isArray(e.images) ? e.images : []).map((image) => ({ ...image })),
        imageParts: [...(Array.isArray(e.imageParts) ? e.imageParts : [])],
        imagePaths: [...(Array.isArray(e.imagePaths) ? e.imagePaths : [])],
      }))
      base._scratch.mergedImageEvents = imageEvents
      base.images = imageEvents.flatMap((e) => e.images)
      const parts = []
      const paths = []
      const seenPaths = new Set()
      for (const e of imageEvents) {
        for (let i = 0; i < e.imageParts.length; i += 1) {
          const imagePath = e.imagePaths[i] || null
          if (imagePath && seenPaths.has(imagePath)) continue
          if (imagePath) seenPaths.add(imagePath)
          parts.push(e.imageParts[i])
          paths.push(imagePath)
        }
      }
      base.imageParts = parts
      base.imagePaths = paths
      const quoted = evs.map((e) => e._scratch?.quoteText).find(Boolean)
      if (quoted && !base._scratch.quoteText) base._scratch.quoteText = quoted
      // 混合成员合批不能借某一条主人的身份获得生图冷却豁免。
      base._scratch.mergedIsMaster = evs.every((e) => e.sender?.isMaster === true)
      if (base.turnCtx) base.turnCtx.isMaster = base._scratch.mergedIsMaster
      base._scratch.mergedCount = evs.length
      log.info(`[合批] ${base.chatKey} ${evs.length} 条 → 1 轮（等 ${Math.max(0, nowMs() - openedAt)}ms, ${base.isGroup ? '群聊' : '私聊'}）`)
    }
    // 合并进来的消息 id：群上文拉取要排除它们（否则同一句话出现两遍）
    base._scratch.mergedIds = evs.flatMap((ev) => ev.messageId == null ? [] : [String(ev.messageId)])
    return base
  }

  // ── 配置 / 状态 ─────────────────────────────────────────────
  function apply(pacingCfg) {
    const previous = cfg
    cfg = normalize(pacingCfg)
    const changed = lastLogged && (JSON.stringify(previous.reply.interval) !== JSON.stringify(cfg.reply.interval)
      || JSON.stringify(previous.reply.quietHours) !== JSON.stringify(cfg.reply.quietHours))
    // 群集合变了：清掉不再允许的群的调度状态（防止旧群继续按旧间隔起念）
    const allow = allowedGroups()
    for (const [key, chain] of cont) {
      if (!proactiveEnabled() || !cfg.reply.continuation.enabled || !allow.has(String(chain.gid))) cont.delete(key)
    }
    for (const key of [...opp.keys()]) {
      if (!allowed(key)) { opp.delete(key); recoveryCandidates.delete(key); recoveryInitializedKeys.delete(key) }
    }
    batchTimingChanges(() => {
      const now = nowMs()
      const targets = [...allowedGroups()].map((id) => `group:${id}`).concat(allowedPrivateIds().map((id) => `private:${id}`))
      const recover = proactiveEnabled() && silenceOn()
      if (!recover) recoveryInitializedKeys.clear()
      const overdue = []
      for (const key of targets) {
        const firstVisit = !recoveryInitializedKeys.has(key)
        if (changed) { schedule(key); recoveryInitializedKeys.add(key); continue }
        const o = oppOf(key)
        recoveryInitializedKeys.add(key)
        if (!recover || !firstVisit || recoveryCandidates.has(key) || o.dueAt == null || o.dueAt <= 0 || o.dueAt > now) continue
        // deferQuietOpportunity runs before this check, so an expired night opportunity
        // remains deferred to the next daylight period instead of joining the recovery queue.
        overdue.push({ key, dueAt: o.dueAt })
      }
      if (recover) {
        overdue.sort((a, b) => a.dueAt - b.dueAt || a.key.localeCompare(b.key))
        let previous = now
        for (const target of overdue) {
          previous += sample(60000, 120000)
          setRecoveryNext(target.key, previous)
        }
      }
      deferQuietOpportunities(now)
    })
    // 开关热更新：开了就装调度，关了就连定时器一起停（不空跑）
    const needsTimer = proactiveEnabled() && silenceOn()
    if (needsTimer && !timer && onProactiveTurn) start()
    else if (!needsTimer && timer) { clearInterval(timer); timer = null }
    const r = cfg.reply
    // 同一份配置只打一行（启动时 apply + 控制台热改可能重复触发）
    const stamp = JSON.stringify([r, cfg.merge])
    if (stamp === lastLogged) return cfg
    lastLogged = stamp
    try {
      log.info(`节奏：主动接话=${r.enabled ? '开' : '关'}`
        + `（随机${Math.round(r.interval.minMs / 60000)}–${Math.round(r.interval.maxMs / 60000)}分钟，`
        + (silenceOn() ? '到点可冷场接话' : '只在群里有新消息时接')
        + `，群${Object.keys(r.groups).join('/') || '（无）'}）`
        + ` 合批=${cfg.merge.enabled ? `开（等 ${Math.round(num(cfg.merge.waitMs, 5000) / 1000)} 秒；私聊合并/群聊唤醒独立）` : '关'}`)
    } catch { /* 日志失败不影响配置生效 */ }
    return cfg
  }

  /** 主动接话总开关（控制台/内核用；关掉 = 连"要不要插一句"的念头都不起） */
  function proactiveEnabled() {
    return cfg.reply.enabled === true
  }

  /** 允许主动接话的群号列表（给内核开机播种"最后一条消息时间"用） */
  function allowedGroupIds() {
    return [...allowedGroups()]
  }

  /** 控制台状态：本小时用了几次 / 最近几次的去向（"已接 / 没发"） */
  function stats() {
    const now = nowMs()
    const hourAgo = now - HOUR
    const groups = [...allowedGroups()].map((gid) => {
      const key = `group:${gid}`
      const list = fired.filter((e) => e.chatKey === key && e.at > hourAgo)
      const last = [...fired].reverse().find((e) => e.chatKey === key)
      const o = opp.get(key)
      return {
        groupId: gid,
        used: list.length,
        chatKey: key,
        unanswered: timingOf(key).unanswered,
        silenceMs: privateSilence(key, now),
        lastAt: last ? last.at : null,
        lastSent: last ? !!last.sent : null,
        lastReason: last ? last.reason : null,
        nextAt: o && Number.isFinite(o.dueAt) ? o.dueAt : null,
      }
    })
    return {
      ok: true,
      enabled: proactiveEnabled(),
      quietHours: quietHoursStatus(cfg.reply.quietHours, now),
      interval: { ...cfg.reply.interval },
      continuation: {
        enabled: cfg.reply.continuation.enabled === true,
        pending: [...cont.keys()].filter(contPending).length,
      },
      groups,
      privateChats: allowedPrivateIds().map((userId) => {
        const chatKey = `private:${userId}`
        const timing = timingOf(chatKey)
        const last = [...fired].reverse().find((e) => e.chatKey === chatKey)
        return {
          userId, chatKey, unanswered: timing.unanswered,
          nextAt: timing.nextAt,
          silenceMs: privateSilence(chatKey, now), lastAt: last?.at ?? null, lastSent: last ? !!last.sent : null,
          lastReason: last?.reason ?? null,
        }
      }),
      recent: fired.slice(-8).reverse().map((e) => ({
        at: e.at, chatKey: e.chatKey, isGroup: e.isGroup, userId: e.userId, groupId: e.groupId, reason: e.reason, sent: !!e.sent,
      })),
    }
  }

  return {
    apply, start, stop,
    noteInbound, noteOutbound,
    noteWake, noteReplySent, takeContinuation,
    markProactiveSent: markSent,
    submit, collect, flush,
    discard: (chatKey) => {
      const key = String(chatKey)
      takeSlot(key)
      cont.delete(key)
    },
    busy,
    consider,
    proactiveEnabled, isQuietTime, allowedGroupIds, allowedPrivateIds, timingStateSnapshot,
    privateStateSnapshot: timingStateSnapshot, stats,
    nextOpportunityAt: (chatKey) => {
      const o = opp.get(String(chatKey))
      return o && Number.isFinite(o.dueAt) ? o.dueAt : null
    },
    tickNow: tick,
    get config() { return cfg },
  }
}
