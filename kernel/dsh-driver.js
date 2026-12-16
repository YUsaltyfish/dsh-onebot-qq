/**
 * kernel/dsh-driver.js — QQ 会话驱动：「一条 QQ 线 ↔ 一条 DSH 会话」收成一套接口。
 *
 * ⚠️ **核心决策（动本文件前先读）**：只保留 **in-process**，必须走
 * `ctx.sessionController.create()` / `ctx.sessionController.prompt()`，
 * **绝对不要裸调 `agent.followup()`**（或 `agent.steer()`）。
 * 因为 sessionController.prompt 内部在 followup 之前还做了四件 QQ 线一刻都缺不得的事，裸调会全部绕过：
 *   ① 图片附件入库：把 base64 转成内容寻址的持久化附件。
 *      绕过它 = 会话历史里只有裸 base64/没有附件引用，GUI 缩略图、图片压缩、冷启动重放全拿不到图。
 *   ② 模型模态检查：当前模型 inputModalities 不含 image 时抛 MODEL_DOES_NOT_SUPPORT_IMAGES。
 *      绕过它 = 图片被塞给不支持的模型，整轮 400，用户看到"机器人哑了"。
 *   ③ 冷会话恢复 + preset 恢复：`resolveAgent()` 会 resume 冷/归档会话，并保证配置的 agentPreset
 *      仍然生效（工具面 + 压缩阈值）。绕过它 = 恢复出来的会话可能带着默认 preset，
 *      工具面和压缩配置都会和预期不一致。
 *   ④ GUI 侧栏工作区挂载：`create()` 给 workspaceId 时会 `workspace.attachSession()`。
 *      绕过它 = 在 GUI 侧栏里看不到 QQ 线的会话，排障只能翻文件。
 * 一句话：followup() 只是「往 agent 收件箱塞一条消息」这个最底层动作，它上面的准入、
 * 归属、恢复一律没有。创建/提交全部经服务层；唯一宿主例外是新建后台任务在准入前
 * 调 `agent.model.select()`：现有 selectModel 会改部署默认值，不能用于后台专用模型。
 *
 * 本文件的边界：只负责「会话生命周期 + 提交 prompt + 提问拦截 + 群上文增量注入」。
 * 出站一律走内核 deliver()，这里没有裸发；人设/标题取名/工具实现都不在这里。
 *
 * 平台边界：会话映射/标题状态的落盘走 `platform/atomic.js`（剥 BOM + 原子写），
 * 工作区路径比较走 `platform/paths.js` 的 `normForCompare()`（Windows 忽略大小写）。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

import { extractText, clipChars } from './format.js'
import { readJsonFile, writeJsonFileSync } from '../platform/atomic.js'
import { normForCompare } from '../platform/paths.js'

/** 群上文最多往回看 30 分钟 —— 更老的对话塞进 prompt 只会干扰当前话题。 */
const GROUP_CONTEXT_MAX_AGE_MS = 30 * 60 * 1000

/** 会话标题同步的节流窗口：触发点是"每条要处理的消息"，群里刷屏时不该反复查群名/改标题。 */
const TITLE_SYNC_THROTTLE_MS = 60 * 1000

/** QQ 端没有可点的选择题界面，收到提问一律用这句代答，让 agent 转成纯文本继续问。 */
const QUESTION_CUSTOM_REPLY = '请在 QQ 里直接用文字列出可选内容'

/**
 * 建一个会话驱动。
 * @param {object} opts
 * @param {object} opts.ctx            内核插件的 cordis 上下文（必需）
 * @param {object} opts.log            `{ info, warn, error, debug }`
 * @param {string} opts.sessionsFile   chatKey→sessionId 映射的落盘文件（绝对路径，由宿主按 dataDir 解析）
 * @param {string} opts.workspacePath  QQ 线会话所属工作区目录（建会话时优先挂这个工作区）
 * @param {string} [opts.workspaceId]  已注册的 QQ 工作区 id（由宿主自举后传入；传了就优先用它挂会话）
 * @param {string} opts.agentPreset    会话 preset（空 = 用 DSH 默认）
 * @param {object} opts.state          ChatState（群上文水位用）
 * @param {object} [opts.onebot]       协议端适配器（群上文用；不传则从内核服务上取）
 */
export function createDshDriver(opts) {
  const { ctx, log } = opts
  // 可热更新的运行配置（控制台改 sessionsFile / workspacePath / agentPreset 后无需重启进程）
  const settings = {
    sessionsFile: String(opts.sessionsFile || ''),
    workspacePath: String(opts.workspacePath || ''),
    workspaceId: String(opts.workspaceId || ''),
    agentPreset: String(opts.agentPreset || ''),
    chatModelSelection: opts.chatModelSelection,
  }
  let chatModelFallback = null

  function configuredChatModel() {
    const { provider = '', model = '' } = settings.chatModelSelection || {}
    return { provider: String(provider).trim(), model: String(model).trim() }
  }

  const sessions = new Map()      // chatKey -> sessionId
  const creating = new Map()      // chatKey -> Promise<sessionId>（同一条线并发时只建一个会话）
  const turnEndFns = new Map()    // sessionId -> Set<fn>
  const turnStartFns = new Map()  // sessionId -> Set<fn>
  const inputFns = new Map()      // sessionId -> Set<fn>（已写入本轮的 user/message）
  const queueDiscardFns = new Map() // sessionId -> Set<fn>（取消/编辑移除的待处理输入）
  const unsubs = []               // ctx.on(...) 的 disposer
  const isolatedTasks = new Set() // 调用结束不等于 agent 结束；超时后仍保留隔离和结束订阅
  let closed = false

  // 会话标题同步的状态（每次 sync 都读写这个小文件，不塞进会话映射里 —— 两者生命周期不同）
  let autoTitlesFile = path.join(path.dirname(settings.sessionsFile), 'session-titles.json')
  let autoTitles = loadAutoTitles()   // chatKey -> { sessionId, title }: 上次**我们**自动设的标题
  let lastTitleSyncAt = 0             // 60s 节流（触发点是每条要处理的消息）

  loadSessions()

  // ── 会话映射落盘（格式沿用旧版 sessions.json：{ chatKey: sessionId }）──
  function loadSessions() {
    try {
      const data = readJsonFile(settings.sessionsFile)
      for (const [chatKey, sessionId] of Object.entries(data || {})) {
        if (typeof sessionId === 'string') sessions.set(chatKey, sessionId)
      }
      log.info(`已加载会话映射 ${sessions.size} 条 (${settings.sessionsFile})`)
    } catch (e) {
      // 首次运行没有文件属于正常路径；真正的坏文件要留下痕迹，不然映射丢了都不知道为什么
      if (e?.code !== 'ENOENT') log.warn(`会话映射读取失败（按首次运行处理）: ${e.message}`)
    }
  }

  function saveSessions() {
    try {
      writeJsonFileSync(settings.sessionsFile, Object.fromEntries(sessions))
    } catch (e) {
      log.warn(`保存会话映射失败: ${e.message}`)
    }
  }

  /** 反向映射：防抢答网页的题（远端事件里的 agentId 就是 sessionId）。 */
  function findChatKeyBySession(sessionId) {
    for (const [chatKey, sid] of sessions) if (sid === sessionId) return chatKey
    return null
  }

  /**
   * 删掉一条线的映射（`/reset` 用），返回旧 sessionId 供调用方归档；下次消息自动建新会话。
   * 归档不在这里做：归档可能因会话正忙而失败，调用方要自己决定失败后怎么处理。
   */
  function forgetSession(chatKey) {
    creating.delete(chatKey)
    const sessionId = sessions.get(chatKey)
    if (!sessionId) return null
    sessions.delete(chatKey)
    saveSessions()
    return sessionId
  }

  // ── 本轮开始 / 结束回调 ──────────────────────────────────────
  function fireTurnEnd(sessionId, event) {
    for (const fn of turnEndFns.get(sessionId) ?? []) {
      try { fn(event) } catch (e) { log.warn(`turn/end 回调异常 (${sessionId}): ${e.message}`) }
    }
  }

  function fireTurnStart(sessionId, event) {
    for (const fn of turnStartFns.get(sessionId) ?? []) {
      try { fn(event) } catch (e) { log.warn(`turn/start 回调异常 (${sessionId}): ${e.message}`) }
    }
  }

  /**
   * 订阅某会话的「一轮开始」。返回取消函数。
   * 为什么需要它：`sessionController.prompt()` 只做**入队 admission**，模型真正开始跑
   * 是之后才发生的；start 只标记回合边界，输入归属必须等 user/message 的 source.rpcId。
   */
  function onTurnStart(sessionId, fn) {
    let set = turnStartFns.get(sessionId)
    if (!set) turnStartFns.set(sessionId, (set = new Set()))
    set.add(fn)
    return () => set.delete(fn)
  }

  /**
   * 订阅某会话的「一轮结束」。返回取消函数。
   * 只认 `turn/end`：DSH 保证每轮（含出错/被取消、以及一步都没走就结束）都留一条配平的
   * turn/end，比盯 agent/status 更准 —— status 是运行时态，冷会话恢复、排队等场景都不发。
   */
  function onTurnEnd(sessionId, fn) {
    let set = turnEndFns.get(sessionId)
    if (!set) turnEndFns.set(sessionId, (set = new Set()))
    set.add(fn)
    return () => set.delete(fn)
  }

  /** 订阅真实入轮输入 / 公开收件箱丢弃事件；不按 turn/start 猜队首。 */
  function subscribeInput(map, sessionId, fn) {
    let set = map.get(sessionId)
    if (!set) map.set(sessionId, (set = new Set()))
    set.add(fn)
    return () => set.delete(fn)
  }
  const onInput = (sessionId, fn) => subscribeInput(inputFns, sessionId, fn)
  const onQueueDiscard = (sessionId, fn) => subscribeInput(queueDiscardFns, sessionId, fn)
  function fireInput(map, sessionId, payload, label) {
    for (const fn of map.get(sessionId) ?? []) {
      try { fn(payload) } catch (e) { log.warn(`${label} 回调异常 (${sessionId}): ${e.message}`) }
    }
  }

  // ── 会话创建 ────────────────────────────────────────────────
  /**
   * 会话若被**归档**就先解档：DSH 的 archived-session 门禁在每一步前拒掉 pre-step，
   * turn 直接 `blocked` 结束（模型一步都不跑）—— QQ 线上表现为"消息收到了、机器人一声不响"。
   * 幂等（未归档时接口不写盘）；失败只记 debug、绝不挡回话。
   */
  async function ensureUnarchived(sessionId) {
    try {
      const reg = ctx.get('workspaceRegistry')
      if (reg?.archivedSessionIds?.includes(sessionId)) {
        await reg.unarchiveSession(sessionId)
        return true
      }
    } catch (e) {
      log.debug(`解除会话归档失败 (${sessionId}): ${e.message}`)
    }
  }

  /**
   * 获取（或懒创建）一条 QQ 线对应的会话。
   * nameHint 只用于日志：会话标题要用**群名 / 好友昵称**（得打协议端取），取名不归驱动层；
   * 需要改标题的调用方直接用下面的 rename()。
   */
  async function ensureSession(chatKey, nameHint = '') {
    if (closed) throw new Error('会话驱动已关闭')
    const existing = sessions.get(chatKey)
    if (existing) {
      const reopened = await ensureUnarchived(existing)
      if (sessions.get(chatKey) !== existing) {
        if (reopened) {
          try { await archive(existing) } catch (e) { log.debug(`重新归档旧会话失败 (${existing}): ${e.message}`) }
        }
        throw new Error('QQ 会话已重置')
      }
      if (closed) throw new Error('会话驱动已关闭')
      return existing
    }
    // 让重置全部也能看到尚未写入会话映射的线。
    const signal = opts.state?.get(chatKey)?.resetController?.signal
    const inflight = creating.get(chatKey)
    if (inflight) return inflight      // 同一条线两条消息同秒进来时，别建出两条会话
    const task = (async () => {
      const selection = configuredChatModel()
      let sessionId = await ipCreateSession()
      const current = () => !closed && !signal?.aborted && creating.get(chatKey) === task
      if (current() && (selection.provider || selection.model)) {
        let attempted = false
        try {
          if (!selection.provider || !selection.model) throw new Error('模型提供商与模型 ID 必须成对填写')
          await selectSessionModel(sessionId, selection, () => { attempted = true })
        } catch (error) {
          if (current()) {
            // A failed selection can have already changed the session; never prompt that session as a fallback.
            if (attempted) {
              await archive(sessionId).catch(() => {})
              if (current()) sessionId = await ipCreateSession()
            }
            if (current()) {
              chatModelFallback = { ...selection, at: Date.now() }
              log.warn(`新建 QQ 会话无法应用指定模型，沿用 DSH 默认：${error.message}`)
            }
          }
        }
      }
      if (!current()) {
        try { await archive(sessionId) } catch (e) { log.debug(`归档未提交会话失败 (${sessionId}): ${e.message}`) }
        throw new Error(closed ? '会话驱动已关闭' : 'QQ 会话已重置')
      }
      sessions.set(chatKey, sessionId)
      saveSessions()
      log.info(`为 ${chatKey} 创建 DSH 会话: ${sessionId}（${nameHint || '无名'}）preset=${settings.agentPreset || '默认'}`)
      // 新建会话后**异步**补一次标题（取群名要打协议端，别拖慢第一条消息）。
      // force 跳过节流：不然刚建的会话要等下一轮消息（最多再等 60s）才在侧栏显示成「群名 (群号)」。
      syncSessionTitles({ force: true }).catch(() => {})
      return sessionId
    })().finally(() => {
      if (creating.get(chatKey) === task) creating.delete(chatKey)
    })
    creating.set(chatKey, task)
    return task
  }

  /** 建会话：优先挂进已注册的 QQ 工作区（GUI 侧栏分组）；未注册则退回 cwd 建并留一条 warn。 */
  async function ipCreateSession() {
    const registry = ctx.get('workspaceRegistry')
    let workspaceId = String(settings.workspaceId || '')
    if (!workspaceId && settings.workspacePath) {
      const wanted = normForCompare(path.resolve(settings.workspacePath))
      // 路径比较跨平台：Windows 文件系统不区分大小写，JS 字符串区分 → 统一走 normForCompare
      const workspace = registry?.list?.().find((w) => normForCompare(path.resolve(w.path)) === wanted)
      if (workspace) workspaceId = String(workspace.id)
      else log.warn(`QQ 工作区未注册（${settings.workspacePath}）：会话将以 cwd 创建，GUI 侧栏不会分组`)
    }
    const created = await ctx.sessionController.create({
      ...(workspaceId ? { workspaceId } : { cwd: settings.workspacePath }),
      ...(settings.agentPreset ? { agentPreset: settings.agentPreset } : {}),
    })
    return created.sessionId
  }

  // ── 提交 prompt ─────────────────────────────────────────────
  /** 拼 DSH 的多模态 content：文本块在前，图片块按顺序跟。 */
  function contentOf(promptText, imageParts) {
    const content = [{ type: 'text', text: promptText }]
    for (const im of Array.isArray(imageParts) ? imageParts : []) {
      if (im?.data && im.mediaType) {
        content.push({ type: 'image', mediaType: im.mediaType, data: im.data, name: im.name || 'qq-image' })
      }
    }
    return content
  }

  /**
   * 图没到手上分两类，**绝不能混**：尺寸/限额类不是"模型不支持看图"，
   * 以前一律按后者告诉用户，机器人就会说"这个模型不吃图"—— 前提就是错的。
   * @returns {'unsupported'|'size'|''} '' = 不降级，原样抛
   */
  function classifyImageFailure(e) {
    const text = [e?.code, e?.details?.reason, e?.message].filter(Boolean).join(' ')
    if (/MODEL_DOES_NOT_SUPPORT_IMAGES|image input/i.test(text)) return 'unsupported'
    if (/exceeds the configured|too large|attachment-invalid|TOO_MANY_IMAGES|IMAGES_TOO_LARGE/i.test(text)) return 'size'
    return ''
  }

  /** 丢图降级时追加的系统提示（如实话术，不许猜图里内容）。 */
  function degradeSuffix(kind, count) {
    const why = kind === 'size'
      ? `本轮 ${count} 张图**尺寸过大被系统拒收**（不是模型不支持看图）`
      : `本会话模型不支持图片输入, ${count} 张图未能识别`
    return `\n\n[系统提示: ${why}; 请如实告诉用户这张图没到你手上、别猜内容`
      + `${kind === 'size' ? '，并请他把图截小一点或压缩后重发' : ''}]`
  }

  /** 读某个会话最后一条 assistant 消息的纯文本（后台任务取返回值用）。 */
  async function readLastAssistantText(sessionId) {
    try {
      let events
      if (typeof ctx.sessionController.events === 'function') {
        const page = await ctx.sessionController.events({ address: { kind: 'session', sessionId }, maxMessages: 20 }, new AbortController().signal)
        events = Array.isArray(page?.records) ? page.records.filter((record) => record?.type === 'event').map((record) => record.event) : []
      } else {
        // Older hosts/fixtures exposed inspect; installed DSH uses addressed events.
        const ins = await ctx.sessionController.inspect(sessionId)
        events = Array.isArray(ins?.events) ? ins.events : []
      }
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const ev = events[i]
        if (ev?.type !== 'assistant/message') continue
        // 事件形状是 { type, seq, time, data:{ message } }；兼容可能被展平的旧形状
        const content = (ev.data?.message || ev.message)?.content
        if (!Array.isArray(content)) continue
        return content
          .filter((c) => c?.type === 'text')
          .map((c) => String(c.text ?? ''))
          .join('\n')
          .trim()
      }
    } catch (e) {
      log.debug(`读取后台任务输出失败 (${sessionId}): ${e.message}`)
    }
    return ''
  }

  /**
   * 起一个**独立的一次性后台会话**执行一段提示词，返回模型最终文本，完成后归档。
   *
   * 用途：群记忆积累这类"要模型但不要 QQ 线"的任务。
   *   · 不进 sessions.json（不占用 QQ 线映射）；cwd = 数据目录，不挂 QQ 工作区；
   *   · 用当前 QQ preset（完整工具面），并且内核会在工具入口拒绝「后台任务会话」调用其它工具
   *     （`kernel.maintSessionIds`，仅放行 memory_append）—— 双保险，绝不会把积累结果发到群里；
   *   · 超时/卸载会请求取消；只有确认结束或准入失败才撤销隔离并归档。
   * @param {{name?:string, prompt:string, timeoutMs?:number, modelSelection?:{provider:string,model:string}}} opts
   * @returns {Promise<{ok:boolean, sessionId:string, text:string, reason:string}>}
   */
  async function runIsolatedTask({ name = '后台任务', prompt: taskPrompt, timeoutMs = 10 * 60000, cwd = '', modelSelection } = {}) {
    const text = String(taskPrompt ?? '').trim()
    if (!text) throw new Error('runIsolatedTask 需要 prompt')
    if (closed) throw new Error('会话驱动已关闭')
    let selection
    if (modelSelection !== undefined) {
      if (!modelSelection || typeof modelSelection.provider !== 'string' || typeof modelSelection.model !== 'string' || !modelSelection.provider.trim() || !modelSelection.model.trim()) throw new Error('后台任务 modelSelection 需要非空 provider 和 model')
      selection = { provider: modelSelection.provider.trim(), model: modelSelection.model.trim() }
    }
    if (typeof ctx.sessionController?.create !== 'function') throw new Error('sessionController 服务不可用，无法执行后台任务')
    const created = await ctx.sessionController.create({
      cwd: String(cwd || settings.workspacePath || '').trim() || undefined,
      ...(settings.agentPreset ? { agentPreset: settings.agentPreset } : {}),
    })
    const sessionId = String(created?.sessionId || '')
    if (!sessionId) throw new Error('创建后台任务会话失败（没有 sessionId）')
    if (opts.maintSessionIds?.add) opts.maintSessionIds.add(sessionId)
    let reason = ''
    let admitted = false
    let ended = false
    let stopped = null
    let cleanupPromise = null
    let resolveFinished
    // 生命周期信号只 resolve：即使准入尚未返回，也不会留下延迟未处理拒绝。
    const finished = new Promise((resolve) => { resolveFinished = resolve })
    const cleanup = () => {
      if (cleanupPromise) return cleanupPromise
      clearTimeout(timer)
      off()
      isolatedTasks.delete(task)
      try { opts.maintSessionIds?.delete?.(sessionId) } catch { /* ignore */ }
      cleanupPromise = (async () => {
        try { await archive(sessionId) } catch (e) { log.debug(`归档后台任务会话失败 (${sessionId}): ${e.message}`) }
      })()
      if (closed && !isolatedTasks.size) releaseSubscriptions()
      return cleanupPromise
    }
    const task = {
      stop(error) {
        if (stopped || ended) return
        stopped = error
        clearTimeout(timer)
        resolveFinished({ error })
        // cancel 只是请求，不是终止确认；准入还在途时，必须等其返回后再取消。
        if (admitted) void cancel(sessionId)
      },
    }
    const off = onTurnEnd(sessionId, (event) => {
      ended = true
      const endReason = event?.data?.reason ?? event?.reason ?? ''
      reason = typeof endReason === 'string' ? endReason : JSON.stringify(endReason)
      resolveFinished({})
      void cleanup()
    })
    const timer = setTimeout(() => {
      task.stop(new Error(`${name}超时（${Math.round(Number(timeoutMs) / 1000)}s）`))
    }, Math.max(30000, Number(timeoutMs) || 600000))
    timer.unref?.()
    isolatedTasks.add(task)
    if (closed) task.stop(new Error('会话驱动已关闭'))
    // close 可能发生在 create 的等待期间，此时不得再提交。
    const admission = (async () => {
      if (closed) {
        await cleanup()
        return { error: stopped }
      }
      try {
        if (selection) {
          await selectSessionModel(sessionId, selection)
          // Selection validation may await provider catalog/auth resolution. Close or
          // timeout while it was pending must never admit a default-route prompt.
          if (closed || stopped) {
            await cleanup()
            return { error: stopped || new Error('会话驱动已关闭') }
          }
        }
        await prompt(sessionId, text)
        admitted = true
        if (stopped && !ended) void cancel(sessionId)
        return null
      } catch (error) {
        await cleanup()
        return { error }
      }
    })()
    const first = await Promise.race([admission, finished])
    if (first?.error) throw first.error
    const result = first || await finished
    if (result.error) throw result.error
    await cleanup()
    const out = await readLastAssistantText(sessionId)
    return { ok: Boolean(out), sessionId, text: out, reason }
  }

  async function modelCatalog() {
    if (typeof ctx.sessionController?.modelCatalog !== 'function') throw new Error('modelCatalog 服务不可用')
    const catalog = await ctx.sessionController.modelCatalog()
    if (!Array.isArray(catalog?.groups)) throw new Error('modelCatalog 返回格式不受支持')
    return catalog
  }

  // DSH create does not accept a route; controller.selectModel also saves the global default.
  // Select only on the fresh, unprompted session. The caller decides whether to fall back.
  async function selectSessionModel(sessionId, selection, beforeSelect) {
    const { provider, model } = selection
    const catalog = await modelCatalog()
    const group = catalog?.groups?.find((entry) => entry.id === provider)
    if (!group?.models?.some((entry) => entry.id === model)) throw new Error(`后台任务专用模型不可用：${provider}/${model}`)
    const llm = ctx.get('llm')
    const agents = ctx.get('agents')
    if (typeof llm?.resolveCallConfig !== 'function' || typeof agents?.get !== 'function') throw new Error('后台任务专用模型不可用：缺少宿主 llm/agents 服务')
    await llm.resolveCallConfig(selection)
    if (closed) throw new Error('会话驱动已关闭')
    const agent = agents.get(sessionId)
    if (typeof agent?.model?.select !== 'function' || typeof agent?.model?.current !== 'function') throw new Error('后台任务专用模型不可用：缺少会话级模型选择能力')
    beforeSelect?.()
    await agent.model.select(selection)
    const actual = agent.model.current()
    if (actual?.provider !== provider || actual?.model !== model) throw new Error('后台任务专用模型选择未生效；拒绝回落默认模型')
  }

  /** 统一入口：失败先丢图重发纯文本的降级策略，底层提交走 sessionController。 */
  async function prompt(sessionId, promptText, imageParts, requestId = crypto.randomUUID(), signal = new AbortController().signal) {
    const content = contentOf(promptText, imageParts)
    try {
      await submitPrompt(sessionId, content, requestId, signal)
    } catch (e) {
      signal.throwIfAborted()
      const kind = content.length > 1 ? classifyImageFailure(e) : ''
      if (!kind) throw e
      log.warn(`${kind === 'size' ? '图片超出 DSH 限额' : '本会话模型不支持图片'}, 丢图重发纯文本 (${sessionId}): ${e.message}`)
      await submitPrompt(sessionId, [
        { type: 'text', text: promptText + degradeSuffix(kind, content.length - 1) },
      ], requestId, signal)
    }
    return true
  }

  /** 提交：唯一正确路径就是 sessionController.prompt（理由见文件头）。 */
  async function submitPrompt(sessionId, content, requestId, signal) {
    signal.throwIfAborted()
    if (closed) throw new Error('会话驱动已关闭')
    const result = await ctx.sessionController.prompt(
      { requestId, sessionId, mode: 'queue', content },
      signal,
    )
    if (result?.accepted === false) throw new Error('DSH 拒绝接收回合')
  }

  // ── 取消 / 改名 / 归档 ──────────────────────────────────────
  async function cancel(sessionId) {
    try {
      await ctx.sessionController.cancel({ sessionId })
      return true
    } catch (e) {
      log.warn(`取消会话失败: ${e.message}`)
      return false
    }
  }

  function rename(sessionId, title) {
    return ctx.sessionController.rename({ sessionId, title })
  }

  function archive(sessionId) {
    const registry = ctx.get('workspaceRegistry')
    if (!registry) throw new Error('workspaceRegistry 服务不可用，无法归档会话')
    return registry.archiveSession(sessionId)
  }

  // ── 群上文增量注入 ──────────────────────────────────────────
  /**
   * 取群聊上文（给 before-turn 拼 `ev.historyBlock`）。
   *
   * 为什么是"增量"：群上文以前每轮整份重发，副本永远留在会话历史里（100 轮 = 100 份同样的 10 条），
   * 既烧 token 又冲淡最近对话。现在以 `ChatState.lastContextId` 为水位，只给上次之后新出现的消息。
   *
   * 2026-11-04 起改为**从唤醒消息倒查**：区间 = `[水位, 唤醒消息)`，最多 `groupContextCount` 条
   * （靠近唤醒的优先）。等待槽合并进来的后随消息已经在正文里，这里按 `mergedIds` 排除 + 不越过
   * 唤醒消息，避免同一句话出现两遍。锚点找不到时用事件时间限制窗口。
   *
   * 返回 `{ block, images, cursor }`，由 QQ 内核在 DSH 接受 prompt 后提交游标。`block` 是 `\n[群聊上文]\n[昵称(QQ:号)]: 内容…`
   * （契约里 historyBlock 自带前缀，没新增就 ''）；`images` 是窗口里**真实图片**（表情包不算）
   * 的扁平列表，最多和"入站条数"同步（count 张，取最近），供内核按配置决定是否下载送模型。
   * 兼容：旧调用方用 `fetchGroupContext()` 拿字符串（= detailed 的 block）。
   *
   * @param {object} ev  BotMessageEvent（用 chatKey / groupId / messageId）
   * @param {number} count 最多给几条
   */
  async function fetchGroupContextDetailed(ev, count) {
    const empty = { block: '', images: [], cursor: null }
    const onebot = onebotOf()
    if (!ev?.groupId || !onebot || !(count > 0)) return empty
    try {
      const mergedIds = new Set((Array.isArray(ev._scratch?.mergedIds) ? ev._scratch.mergedIds : []).map(String))
      const anchorId = ev.messageId == null ? null : String(ev.messageId)
      const state = opts.state?.get(ev.chatKey)
      const lastId = state?.lastContextId
      const lastTime = state?.lastContextTime
      const lastTimeIds = new Set(state?.lastContextTimeIds)
      if (lastId != null) lastTimeIds.add(String(lastId))
      const list = await onebot.groupHistory(ev.groupId, count + mergedIds.size + 10)
      if (!Array.isArray(list) || !list.length) return empty
      const now = Date.now()
      const selfId = onebot.selfId
      return {
        ...render(mergedIds),
        // before-turn 可能排除合批源。用同一份历史和水位重算，避免重复请求 OneBot。
        forMergedIds: (ids) => render(new Set(ids.map(String))),
      }

      function render(mergedIds) {
        const indexOf = (id) => id == null ? -1 : list.findIndex((m) => String(m.message_id) === String(id))
        const previous = indexOf(lastId)
        const anchor = indexOf(anchorId)
        const messageTime = (m) => Number(m.time) * 1000 || null
        // 找不到锚点时，以事件时间限制窗口，避免取入明显在唤醒之后的消息。
        const future = anchor < 0 && anchorId != null && ev.time > 0
          ? list.findIndex((m) => messageTime(m) > ev.time) : -1
        const end = anchor >= 0 ? anchor : future >= 0 ? future : list.length
        const afterCursor = (m) => {
          if (previous >= 0 || lastTime == null) return true
          const time = messageTime(m)
          // 协议端时间精度为秒。游标不在窗口时，同秒只排除已见的消息。
          return time > lastTime || (time === lastTime && !lastTimeIds.has(String(m.message_id)))
        }
        // entries 与最终注入的行一一对应：行、图片、发送者一起带着，避免"行截断了图还留着"。
        const entries = []
        for (const m of list.slice(previous + 1, end)) {
          if (!afterCursor(m)) continue
          const mid = String(m.message_id)
          if (mergedIds.has(mid)) continue                                  // 已并进正文
          if (now - Number(m.time) * 1000 > GROUP_CONTEXT_MAX_AGE_MS) continue
          const who = m.sender?.card || m.sender?.nickname || String(m.sender?.user_id ?? '')
          const uid = m.sender?.user_id ?? ''
          // 行格式与"当前消息"的前缀统一成 `[昵称(QQ:号)]: 内容`：不带号时同名/近名的人会串。
          // extractText 吃三种入参（段数组 / CQ 串 / 带 message 的对象）—— 历史条目两种形态都有。
          const raw = m.message ?? m.raw_message
          const parsed = extractText(raw, selfId)
          const txt = clipChars(parsed.text, 120).trim()
          if (!txt) continue
          entries.push({
            line: `[${who}(QQ:${uid})]: ${txt}`,
            // 只要真实图片；表情包（[表情]）不送视觉，避免为表情水群烧 token。
            images: (Array.isArray(parsed.images) ? parsed.images : []).filter((im) => !im.isSticker),
            sender: { qq: Number(uid) || null, name: String(who || ''), card: m.sender?.card ?? null },
            messageId: m.message_id ?? null,
          })
        }
        // 历史按协议返回的位置前进。消息 ID 只用于匹配，不能拿来比较先后。
        let seen = anchor >= 0 ? anchor : end - 1
        for (let i = list.length - 1; i > seen; i -= 1) {
          if (mergedIds.has(String(list[i].message_id))) { seen = i; break }
        }
        const lastSeen = list[seen]
        let cursor = null
        if (seen > previous && lastSeen?.message_id != null && afterCursor(lastSeen)) {
          const time = messageTime(lastSeen)
          const timeIds = time === lastTime ? new Set(lastTimeIds) : new Set()
          for (const m of list.slice(0, seen + 1)) {
            if (m.message_id != null && messageTime(m) === time) timeIds.add(String(m.message_id))
          }
          cursor = { id: String(lastSeen.message_id), time, timeIds: [...timeIds] }
        }
        const win = entries.slice(-count)
        // 图片与"入站条数"同步：最近 count 张（一张消息带多图时也受同一上限约束）。
        const images = win
          .flatMap((entry) => entry.images.map((im) => ({ ...im, sender: entry.sender, messageId: entry.messageId })))
          .slice(-count)
        return {
          block: win.length ? `\n[群聊上文]\n${win.map((entry) => entry.line).join('\n')}` : '',
          images, cursor,
        }
      }
    } catch (e) {
      log.debug(`取群聊上文失败 (${ev.groupId}): ${e.message}`)
      return empty
    }
  }

  /** 兼容旧调用方：只要文本块（不要图片时用这个）。 */
  async function fetchGroupContext(ev, count) {
    return (await fetchGroupContextDetailed(ev, count)).block
  }

  // ── 健康探针 / 会话标题同步 ──────────────────────────────────
  /**
   * 协议端适配器：opts.onebot 留给显式注入（宿主装配时已经建好）；否则**运行期**从内核服务上取
   * （由 index.js 在装配时交给内核；这里只做兼容读取，不依赖 ctx 私有属性）。
   */
  function onebotOf() {
    const fromService = typeof ctx?.get === 'function' ? ctx.get('qqBot')?.kernel?.onebot : null
    return opts.onebot ?? fromService ?? ctx?.qqBotKernel?.onebot
  }

  /** `/status` 与控制台直接读这个；in-process 恒 linked。 */
  function health() {
    return {
      linked: true,
      mode: 'in-process',
      // 两条都报映射条数：in-process 没有"逻辑流"概念，用会话数代替旧 /health 的 follows 语义
      follows: sessions.size,
      sessions: sessions.size,
    }
  }

  function loadAutoTitles() {
    try {
      const v = readJsonFile(autoTitlesFile)
      return v && typeof v === 'object' ? v : {}
    } catch {
      return {} // 首次运行
    }
  }

  function saveAutoTitles() {
    try {
      writeJsonFileSync(autoTitlesFile, autoTitles)
    } catch (e) {
      log.warn(`保存会话标题状态失败: ${e.message}`)
    }
  }

  /** wsApi 返回 OneBot 帧 `{data:[...]}`；适配器封装成方法时可能直接返回数组 —— 两种都吃。 */
  function asList(res) {
    return Array.isArray(res) ? res : (Array.isArray(res?.data) ? res.data : [])
  }

  /**
   * 取一份"号码→名字"全量名单（群列表 / 好友列表一次就是全量，别为每条线各打一次协议端）。
   * 优先用适配器封装的方法（groupList/friendList），没有就直走 OneBot 接口。
   */
  async function loadNames(onebot, method, action, pickId, pickName) {
    const map = new Map()
    try {
      const res = typeof onebot[method] === 'function'
        ? await onebot[method]()
        : await onebot.wsApi(action, {})
      for (const item of asList(res)) {
        const id = String(pickId(item) ?? '')
        const name = String(pickName(item) || '').trim()
        if (id && name) map.set(id, name)
      }
    } catch (e) {
      log.debug(`取名单失败 (${action}): ${e.message}`)   // 名单只是锦上添花，失败就当没有
    }
    return map
  }

  /** 当前各会话的标题（判断"是不是被手动改过"用）；取不到返回 null = 本次不判手动改名。 */
  async function currentTitles() {
    try {
      const items = (await ctx.sessionController.list({}, new AbortController().signal))?.items
      return new Map((items || []).map((it) => [it.sessionId, it?.projections?.values?.title || '']))
    } catch (e) {
      log.debug(`取会话标题失败（本次不判手动改名）: ${e.message}`)
      return null
    }
  }

  /**
   * 把每条 QQ 线的 DSH 会话标题同步成「群名 (群号)」/「昵称 (QQ)」。
   *
   * 为什么是这个顺序：
   *  · 先算所有线的目标名字 → 跟上次记录比对，**没变化直接返回**（连 DSH 都不查，60s 内更是一步不走）；
   *  · 真变了才查一次当前标题：当前标题不是我们上次设的 → **手动改过，不覆盖**，只更新记录。
   * 查不到群名/昵称的线跳过（宁可保持原样，也别拿 sessionId 当标题）。
   * @param {{force?: boolean}} [o] force = 跳过节流（新建会话后立刻把标题补上）
   * @returns {Promise<{renamed:number, skipped:number, checked?:number, throttled?:boolean}>}
   */
  async function syncSessionTitles(o = {}) {
    const onebot = onebotOf()
    if (!onebot || !sessions.size) return { renamed: 0, skipped: 0 }
    const now = Date.now()
    if (!o.force && now - lastTitleSyncAt < TITLE_SYNC_THROTTLE_MS) return { renamed: 0, skipped: 0, throttled: true }
    lastTitleSyncAt = now

    const wanted = new Map()
    let groups = null
    let friends = null
    for (const chatKey of sessions.keys()) {
      let title = ''
      if (chatKey.startsWith('group:')) {
        const gid = chatKey.slice(6)
        groups ??= await loadNames(onebot, 'groupList', 'get_group_list', (g) => g?.group_id ?? g?.id, (g) => g?.group_name ?? g?.name)
        const name = groups.get(gid)
        if (name) title = `${name} (${gid})`
      } else if (chatKey.startsWith('private:')) {
        const qq = chatKey.slice(8)
        friends ??= await loadNames(onebot, 'friendList', 'get_friend_list', (f) => f?.user_id ?? f?.qq, (f) => f?.remark || f?.nickname || f?.name)
        const name = friends.get(qq)
        if (name) title = `${name} (${qq})`
      }
      if (title) wanted.set(chatKey, title)
    }

    const changed = [...wanted].filter(([chatKey, title]) => {
      const prev = autoTitles[chatKey]
      return !prev || prev.sessionId !== sessions.get(chatKey) || prev.title !== title
    })
    if (!changed.length) return { renamed: 0, skipped: 0, checked: wanted.size }

    const titles = await currentTitles()
    let renamed = 0
    let skipped = 0
    for (const [chatKey, title] of changed) {
      const sessionId = sessions.get(chatKey)
      if (!sessionId) continue
      const current = titles?.get(sessionId) ?? ''
      const prev = autoTitles[chatKey]
      if (prev?.sessionId === sessionId && prev?.manual) {
        skipped += 1
        continue
      }
      if (current === title) { autoTitles[chatKey] = { sessionId, title }; continue }   // 已经是想要的名字
      if (current && prev?.sessionId === sessionId && current !== prev.title) {
        log.debug(`会话标题被手动改过，不自动覆盖 (${chatKey}): 「${current}」`)
        autoTitles[chatKey] = { sessionId, title: current, manual: true }
        skipped += 1
        continue
      }
      try {
        await rename(sessionId, title)
        log.info(`会话标题自动更新: ${chatKey}「${current || '—'}」→「${title}」`)
        autoTitles[chatKey] = { sessionId, title }
        renamed += 1
      } catch (e) {
        log.warn(`会话标题更新失败 (${chatKey}): ${e.message}`)   // 单条失败不中断其余线
      }
    }
    saveAutoTitles()
    return { renamed, skipped, checked: wanted.size }
  }

  // ── 事件订阅：turn/start + turn/end + 提问拦截 ─────────────────
  unsubs.push(ctx.on('session/event', (session, event) => {
    const type = event?.type
    if (type === 'turn/start' && turnStartFns.has(session.id)) fireTurnStart(session.id, event)
    else if (type === 'turn/end' && turnEndFns.has(session.id)) fireTurnEnd(session.id, event)
    else if (type === 'user/message') fireInput(inputFns, session.id, event, 'user/message')
  }))
  // 官方公开事件带被移除的完整 UserMessage；claim 不发 discarded。
  // global 必须开启：这些通知从 agent scope 发出，不属于插件自身 scope。
  unsubs.push(ctx.on('agent/inbox/discarded', ({ agent, message }) => {
    const sessionId = agent?.session?.id ?? agent?.id
    if (sessionId) fireInput(queueDiscardFns, sessionId, message, 'inbox/discarded')
  }, { global: true }))
  // QQ 端没有可点的卡片：选择题会让会话挂起等一个永远不会来的点击，表现就是"卡死"。
  // 只拦 `agent.id` 属于 QQ 会话的请求，其他（网页 / 工作线）必须 return next() ——
  // 否则就是抢答网页的题（agentId 就是 sessionId）。
  unsubs.push(ctx.on('user-questions/request', async (req, next) => {
    const sessionId = req?.agent?.id
    if (!sessionId || !findChatKeyBySession(sessionId)) return next()
    log.info(`QQ 会话收到提问，改为文字作答 (${sessionId})`)
    // selected 必须给空数组：dsh-tool-ask-user 的 answerResult 会 `[...answer.selected]`，
    // 缺这个字段直接 TypeError（不是多此一举）。
    return {
      answers: (req.questions ?? []).map((q) => ({
        id: q.id,
        selected: [],
        custom: QUESTION_CUSTOM_REPLY,
      })),
    }
  }))

  // ── 运行配置热更新（控制台改 dsh 段后调用）────────────────────
  /**
   * 更新会话驱动的运行配置：
   *  · sessionsFile 变了 → 重算标题文件路径并重载映射（旧映射不丢：换文件后以新文件为准）；
   *  · workspacePath / agentPreset 对**后续新建会话**生效（已建会话保持原绑定）。
   * @returns {Promise<{sessionsReloaded:boolean}>}
   */
  async function applyConfig({ sessionsFile, workspacePath, workspaceId, agentPreset, chatModelSelection } = {}) {
    let sessionsReloaded = false
    if (typeof sessionsFile === 'string' && sessionsFile.trim() && sessionsFile !== settings.sessionsFile) {
      settings.sessionsFile = sessionsFile
      autoTitlesFile = path.join(path.dirname(sessionsFile), 'session-titles.json')
      sessions.clear()
      loadSessions()
      autoTitles = loadAutoTitles()
      lastTitleSyncAt = 0
      sessionsReloaded = true
    }
    if (typeof workspacePath === 'string' && workspacePath.trim()) settings.workspacePath = workspacePath
    if (typeof workspaceId === 'string' && workspaceId.trim()) settings.workspaceId = workspaceId
    if (typeof agentPreset === 'string') settings.agentPreset = agentPreset
    if (chatModelSelection !== undefined) settings.chatModelSelection = chatModelSelection
    return { sessionsReloaded }
  }

  // ── 卸载 ────────────────────────────────────────────────────
  function releaseSubscriptions() {
    for (const off of unsubs.splice(0)) {
      try { off() } catch { /* 上下文可能已卸载 */ }
    }
    turnEndFns.clear()
    turnStartFns.clear()
    inputFns.clear()
    queueDiscardFns.clear()
  }

  function close() {
    if (closed) return
    closed = true
    for (const task of isolatedTasks) task.stop(new Error('会话驱动已关闭'))
    // 尚未结束的后台 agent 仍受工具守卫约束，晚到 turn/end 才能释放身份。
    if (!isolatedTasks.size) releaseSubscriptions()
  }

  /**
   * 兼容访问器：commands 的 `/reset`、`/resetall` 会按"驱动可选形态"探测这些。
   * 契约只登记了 ensureSession / rename / cancel，但"查映射、删映射、枚举所有线"只有驱动知道。
   */
  const compat = {
    sessions,                                                   // chatKey -> sessionId（只读意图；delete 后请调 saveSessions）
    saveSessions,
    sessionOf: (chatKey) => sessions.get(chatKey) ?? '',        // 只查不建
    forget: forgetSession,                                      // 旧名 resetSession 的别名
    resetSession: forgetSession,
    listChatKeys: () => [...sessions.keys()],
  }

  return {
    mode: 'in-process',
    applyConfig,
    ensureSession,
    prompt,
    cancel,
    rename,
    archive,
    findChatKeyBySession,
    forgetSession,
    runIsolatedTask,
    modelCatalog,
    chatModelFallback: () => chatModelFallback && { ...chatModelFallback },
    onTurnStart,
    onTurnEnd,
    onInput,
    onQueueDiscard,
    fetchGroupContext,
    fetchGroupContextDetailed,
    syncSessionTitles,
    health,
    close,
    ...compat,
  }
}
