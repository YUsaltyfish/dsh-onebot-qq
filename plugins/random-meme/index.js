/** 随机梗图：精确斜杠命令 → 根目录随机选图 → 唯一媒体出口，零模型调用。 */
import fs from 'node:fs'
import path from 'node:path'
import { randomInt } from 'node:crypto'
import { cqImage } from '../../platform/cq-file.js'
import { isInsidePath, resolveDataPath } from '../../platform/paths.js'

const IMAGE_EXT = /\.(jpe?g|png|gif|webp)$/i
const COOLDOWN_MS = 5000
const STATE_KEY = 'random-meme:send'

/** 每次现读；只认根层普通文件，不递归、不跟随软链。 */
function pickImage(dir) {
  const files = fs.readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && IMAGE_EXT.test(entry.name))
  if (!files.length) return null
  const file = path.join(dir, files[randomInt(files.length)].name)
  if (!fs.lstatSync(file).isFile() || !isInsidePath(dir, file)) throw new Error('选中的图片不在配置目录内')
  return file
}

export default {
  id: 'random-meme',
  title: '随机梗图',
  order: 75,
  configSchema: {
    enabled: { type: 'bool', default: true, group: '随机梗图', label: '启用随机梗图',
      hint: '群聊同一条消息 @机器人 /随机梗图；私聊直接 /随机梗图。一次一张，同一会话固定冷却5秒。' },
    dir: { type: 'str', default: '梗图', group: '随机梗图', label: '图片目录',
      hint: '相对路径按数据目录解析，也支持绝对路径。只选根层 JPG/JPEG/PNG/GIF/WebP 普通文件，直接发送原文件，不缩放或转码。保存后下次指令生效。' },
  },
  setup(bot) {
    bot.registerCommand('随机梗图', {
      permission: 'any',
      description: '随机发送一张原文件梗图：群聊需同条消息 @机器人；私聊可直接使用',
      async handler(ev) {
        // 命令分发早于 wake：所有拒绝路径都终止，不能掉进模型再发图。
        ev.stopped = true
        ev.stopReason = 'random-meme:command'
        if (ev.isGroup && !ev.mentionedSelf && !ev.wake) {
          ev.stopReason = 'random-meme:requires-mention'
          return
        }
        if (bot.cfg.enabled === false) {
          await bot.deliver(ev.chatKey, '随机梗图功能当前未启用')
          return
        }
        // 自然语句里的尾随（「/随机梗图 呗」「帮我 /随机梗图 吧」）不算参数；
        // 只有显式数字参数（沿用旧用法 `/随机梗图 2`）才提示用法。
        const tail = String(ev.text || '').trim().replace(/^\/随机梗图/u, '').trim()
        if (/^\d+$/u.test(tail)) {
          await bot.deliver(ev.chatKey, '用法：群聊 @机器人 /随机梗图；私聊 /随机梗图（不带参数）')
          return
        }
        const chatState = bot.state.get(ev.chatKey)
        const scratch = chatState._scratch ||= Object.create(null)
        const state = scratch[STATE_KEY] ||= { busy: false, lastAt: null }
        const now = Date.now()
        if (state.busy || (state.lastAt !== null && now - state.lastAt < COOLDOWN_MS)) {
          ev.stopReason = 'random-meme:cooldown'
          return
        }
        state.busy = true
        state.lastAt = now
        let sending = false
        try {
          const configured = String(bot.cfg.dir || '').trim()
          if (!configured) throw new Error('图片目录为空')
          const dir = resolveDataPath(configured, bot.core.dataDir)
          const file = pickImage(dir)
          if (!file) {
            await bot.deliver(ev.chatKey, '梗图目录里还没有可发送的图片')
            return
          }
          sending = true
          await bot.sendMedia(ev.chatKey, cqImage(file))
          bot.log.info(`随机梗图已发出 (${ev.chatKey}): ${file}`)
        } catch (e) {
          bot.log.warn(`随机梗图失败 (${ev.chatKey}): ${e.message}`)
          // 超时可能实际已送达，不自动重试或另挑一图；详细错误只留日志。
          await bot.deliver(ev.chatKey, sending
            ? '梗图发送未确认，未自动重试'
            : '梗图暂时不可用，请检查图片目录')
        } finally {
          state.busy = false
        }
      },
    })
  },
}
