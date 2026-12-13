/**
 * index.js — `dsh-onebot-qq` 的宿主入口（**整条链路唯一的装配处**）。
 *
 * 结构：
 *   协议端 WS 帧 → normalizeEvent → Pipeline(5 阶段) → 决定是否进模型
 *                                          └→ DshDriver.prompt → agent 一轮
 *   agent 调原生工具 → deliver()（唯一出站口：抽 [AT:] → 脱敏 → 插件 decorate → 发 + 留档）
 *
 * 三条架构纪律（改本文件前先读）：
 *   1. **出站只有 deliver() / deliver.media()**。插件拿到的 `bot` 上没有任何裸 send —— 这是结构性的，不是纪律性的。
 *   2. **插件不自带状态**。所有跨轮状态进 ChatState / TurnContext，禁止插件自己开全局 Map。
 *   3. **工具 execute 跑在受限 ctx 上**：必须 `ctx.inject(['tools'], child => ...)` 里注册并用闭包
 *      捕获服务（直接在 apply 的 ctx 上取服务会报 `cannot get property "xxx" without inject`）。
 *
 * 配置唯一真源是 `kernel/config-store.js` 的实例配置；本文件只放 bundle 引导项（dataDir / configPath /
 * autoConnect / compat*），业务配置全部从 `<dataDir>/config.json` 读。
 * 子插件按 `plugins/<id>/index.js` **目录自动发现**（不再有 PLUGIN_IDS 硬编码）。
 */
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { Service } from '@deepseek-ai/cordis'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

import { CONTRACT_VERSION, STAGES, withDefaults, createEvent, createTurnContext } from './contracts.js'
import {
  normalizeEvent, buildPromptText, extractText, renderForward, senderNameOf, detectImageMediaType, parseKeywordLines,
} from './kernel/format.js'

import { OneBotAdapter } from './kernel/onebot-adapter.js'
import { ChatState, Pipeline, createDeliver, turnStore } from './kernel/state-pipeline.js'
import { createPacing } from './kernel/pacing.js'
import { readLocalBytes, fetchBytes } from './kernel/media-bytes.js'
import { loadSharp } from './platform/sharp.js'
import { createDshDriver } from './kernel/dsh-driver.js'
import { createTurnSendDedupe } from './kernel/send-dedupe.js'
import { createMaintenance } from './ops/maintenance.js'
import { startCompatServer } from './kernel/compat-server.js'
import { loadConfig, validateConfig, resolveRuntimePaths, saveConfig } from './kernel/config-store.js'
import { DEFAULT_AVATAR_SUBDIR, ensureDir, resolveTmpDir, normForCompare } from './platform/paths.js'
import { DEFAULT_PERSONA_NAME, ensureDefaultPersona } from './platform/persona-seed.js'
import { readJsonFile, writeJsonFileSync } from './platform/atomic.js'

const require = createRequire(import.meta.url)

/** 包根目录（插件目录 = <包根>/plugins）。 */
const PACKAGE_ROOT = path.dirname(fileURLToPath(import.meta.url))
const PLUGINS_DIR = path.join(PACKAGE_ROOT, 'plugins')

/** 包版本（控制台/status 显示用；打包形态读不到也不影响运行）。 */
let PACKAGE_VERSION = ''
try { PACKAGE_VERSION = String(require('./package.json')?.version || '') } catch { /* ignore */ }

/** 会话被**彻底清理**（会话目录被删、DSH 里没有这条会话）时，`session/prompt` 报 not-found。 */
function isSessionGone(e) {
  const text = [e?.code, e?.message, e?.details?.reason].filter(Boolean).join(' ')
  return /session\/not-found|session[^\n]{0,20}not[-\s]?found|未知会话|会话不存在/i.test(text)
}

/**
 * 工具结果的模型投影：普通值是 JSON 文本；结果里带 `image`（附件引用）时，再附上图片本身。
 * 插件按需返回 `image`（目前是 avatar 取头像），模型就能直接看到图，而不是只拿到路径。
 */
function toolResultContent(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }]
  }
  const image = value.image
  if (!image || typeof image !== 'object' || typeof image.attachmentId !== 'string') {
    return [{ type: 'text', text: JSON.stringify(value) }]
  }
  const { image: _image, ...rest } = value
  return [
    { type: 'text', text: `${JSON.stringify(rest)}\n[已附图：${image.name || 'image'} ${image.width || '?'}x${image.height || '?'}]` },
    { type: 'image', attachment: image },
  ]
}

/** 入站长图上限（超过的单边缩到 8000px，防附件限额）；群上文图另走小图档。 */
const INBOUND_IMAGE_MAX_SIDE = 8000
/**
 * 群上文图的缩放上限：长边 ≤768px。
 * 视觉 token 实测：544 方图 184、768 方图 382、1024 方图 652；768 是"还认得出梗图/截图大意"和成本的折中。
 */
const CONTEXT_IMAGE_MAX_SIDE = 768

/**
 * 入站图缩放：只缩不放大；缩完反而更大（极少见）就保留原图。
 * 拿不到 sharp 时原样返回（由 DSH 适配器自己压），绝不阻塞聊天。
 */
async function shrinkImageForModel(buf, { maxSide = INBOUND_IMAGE_MAX_SIDE, quality = 88 } = {}) {
  const sharp = loadSharp()
  if (!sharp) return buf
  try {
    const meta = await sharp(buf, { limitInputPixels: false }).metadata()
    const width = Number(meta.width) || 0
    const height = Number(meta.height) || 0
    const side = Math.max(width, height)
    if (side <= maxSide) return buf
    const wide = width >= height
    const out = await sharp(buf, { limitInputPixels: false })
      .resize(wide ? { width: maxSide } : { height: maxSide })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality })
      .toBuffer()
    return out.length && out.length < buf.length ? out : buf
  } catch {
    return buf
  }
}

function logFor(prefix) {
  const tag = `[onebot-qq:${prefix}]`
  return {
    debug: (m) => { if (process.env.QQ_BOT_DEBUG) console.error(`${tag} ${m}`) },
    info: (m) => console.error(`${tag} ${m}`),
    warn: (m) => console.error(`${tag} WARN ${m}`),
    error: (m) => console.error(`${tag} ERROR ${m}`),
  }
}

/** 按聊天窗口归档（JSONL，一行一条）。失败了绝不影响聊天。 */
function makeArchiver(archiveCfg, log) {
  let readyDir = ''
  return (chatKey, rec) => {
    if (!archiveCfg?.enabled) return
    const dir = String(archiveCfg.dir || '')
    if (!dir) return
    try {
      if (readyDir !== dir) { fs.mkdirSync(dir, { recursive: true }); readyDir = dir }
      const [kind, id] = String(chatKey).split(':')
      fs.appendFileSync(path.join(dir, `${kind}_${id}.jsonl`), `${JSON.stringify(rec)}\n`)
    } catch (e) { log.warn(`留档失败: ${e.message}`) }
  }
}

/** 能力服务：外部插件（独立包）可 `inject: ['qqBot']` 拿到受控出站能力。 */
class QqBotService extends Service {
  constructor(ctx, kernel) {
    super(ctx, 'qqBot')
    this.kernel = kernel
  }
  deliver(target, text, opts) { return this.kernel.deliver(target, text, opts) }
  sendMedia(target, cqBody, caption) { return this.kernel.sendMedia(target, cqBody, caption) }
  status() { return this.kernel.status() }
}

export const name = 'dsh-onebot-qq'

/** 没有 tools 就没法注册原生工具；没有 sessionController 就没法在进程内驱动会话。 */
export const inject = ['tools', 'sessionController']

/** bundle 引导配置：只放跨升级保留的少量项，业务配置全在实例 config.json。 */
export const Config = z.object({
  dataDir: z.string().default(''),          // '' = $DSH_HOME/dsh-onebot-qq
  configPath: z.string().default(''),       // '' = <dataDir>/config.json
  autoConnect: z.boolean().default(true),
  compatServer: z.boolean().default(false),
  compatPort: z.number().default(3971),
})

/**
 * 目录自动发现：`readdir(plugins/)` → `import(plugins/<id>/index.js)` → 校验 id/契约 → 按 order 排序。
 * 单个插件 import 失败只记日志（不影响其他插件）；`plugins[id]===false` 的不加载但保留定义。
 * @returns {Promise<Array<{id:string, plugin:object, cfg:object, disabled:boolean}>>}
 */
async function discoverPlugins({ runtime, dataDir, log }) {
  let ids = []
  try {
    ids = fs.readdirSync(PLUGINS_DIR, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .filter((id) => fs.existsSync(path.join(PLUGINS_DIR, id, 'index.js')))
      .sort()
  } catch (e) {
    log.error(`子插件目录读取失败: ${e.message}`)
    return []
  }
  const found = []
  for (const id of ids) {
    const file = path.join(PLUGINS_DIR, id, 'index.js')
    try {
      const mod = await import(pathToFileURL(file).href)
      const plugin = mod.default
      if (!plugin || typeof plugin !== 'object') throw new Error('没有默认导出的插件对象')
      if (String(plugin.id) !== id) throw new Error(`插件 id=${plugin.id} 与目录名 ${id} 不一致`)
      if (typeof plugin.setup !== 'function') throw new Error('缺少 setup(bot)')
      const cfg = buildPluginCfg(plugin, runtime, dataDir, log)
      found.push({ id, plugin, cfg, disabled: runtime.plugins?.[id] === false, lastError: null })
    } catch (e) {
      log.error(`插件 ${id} 导入失败（跳过，内核继续运行）: ${e.stack || e.message}`)
    }
  }
  found.sort((a, b) => (Number(a.plugin.order) || 100) - (Number(b.plugin.order) || 100) || a.id.localeCompare(b.id))
  return found
}

/**
 * 单个插件的生效配置：schema 默认值 → 实例配置覆盖 → 相对 dataDir 的路径解析成绝对路径。
 * 内核负责的跨插件约定也在这里落地（gate-wake 的主人号统一、file-transfer 白名单默认值）。
 */
function buildPluginCfg(plugin, runtime, dataDir, log = null) {
  const id = String(plugin.id)
  const merged = withDefaults(plugin.configSchema, runtime.pluginConfig?.[id])
  const cfg = resolveRuntimePaths(merged, dataDir)
  // gate-wake 的 adminQq：**实例配置的 adminQq 是唯一权威值**。
  // 插件级同名键是历史遗留（schema 已不含它 → withDefaults 会丢弃）；旧配置里若还留着不同的值，
  // 只提示一次、不写盘，一律按实例配置统一，避免「门禁按旧号判主人」。
  if (id === 'gate-wake') {
    const legacy = Number(runtime.pluginConfig?.[id]?.adminQq) > 0 ? Number(runtime.pluginConfig[id].adminQq) : 0
    const effective = Number(runtime.adminQq) || 0
    if (legacy > 0 && legacy !== effective) {
      log?.warn?.(`gate-wake 的插件级 adminQq 与实例配置不一致；已按实例配置统一（该插件级配置项已废弃，可从 config.json 手动删除）`)
    }
    cfg.adminQq = effective
  }
  // file-transfer 图片白名单：缺省 = [dataDir, 系统临时目录]（内核注入，插件里不写死任何机器路径）
  if (id === 'file-transfer' && !(Array.isArray(cfg.imageWhitelist) && cfg.imageWhitelist.length)) {
    cfg.imageWhitelist = [dataDir, os.tmpdir()]
  }
  return cfg
}

/** 原地更新配置对象（保持对象身份：插件 setup 时捕获的 `bot.cfg` 引用继续有效 → 热改立即生效）。 */
function replaceInPlace(target, next) {
  for (const k of Object.keys(target)) {
    if (!(k in next)) delete target[k]
  }
  Object.assign(target, next)
  return target
}

export async function apply(ctx, bundleConfig = {}) {
  // 幂等：同一 fiber 重复 apply 只装一次（单例保护 —— 每条退出路径都要复位，别留半装状态）。
  // ⚠️ 不能直接读写 `ctx.qqBotKernel`：真 Cordis 的 Context 是 Proxy，未在 inject 声明的属性
  //    读/写会抛 `cannot get property "..." without inject`。服务用 ctx.get('qqBot') 查。
  const existing = typeof ctx.get === 'function' ? ctx.get('qqBot') : ctx.qqBotKernel
  // 幂等早退：**不要返回内核对象**（Cordis 会把 apply 的返回值当 effect，非函数即 Invalid effect）
  if (existing) return
  const log = logFor('kernel')

  // ── 1. 实例配置（唯一真源）──────────────────────────────────
  const loaded = loadConfig({
    dataDir: bundleConfig.dataDir,
    configPath: bundleConfig.configPath,
  })
  const { dataDir, configPath } = loaded
  let raw = loaded.raw
  let runtime = loaded.runtime
  // 「待配置模式」：全新安装只有 adminQq 未填（其余都有通用默认值）→ 不拖垮整行激活，
  // 控制台/工具照常可用，等用户在「QQ 控制台 → 新手向导」里填完再自动连接。
  // 其它任何必填项错误仍然直接抛（真正跑不起来的配置不能静默半启动）。
  let configReady = true
  const errors = validateConfig(runtime)
  if (errors.length) {
    const onlyAdminQqMissing = errors.length === 1 && /adminQq/.test(String(errors[0]))
    if (onlyAdminQqMissing) {
      configReady = false
      log.warn('实例配置未完成（缺 adminQq）：已进入**待配置模式** —— 控制台与工具可用、暂不连接 OneBot；'
        + '请在 设置 → QQ 控制台 → 新手向导 里填写「主人 QQ」和 OneBot 协议端地址并保存，配置就绪后会自动连接。'
        + `（配置文件：${configPath}）`)
    } else {
      throw new Error(`QQ 机器人配置未就绪：${errors.join('；')}（配置文件：${configPath}）`)
    }
  }
  if (loaded.created) log.info(`已创建默认实例配置：${configPath}（请到控制台填写 adminQq / OneBot 地址）`)
  if (loaded.migrated) log.warn('检测到旧版配置格式：已按 v2 在内存中迁移；建议用 CLI 的 import-legacy 落盘')
  if (loaded.mapMigrated) log.info('配置格式升级：gate-wake 群名单已从对象存法改为文本存法（控制台不再显示 [object Object]；旧文件备份为 bak-prune-*）')

  // ── 2. 子插件发现（import + 配置解析；单个插件坏不拖垮内核）──────
  const discovered = await discoverPlugins({ runtime, dataDir, log })

  // 控制台/CLI 常用的绝对路径（人设目录取已解析的 persona-voice cfg；默认人设模板随包）
  const kernelPaths = {
    dataDir: path.resolve(dataDir),
    workspaceDir: path.resolve(String(runtime.dsh?.qqWorkspacePath || '').trim() || dataDir),
    personaDir: path.resolve(String(discovered.find((d) => d.id === 'persona-voice')?.cfg?.personaDir || '').trim()
      || path.join(dataDir, 'personas')),
    packageRoot: PACKAGE_ROOT,
    defaultPersonaDir: path.join(PACKAGE_ROOT, 'examples', 'personas'),
  }

  // 工作区/session 文件目录必须存在：DSH 每轮 assemble 会 workingDirectory.ensure()，
  // 目录不存在会直接抛 working-directory: directory does not exist（QQ 里只看到「⚠️ 出错了」）。
  try { ensureDir(kernelPaths.workspaceDir) } catch (e) { log.warn(`工作区目录创建失败（${kernelPaths.workspaceDir}）：${e.message}`) }
  try { ensureDir(path.dirname(path.resolve(String(runtime.dsh?.sessionsFile || path.join(dataDir, 'state', 'sessions.json'))))) } catch (e) {
    log.warn(`session 文件目录创建失败：${e.message}`)
  }
  // ── 安装即用：首次启动自动投递内置默认人设（已有投递/已配人设就跳过，不覆盖用户文件）──
  try {
    const pvCfg = runtime.pluginConfig && typeof runtime.pluginConfig === 'object'
      ? runtime.pluginConfig['persona-voice'] : null
    const configuredPersona = pvCfg && typeof pvCfg === 'object' ? String(pvCfg.activePersona || '') : ''
    const seeded = ensureDefaultPersona({
      dataDir: kernelPaths.dataDir,
      personaDir: kernelPaths.personaDir,
      workspaceDir: kernelPaths.workspaceDir,
      examplesDir: kernelPaths.defaultPersonaDir,
      configured: configuredPersona,
    })
    if (seeded.ok) {
      log.info(`已自动投递内置默认人设「${seeded.name}」（${seeded.mode === 'symlink' ? '软链' : '复制'}模式；想换人设见安装说明）`)
      if (!configuredPersona) {
        runtime.pluginConfig = runtime.pluginConfig && typeof runtime.pluginConfig === 'object' ? runtime.pluginConfig : {}
        runtime.pluginConfig['persona-voice'] = { ...(runtime.pluginConfig['persona-voice'] || {}), activePersona: DEFAULT_PERSONA_NAME }
        if (raw && typeof raw === 'object') {
          raw.pluginConfig = raw.pluginConfig && typeof raw.pluginConfig === 'object' ? raw.pluginConfig : {}
          raw.pluginConfig['persona-voice'] = { ...(raw.pluginConfig['persona-voice'] || {}), activePersona: DEFAULT_PERSONA_NAME }
          try { saveConfig(configPath, raw) } catch (e) { log.warn(`默认人设 activePersona 写回失败（下次启动会自动重试）：${e.message}`) }
        }
      }
    } else if (seeded.error) {
      log.warn(`默认人设投递失败：${seeded.error}`)
    }
  } catch (e) {
    log.warn(`默认人设投递失败：${e.message}`)
  }
  // ── 内置 preset「qq-chat」：随包声明（cordis.patch.yml 的 preset-qq-chat 行）──
  // 安装插件即声明；配置里没手动填 preset 时自动启用它（纯聊天 + 联网，已裁掉 shell / 文件工具）。
  // 宿主还没有 agentPresets 服务（启动早期 / 测试夹具）时只把 exists 置 null，不阻断激活。
  const presetStatus = { id: 'qq-chat', exists: null }
  const listPresetIds = async () => {
    const svc = (() => {
      try { return typeof ctx?.get === 'function' ? ctx.get('agentPresets') : null } catch { return null }
    })()
    if (!svc || typeof svc.list !== 'function') return null
    const list = await svc.list()
    return (Array.isArray(list) ? list : [])
      .map((p) => String(p?.id ?? p ?? '')).filter(Boolean)
  }
  async function syncPresetDefault() {
    try {
      const ids = await listPresetIds()
      if (ids === null) { presetStatus.exists = null; return }
      presetStatus.exists = ids.includes(presetStatus.id)
      if (presetStatus.exists && !String(runtime?.dsh?.agentPreset || '').trim()) {
        runtime.dsh.agentPreset = presetStatus.id
        if (raw?.dsh) raw.dsh.agentPreset = presetStatus.id
        log.info(`QQ 线启用内置 preset「${presetStatus.id}」（纯聊天 + 联网；已裁掉 shell / 文件工具）`)
        // 落盘（带 .bak-console 备份）：否则控制台面板读磁盘会显示为空，用户以为没生效
        try { saveConfig(configPath, raw) } catch (e) { log.warn(`写回内置 preset 失败（下次启动会自动重试）: ${e.message}`) }
      }
    } catch (e) {
      presetStatus.exists = null
      log.debug(`preset 探测失败: ${e.message}`)
    }
  }
  await syncPresetDefault()
  // 安全提示：既没配 preset、内置 qq-chat 又不可用 → 会继承 profile 默认工具面（可能含 bash/文件写入）
  if (configReady && !String(runtime.dsh?.agentPreset || '').trim()) {
    log.warn('未配置 dsh.agentPreset 且内置「qq-chat」不可用：QQ 线将使用 DSH profile 的默认 preset'
      + '（工具面可能包含 bash/文件写入等）。请在 config.json 的 dsh.agentPreset 填一个已存在的 preset（控制台没有这个字段）。')
  }

  // ── 3. 临时目录（入站图 / 生图快照；用后 best-effort 清理）────────
  const tmpRoot = resolveTmpDir()
  const tmpFiles = new Set()
  const tmp = {
    root: tmpRoot,
    dir: (kind) => resolveTmpDir(String(kind || 'misc')),
    /** 分配一个本次进程专属的临时文件路径（自动登记清理清单）。 */
    file(kind, ext = '') {
      const dir = resolveTmpDir(String(kind || 'misc'))
      const file = path.join(dir, `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}${ext}`)
      tmpFiles.add(file)
      return file
    },
    track(file) {
      if (file) tmpFiles.add(String(file))
      return file
    },
    cleanup() {
      for (const file of tmpFiles) { try { fs.unlinkSync(file) } catch { /* 可能已被清理 */ } }
      tmpFiles.clear()
    },
  }
  // 缓存清理由控制台预演、确认后执行；不在启动时另开一套删除实现。
  const maintenance = createMaintenance({
    dataDir, configPath,
    tempRoots: ['incoming', 'imagegen'].map((kind) => resolveTmpDir(kind)),
    inUseFiles: () => tmpFiles,
  })

  // ── 4. 适配器 + 状态 + 管线 + 节奏 + 出站 + DSH 驱动 ─────────────
  const imagegenCfg = discovered.find((d) => d.id === 'imagegen')?.cfg
  const defaultAvatarDir = path.join(dataDir, DEFAULT_AVATAR_SUBDIR)
  const avatarConfigOf = (cfg) => ({
    avatarDir: String(cfg?.avatarDir || '').trim() || defaultAvatarDir,
    avatarCacheHours: Number(cfg?.avatarCacheHours) > 0 ? Number(cfg.avatarCacheHours) : 24,
  })
  const onebot = new OneBotAdapter({
    ...runtime.onebot,
    log: logFor('onebot'),
    defaultAvatarDir,
    ...avatarConfigOf(imagegenCfg),
  })
  const state = new ChatState({ log })
  const inboundEvent = new AsyncLocalStorage()
  const pipeline = new Pipeline({ log })
  // pacing.apply() 可立即播种并保存基线；闭包不能引用稍后才初始化的 kernel/dsh。
  const timingStateFile = path.join(dataDir, 'state', 'proactive.json')
  let timingState = {}
  let migrateTiming = false
  try { timingState = readJsonFile(timingStateFile) } catch (e) {
    if (e?.code === 'ENOENT') {
      // 只迁本实例旧计时文件，不读会话映射或聊天历史；新文件坏了也不能回退覆盖。
      try {
        const legacyTiming = readJsonFile(path.join(dataDir, 'state', 'private-proactive.json'))
        timingState = Object.fromEntries(Object.entries(legacyTiming || {})
          .filter(([key, value]) => /^private:\d+$/.test(key) && value && typeof value === 'object')
          .map(([key, value]) => [key, { ...value, nextAt: 0 }]))
        migrateTiming = true
      } catch (oldError) {
        if (oldError?.code !== 'ENOENT') log.warn(`旧主动计时读取失败: ${oldError.message}`)
      }
    } else log.warn(`主动计时读取失败（按首次运行处理）: ${e.message}`)
  }
  const pacing = createPacing({
    log: logFor('pacing'), state, timingState,
    onTimingStateChange: (snapshot) => writeJsonFileSync(timingStateFile, snapshot, { mode: 0o600 }),
  })
  pacing.apply(runtime.pacing)
  if (migrateTiming) {
    try { writeJsonFileSync(timingStateFile, pacing.timingStateSnapshot(), { mode: 0o600 }) }
    catch (e) { log.warn(`迁移主动计时保存失败: ${e.message}`) }
  }
  const archiveCfg = { ...runtime.archive }
  const archive = makeArchiver(archiveCfg, log)
  const greetedSessions = new Set() // sessionId 集合：首轮带 [QQ会话 chatKey｜...]，后续轮只带 [本条消息ID ...]

  let disposed = false
  const kernel = {
    log, onebot, state, pipeline, pacing, tmp, maintenance,
    adminQq: Number(runtime.adminQq) || 0,
    configReady,
    version: PACKAGE_VERSION,
    paths: kernelPaths,
    greetedSessions,
    commands: new Map(),
    toolDefs: new Map(),
    outboundHooks: [],
    /** 插件之间共享的能力槽（`bot.linesPool` / `bot.readWakeWords` 走这里）。 */
    shared: Object.create(null),
    plugins: [],
    pluginDefs: [],
    pluginErrors: new Map(),
    activeTurns: new Map(), // chatKey → TurnContext（本轮真实 user/message 绑定 → turn/end）
    turnBySession: new Map(), // sessionId → TurnContext（同上；工具执行时按 DSH 会话认线）
    pendingTurns: new Map(), // sessionId → TurnContext[]（提交前登记，以 requestId 精确匹配入轮/丢弃）
    maintSessionIds: new Set(), // 后台任务会话（群记忆积累等）：工具入口只放行 MAINT_ALLOWED_TOOLS（memory_append）
    dataDir,
    configPath,
    archive,
    discovered,
  }
  kernel.tools = kernel.toolDefs // 兼容旧测试面：工具注册表

  // ── QQ 工作区自举：安装/启动时自动在 DSH 侧栏建一个「QQ 聊天」工作区 ──
  // 路径 = dsh.qqWorkspacePath（默认 <dataDir>/workspace），名称 = dsh.workspaceTitle。
  // 已注册则复用（幂等）；宿主没有 workspaceRegistry 时跳过，会话仍按 cwd 建（不影响收发）。
  // 目标：QQ 会话不再散在侧栏「未分组」，而是固定归到一个专属工作区。
  async function ensureQqWorkspace({ quiet = false } = {}) {
    try {
      const dir = path.resolve(String(runtime.dsh?.qqWorkspacePath || '').trim() || dataDir)
      ensureDir(dir)
      const title = String(runtime.dsh?.workspaceTitle || '').trim() || 'QQ 聊天'
      const registry = (() => {
        try { return typeof ctx?.get === 'function' ? ctx.get('workspaceRegistry') : null } catch { return null }
      })()
      if (!registry || typeof registry.list !== 'function') {
        if (!quiet) log.warn('宿主未提供 workspaceRegistry：跳过 QQ 工作区创建（会话以 cwd 创建，侧栏不分组）')
        return null
      }
      const want = normForCompare(dir)
      let ws = null
      if (typeof registry.resolveByPath === 'function') {
        try { ws = await registry.resolveByPath(dir) } catch { /* 目录不存在/规范化失败：退回 list 比对 */ }
      }
      if (!ws) ws = [...registry.list()].find((w) => normForCompare(path.resolve(String(w?.path || ''))) === want) || null
      let created = false
      if (!ws) {
        if (typeof registry.create !== 'function') {
          if (!quiet) log.warn('workspaceRegistry 没有 create()：无法创建 QQ 工作区，会话将以 cwd 创建')
          return null
        }
        ws = await registry.create(dir, title)
        created = true
      }
      const info = {
        id: String(ws?.id || ''),
        path: String(ws?.path || dir),
        title: String(ws?.title || title),
        created,
      }
      kernel.qqWorkspace = info
      if (!quiet) log.info(`QQ 工作区${created ? '已创建' : '已就绪'}：「${info.title}」（${info.path}）id=${info.id}`)
      return info
    } catch (e) {
      log.warn(`QQ 工作区准备失败（${e.message}）：QQ 会话仍会以 cwd 创建，不影响收发`)
      return null
    }
  }
  kernel.ensureQqWorkspace = ensureQqWorkspace
  kernel.presetStatus = presetStatus
  await ensureQqWorkspace()

  // ── 出站：唯一实现（deliver + deliver.media） ──────────────────
  // 仅保留仍在 QQ 撤回时限内、本进程确认成功的出站消息，用于会话归属校验。
  const RECALL_WINDOW_MS = 2 * 60_000
  const MAX_TRACKED_OUTBOUND_MESSAGES = 4096
  const outboundMessageOwners = new Map()
  const pruneOutboundMessageOwners = (now = Date.now()) => {
    for (const [messageId, record] of outboundMessageOwners) {
      if (now - record.sentAt >= RECALL_WINDOW_MS) outboundMessageOwners.delete(messageId)
    }
    while (outboundMessageOwners.size > MAX_TRACKED_OUTBOUND_MESSAGES) {
      outboundMessageOwners.delete(outboundMessageOwners.keys().next().value)
    }
  }
  const outboundHooks = kernel.outboundHooks
  const isAutonomousKind = (kind) => kind === 'proactive' || kind === 'continuation'
  const quietBlocksTurn = (turnCtx) => isAutonomousKind(turnCtx?.wakeKind) && pacing.isQuietTime()
  const deliver = createDeliver({
    onebot, log, adminQq: kernel.adminQq,
    beforeSend: (rec) => {
      if (disposed) throw new Error('QQ 内核已卸载')
      const turnCtx = rec.turnCtx ?? turnStore.getStore()
      if (turnCtx?.resetSignal?.aborted || inboundEvent.getStore()?._scratch?.resetSignal?.aborted) throw new Error('QQ 会话已重置')
      if (quietBlocksTurn(turnCtx ?? kernel.activeTurns.get(rec.target))) throw new Error('主动消息处于免打扰时段')
    },
    longForward: {
      threshold: runtime.outbound?.longForwardThreshold ?? 400,
      chunkSize: runtime.outbound?.longForwardChunkSize ?? 800,
      nodeName: runtime.outbound?.nodeName ?? '',
    },
    replyMaxLength: runtime.outbound?.replyMaxLength ?? 3000,
    outboundHooks,
    onAfterSend: (rec) => {
      const messageId = rec.messageId
      if (messageId !== null && messageId !== undefined && Number.isFinite(Number(messageId)) && Number(messageId) !== 0) {
        const sentAt = Date.now()
        const id = String(messageId)
        outboundMessageOwners.delete(id)
        outboundMessageOwners.set(id, { chatKey: String(rec.target), sentAt })
        pruneOutboundMessageOwners(sentAt)
      }
      state.markSent(rec.target)
      pacing.noteOutbound(rec.target, rec.turnCtx)
      // 主动接话的统计只认"这一轮真的发了"（普通回话不参合）
      if (rec.turnCtx?.wakeKind === 'proactive') pacing.markProactiveSent(rec.target, rec.turnCtx)
      // 连续对话：普通回话真的发出去了，才从这一刻开始算"隔多久再检查"
      if (!rec.turnCtx?.resetSignal?.aborted) pacing.noteReplySent(rec.target, rec.turnCtx)
      archive(rec.target, {
        dir: 'out', ts: Date.now(), messageId: rec.messageId ?? null, text: rec.text, mode: rec.mode,
        replyTo: rec.replyTo ?? null,
        triggerMsgId: rec.turnCtx?.triggerMsgId ?? null,
        interactionMessageIds: rec.turnCtx?.interactionMessageIds ?? [],
        wakeKind: rec.turnCtx?.wakeKind ?? null,
      })
    },
  })
  kernel.deliver = deliver
  // 媒体发送同样走 deliver.media（强制 caption 脱敏 + toWellFormedText + 留档）
  kernel.sendMedia = (target, cqBody, caption = '') => deliver.media(target, cqBody, caption)

  // ── 内置出站钩子①：主动接话轮的硬约束（代码强制，不靠提示词）──
  //   · 不 @、不引用：主动接话不指人、不挂"我在回你"的语义
  //   · 不套长文卡片：群友随口接一句不该甩一张卡片（deliver 认 noForward 字段）
  //   · 一轮发几条：拆条数目在控制台动态修改（`pluginConfig['persona-voice'].splitReplyMaxParts`），内核不再按固定条数拦
  deliver.onDecorate((out) => {
    const turnCtx = out.turnCtx ?? kernel.activeTurns.get(out.target) ?? null
    const kind = turnCtx?.wakeKind
    // 主动接话 / 连续对话都是"它自己找的话"：默认不指人、不挂引用
    if (!turnCtx || !isAutonomousKind(kind)) return
    if (quietBlocksTurn(turnCtx)) {
      out.blocked = true
      out.blockReason = '主动消息处于免打扰时段'
      return
    }
    // 例外：续聊开了「引用最后一条人类消息」时，只保留这一个引用目标（其余一律清掉）
    const forceQuote = kind === 'continuation' ? (Number(turnCtx._forceReplyTo) || null) : null
    if (out.ats?.length || (out.replyTo != null && out.replyTo !== forceQuote)) {
      log.info(`[主动接话] 丢掉 @/引用（${out.target}）：主动接话不指人、不挂引用`)
    }
    out.ats = []
    out.replyTo = forceQuote
    out.noForward = true
    const maxChars = Number(pacing.config?.reply?.maxChars) || 120
    if (out.text.length > maxChars) {
      log.warn(`[主动接话] 超出建议字数 ${out.text.length}/${maxChars} 字（照发，不截断）`)
    }
  })

  // ── 内置出站钩子②：自动引用只认本轮上下文，不猜队首 ──
  deliver.onDecorate((out) => {
    // 只有模型经 send_message 发的回复才自动挂引用。命令 / 答应声 / 冷却 / 生图失败
    // 这些出站没有自己的回合上下文，以前回退 activeTurns 会把引用挂到上一个人身上。
    if (!out.autoQuote) return
    const turnCtx = out.turnCtx ?? null
    // 主动接话/续聊不挂引用（上一道钩子已清掉显式值，这里也不再补）
    if (!turnCtx || turnCtx.wakeKind === 'proactive' || turnCtx.wakeKind === 'continuation') return
    // 私聊不自动挂引用（2026-11-04 主人定：一对一不需要指代；模型显式传 reply_to 不受影响）
    if (String(out.target || '').startsWith('private:')) return
    if (out.noReply || out.replyTo != null || out.ats?.length) return
    const need = Number(runtime.outbound?.quoteAfterMsgs ?? 3)
    if (need <= 0) return
    const arrivals = Number(state.get(out.target).arrivalSequence || 0) - Number(turnCtx.arrivalSequence || 0)
    turnCtx.arrivedDuringTurn = arrivals
    if (arrivals >= need && turnCtx.triggerMsgId != null) out.replyTo = turnCtx.triggerMsgId
  })

  // ── DSH 会话驱动（只保留 in-process） ──────────────────────────
  const dsh = createDshDriver({
    ctx,
    log: logFor('dsh'),
    sessionsFile: runtime.dsh.sessionsFile,
    workspacePath: runtime.dsh.qqWorkspacePath,
    workspaceId: kernel.qqWorkspace?.id || '',
    agentPreset: runtime.dsh.agentPreset,
    chatModelSelection: runtime.dsh.chatModelSelection ?? null,
    state,
    onebot,
    maintSessionIds: kernel.maintSessionIds,
  })
  kernel.dsh = dsh

  // ── 历史会话归位：升级 / 换数据目录后，旧 session 的 header cwd 可能是旧路径 ──
  // 旧数据目录名（dsh-qq-bot）现在是指向新目录的兼容软链时，attachSession 会按 header cwd 的
  // realpath 校验并允许挂到新工作区；不挂的话这些映射里的旧会话会一直停在侧栏「未分组」。
  async function attachMappedSessionsToQqWorkspace() {
    try {
      const info = kernel.qqWorkspace
      if (!info?.id) return
      const registry = (() => {
        try { return typeof ctx?.get === 'function' ? ctx.get('workspaceRegistry') : null } catch { return null }
      })()
      const ws = registry?.get?.(info.id)
      if (!ws || typeof ws.attachSession !== 'function') return
      let attached = 0
      for (const [chatKey, sid] of (dsh.sessions || [])) {
        try {
          const before = Array.isArray(ws.sessionIds) ? ws.sessionIds.includes(sid) : true
          await ws.attachSession(sid)
          if (!before) attached += 1
        } catch (e) {
          log.debug(`历史会话挂到 QQ 工作区失败（${chatKey} / ${sid}）：${e.message}`)
        }
      }
      if (attached > 0) log.info(`已把 ${attached} 条历史 QQ 会话挂到「${info.title}」工作区`)
    } catch (e) {
      log.debug(`历史会话归位失败：${e.message}`)
    }
  }
  await attachMappedSessionsToQqWorkspace()

  // ── 取当前 TurnContext（按 DSH 会话 / target 认线，ALS 只作同线兼容回退）──
  // ⚠️ 绝不再"兜底取最后一条活跃线"：两条线并发回合时必然认错线
  //    （实测：表情包/生图在别的线回合期间拿错 TurnContext，图会发错群）。
  //    拿不到就返回 null，让需要的工具自己报错让模型重试。
  const turnOfSession = (sessionId) => {
    if (!sessionId) return null
    return kernel.turnBySession.get(String(sessionId)) || null
  }
  const turnOfTarget = (target) => {
    if (!target) return null
    return kernel.activeTurns.get(String(target)) || null
  }
  // DSH 工具执行时 session 是唯一可信身份；明确 session 无绑定时禁止 target/ALS 回退。
  const resolveCurrentTurn = (target, sessionId) => {
    if (sessionId) return turnOfSession(sessionId)
    // null 是工具包装明确标记的「本轮没有 QQ 输入」，不能借同线 activeTurns。
    const fromStore = turnStore.getStore()
    if (fromStore === null) return null
    const byTarget = turnOfTarget(target)
    if (byTarget) return byTarget
    if (fromStore && (!target || String(fromStore.chatKey) === String(target))) return fromStore
    return null
  }
  /** 工具执行入口专用：明确 DSH 会话无绑定，不继承排队轮或 GUI 回合的旧上下文。 */
  const resolveToolTurn = (exec, target) => resolveCurrentTurn(target, exec?.agent?.session?.id)

  // ── 内核自带的 2 个核心工具：send_message 与 recall ───────────
  // 同轮发送及并发去重共用一个入口；撤回成功只移除当前轮对应记录。
  const sendDedupe = createTurnSendDedupe()

  kernel.toolDefs.set('send_message', {
    pluginId: 'kernel',
    description:
      '把一条文本消息发到 QQ（群或私聊）。这是给 QQ 用户回话的唯一正确方式：不要在正文里写要发的内容，直接调用本工具。'
      + 'target 用会话开头提示里的 [QQ会话 <target>] 原样传入；引用默认不用你管（内核按回复期间群里插话数自动决定）；'
      + '只在想引用更早的另一条时才传 reply_to（传 0 = 明确不要挂）；内容会被网关强制脱敏并限长。'
      + '本轮提示里出现 `[表情:…]` 时，给本工具加 sticker 参数就能顺手带一张表情包（比单独调 send_sticker 省一步）。',
    parameters: {
      target: { type: 'string', required: true, description: '会话目标，形如 group:123456 或 private:123456' },
      text: { type: 'string', required: true, description: '要发送的纯文本内容' },
      reply_to: { type: 'integer', description: '要引用回复的消息 ID（可选，传 0 明确不挂）' },
      sticker: { type: 'string', description: '顺手带一张表情包：心情/关键词（「无语」「夸人」）或 `#12` 点名；只有本轮提示里出现 [表情:…] 时才传（历史旧标记不算），不传 = 不发' },
    },
    async execute(args = {}, exec = null) {
      // 有 DSH 会话时只认真实输入绑定；无会话的直接调用才允许 target/ALS。
      const turnCtx = resolveToolTurn(exec, args.target)
      const r = await sendDedupe.send(turnCtx, args.target, args.text, () => deliver(args.target, args.text, {
        replyTo: args.reply_to,
        turnCtx,
        autoQuote: true,
        fromTool: true,
      }))
      const out = r.duplicate
        ? {
          ok: r.status !== 'partial', duplicate: true, target: r.target, message_id: r.messageId,
          ...(r.batchLocked ? { split: true, status: r.status, parts: r.parts.map(({ index, status, messageId }) => ({ index, status, message_id: messageId })) } : {}),
          note: r.batchLocked
            ? '本轮拆条正文已发送，本次没有再发；不要改写、补发或撤回后重发正文，下一轮用户消息才能继续回复。'
            : '这些内容本轮已经发送成功，本次没有再发；不要换措辞或拆句重发。',
        }
        : { ok: r.status !== 'partial', target: r.target, message_id: r.messageId, mode: r.mode, redacted: r.hits }
      if (!r.duplicate && r.split) {
        out.split = true
        out.status = r.status
        out.parts = r.parts.map(({ index, status, messageId }) => ({ index, status, message_id: messageId }))
        out.note = r.status === 'sent'
          ? '正文已由内核拆条全部发送；本轮后续文字发送已关闭，不要换措辞重发。'
          : '正文部分已发送，未确认部分不自动重试；本轮后续文字发送已关闭，不要重发整段。'
      }
      // 表情包：正文发完后顺手带一张（插件通过 bot.shared.stickerSend 注册；没装/没开就如实说）
      const wantSticker = String(args.sticker ?? '').trim()
      if (wantSticker) {
        // deliver 已等待本次整批正文结束，表情不会插在尾条前。
        const sendSticker = kernel.shared?.stickerSend
        if (typeof sendSticker !== 'function') out.sticker = { ok: false, reason: '表情包插件未启用（sticker 参数被忽略）' }
        else {
          try { out.sticker = await sendSticker({ target: r.target, query: wantSticker, turnCtx }) }
          catch (e) { out.sticker = { ok: false, reason: e.message } }
        }
      }
      return out
    },
  })

  kernel.toolDefs.set('recall', {
    pluginId: 'kernel',
    description: '撤回一条消息（只支持单条，且只能撤本账号权限内、约 2 分钟内的消息）。',
    parameters: {
      message_id: { type: 'integer', required: true, description: '要撤回的消息 ID' },
    },
    async execute(args = {}, exec = null) {
      const turnCtx = resolveToolTurn(exec)
      const sessionId = String(exec?.agent?.session?.id || '')
      const chatKey = sessionId ? dsh.findChatKeyBySession(sessionId) : null
      if (!chatKey) throw new Error('当前会话没有映射到 QQ 线，不能撤回消息')
      pruneOutboundMessageOwners()
      const owner = outboundMessageOwners.get(String(args.message_id))
      if (owner?.chatKey !== chatKey) throw new Error('只能撤回当前 QQ 会话中本机器人发出的消息')
      const r = await onebot.recall(args.message_id)
      if (!r?.ok) throw new Error(r?.msg || '撤回失败')
      outboundMessageOwners.delete(String(args.message_id))
      sendDedupe.forget(turnCtx, args.message_id)
      return { ok: true, message_id: Number(args.message_id) }
    },
  })

  // ── bot 能力对象（每个插件一份，能力由 contracts.js 定义） ────
  const coreOf = () => ({
    contractVersion: CONTRACT_VERSION,
    adminQq: Number(runtime.adminQq) || 0,
    dataDir,
    configPath,
    toolPrefix: String(runtime.toolPrefix || 'mcp__qq__'),
    outbound: runtime.outbound,
    archive: runtime.archive,
    pacing: runtime.pacing,
    credentials: runtime.credentials,
    dsh: runtime.dsh,
    onebot: runtime.onebot,
    compat: runtime.compat,
    keywordTable: kernel.shared.keywordsTable || {},
    tmp,
  })
  const pluginDisposers = [] // 插件注册的卸载回调（定时器/监听器等），fiber 卸载时逆序执行
  const botProto = {
    get contractVersion() { return CONTRACT_VERSION },
    /** 注册卸载回调（插件启动的定时器/订阅必须走这里，否则重载会叠实例）。 */
    onDispose(fn) {
      if (typeof fn === 'function') pluginDisposers.push(fn)
      return () => {
        const i = pluginDisposers.indexOf(fn)
        if (i >= 0) pluginDisposers.splice(i, 1)
      }
    },
    get selfId() { return onebot.selfId },
    get commands() { return kernel.commands },
    get core() { return coreOf() },
    get credentials() { return runtime.credentials },
    get onebot() {
      // 只读 + 受控动作视图：插件拿不到任何裸 sendMessage/sendForward/sendMedia，只能调受控查询与 poke/recall。
      return {
        get selfId() { return onebot.selfId },
        get selfNickname() { return onebot.selfNickname },
        groupHistory: (...a) => onebot.groupHistory(...a),
        groupList: (...a) => onebot.groupList(...a),
        friendList: (...a) => onebot.friendList(...a),
        memberInfo: (...a) => onebot.memberInfo(...a),
        msgById: (...a) => onebot.msgById(...a),
        getFile: (...a) => onebot.getFile(...a),
        getForwardMsg: (...a) => onebot.getForwardMsg(...a),
        poke: (...a) => onebot.poke(...a),
        recall: (...a) => onebot.recall(...a),
        fetchAvatar: (...a) => onebot.fetchAvatar(...a),
        health: () => onebot.health(),
      }
    },
    get dsh() { return dsh },
    resetLine: (ev) => kernel.resetLine(ev.chatKey, ev),
    clearAllLines: (ev) => kernel.clearAllLines(ev),
    /** 跨插件共享能力槽（只读视图）：插件把自己的能力挂上来供内核/控制台调用（如 memoryAccumulate）。 */
    get shared() { return kernel.shared },
    /** 回复节奏能力（合批窗口 / 主动接话调度 + 状态）：插件可读 `config`、`stats()` 做控制台/自检 */
    get pacing() { return kernel.pacing },
    get state() { return state },
    on(stage, fn, opts = {}) {
      if (!STAGES.includes(stage)) throw new Error(`未知入站阶段: ${stage}`)
      pipeline.use(stage, fn, { order: opts.order ?? this.__order, pluginId: this.id })
    },
    onOutbound(fn) { return deliver.onDecorate(fn) },
    onAfterSend(fn) { return deliver.onAfterSend(fn) },
    registerCommand(cmdName, def) { kernel.commands.set(String(cmdName).toLowerCase(), { ...def, pluginId: this.id }) },
    registerTool(toolName, def) { kernel.toolDefs.set(toolName, { ...def, pluginId: this.id }) },
    deliver: (target, text, opts = {}) => deliver(target, text, { turnCtx: resolveCurrentTurn(target), ...opts }),
    sendMedia: (target, cqBody, caption = '') => deliver.media(target, cqBody, caption),
    currentTurn: (target) => resolveCurrentTurn(target),
    /** 命令按当前事件准备参考图，不借其他聊天回合的图片或群上文。 */
    async prepareEventImages(ev) {
      if (disposed || ev._scratch.resetSignal?.aborted) throw new Error('参考图片处理已中止')
      await attachQuotedMessage(ev, { required: true })
      if (disposed || ev._scratch.resetSignal?.aborted) throw new Error('参考图片处理已中止')
      await loadEventImages(ev, { required: true })
      if (disposed || ev._scratch.resetSignal?.aborted) throw new Error('参考图片处理已中止')
      return (ev.imagePaths || []).filter(Boolean).map((file) => fs.realpathSync(file))
    },
  }

  // `bot.linesPool` / `bot.readWakeWords` / `bot.linesSource` / `bot.wakeSource` 是插件之间共享的能力，落到 kernel.shared 上
  for (const prop of ['linesPool', 'readWakeWords', 'linesSource', 'wakeSource']) {
    Object.defineProperty(botProto, prop, {
      get() { return kernel.shared[prop] },
      set(v) { kernel.shared[prop] = v },
      configurable: true,
    })
  }

  // ── 加载子插件（逐个 try/catch：一个插件坏了不许拖垮内核） ─────
  for (const entry of discovered) {
    const id = entry.id
    if (entry.disabled) {
      log.info(`插件 ${id}: 已禁用（配置 plugins.${id} = false）`)
      continue
    }
    const toolRegistrations = []
    try {
      const rawCfg = entry.cfg
      const bot = Object.create(botProto)
      bot.id = id
      bot.cfg = rawCfg
      bot.log = logFor(id)
      bot.__order = Number(entry.plugin.order) || 100
      bot.registerTool = (toolName, def) => {
        const name = String(toolName)
        const previous = kernel.toolDefs.get(name)
        const registered = { ...def, pluginId: id }
        kernel.toolDefs.set(name, registered)
        toolRegistrations.push({ name, previous, registered })
      }
      entry.plugin.setup(bot, { credentials: runtime.credentials })
      kernel.plugins.push({ id, plugin: entry.plugin, cfg: rawCfg })
      log.info(`插件 ${id}: 已加载 (enabled=${rawCfg.enabled !== false})`)
    } catch (e) {
      for (const { name, previous, registered } of toolRegistrations.reverse()) {
        if (kernel.toolDefs.get(name) !== registered) continue
        if (previous) kernel.toolDefs.set(name, previous)
        else kernel.toolDefs.delete(name)
      }
      entry.lastError = e
      kernel.pluginErrors.set(id, e)
      log.error(`插件 ${id} 加载失败（内核继续运行）: ${e.stack || e.message}`)
    }
  }
  // 唤醒词表：权威存储是 pluginConfig['gate-wake'].keywords（文本行格式），内核解析后共享给
  // persona-voice（唤醒词来源）与 gate-wake（匹配兜底）。
  const refreshKeywordTable = () => {
    const gw = discovered.find((d) => d.id === 'gate-wake')
    const table = parseKeywordLines(gw?.cfg?.keywords ?? '')
    kernel.shared.keywordsTable = table
    return table
  }
  refreshKeywordTable()

  const refreshPluginDefs = () => {
    const loadedIds = new Set(kernel.plugins.map((p) => p.id))
    kernel.pluginDefs = discovered.map((entry) => ({
      id: entry.id,
      title: String(entry.plugin.title || entry.id),
      order: Number(entry.plugin.order) || 100,
      configSchema: entry.plugin.configSchema || {},
      cfg: entry.cfg,
      disabled: entry.disabled,
      enabled: !entry.disabled && entry.cfg?.enabled !== false,
      loaded: loadedIds.has(entry.id),
      error: entry.lastError ? String(entry.lastError.message || entry.lastError) : null,
    }))
  }
  refreshPluginDefs()

  // ── 内置管线钩子 0：入站留档（passive-tap 阶段，跑在 pre-gate 黑名单之后！） ──
  // 2026-11-22：空文本入站（表情/戳一戳/撤回/系统通知/未识别段）以前落成 text:"" 的黑盒，
  //   排查"它到底收到什么"时完全分不出来。这里只补一个 kind 字段，不动旧字段。
  const inboundKind = (ev) => {
    const n = ev?._scratch?.notice
    if (n) return `notice:${n.type || 'unknown'}${n.subType ? `/${n.subType}` : ''}`
    if (Array.isArray(ev?.images) && ev.images.length) return 'image'
    if (Array.isArray(ev?.records) && ev.records.length) return 'forward'
    if (Array.isArray(ev?.cards) && ev.cards.length) return 'card'
    if (Array.isArray(ev?.files) && ev.files.length) return 'file'
    const seg = Array.isArray(ev?.rawSegments) ? ev.rawSegments.find((s) => s && typeof s.type === 'string') : null
    return seg ? `segment:${seg.type}` : 'empty'
  }
  pipeline.use('passive-tap', (ev) => {
    const rec = { dir: 'in', ts: ev.time, sender: ev.sender, messageId: ev.messageId, text: ev.text, replyTo: ev.replyToId ?? null }
    if (!String(ev.text || '').trim()) rec.kind = inboundKind(ev)
    archive(ev.chatKey, rec)
  }, { order: 0, pluginId: 'kernel:archive' })

  // ── 内置管线钩子 1：斜杠命令分发（唤醒判定之后，唯一入口） ──────
  const commandSeparators = /[\s,，。.!！?？:：;；、()（）【】\[\]"“”‘’]/u
  // 中文习惯把命令直接贴在唤醒词后面（「唤醒词唤醒词/随机梗图」「/draw一只猫」），所以边界只挡 ASCII 紧贴：
  // 字母/数字/下划线/连字符算同一个词，避免 https://x/draw、file/draw、/drawer 被误认。
  const tightBefore = /[A-Za-z0-9_\-.]/u
  const tightAfter = /[A-Za-z0-9_\-]/u
  function findCommand(text) {
    const source = String(text || '')
    const lower = source.toLowerCase()
    const names = [...kernel.commands.keys()].map(String).sort((a, b) => b.length - a.length)
    let best = null
    for (const name of names) {
      const needle = `/${name.toLowerCase()}`
      let from = 0
      while (from < source.length) {
        const slash = lower.indexOf(needle, from)
        if (slash < 0) break
        const before = source[slash - 1]
        const end = slash + needle.length
        const after = source[end]
        if (before && (tightBefore.test(before) || before === '/')) { from = slash + 1; continue }
        if (after && tightAfter.test(after)) { from = slash + 1; continue }
        let argsStart = end
        while (argsStart < source.length && /\s/u.test(source[argsStart])) argsStart += 1
        if (argsStart === end && after) {
          while (argsStart < source.length && commandSeparators.test(source[argsStart])) argsStart += 1
          while (argsStart < source.length && /\s/u.test(source[argsStart])) argsStart += 1
        }
        const argsText = source.slice(argsStart).trim()
        const candidate = {
          name: name.toLowerCase(),
          args: argsText ? argsText.split(/\s+/u) : [],
          argsText,
          text: `/${name}${argsText ? ` ${argsText}` : ''}`,
          index: slash,
        }
        if (!best || candidate.index < best.index) best = candidate
        break
      }
    }
    return best
  }
  const dispatchCommand = async (ev, match) => {
    const def = kernel.commands.get(match.name)
    if (!def) return false
    ev._scratch ||= Object.create(null)
    ev._scratch.command = match
    ev._scratch.commandSourceText = String(ev.text || '')
    // 统一给现有 handler 一个标准的 `/命令 参数` 视图；这样插件不必各自解析自然前缀。
    ev.text = match.text
    ev.stopReason = '' // 清掉唤醒阶段的「没被叫到」标记，由命令自己决定停不停
    const permission = def.permission ?? 'any'
    if (permission !== 'any' && (permission !== 'master' || ev.sender?.isMaster !== true)) {
      ev.stopped = true
      ev.stopReason = `commands:${match.name}`
      await deliver(ev.chatKey, permission === 'master' ? '🙅 这个命令只有主人能用' : '🙅 这个命令的权限配置无效，暂不可用')
      return true
    }
    if (def.background === true) {
      ev.stopped = true
      ev._scratch.commandJob = Promise.resolve(def.handler(ev, match.args)).catch((e) => {
        log.error(`命令 /${match.name} 处理失败: ${e.stack || e.message}`)
      })
      return true
    }
    await def.handler(ev, match.args)
    return true
  }
  // 一套识别、一个入口：只有本轮确实在叫本机器人（@、引用本机、唤醒词；私聊恒真）才识别命令，
  // 命令出现在正文哪个位置都行（`/draw 一只猫`、`小助手，帮我 /draw 一只猫`）。
  // 没被叫到的群消息不扫描，免得别人聊到「/draw 怎么用」就被当成命令执行。
  pipeline.use('wake', async (ev) => {
    if (ev.stopped || ev._scratch?.notice || !ev.wake) return
    const match = findCommand(ev.text)
    if (!match) return
    await dispatchCommand(ev, match)
  }, { order: 100, pluginId: 'kernel:commands' })

  async function attachGroupContext(ev, ctxCount) {
    const detail = await dsh.fetchGroupContextDetailed(ev, ctxCount)
    if (ev._scratch.resetSignal?.aborted) return
    applyGroupContext(ev, detail)
    if (detail.forMergedIds) ev._scratch.groupContextView = { select: detail.forMergedIds, block: ev.historyBlock }
  }

  function applyGroupContext(ev, { block, images, cursor }) {
    ev.historyBlock = block.replace(/^\n+/, '')
    if (runtime.outbound?.groupContextImages === true && images.length) ev._scratch.contextImages = images
    else delete ev._scratch.contextImages
    ev._scratch.contextCursor = cursor
  }

  function readQuotedMessage(ev) {
    const id = ev.replyToId
    const cached = ev._scratch.quotedMessage
    if (cached && cached.id === id) return cached.task
    const task = Promise.resolve().then(() => onebot.msgById(id))
    // 唤醒或门禁可能让这条事件不再需要引用，提早发出的查询也要回收异常。
    task.catch(() => {})
    ev._scratch.quotedMessage = { id, task }
    return task
  }

  /** 聊天与命令共用引用反查；命令取不到引用时不静默重画。 */
  async function attachQuotedMessage(ev, { required = false } = {}) {
    if (!ev.replyToId || ev._scratch.quoteText) return
    try {
      const qMsg = await readQuotedMessage(ev)
      if (!qMsg) throw new Error('被引用的消息读取失败，请重新发送图片后再试')
      const parsed = extractText(qMsg.message ?? qMsg.raw_message ?? '', onebot.selfId)
      const qSender = senderNameOf(qMsg.sender, qMsg.sender?.user_id ?? qMsg.user_id)
      const imgTag = parsed.images?.length ? ` [被引图×${parsed.images.length}]` : ''
      ev._scratch.quoteText = `[${qSender}(QQ:${qMsg.sender?.user_id ?? qMsg.user_id ?? '?'})]: ${parsed.text || '[媒体/富文本]'}${imgTag}`
      if (parsed.images?.length) ev.images.push(...parsed.images)
    } catch (e) {
      if (required) throw e
      // 普通聊天保持原有降级：引用反查失败不阻塞本轮。
    }
  }

  // ── 内置管线钩子 2：before-turn 补齐群聊增量上文、引用消息与多模态识图缩放 ──────────
  pipeline.use('before-turn', async (ev) => {
    if (ev.stopped || !ev.wake) return
    // 0. 私聊语音 → 转文字：请求先发出去，和下面的引用/转发反查并行，末尾再取结果
    const voiceJob = ev._scratch.voiceJob ?? transcribePrivateVoice(ev)
    // 1. 增量群上文（/history 命令已经填过 historyBlock 时不再覆盖）
    const ctxCount = Number(runtime.outbound?.groupContextCount ?? runtime.groupContextCount ?? 5)
    if (ev.isGroup && !ev.historyBlock && ctxCount > 0) {
      try {
        await attachGroupContext(ev, ctxCount)
      } catch (e) { log.warn(`拉取群上文失败: ${e.message}`) }
    }
    if (disposed || ev._scratch.resetSignal?.aborted) return
    // 2. 引用消息正文与被引图反查（供 buildPromptText 的 quoteText 与识图使用）
    await attachQuotedMessage(ev)
    // 2.5 合并转发：正文要在这一步再取一次（get_forward_msg）。
    // 只在**这条消息真要进模型**（ev.wake 已有）时取，避免给每条消息都打接口。
    //
    // ⚠️ 关键：QQ 里「发转发」和「@它」**必然是两条消息**（客户端限制），第二条只能引用第一条。
    //    before-turn 跑在"@它"那条上，它的 _scratch.forwards 是空的 —— 转发 id 在被引消息里。
    //    所以这里必须**反查一次被引消息**把 forwards 挖出来。
    // forwards 现在是 [{ id, content }]：content 是协议端在 get_msg 里已经内联好的转发正文
    // （真机上 get_forward_msg(id) 常直接失败："消息已过期或者为内层消息"，所以内联才是主路径）
    let fwdItems = Array.isArray(ev._scratch?.forwards) ? ev._scratch.forwards : []
    if (ev.wake && !fwdItems.length && ev.replyToId) {
      try {
        const qMsg = await readQuotedMessage(ev)
        const qParsed = qMsg ? extractText(qMsg.message ?? qMsg.raw_message ?? '', onebot.selfId) : null
        if (qParsed?.forwards?.length) fwdItems = qParsed.forwards
      } catch (e) {
        log.debug(`反查被引消息失败（不影响本轮）: ${e.message}`)
      }
    }
    if (ev.wake && fwdItems.length) {
      const parts = []
      for (const item of fwdItems.slice(0, 2)) {   // 一条消息最多两条转发
        // ① 先用已经内联好的正文（主路径，省一次接口且更可靠）
        let rendered = renderForward(Array.isArray(item?.content) ? { content: item.content } : null)
        // ② 内联没有才回退请求（有些来源确实只给 id）
        if (!rendered && item?.id) {
          try {
            const fwd = await onebot.getForwardMsg(item.id)
            rendered = fwd ? renderForward(fwd) : ''
          } catch (e) {
            log.warn(`取合并转发失败（id=${item.id}）: ${e.message}`)
          }
        }
        parts.push(rendered || '（这条转发的内容取不到）')
      }
      if (parts.length) ev.hint.push(`[合并转发内容（原文，按条分隔）]\n${parts.join('\n---\n')}`)
    }

    // 3. 私聊语音：转成了就把 `[语音]` 换成带文字的占位；没转成保持原样（模型自己问一句）
    const voiceText = await voiceJob
    if (voiceText) ev.text = markVoiceText(ev.text, voiceText)

    // 图片描述（含被引图）已齐；实际读图延后到合批完成后的 runTurn，避免下载未成轮/被排除的尾图。
  }, { order: 50, pluginId: 'kernel:context' })

  /**
   * 私聊语音转文字（协议端 `get_ptt_text` = QQ 自带识别，零成本、不落盘）。
   * 只在私聊做：群聊语音多数跟它无关，每条都转会把协议端打慢。
   * 返回 '' = 不转/转不出来 —— 正文保留 `[语音]` 让模型自然问一句，不替它编话术。
   * 控制台「私聊语音转文字」关掉时直接跳过（接口抽风/变慢时的退路）。
   */
  async function transcribePrivateVoice(ev) {
    if (ev.isGroup || !ev.records?.length) return ''
    if (runtime.outbound?.voiceToText === false) return ''
    if (typeof onebot.pttText !== 'function') return ''
    try { return (await onebot.pttText(ev.messageId)) || '' }
    catch (e) { log.debug(`语音转写失败: ${e.message}`); return '' }
  }

  /** 把正文里的第一个 `[语音]` 换成带转写文字的占位；没有占位就补在末尾。 */
  function markVoiceText(text, voiceText) {
    const marked = `[语音·文字]${voiceText}`
    const raw = String(text || '')
    return raw.includes('[语音]') ? raw.replace('[语音]', marked) : `${raw}${marked}`
  }

  /**
   * 一张入站图（`{url,file}`）→ 原始字节。协议端溯源失败就试原始 URL；取不到返回 null。
   * 事件图与群上文图共用这一份，避免两套下载逻辑。
   */
  async function readIncomingImageBytes(im, limits) {
    const file = String(im?.file || '')
    const url = String(im?.url || '')
    if (!file && !url) return null
    let buf = null
    if (file && fs.existsSync(file) && fs.statSync(file).isFile()) {
      buf = await readLocalBytes(file, limits)
    } else if (file && typeof onebot.getFile === 'function') {
      try {
        const info = await onebot.getFile(file)
        if (disposed) return null
        if (info?.file && fs.existsSync(info.file) && fs.statSync(info.file).isFile()) {
          buf = await readLocalBytes(info.file, limits)
        } else if (info?.url && /^https?:\/\//.test(info.url)) buf = await fetchBytes(info.url, limits)
      } catch (e) { log.debug(`图片协议溯源失败，尝试原始URL: ${e.message}`) }
    }
    if (!buf && /^https?:\/\//.test(url)) buf = await fetchBytes(url, limits)
    if (disposed) return null
    return buf?.length ? buf : null
  }

  /** 图片字节 → DSH 图像块 + 落盘路径（缩放/压缩后写临时文件，供生图当参考图用）。 */
  async function imagePartFromBytes(buf, opts) {
    const shrunk = await shrinkImageForModel(buf, opts)
    if (disposed) return null
    const mediaType = detectImageMediaType(shrunk)
    const ext = mediaType === 'image/png' ? 'png' : mediaType === 'image/gif' ? 'gif' : mediaType === 'image/webp' ? 'webp' : 'jpg'
    const tmpPath = tmp.file('incoming', `.${ext}`)
    fs.writeFileSync(tmpPath, shrunk)
    return { part: { mediaType, data: shrunk.toString('base64'), name: 'qq-image' }, path: tmpPath, bytes: shrunk.length }
  }

  /** 聊天与命令唯一读图入口；required 模式不允许漏图后继续生成。 */
  async function loadEventImages(ev, { required = false } = {}) {
    const sources = Array.isArray(ev._scratch?.mergedImageEvents) ? ev._scratch.mergedImageEvents : [ev]
    const contextImages = Array.isArray(ev._scratch?.contextImages) ? ev._scratch.contextImages : []
    const parts = []
    const paths = []
    const seenPaths = new Set()
    // 同一张图（url/file 相同）只入站一次：引用图与上文图可能指向同一条消息。
    const seenSources = new Set()
    const eventAttribution = []
    const contextAttribution = []
    const append = (part, imagePath, source, ctx = false) => {
      if (!part?.data || !part?.mediaType) return
      const local = imagePath ? path.resolve(String(imagePath)) : ''
      if (local && seenPaths.has(local)) return
      if (local) seenPaths.add(local)
      parts.push(part)
      paths.push(imagePath ? String(imagePath) : null)
      const sender = source.sender || {}
      const attrs = `图片${parts.length} 对应${ctx ? '上文消息' : '消息'}发送者 ${senderNameOf(sender, sender.qq) || '未知发送者'}(QQ:${sender.qq ?? '?'})，消息ID:${source.messageId ?? '-'}`
      if (ctx) contextAttribution.push(attrs)
      else eventAttribution.push(`${attrs}（含引用图时不代表原作者）`)
    }
    // 有界读图共用 media-bytes：单张最多20MiB，网络15秒；失败只跳过该图。
    const limits = { maxBytes: 20 * 1024 * 1024, timeoutMs: 15000 }
    const sourceKey = (im) => String(im?.url || im?.file || '').trim()
    for (const source of sources) {
      if (disposed) return
      if (Array.isArray(source.imageParts) && source.imageParts.length) {
        source.imageParts.forEach((part, i) => append(part, source.imagePaths?.[i], source))
        continue
      }
      for (const im of Array.isArray(source.images) ? source.images : []) {
        if (disposed) return
        const key = sourceKey(im)
        if (key && seenSources.has(key)) continue
        if (key) seenSources.add(key)
        try {
          const buf = await readIncomingImageBytes(im, limits)
          if (!buf) {
            if (required) throw new Error('参考图片读取失败，请重新发送图片后再试')
            continue
          }
          const made = await imagePartFromBytes(buf)
          if (!made) {
            if (required) throw new Error('参考图片处理已中止')
            return
          }
          append(made.part, made.path, source)
        } catch (e) {
          if (required) throw e
          log.warn(`入站图片处理失败: ${e.message}`)
        }
      }
    }
    // 群聊上文图：只在配置开启时由 before-turn 写入 contextImages；小图档（长边≤768）省 token。
    for (const im of contextImages) {
      if (disposed) return
      const key = sourceKey(im)
      if (key && seenSources.has(key)) continue
      if (key) seenSources.add(key)
      try {
        const buf = await readIncomingImageBytes(im, limits)
        if (!buf) continue
        const made = await imagePartFromBytes(buf, { maxSide: CONTEXT_IMAGE_MAX_SIDE, quality: 85 })
        if (!made) return
        append(made.part, made.path, im, true)
      } catch (e) { log.warn(`上文图片处理失败: ${e.message}`) }
    }
    if (disposed) return
    ev.imageParts = parts
    ev.imagePaths = paths
    if (sources.length > 1 && eventAttribution.length) ev.hint.push(`[合批图片对应：${eventAttribution.join('；')}]`)
    if (contextAttribution.length) {
      ev.hint.push(`[上文图片对应：${contextAttribution.join('；')}]`)
      log.info(`[群聊上文] 图片入站 ${contextAttribution.length} 张（长边≤${CONTEXT_IMAGE_MAX_SIDE}px）`)
    }
  }

  // ── 原生工具注册：必须 inject 后再注册（受限 ctx 的坑，见文件头纪律 3） ──
  // 后台任务（群记忆积累）允许调用的工具白名单：只有「提交结果」型的 memory_append。
  // 这样后台会话能结构化提交数据，但调不到 send_message / 生图 / bash 等（防误发、防乱动系统）。
  const MAINT_ALLOWED_TOOLS = new Set(['memory_append'])
  const prefix = String(runtime.toolPrefix || 'mcp__qq__')

  /**
   * 本地图片 → DSH 附件引用（工具结果附图用，模型能直接看到）。
   * 附件服务不可用、读不出或存不进 → null：调用方退回只给路径，绝不因此让工具报错。
   */
  async function attachImageFile(file) {
    const target = String(file || '').trim()
    if (!target) return null
    let attachments = null
    try { attachments = ctx.get('attachments') } catch { attachments = null }
    if (!attachments || typeof attachments.saveImage !== 'function') return null
    const data = fs.readFileSync(target)
    return await attachments.saveImage({ data, mediaType: detectImageMediaType(data), name: path.basename(target) })
  }

  /**
   * 工具返回 `imageFile`（本地图片路径）时：存成附件，把 `image` 引用随结果一起交给模型。
   * 失败只记一行 warn 并去掉该字段，其余结果原样返回（附图是增强，不是工具成功的前提）。
   */
  async function withToolImage(toolName, result) {
    if (result === null || typeof result !== 'object' || Array.isArray(result)) return result
    if (typeof result.imageFile !== 'string') return result
    const { imageFile, ...rest } = result
    try {
      const image = await attachImageFile(imageFile)
      if (image) {
        log.info(`[工具] ${toolName} 结果附图 (${image.bytes}B, ${image.width || '?'}x${image.height || '?'})`)
        return { ...rest, image }
      }
      log.warn(`[工具] ${toolName} 结果附图跳过（附件服务不可用），只返回路径`)
    } catch (e) {
      log.warn(`[工具] ${toolName} 结果附图失败，只返回路径: ${e.message}`)
    }
    return rest
  }

  ctx.inject(['tools'], (child) => {
    const tools = child.tools
    for (const [toolName, def] of kernel.toolDefs) {
      try {
        tools.register(defineTool({
          name: `${prefix}${toolName}`,
          description: def.description,
          parameters: def.parameters ?? {},
          output: {
            // DSH JSON Schema 子集要求 object 根必须显式声明 additionalProperties: true/false
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => toolResultContent(value),
          },
          async execute(args, exec) {
            if (disposed) throw new Error('QQ 插件已卸载，不能执行工具')
            const sessionId = String(exec?.agent?.session?.id || '')
            const isMaint = kernel.maintSessionIds.has(sessionId)
            const mappedChatKey = sessionId ? dsh.findChatKeyBySession(sessionId) : null
            if (!isMaint && !mappedChatKey) {
              throw new Error('此会话不属于当前 QQ 插件，不能执行 QQ 工具')
            }
            // 工具守卫（两道）：
            // ① 后台任务会话（群记忆积累等）只允许 memory_append（提交群记忆要点），其它工具一律拒；
            // ② memory_append 反过来只允许后台任务会话调，普通 QQ 会话调不到（不让它顺手改记忆）。
            if (isMaint && !MAINT_ALLOWED_TOOLS.has(toolName)) {
              throw new Error(`后台任务只允许调用 ${[...MAINT_ALLOWED_TOOLS].join('/')}（提交群记忆要点），不要调用其它工具`)
            }
            if (!isMaint && MAINT_ALLOWED_TOOLS.has(toolName)) {
              throw new Error('这个工具只能由后台任务调用（普通会话不需要）')
            }
            // 普通会话的 target 只能指向其映射会话；当前没有 active turn 也不能借模型参数跨线。
            // 先归一 target，再解析回合上下文，避免错误 target 命中另一条线的 activeTurns。
            let callArgs = args
            if (!isMaint) {
              if (typeof args?.target === 'string' && args.target !== mappedChatKey) {
                log.warn(`[工具] ${toolName} 的 target=${args.target} 与会话 ${mappedChatKey} 不一致 → 按会话纠正`)
                callArgs = { ...args, target: mappedChatKey }
              }
            }
            // 没有 target 的工具也必须按当前映射线校验 ALS，不能继承另一条线的旧上下文。
            const turnTarget = !isMaint ? mappedChatKey : callArgs?.target
            const turnCtx = resolveToolTurn(exec, turnTarget)
            return withToolImage(toolName, await turnStore.run(turnCtx, () => def.execute(callArgs, exec)))
          },
        }))
      } catch (e) {
        log.error(`注册工具 ${toolName} 失败: ${e.message}`)
      }
    }
    log.info(`已注册 ${kernel.toolDefs.size} 个原生工具（前缀 ${prefix}）`)
  })

  // ── 轮次上下文：回合边界与输入身份分开 ───────────────────────
  // prompt 只是 admission；turn/start 没有输入身份，绝不能 shift QQ 队首。
  // 每次提交预先登记 requestId，只有真实 user/message.source.rpcId 才绑定。
  // GUI / 后台 / 被取消的输入不会消耗另一条 QQ pending；每个 start 清旧上下文。
  const holdTurnSession = (sessionId, turnCtx) => {
    if (sessionId) kernel.turnBySession.set(String(sessionId), turnCtx)
  }
  const holdActiveTurn = (chatKey, turnCtx) => kernel.activeTurns.set(chatKey, turnCtx)

  // ── DSH 回合与上下文的绑定 ──────────────────────────────────
  const boundTurnHooks = new Set()
  const runningTurnNumbers = new Map() // sessionId → 当前 data.turn（不是 QQ 队列位置）
  const pushPendingTurn = (sessionId, turnCtx) => {
    const key = String(sessionId || '')
    if (!key) return
    const q = kernel.pendingTurns.get(key) || []
    q.push(turnCtx)
    kernel.pendingTurns.set(key, q)
  }
  const removePendingTurn = (sessionId, turnCtx) => {
    const key = String(sessionId || '')
    const q = kernel.pendingTurns.get(key)
    if (!q) return
    const i = q.indexOf(turnCtx)
    if (i >= 0) q.splice(i, 1)
    if (!q.length) kernel.pendingTurns.delete(key)
  }
  const hasPendingTurn = (chatKey) => {
    for (const q of kernel.pendingTurns.values()) {
      for (const t of q) if (String(t.chatKey) === String(chatKey)) return true
    }
    return false
  }
  const inputRequestId = (message) => message?.source?.kind === 'user'
    && typeof message.source.rpcId === 'string' ? message.source.rpcId : null
  function bindTurnHooks(sessionId) {
    const key = String(sessionId || '')
    if (!key || boundTurnHooks.has(key)) return
    boundTurnHooks.add(key)
    dsh.onTurnStart(key, (event) => {
      clearRunningTurn(key)
      // 无合法 turn 的事件不能建立输入归属；不做生产 FIFO 兼容。
      runningTurnNumbers.delete(key)
      if (Number.isSafeInteger(event?.data?.turn)) runningTurnNumbers.set(key, event.data.turn)
    })
    dsh.onInput(key, (event) => bindRunningInput(key, event.data))
    dsh.onQueueDiscard(key, (message) => {
      const requestId = inputRequestId(message)
      if (!requestId) return
      const turnCtx = kernel.pendingTurns.get(key)?.find((t) => t.requestId === requestId)
      if (!turnCtx) return
      removePendingTurn(key, turnCtx)
      log.debug(`inbox/discarded 清理 ${key} → ${turnCtx.chatKey}#${turnCtx.triggerMsgId ?? '-'}`)
    })
    dsh.onTurnEnd(key, (event) => {
      // 晚到/重复的旧 end 不能清掉新回合。
      if (!runningTurnNumbers.has(key) || event?.data?.turn !== runningTurnNumbers.get(key)) return
      clearRunningTurn(key)
      runningTurnNumbers.delete(key)
    })
  }
  function bindRunningInput(sessionId, message) {
    const key = String(sessionId || '')
    if (!runningTurnNumbers.has(key)) return
    const requestId = inputRequestId(message)
    // 系统 runtime-context / 用户提问回复等非 user 来源不覆盖已绑定输入。
    if (message?.source?.kind !== 'user') return
    const turnCtx = requestId ? kernel.pendingTurns.get(key)?.find((t) => t.requestId === requestId) : null
    if (!turnCtx || turnCtx.resetSignal?.aborted) {
      // GUI 的真实 user/message 不得继承本轮此前输入的 QQ 引用上下文。
      clearRunningTurn(key)
      return
    }
    removePendingTurn(key, turnCtx)
    clearRunningTurn(key)
    turnCtx._turnStarted = true
    turnCtx.dshTurn = runningTurnNumbers.get(key)
    holdTurnSession(key, turnCtx)
    holdActiveTurn(turnCtx.chatKey, turnCtx)
    log.debug(`user/message 绑定 ${key}:${turnCtx.dshTurn} → ${turnCtx.chatKey}#${turnCtx.triggerMsgId ?? '-'}`)
  }
  function clearRunningTurn(sessionId) {
    const key = String(sessionId || '')
    const turnCtx = kernel.turnBySession.get(key) || null
    if (turnCtx) {
      kernel.turnBySession.delete(key)
      if (kernel.activeTurns.get(turnCtx.chatKey) === turnCtx) kernel.activeTurns.delete(turnCtx.chatKey)
      log.debug(`回合上下文清理 ${key} → ${turnCtx.chatKey}#${turnCtx.triggerMsgId ?? '-'}`)
    }
  }

  // 私聊主动轮每个异步边界之后复查：只认当前配置目标与已连接的协议端。
  const privateProactiveAllowed = (chatKey) => {
    const health = onebot.health()
    return !disposed && configReady && pacing.proactiveEnabled()
      && pacing.allowedPrivateIds().includes(String(chatKey).slice(8))
      && health.linked === true && health.stale !== true
      && health.qqLoggedIn !== false && health.qqReceiveGood !== false
  }
  const privateCandidateCurrent = (ev) => privateProactiveAllowed(ev.chatKey)
    && Number(state.get(ev.chatKey).arrivalSequence || 0) === Number(ev._scratch.proactiveArrivalSequence || 0)
  const groupCandidateAllowed = (ev) => !disposed && configReady && pacing.proactiveEnabled()
    && pacing.allowedGroupIds().includes(String(ev.groupId))
    && (ev.wake.kind === 'continuation' ? pacing.config.reply.continuation.enabled
      : ev.wake.reason !== 'silence' || pacing.config.reply.silenceEnabled)
  const checkGroupProactive = async (ev) => groupCandidateAllowed(ev)
    && await pipeline.checkGate(ev) && groupCandidateAllowed(ev)
  const checkPrivateProactive = async (ev) => {
    if (!privateCandidateCurrent(ev)) return false
    ev.sender.isMaster = String(ev.sender.qq) === String(kernel.adminQq)
    if (!await pipeline.checkGate(ev)) return false
    // pre-gate 插件可能改写 isMaster；主动身份只信实例配置的目标，不借合成发言提权。
    ev.sender.isMaster = String(ev.sender.qq) === String(kernel.adminQq)
    if (ev.turnCtx) ev.turnCtx.isMaster = ev.sender.isMaster
    return privateCandidateCurrent(ev)
  }

  // ── 入站：一条消息走完全部阶段，末端交给 agent ───────────────
  // 准入不挂 ALS。DSH 的长生命周期 agent 循环不应继承某一条 QQ 消息的上下文。
  const runTurn = async (ev) => {
    const signal = ev._scratch.resetSignal
    const isCurrent = () => !disposed && !signal?.aborted
    if (!isCurrent() || ev.stopped || !ev.wake) return
    if (isAutonomousKind(ev.wake.kind) && (pacing.isQuietTime() || (ev.isGroup && !groupCandidateAllowed(ev)))) return
    if (ev._scratch?.privateProactive && !privateCandidateCurrent(ev)) return
    // 第二道防线：chatKey 必须是 group:<数字> / private:<数字>。异常事件（如无身份的 notice）
    // 曾造出 `private:undefined` 会话；到这里一律丢弃并留一行错误日志，绝不建会话。
    if (!/^(group|private):\d{1,12}$/.test(String(ev.chatKey || ''))) {
      const notice = ev._scratch?.notice
      log.error(`丢弃非法 chatKey 的入站：chatKey=${JSON.stringify(ev.chatKey)}`
        + `${notice ? ` notice=${notice.type}/${notice.subType}` : ''}（不建会话、不进模型）`)
      return
    }
    const turnCtx = ev.turnCtx = createTurnContext(ev)
    turnCtx.resetSignal = signal
    turnCtx._forceReplyTo = ev._scratch.forceReplyTo
    // 连续对话的起点：只有"真人唤醒"才会登记链（pacing 内部还会再按 wake.kind 过滤一次）
    pacing.noteWake(ev)
    turnCtx.quoteAfterMsgs = Number(runtime.outbound?.quoteAfterMsgs ?? 3)
    turnCtx._turnStarted = false

    let sessionId = ''
    try {
      await loadEventImages(ev)
      if (!isCurrent()) return
      // 当前回合图像只信 loadEventImages 已落盘的 incoming 快照；不把整个系统临时目录放进生图白名单。
      turnCtx.imagePaths = [...new Set((ev.imagePaths || []).filter((file) => typeof file === 'string' && file.trim())
        .map((file) => { try { return fs.realpathSync(file) } catch { return '' } }).filter(Boolean))]
      sessionId = await dsh.ensureSession(ev.chatKey, ev.sender?.name || '')
      const makePrompt = (sid) => buildPromptText(ev, {
        greeted: greetedSessions.has(sid),
        quoteText: ev._scratch.quoteText || '',
        fileHint: ev._scratch.fileHint || '',
        proactiveMaxChars: pacing.config.reply.maxChars,
      })
      const submit = async (sid) => {
        if (!isCurrent()) return
        if (ev._scratch?.privateProactive && !await checkPrivateProactive(ev)) return false
        if (ev.isGroup && isAutonomousKind(ev.wake.kind) && !await checkGroupProactive(ev)) return false
        if (!isCurrent() || quietBlocksTurn(turnCtx)) return false
        turnCtx.sessionId = sid
        turnCtx.requestId = randomUUID()
        turnCtx.promptText = makePrompt(sid)
        bindTurnHooks(sid)
        pushPendingTurn(sid, turnCtx)
        await dsh.prompt(sid, turnCtx.promptText, ev.imageParts, turnCtx.requestId, signal)
        return true
      }
      try {
        if (!await submit(sessionId)) return
      } catch (e) {
        // 会话被彻底清理（删了会话目录）→ 映射已失效：删映射、建新会话、重试一次
        if (!isCurrent()) return
        if (!isSessionGone(e) || typeof dsh.forgetSession !== 'function') throw e
        log.warn(`会话 ${sessionId} 已不存在（可能被彻底清理），删映射重建后重试 (${ev.chatKey})`)
        removePendingTurn(sessionId, turnCtx)
        dsh.forgetSession(ev.chatKey)
        sessionId = await dsh.ensureSession(ev.chatKey, ev.sender?.name || '')
        if (!await submit(sessionId)) return
      }
      if (!isCurrent()) {
        if (signal?.aborted) await dsh.cancel(sessionId)
        return
      }
      const cursor = ev._scratch.contextCursor
      if (cursor) {
        const st = state.get(ev.chatKey)
        st.lastContextId = cursor.id
        st.lastContextTime = cursor.time
        st.lastContextTimeIds = cursor.timeIds
      }
      greetedSessions.add(sessionId)
      dsh.syncSessionTitles?.().catch(() => {})
      log.debug(`turn 已提交 ${ev.chatKey} → ${sessionId}`)
    } catch (e) {
      // prompt 没提交成功：这一轮不会发生，清掉 pending（还没到 turn/start）
      if (!turnCtx._turnStarted) {
        removePendingTurn(sessionId, turnCtx)
      }
      if (!isCurrent()) return
      log.error(`提交 agent 失败 (${ev.chatKey}): ${e.message}`)
      // 兜底也必须走 deliver（强制脱敏 + 留档）—— 根治旧实现错误裸发漏脱敏的 bug！
      // 主动接话轮是"自己找话"，出错时**静默**（群里没人在等它，别突然冒一句「出错了」）。
      if (ev._scratch?.silentFailure) log.warn(`[主动接话] 本轮失败（已静默）: ${e.message}`)
      else await deliver(ev.chatKey, '⚠️ 暂时无法处理这条消息，请稍后再试。', { turnCtx }).catch(() => {})
    }
    // ⚠️ 不能在 finally 里 pop 锚/清上下文：prompt admission 时模型还没跑，
    //    真正的清理在 turn/end 回调（clearRunningTurn）。
  }

  const beforeTurn = (ev) => inboundEvent.run(ev, () => pipeline.runStage('before-turn', ev))

  // 封批时同步排准入队。逐条准备原消息，合并后的正文和图片再一起交给 DSH。
  function prepareBatch(events, merge) {
    const { chatKey, _scratch: { resetSignal } } = events[0]
    const st = state.get(chatKey)
    const hasWake = events.some((ev) => ev.wake)
    if (hasWake) st.pendingAdmissions += 1
    const unabsorbed = []
    const task = state.serialize(chatKey, async () => {
      const ready = []
      for (const ev of events) {
        if (disposed || ev._scratch.resetSignal.aborted) return
        if (!ev._scratch.beforeTurnDone) await beforeTurn(ev)
        if (disposed || ev._scratch.resetSignal.aborted) return
        if (!ev.stopped) ready.push(ev)
      }
      const firstWake = ready.findIndex((ev) => ev.wake)
      unabsorbed.push(...(firstWake < 0 ? ready : ready.slice(0, firstWake)))
      if (firstWake < 0) return
      const sources = ready.slice(firstWake)
      const ev = merge(sources)
      const view = ev._scratch.groupContextView
      if (view && sources.length !== events.length && ev.historyBlock === view.block) {
        applyGroupContext(ev, view.select(ev._scratch.mergedIds))
      }
      delete ev._scratch.groupContextView
      await runTurn(ev)
    })
    return task.finally(() => {
      if (hasWake && !resetSignal.aborted) st.pendingAdmissions -= 1
    }).then(() => {
      if (disposed) return
      for (const ev of unabsorbed) {
        if (!ev._scratch.resetSignal.aborted) pacing.consider(ev)
      }
    })
  }

  // ── 主动接话：没入站也能起一轮候选（走正规管线语义，出站不 @ 不引用由 decorate 钩子硬挡） ──
  const runProactiveTurn = async ({ chatKey, groupId, reason, humanMsgs, quoteTo, silenceMs, unanswered }) => {
    if (disposed || pacing.isQuietTime()) return
    const target = /^(group|private):(\d{1,12})$/.exec(String(chatKey || ''))
    if (!target) return
    const isGroup = target[1] === 'group'
    const isContinuation = isGroup && reason === 'continuation'
    if (!isGroup && !privateProactiveAllowed(chatKey)) return
    const ev = createEvent({
      chatKey, isGroup, groupId: isGroup ? (groupId ?? target[2]) : null,
      messageId: null,
      sender: { qq: isGroup ? 0 : Number(target[2]), name: '', card: null,
        isMaster: !isGroup && target[2] === String(kernel.adminQq) },
      text: '', time: Date.now(),
    })
    ev.wake = { kind: isContinuation ? 'continuation' : 'proactive', reason }
    ev._scratch.silentFailure = true
    ev._scratch.resetSignal = state.get(chatKey).resetController.signal
    if (!isGroup) {
      ev._scratch.privateProactive = true
      // 真人消息改变语境后放弃旧候选；由其正常入站回合回复，不抢在旁边再主动一句。
      ev._scratch.proactiveArrivalSequence = Number(state.get(chatKey).arrivalSequence || 0)
    }
    const checkCandidate = isGroup ? checkGroupProactive : checkPrivateProactive
    if (!await checkCandidate(ev)) return
    ev._scratch.proactiveContext = { humanMsgs, silenceMs, unanswered }
    // 私聊候选准备期间仍允许真人进站，候选失效时由真人的回合接管。
    if (!isGroup) {
      await beforeTurn(ev)
      if (!privateCandidateCurrent(ev)) return
      ev._scratch.beforeTurnDone = true
    }
    if (disposed || ev.stopped || ev._scratch.resetSignal.aborted || pacing.isQuietTime() || pacing.busy(chatKey)) return
    if (isContinuation && quoteTo) ev._scratch.forceReplyTo = Number(quoteTo) || null
    log.info(`[${isContinuation ? '连续对话' : '主动接话'}] ${chatKey} 候选入站（${isContinuation ? '续聊检查' : reason === 'silence' ? '冷场找话' : '话题合适'}）→ 交模型判断接不接`)
    return prepareBatch([ev], () => ev)
  }
  pacing.start({
    onProactiveTurn: runProactiveTurn,
    isBusy: (chatKey) => state.get(chatKey).pendingAdmissions > 0
      || kernel.activeTurns.has(String(chatKey)) || hasPendingTurn(String(chatKey)),
  })

  // 冷场判据的"起点"：开机时把每个允许主动接话的群的**最后一条消息时间**播种进 ChatState。
  // 否则重启后必须等群里有人说话才会进入冷场判定 —— 而"一直没人说话"恰恰是冷场要找话的情况。
  const seedProactiveBaseline = async () => {
    const groups = pacing.allowedGroupIds?.() ?? []
    for (const gid of groups) {
      try {
        const msgs = await onebot.groupHistory(gid, 1)
        const last = Array.isArray(msgs) ? msgs[msgs.length - 1] : null
        if (!last) continue
        const ts = Number(last.time) * 1000 || Date.now()
        state.get(`group:${gid}`).lastInboundAt = ts
        log.info(`[主动接话] 播种 ${gid}：最后一条消息 ${Math.round((Date.now() - ts) / 60000)} 分钟前`)
      } catch (e) {
        log.debug(`[主动接话] 播种失败 ${gid}: ${e.message}`)
      }
    }
  }
  seedProactiveBaseline().catch(() => {})
  kernel.seedProactiveBaseline = seedProactiveBaseline

  onebot.onEvent(async (raw) => {
    if (disposed) return
    const t0 = Date.now()
    let ev
    try {
      ev = normalizeEvent(raw, onebot.selfId, kernel.adminQq)
      if (ev) {
        const st = state.get(ev.chatKey)
        if (!ev._scratch?.notice) st.arrivalSequence = Number(st.arrivalSequence || 0) + 1
        ev._scratch.arrivalSequence = Number(st.arrivalSequence || 0)
      }
    } catch (e) {
      log.warn(`事件归一失败: ${e.message}`)
      return
    }
    if (!ev) return

    // 同群"本轮期间又插了几条"——出站要靠它决定要不要自动挂引用。
    // ⚠️ 只对真正的消息算：notice（入群/戳一戳…）没有 messageId，算进去会把未答复锚 +1、
    //    让下一轮误挂引用，也会刷新"群活跃"时间干扰主动接话。
    const isNoticeEvent = Boolean(ev._scratch?.notice)
    if (!isNoticeEvent) {
      pacing.noteInbound(ev)
      const active = kernel.activeTurns.get(ev.chatKey)
      if (active && ev.messageId !== active.triggerMsgId) active.arrivedDuringTurn += 1
      // 已 admission、还没 turn/start 的回合也要计数（它们还没被提升到 activeTurns）
      for (const q of kernel.pendingTurns.values()) {
        for (const t of q) {
          if (String(t.chatKey) === String(ev.chatKey) && ev.messageId !== t.triggerMsgId) t.arrivedDuringTurn += 1
        }
      }
    }

    const st = state.get(ev.chatKey)
    const ingressSignal = st.ingressController.signal
    ev._scratch.resetSignal = ingressSignal
    let admission
    try {
      // 两段都在首次 await 前占位。硬门禁按收包顺序放行，独立的引用查询可以重叠。
      const gate = state.serializeGate(ev.chatKey, async () => {
        if (disposed || ingressSignal.aborted) return
        await inboundEvent.run(ev, () => pipeline.runStage('pre-gate', ev))
        if (disposed || ev.stopped || ingressSignal.aborted || ev.replyToId == null) return
        // 已明确唤醒的命令按需反查。例如 /draw 忙碌时会先拒绝，再决定是否取参考图。
        if ((!ev.isGroup || ev.mentionedSelf) && findCommand(ev.text)) return
        readQuotedMessage(ev)
      })
      const ingress = state.serializeIngress(ev.chatKey, async () => {
        await gate
        if (disposed || ingressSignal.aborted) return
        ev._scratch.resetSignal = st.resetController.signal
        await inboundEvent.run(ev, () => pipeline.runToWake(ev, { gateChecked: true }))
        if (disposed || ev.stopped || ev._scratch.resetSignal.aborted) return
        if (ev.wake) {
          if (!ev.isGroup && ev.records?.length) ev._scratch.voiceJob = transcribePrivateVoice(ev)
          admission = pacing.submit(ev, runTurn, prepareBatch)
          const { callAck, resetSignal } = ev._scratch
          if (callAck) {
            delete ev._scratch.callAck
            // 等待槽或准入已登记。应答沿用当前事件的重置守卫，独立走出站。
            void inboundEvent.run(ev, callAck).catch((e) => {
              if (!disposed && !resetSignal.aborted) log.warn(`呼叫应答发送失败 (${ev.chatKey}): ${e.message}`)
            })
          }
        } else if (isNoticeEvent || !pacing.collect(ev)) {
          // 非唤醒消息的钩子也按封批顺序跑，收包回调不等前轮准入。
          void prepareBatch([ev], ([source]) => source).catch((e) => {
            log.error(`入站准备异常 (${ev.chatKey}): ${e.stack || e.message}`)
          })
        }
      })
      await ingress
      await (ev._scratch.commandJob ?? admission)
    } catch (e) {
      log.error(`入站处理异常 (${ev.chatKey}): ${e.stack || e.message}`)
    } finally {
      log.debug(`入站 ${ev.chatKey} 用时 ${Date.now() - t0}ms wake=${ev.wake?.kind ?? 'none'} stopped=${ev.stopped}`)
    }
  })

  // ── 健康快照 ─────────────────────────────────────────────────
  kernel.status = () => ({
    contractVersion: CONTRACT_VERSION,
    onebot: onebot.health(),
    dsh: dsh.health(),
    plugins: kernel.pluginDefs.map((p) => ({
      id: p.id, title: p.title, order: p.order, enabled: p.enabled, loaded: p.loaded, lastError: p.error,
    })),
    tools: [...kernel.toolDefs.keys()].map((k) => `${prefix}${k}`),
    commands: [...kernel.commands.keys()],
    proactive: pacing.stats(),
    config: { dataDir, configPath, toolPrefix: prefix, adminQq: kernel.adminQq, configReady, version: PACKAGE_VERSION },
  })

  // ── 控制面（admin/host.js 由工作流 B 提供；未就绪时只记 TODO，不挡内核） ──
  let adminHost = null
  const ADMIN_TODO = '控制面未就绪（admin/host.js 尚未提供）'
  try {
    const mod = await import('./admin/host.js')
    if (typeof mod.createAdminHost === 'function') {
      const host = await mod.createAdminHost({ ctx, kernel, configPath, dataDir, log: logFor('admin') })
      if (typeof host === 'function') adminHost = { dispose: host }
      else if (host && typeof host === 'object') adminHost = host
      if (adminHost) log.info('控制面已挂载（/qq-console RPC）')
    } else {
      log.warn(`admin/host.js 没有导出 createAdminHost（${ADMIN_TODO}）`)
    }
  } catch (e) {
    const isMissing = e?.code === 'ERR_MODULE_NOT_FOUND' && /admin[\\/]host\.js/.test(String(e.message))
    if (isMissing) log.warn(`[控制面] admin/host.js 尚未就绪（TODO：待控制面工作流提供）— RPC 控制台暂不可用`)
    else log.error(`[控制面] admin/host.js 加载失败: ${e.message}`)
  }
  // 与控制面契约一致：业务失败返回 {ok:false,error}，不 throw（compat-server / 测试直调都吃这个形状）
  const adminHandle = async (endpoint, payload) => {
    if (!adminHost?.handle) return { ok: false, error: ADMIN_TODO }
    try { return await adminHost.handle(endpoint, payload) } catch (e) { return { ok: false, error: String(e?.message || e) } }
  }
  // 兼容旧内部形态（同步取 schema / 读值 / 写值）：控制面就绪时直接复用它的实现
  kernel.adminSchema = () => (
    adminHost?.api?.schema ? adminHost.api.schema() : { ok: false, error: ADMIN_TODO }
  )
  kernel.adminRead = () => {
    if (!adminHost?.api?.schema) return { ok: false, error: ADMIN_TODO }
    const schema = adminHost.api.schema() || {}
    return Object.fromEntries((schema.controls || []).map((c) => [c.key, c.value]))
  }
  kernel.adminWrite = (key, value) => {
    if (!adminHost?.handle) throw new Error(ADMIN_TODO)
    return adminHost.handle('set', { key, value })
  }
  kernel.handleAdminRpc = adminHandle

  // ── 配置热重载（控制台写盘后调用；插件每轮回读 bot.cfg，所以原地同步即可） ──
  /**
   * 应用一份新配置。
   * 两种情形：
   *   · 配置完整 → 正常热应用，configReady=true；若此前是待配置模式则自动连接一次。
   *   · **只缺 adminQq**（新手先填协议端地址、后填主人 QQ 的中间态）→ 进入/保持待配置模式：
   *     其余配置（协议端地址/token、生图凭据、节奏…）**照常热应用**（否则「测试 OneBot 连接」会用旧地址），
   *     但 configReady=false、不自动连接；返回 `{ok:true,pending:true,...}` 而不是抛错。
   *     其它必填错误仍然抛。
   */
  const applyRuntimeConfigValue = async (next, nextRaw, { allowPending = true } = {}) => {
    const errs = validateConfig(next)
    const pending = errs.length > 0 && allowPending && errs.length === 1 && /adminQq/.test(String(errs[0]))
    if (errs.length && !pending) throw new Error('QQ 机器人配置校验失败：' + errs.join('；'))
    const wasReady = configReady
    configReady = !pending
    kernel.configReady = configReady
    if (pending) {
      log.warn('配置仍缺 adminQq：已先热应用其余配置（待配置模式），暂不连接 OneBot 协议端；'
        + '填好主人 QQ 后保存会自动连接。')
    }
    runtime = next
    if (nextRaw !== undefined) raw = nextRaw
    // 配置里没写 preset（或被清空）时，若内置 qq-chat 可用就自动补上（幂等）
    await syncPresetDefault()
    kernel.adminQq = Number(runtime.adminQq) || 0
    // 子插件配置原地同步（保持对象身份 → 插件 setup 时捕获的 bot.cfg 引用继续有效）
    for (const entry of discovered) {
      const nextCfg = buildPluginCfg(entry.plugin, runtime, dataDir, log)
      replaceInPlace(entry.cfg, nextCfg)
    }
    refreshKeywordTable()
    refreshPluginDefs()
    pacing.apply(runtime.pacing)
    deliver.configure({
      adminQq: kernel.adminQq,
      longForward: {
        threshold: runtime.outbound?.longForwardThreshold ?? 400,
        chunkSize: runtime.outbound?.longForwardChunkSize ?? 800,
        nodeName: runtime.outbound?.nodeName ?? '',
      },
      replyMaxLength: runtime.outbound?.replyMaxLength ?? 3000,
    })
    replaceInPlace(archiveCfg, runtime.archive || {})
    const nextImagegenCfg = discovered.find((d) => d.id === 'imagegen')?.cfg
    onebot.applyConfig?.({ ...runtime.onebot, ...avatarConfigOf(nextImagegenCfg) })
    // 工作区路径/名称可能被改过：按新值创建或复用（幂等），再让驱动绑到它
    const wsInfo = await ensureQqWorkspace({ quiet: true })
    await dsh.applyConfig?.({
      sessionsFile: runtime.dsh.sessionsFile,
      workspacePath: runtime.dsh.qqWorkspacePath,
      workspaceId: wsInfo?.id || kernel.qqWorkspace?.id || '',
      agentPreset: runtime.dsh.agentPreset,
      chatModelSelection: runtime.dsh.chatModelSelection ?? null,
    })
    // 路径快照同步（人设目录可能被控制台改过；其余项随 dataDir/配置派生）
    kernel.paths = {
      ...kernel.paths,
      workspaceDir: path.resolve(String(runtime.dsh?.qqWorkspacePath || '').trim() || dataDir),
      personaDir: path.resolve(String(discovered.find((d) => d.id === 'persona-voice')?.cfg?.personaDir || '').trim()
        || path.join(dataDir, 'personas')),
    }
    // 首次配置完成（待配置模式 → 已就绪）：按 bundle 引导项自动连接一次；失败只警告，控制台可手动重连
    if (!pending && !wasReady && bundleConfig.autoConnect !== false) {
      onebot.connect().catch((e) => log.warn(`配置就绪后自动连接协议端失败（可在控制台点「重新连接 OneBot」）: ${e.message}`))
    }
    return {
      ok: true,
      configReady,
      pending,
      ...(pending ? { pendingErrors: errs } : {}),
      adminQq: kernel.adminQq,
      plugins: kernel.pluginDefs.map((p) => ({ id: p.id, enabled: p.enabled, loaded: p.loaded })),
    }
  }
  /**
   * 控制台写盘后热应用：传 runtime 对象则直接用它（raw 快照按 runtime 近似）；
   * 不传/传的就是当前 runtime → 重新读盘（拿最新 raw + runtime）。
   */
  kernel.applyRuntimeConfig = async (nextRuntime) => {
    const useGiven = nextRuntime && nextRuntime !== runtime && nextRuntime.onebot && nextRuntime.adminQq !== undefined
    if (useGiven) return applyRuntimeConfigValue(nextRuntime, deepClone(nextRuntime))
    const reloaded = loadConfig({ dataDir: bundleConfig.dataDir, configPath: bundleConfig.configPath, createIfMissing: false })
    return applyRuntimeConfigValue(reloaded.runtime, reloaded.raw)
  }
  kernel.reloadConfig = async () => {
    const result = await kernel.applyRuntimeConfig()
    return { ok: true, configPath, dataDir, ...result }
  }
  Object.defineProperties(kernel, {
    runtime: { get: () => runtime, configurable: true },
    raw: { get: () => raw, configurable: true },
    archiveConfig: { get: () => archiveCfg, configurable: true },
  })

  // ── 控制台 action 端点会用的辅助能力 ─────────────────────────
  function detachLine(chatKey, origin) {
    const ordered = chatKey === origin?.chatKey
    state.resetLine(chatKey, { keepQueuedIngress: ordered })
    if (ordered) origin._scratch.resetSignal = state.get(chatKey).resetController.signal
    pacing.discard(chatKey)
    const sessionId = dsh.forgetSession(chatKey)
    if (sessionId) {
      clearRunningTurn(sessionId)
      kernel.pendingTurns.delete(sessionId)
      runningTurnNumbers.delete(sessionId)
      greetedSessions.delete(sessionId)
    }
    return sessionId
  }
  async function archiveResetSession(sessionId) {
    if (!sessionId) return false
    await dsh.cancel(sessionId)
    try {
      await dsh.archive(sessionId)
      return true
    } catch (e) {
      log.warn(`归档会话失败 (${sessionId}): ${e.message}`)
      return false
    }
  }
  kernel.resetLine = async (chatKey, origin) => {
    const sessionId = detachLine(chatKey, origin)
    return { sessionId, archived: await archiveResetSession(sessionId) }
  }
  kernel.clearAllLines = async (origin) => {
    const keys = new Set([...state.map.keys(), ...dsh.sessions.keys()])
    const sessionIds = new Set()
    let cleared = 0
    for (const key of keys) {
      const sid = detachLine(key, origin)
      if (sid) {
        cleared += 1
        sessionIds.add(sid)
      }
    }
    let archived = 0
    for (const sid of sessionIds) if (await archiveResetSession(sid)) archived += 1
    return { cleared, archived }
  }
  /** 控制台「测试入群欢迎」：把合成通知喂给所有入站订阅者（走真实管线，出站仍走 deliver）。 */
  kernel.simulateNotice = async (rawEvent) => {
    const handlers = [...(onebot.handlers || [])]
    return Promise.all(handlers.map((h) => h(rawEvent)))
  }
  kernel.reconnectNapcat = async () => {
    try { onebot.close() } catch { /* 已断开 */ }
    await onebot.connect()
    return onebot.health()
  }
  /**
   * 控制台「测试 OneBot 连接」：未连接直接给出原因；已连接用 `get_login_info` 实测一次（5s 超时），
   * 顺便刷新 selfId / 昵称。**不 throw**（端点契约要求业务失败返回 {ok:false,error}）。
   * @returns {Promise<{ok:boolean, linked:boolean, stale:boolean, lastFrameAgoMs:number|null,
   *   selfId:number|null, nickname:string|null, latencyMs?:number, error?:string}>}
   */
  kernel.checkOneBot = async () => {
    const t0 = Date.now()
    // 先主动查一次登录状态：协议端 WS 连着但 QQ 掉线时，只有 get_login_info 能发现
    const login = await onebot.checkLogin?.({ force: true }).catch((e) => ({ ok: null, error: e?.message || String(e) }))
    const health = onebot.health?.() || {}
    const base = {
      ok: false,
      linked: !!health.linked,
      stale: !!health.stale,
      lastFrameAgoMs: health.lastFrameAgoMs ?? null,
      selfId: onebot.selfId ?? null,
      nickname: onebot.selfNickname ?? null,
      qqLoggedIn: health.qqLoggedIn ?? null,
      qqLoginCheckedAt: health.qqLoginCheckedAt ?? null,
      qqLoginError: health.qqLoginError || '',
    }
    if (!base.linked) return { ...base, error: 'OneBot 未连接' }
    if (health.qqLoggedIn === false) {
      return {
        ...base,
        ok: false,
        error: `QQ 未登录或已掉线：${health.qqLoginError || login?.error || '协议端未返回登录账号'}`,
        latencyMs: Date.now() - t0,
      }
    }
    if (health.qqLoggedIn !== true) {
      return { ...base, ok: false, error: `无法确认 QQ 登录状态：${login?.error || health.qqLoginError || 'get_login_info 未返回账号'}`, latencyMs: Date.now() - t0 }
    }
    return { ...base, ok: true, linked: true, latencyMs: Date.now() - t0 }
  }

  /**
   * 检查配置的 agent preset 在宿主里是否存在（运维诊断/DSH 侧自检用）。
   * 读 `runtime.dsh.agentPreset`（每次现取，控制台改完热重载后自动生效）；
   * 宿主没有 agentPresets 服务时返回 exists:null 的提示，**不 throw**。
   * @returns {Promise<{ok:boolean, mode:'default'|'explicit', name:string,
   *   exists:boolean|null, presets:string[], detail:string}>}
   */
  kernel.checkAgentPreset = async () => {
    const name = String(runtime?.dsh?.agentPreset || '').trim()
    if (!name) {
      return { ok: true, mode: 'default', name: '', exists: true, presets: [], detail: '未指定 preset，使用 DSH 默认' }
    }
    const ids = await listPresetIds().catch(() => null)
    if (ids === null) {
      return { ok: true, mode: 'explicit', name, exists: null, presets: [], detail: '宿主未提供 agentPresets 服务，无法校验存在性' }
    }
    const exists = ids.includes(name)
    return {
      ok: exists,
      mode: 'explicit',
      name,
      exists,
      presets: ids.slice(0, 20),
      detail: exists
        ? `preset "${name}" 存在`
        : `preset "${name}" 不存在（可用：${ids.slice(0, 10).join(', ') || '无'}）`,
    }
  }

  /**
   * 宿主运行环境自检（「安装即用」用）：一次列出装好以后到底缺什么，每项带人话修复建议。
   * 控制台「运维 → 🧪 检查运行环境」、CLI doctor、给 DSH 的安装说明都读这个结果。
   * **永不 throw**：拿不到的项按 `ok:null`/`ok:false` 记，不打断插件。
   * @returns {Promise<{ok:boolean, items:Array<{id:string,ok:boolean|null,required:boolean,
   *   detail:string,hint:string}>, env:{node:string,dataDir:string,configPath:string}}>}
   */
  kernel.checkHostDeps = async () => {
    const getSvc = (name) => {
      try { return typeof ctx?.get === 'function' ? ctx.get(name) : undefined } catch { return undefined }
    }
    const items = []
    const add = (id, ok, required, detail, hint) => items.push({ id, ok, required, detail, hint })
    /** 宿主服务项：detail 只给「已就绪 / 宿主未提供」，怎么做进 hint。 */
    const need = (id, required, hint) => {
      const ok = Boolean(getSvc(id))
      add(id, ok, required, ok ? '已就绪' : '宿主未提供', hint)
    }

    // ① 必需：会话驱动与工具面（dsh-base 提供）
    need('sessionController', true, 'DSH 核心服务；缺少 = DSH 版本过低或 profile 没加载 dsh-base（升级 DSH ≥ 0.2.1-rc.2）')
    // tools 是 ctx 上的属性服务（不走 ctx.get），单独判
    add('tools', Boolean(ctx?.tools), true, ctx?.tools ? '已就绪' : '宿主未提供',
      '原生 qq 工具注册面；缺少则模型看不到 mcp__qq__*（profile 加载 dsh-base 后重启 DSH）')
    // ② 可选：工作区 / preset 注册表（决定「单开工作区」「纯聊天 preset」是否生效）
    need('workspaceRegistry', false, '缺少只影响会话归组，收发不受影响（profile 加 @deepseek-ai/dsh-workspace）')
    need('agentPresets', false, '缺少 = 内置纯聊天 preset 不生效（profile 加 @deepseek-ai/dsh-agent-preset-registry）')

    // ③ 插件自己的自举结果
    const presetIds = await listPresetIds().catch(() => null)
    const builtinOk = presetIds ? presetIds.includes(presetStatus.id) : null
    add('preset:qq-chat', builtinOk, false,
      builtinOk === null ? '无法校验（宿主无 agentPresets）' : builtinOk ? '已注册' : '未注册',
      builtinOk === false
        ? '确认插件按 bundle 安装（cordis.patch.yml 被应用），否则手动合并 examples/presets/qq-chat.patch.yml 后重启'
        : '内置纯聊天 preset（纯聊天 + 联网，裁掉 shell / 文件工具）')
    add('qqWorkspace', Boolean(kernel.qqWorkspace?.id), false,
      kernel.qqWorkspace ? `${kernel.qqWorkspace.title}（${kernel.qqWorkspace.path}）` : '未创建',
      kernel.qqWorkspace ? 'QQ 聊天工作区，QQ 会话都归这里' : '点控制台「运维 → 📁 检查 / 创建 QQ 工作区」；仍失败看日志')

    // ④ 数据目录可写（装好即用最容易踩的权限/杀软坑）
    try {
      const probe = path.join(dataDir, `.probe-${process.pid}-${Date.now()}`)
      fs.writeFileSync(probe, 'ok')
      fs.unlinkSync(probe)
      add('dataDirWritable', true, true, dataDir, '配置/留档/人设都写在这里')
    } catch (e) {
      add('dataDirWritable', false, true, `不可写：${e.message}`, '换一个可写目录（bundle config.dataDir）或用管理员权限运行')
    }

    return {
      ok: !items.some((it) => it.required && it.ok !== true),
      items,
      env: { node: process.version, dataDir, configPath, packageVersion: PACKAGE_VERSION || '' },
    }
  }

  // ── 可选兼容网关 / 连接 ──────────────────────────────────────
  const compat = bundleConfig.compatServer === true
    ? startCompatServer({
        port: Number(bundleConfig.compatPort) > 0 ? Number(bundleConfig.compatPort) : 3971,
        kernel,
        log: logFor('compat'),
        imageRoots: [...(runtime.compat?.imageRoots || []), resolveTmpDir('incoming'), resolveTmpDir('imagegen')],
      })
    : null
  if (configReady && bundleConfig.autoConnect !== false) {
    onebot.connect().catch((e) => log.error(`OneBot 连接失败: ${e.message}`))
  } else if (!configReady) {
    log.warn('待配置模式：已跳过协议端自动连接（填完 adminQq / 协议端地址后自动连接，或在控制台手动重连）')
  }

  // ── 能力服务（可选；外部插件 inject: ['qqBot'] 用） ─────────
  try {
    ctx.plugin(QqBotService, kernel)
  } catch (e) {
    log.warn(`qqBot 服务注册跳过: ${e.message}`)
  }

  // fiber 卸载时按逆序回收（单例保护的铁律：每条退出路径都要复位）。
  ctx.effect(() => () => {
    disposed = true
    for (const fn of pluginDisposers.splice(0).reverse()) {
      try { fn() } catch (e) { log.warn(`插件卸载回调异常: ${e.message}`) }
    }
    try { adminHost?.dispose?.() } catch { /* ignore */ }
    try { compat?.close() } catch { /* ignore */ }
    try { pacing.stop() } catch { /* ignore */ }
    try { onebot.close() } catch { /* ignore */ }
    try { dsh.close?.() } catch { /* ignore */ }
    tmp.cleanup()
    kernel.activeTurns.clear()
    kernel.turnBySession.clear()
    kernel.pendingTurns.clear()
    runningTurnNumbers.clear()
    boundTurnHooks.clear()
    log.info('已卸载')
  })

  log.info(`内核就绪（契约 v${CONTRACT_VERSION}，插件 ${kernel.plugins.length}/${discovered.length}，工具 ${kernel.toolDefs.size}，`
    + `命令 ${kernel.commands.size}，版本 ${PACKAGE_VERSION || '?'}，配置${configReady ? '已就绪' : '待配置'}）`)
  // ⚠️ 不返回任何值：Cordis 会把 apply 的返回值当 effect 处理，返回普通对象会抛 `Invalid effect`。
  //    内核对象已通过 `ctx.plugin(QqBotService, kernel)` 服务 + 闭包暴露给控制面。
}

/** 深拷贝（只用于只读快照 raw；配置里不会有函数/循环引用）。 */
function deepClone(value) {
  try { return JSON.parse(JSON.stringify(value)) } catch { return value }
}
