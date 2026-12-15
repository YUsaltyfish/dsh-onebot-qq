/**
 * persona-voice — 网感子插件①：人设句池（bot.linesPool）+ 唤醒词（bot.readWakeWords）
 * + 控制台状态源（bot.linesSource / bot.wakeSource）。
 *
 * 为什么这些放一个插件：都"跟着人设走"——`personas/<名字>.lines.txt` / `.wake.txt` 由切人设机制
 * （软链或 copy 模式）投递到 qq-lines 工作区，本插件只按**解析结果**热读（mtime 变即重读），
 * 换人设后句池/唤醒词立刻跟着变、不用重启进程。
 *
 * 平台边界（Windows 兼容的关键）：
 *  · 人设名解析只用 `platform/persona-ref.js`：显式 `activePersona` → `.persona.json` 指针 →
 *    软链 realpath 反推；**不自己调 realpath 猜**，也不依赖 bash/ln/chmod。
 *  · 人设文件路径只用 `personaSources()`（同时认 `_default.lines.txt` 与 `_默认.lines.txt`）。
 *  · 读句池/唤醒词先剥 UTF-8 BOM（Windows 编辑器常见），换行已兼容 CRLF。
 *
 * ⚠️ 配置**一律每轮现读 bot.cfg**（热改立即生效）：控制台写配置后内核原地同步这个对象，
 *    setup 顶部算成局部常量的话热改就得重启才生效。
 *
 * 群唤醒词：权威存储在实例配置 `pluginConfig['gate-wake'].keywords`（文本行格式），
 * 内核解析成 `bot.core.keywordTable` 注入；本插件只负责"人设词表优先、群号词叠加"的取值链。
 */
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { stripBom } from '../../platform/atomic.js'
import { activePersona as resolveActivePersona, personaSources } from '../../platform/persona-ref.js'

/** 人设库目录缺省值（相对 dataDir，由内核解析成绝对路径） */
const DEFAULT_PERSONA_DIR = 'personas'

/**
 * 句池节名归一：旧句池支持中文节名；imagegen 子插件的需求里写的是 imagegenAck/imagegenFail。
 * alias 成规范节名 → 人设文件只写规范名时，两种叫法都取得到。
 */
const SECTION_ALIAS = {
  戳一戳: 'poke', 戳: 'poke',
  在画了: 'imageAck', imagegenAck: 'imageAck',
  画不过来: 'imageBusy', imagegenBusy: 'imageBusy',
  画失败: 'imageFail', imagegenFail: 'imageFail',
}

/**
 * 人设和共享底池都缺少对应分节时使用内置句子。
 * 句末不带句号：聊天里挂句号显得生硬。
 */
const LINES_FALLBACK = {
  poke: ['嗯？', '在', '怎么了？', '别戳', '有事说事'],
  imageAck: ['在画了，稍等'],
  imageBusy: ['太频繁啦，等等再叫'],
  imageFail: ['画失败了…等会儿再试'],
}
/** 控制台统计内置分节和文件中出现的分节。 */
const LINES_SECTIONS = Object.keys(LINES_FALLBACK)

/** 解析句池文本 → { 节名: [句子] }（纯函数）。
 *  · `## <节名>` 分节、`#` 注释、未知分节/节外内容忽略（别把说明当句子吃进去）
 *  · 没有分节的老文件（`<名字>.poke.txt`）→ 整份当 poke（兼容）
 */
function parseLinesText(text) {
  const pools = {}
  let cur = null
  let sawSection = false
  for (const raw of stripBom(String(text || '')).split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    const m = /^#{2,}\s*([^\s#]+)\s*$/.exec(line)
    if (m) {
      sawSection = true
      if (['callAck', '答应', '应答', '接话'].includes(m[1])) {
        cur = null // 忽略旧句池的呼名应答节，保留其它自定义节。
        continue
      }
      cur = SECTION_ALIAS[m[1]] || m[1]
      pools[cur] = pools[cur] || []
      continue
    }
    if (line.startsWith('#')) continue
    if (!cur) {
      if (sawSection) continue // 分节之外的内容：忽略
      pools.poke = pools.poke || []
      pools.poke.push(line)
      continue
    }
    pools[cur].push(line)
  }
  return pools
}

/**
 * 单位双口径归一（控制台面板值 ↔ 按 scale 换算的存储值）：
 *  · 概率：面板 40（%）或存储 0.4 → 0~1
 *  · 时间：面板 1（秒）或存储 1000（ms）→ ms
 * 迁移期旧配置里的"分数 / 毫秒"原生值也走同一套。
 */
const countPools = (pools) => (pools
  ? Object.fromEntries(Object.entries(pools).map(([k, v]) => [k, v.length]))
  : null)

export default {
  id: 'persona-voice',
  title: '人设',
  order: 40,
  configSchema: {
    enabled: { type: 'bool', default: true, group: '人设', label: '人设句池 / 唤醒词', hint: '开：启用人设文件的句池（随机句）和唤醒词；关：只用 AGENTS 指令，不加载这些花样。' },
    personaDir: {
      type: 'str', default: DEFAULT_PERSONA_DIR, group: '人设', label: '人设目录',
      hint: '相对路径由内核按数据目录解析；人设文件命名 `<名字>.md` / `.lines.txt` / `.wake.txt`',
    },
    activePersona: {
      type: 'str', default: '', group: '人设', label: '当前人设',
      hint: '留空 = 按 QQ 工作区的指针/软链自动解析；填写名字 = 钉死该人设，并同时切换投递文件（与总览页人设标签同一条事务，下一条消息生效）',
    },
  },

  setup(bot) {
    const log = bot.log
    /** 配置每轮现读（控制台热改 = 内核原地同步这个对象）；setup 里只留"路径推导"这类纯函数，不缓存值 */
    const cfgNow = () => bot.cfg || {}
    const enabledNow = () => cfgNow().enabled !== false
    const dirNow = () => String(cfgNow().personaDir || '').trim() || DEFAULT_PERSONA_DIR
    const workspaceDirNow = () => String(bot.core?.dsh?.qqWorkspacePath || '').trim()

    // 文件 mtime+size 当版本号（与旧 readLinesFile 同一套）：改句池立刻生效、不用重启
    const linesCache = new Map()
    const wakeCache = new Map()

    /** 当前人设名：配置写死优先；否则平台层按指针/软链解析。换人设只改投递文件，所以每次现算。 */
    function activePersona() {
      const configured = String(cfgNow().activePersona || '').trim()
      const workspaceDir = workspaceDirNow()
      // 没配 qq-lines 工作区又没显式配置人设时，没有可靠的解析来源（别拿进程 cwd 猜）
      if (!configured && !workspaceDir) return ''
      return resolveActivePersona({ configured, workspaceDir, personaDir: dirNow() })
    }
    /** 当前人设的源文件集（缺的给 ''）。 */
    const sourcesNow = () => personaSources(dirNow(), activePersona())
    const personaLinesFile = () => sourcesNow().lines
    const personaWakeFile = () => sourcesNow().wake
    const baseLinesFile = () => sourcesNow().baseLines || join(dirNow(), '_默认.lines.txt')

    /** 读一份句池文件 → {节: [句子]}；文件不在/读不了 → null。mtime 没变直接吃缓存。 */
    function readPools(file) {
      if (!file) return null
      let st
      try { st = statSync(file) } catch { return null } // 没人设文件 = 只走底池
      const stamp = `${st.mtimeMs}:${st.size}`
      const hit = linesCache.get(file)
      if (hit && hit.stamp === stamp) return hit.pools
      try {
        const pools = parseLinesText(readFileSync(file, 'utf8'))
        linesCache.set(file, { stamp, pools })
        return pools
      } catch (e) {
        log.warn(`[句池] 读 ${file} 失败: ${e.message}`)
        return null
      }
    }

    /**
     * 取某节的一句。回落链：人设 .lines.txt 的节 → `_默认.lines.txt` 同名节 → 内置兜底。
     */
    function pick(section) {
      if (!enabledNow()) return '' // 插件热关 → 调用方（gate-wake/imagegen）回落各自内置兜底句
      const key = SECTION_ALIAS[section] || String(section || '')
      const own = readPools(personaLinesFile())?.[key]
      const base = readPools(baseLinesFile())?.[key]
      const list = (Array.isArray(own) && own.length ? own : null)
        || (Array.isArray(base) && base.length ? base : null)
        || LINES_FALLBACK[key]
      if (!list || !list.length) {
        log.warn(`[句池] 节「${section}」在人设 / 底池 / 内置兜底里都没有`)
        return ''
      }
      return list[Math.floor(Math.random() * list.length)]
    }

    /** 控制台「总览」用：哪份人设文件 / 底池、各节各几条、最终生效几条 */
    function linesSource() {
      const pf = personaLinesFile()
      const bf = baseLinesFile()
      const personaPools = readPools(pf)
      const basePools = readPools(bf)
      const effective = {}
      const sections = new Set([...LINES_SECTIONS, ...Object.keys(personaPools || {}), ...Object.keys(basePools || {})])
      for (const s of sections) {
        const own = personaPools?.[s]
        const base = basePools?.[s]
        const list = (Array.isArray(own) && own.length ? own : null)
          || (Array.isArray(base) && base.length ? base : null)
          || LINES_FALLBACK[s] || []
        effective[s] = list.length
      }
      return {
        personaFile: pf,
        baseFile: bf,
        persona: countPools(personaPools),
        base: countPools(basePools),
        effective,
      }
    }

    /** 人设唤醒词文件（一行一个、`#` 注释）；缺失/空 → null（回落到配置的群唤醒词表） */
    function personaWakeWords() {
      const file = personaWakeFile()
      if (!file) return null
      let st
      try { st = statSync(file) } catch { return null }
      const stamp = `${st.mtimeMs}:${st.size}`
      const hit = wakeCache.get(file)
      if (hit && hit.stamp === stamp) return hit.words
      try {
        const words = stripBom(readFileSync(file, 'utf8')).split(/\r?\n/).map((l) => l.trim())
          .filter((l) => l && !l.startsWith('#'))
        wakeCache.set(file, { stamp, words })
        return words
      } catch (e) {
        log.warn(`[唤醒词] 读 ${file} 失败: ${e.message}`)
        return null
      }
    }

    /** 群关键词表：内核解析自 `pluginConfig['gate-wake'].keywords`（文本行格式）后共享过来 */
    function groupKeywordTable() {
      const table = bot.core?.keywordTable
      return table && typeof table === 'object' ? table : {}
    }

    /**
     * 该群生效的唤醒词：人设 `.wake.txt` 与配置全局 `*` **合并都生效**（去重）；群号专属键永远叠加。
     * "包含"、大小写不敏感由 gate-wake 做，这里只给表。
     */
    function readWakeWords(gid) {
      if (!enabledNow()) return [] // 插件热关 → 关键词唤醒也停（gate-wake 自己会回落）
      const table = groupKeywordTable()
      const persona = personaWakeWords() || []
      const global = Array.isArray(table['*']) ? table['*'] : []
      const extra = gid != null && gid !== '' ? (table[String(gid)] || []) : []
      // 人设词 + 配置全局词 + 群专属词：合并去重（人设词排前面，方便排障）
      return [...new Set([...persona, ...global, ...extra]
        .map((w) => String(w).trim().toLowerCase()).filter(Boolean))]
    }

    /** 控制台「群聊」用：唤醒词实际用哪份、人设词表、配置全局词表 */
    function wakeSource() {
      const words = personaWakeWords() || []
      const table = groupKeywordTable()
      const cfgGlobal = Array.isArray(table['*']) ? table['*'].map(String) : []
      const from = words.length && cfgGlobal.length ? 'persona+config' : (words.length ? 'persona' : 'config')
      return {
        from,
        wakeFile: words.length ? personaWakeFile() : '',
        persona: words,                                            // 人设文件里写的
        cfgGlobal,                                                 // 配置的全局表（控制台加/删写这里）
        effectiveGlobal: [...new Set([...words, ...cfgGlobal].map(String))], // 实际生效（合并去重）
      }
    }

    // ⚠️ 必须挂在 bot 上（不是任何插件私有）：gate-wake 的回戳和 imagegen 的
    //    「在画了 / 画失败」都要取同一份罐头话。各插件自己读文件 = 回落链与缓存各写一遍，迟早分叉。
    // 内核共享槽只有 `linesPool` / `readWakeWords` 两个访问器（kernel.shared）→ 状态源挂在它们身上，
    // 内核/控制台一处即可取到：`kernel.shared.linesPool.source()` / `kernel.shared.readWakeWords.source()`。
    bot.linesPool = { pick, source: linesSource }
    bot.linesSource = linesSource
    bot.wakeSource = wakeSource
    bot.readWakeWords = readWakeWords
    bot.readWakeWords.source = wakeSource
    bot.keywordsFor = readWakeWords // 旧名别名：gate-wake 照旧名字取也拿得到同一份表

    log.info(`[网感] 句池: 人设 ${activePersona() || '(未解析, 只用底池)'} → ${personaLinesFile() || '—'}`
      + `｜底池 ${baseLinesFile()}｜唤醒词来源 ${wakeSource().from}`)

  },
}
