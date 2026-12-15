# dsh-onebot-qq

> 一只住在 DSH 里的 QQ 机器人，靠 OneBot v11 吃饭。

DSH 插件式 QQ 机器人，经 OneBot v11 收发消息——协议端随你挑（SnowLuma、OneBot 等，只要会说 OneBot v11 就行）。
微内核 + 可插拔子插件，**Linux / Windows 通用**；不用另开进程，也不用供着 systemd，挂上、填几项，它就能在群里上班。

![license](https://img.shields.io/badge/license-MIT-blue) ![node](https://img.shields.io/badge/node-%3E%3D22-green) ![dsh](https://img.shields.io/badge/dsh-%3E%3D0.3.0--rc.1-7c3aed)

> **先读**：[`docs/README.md`](docs/README.md)（功能手册总览：按任务找文档 + 全部功能索引）。
> 日常用：[使用说明书](docs/使用说明书.md)；想自己装：[安装与卸载](docs/安装与卸载.md)（Windows 用 [Windows 安装](docs/Windows安装.md)）。

## 特性

| 能力 | 说明 |
|---|---|
| **DSH 原生插件** | `dsh.bundle.patch` 随包声明、一行挂载；纯 in-process，不养独立进程、不背 systemd 命令——服务器上少一个要操心的服务 |
| **微内核 + 13 个子插件** | 门禁唤醒 / 消息监测 / 命令 / 文件 / 人设句池 / 入群欢迎 / 生图 / 链接解析 / 表情包 / 群记忆 / 随机梗图 / 防刷屏 / 私聊好友门禁；目录自动发现，坏一个不影响其他（同事请假，公司照常上班） |
| **唯一出站口** | 文本只走 `deliver()`、媒体只走 `sendMedia()`；自动抽 `[AT:]` → 六项脱敏 → 插件装饰 → 发送 + 留档。嘴只有一个，想绕过它偷偷说话？门都没有 |
| **QQ 控制台** | 含消息监测规则专页、配置热改（原子写 + 备份 + 回滚）；子插件 ↔ 页面 1:1，不用在十个页签里玩寻宝 |
| **开箱人设** | 内置「蓝色大肥鱼」+ `_模板.md`，首次启动自动投递；唤醒词与人设词合并生效。鱼已经就位，想换口味照模板改就行 |
| **QQ 侧能力** | 收发图片、生图/图生图、群头像、表情包采集（默认关闭）、入群欢迎、群记忆注入、可选链接解析 |
| **跨平台** | 路径 / 临时目录 / CQ 文件引用 / 原子写 / 人设软链降级全在 `platform/` 收口，不用为了换个系统再学一套写法 |

## 前置要求

| 组件 | 要求 |
|---|---|
| Node.js | `>= 22` |
| DSH | `>=0.3.0-rc.1 <0.4.0`（`engines.dsh` 声明，尚未逐版验证——版本号像电梯，这班只停 0.3.x） |
| 协议端（任选其一） | 任意 **OneBot v11** 实现；需开启**正向 WebSocket**（常见默认 3001）与 **HTTP API**（常见默认 3000），见 [安装与卸载 §二](docs/安装与卸载.md#二准备协议端onebot-v11) |
| QQ 号 | 协议端登录用（建议小号；万一它社死，大号还能留条后路） |

## 安装

```bash
# GitHub（推荐）
dsh plugin --profile web add github:YUsaltyfish/dsh-onebot-qq

# 本地 tgz
dsh plugin --profile web add /abs/path/dsh-onebot-qq-0.1.2.tgz

# 本地目录（link 不复制源码；改代码后需插件重载或重启）
dsh plugin --profile web add link:/abs/path/dsh-onebot-qq
```

也可以在 DSH 桌面端「设置 → 插件」里填仓库地址安装。装完或升级后需要**重启一次目标 profile**，别让旧代码继续替它打卡上班；完整步骤、升级、卸载、回滚见 [安装与卸载](docs/安装与卸载.md)。

> **可选**：配套插件 `dsh-onebot-qq-opsgate` 可把 `ops_*` / agent-team / MCP 等全局工具从 QQ 会话摘掉（必须装在 `dsh-onebot-qq` 之后）。不装也能用，只是 QQ 会话工具面更大、token 消耗略增，等于把整个工具箱摊给群友围观，见 [安装与卸载 §三](docs/安装与卸载.md#可选qq-线工具门挡住全局工具)。

## 快速开始

1. 协议端登录 QQ，开启 WebSocket（默认 `ws://127.0.0.1:3001`）与 HTTP（默认 `http://127.0.0.1:3000`），记下 token。
2. DSH 设置 →「QQ 控制台」→「OneBot 连接」页填地址 / token →「测试 OneBot 连接」。
3. 「群聊」页顶部填**主人 QQ**（必填）→ 保存后自动连接。
4. 在 QQ 里 @ 机器人（或私聊）→ 有回复即可用。恭喜，它可以开始上班了（摸鱼另算）。

> 首次启动缺 `adminQq` 会进入「待配置模式」：控制台和工具可用、不连协议端，填完自动连接——说白了，它在等一个能拍板的主人。

## 控制台与人设

- **控制台**集成在 DSH 内置设置页，生效时机按字段区分，见 [配置参考·热改说明](docs/配置参考.md#热改说明)。
- **内置运维**：离线自检无需扩展；缓存清理和配置备份去重先预演再确认，见 [内置运维说明](<docs/运维接口.md>)。
- **人设**可以让 AI 照随包的 `_模板.md` 写一份，推荐让模型多写示范对话；不然它只会干背人设卡。

## 可选：解析侧车（链接解析）

`link-parser` 默认关闭：开启后将 B 站 / 抖音链接解析为视频、图集发到群里；缺侧车时交模型按链接文字处理。

侧车是你自己部署的独立 HTTP 服务（本仓库不附带），默认监听本机 `3972`，实现 `POST /parse`：

```jsonc
// 请求
{ "url": "https://b23.tv/xxxx", "session": "会话标识（可忽略）", "limit": 9 }
// 响应
{
  "media":   [ { "path": "/tmp/xxx.mp4", "kind": "video", "size": 1234567 } ],
  "skipped": [ { "reason": "too_big", "cover": "/tmp/cover.jpg" } ]   // 可选
}
```

`kind` 取 `video` / `image`；`path` 必须是本机真实文件。视频没合流成功时用 `skipped[].cover` 先发封面。
侧车需要 ffmpeg / 下载器（`yt-dlp` 等，抖音通常要 cookie）。开启：控制台「链接解析」页填侧车地址（配置键 `pluginConfig.link-parser.parserUrl`）；地址留空 = 不解析。
跨机部署时响应里的媒体路径必须在 DSH 进程内可读，且协议端能读到同一路径；勿把侧车暴露到公网。插件侧另有 `maxBytes` 上限（默认 100MB）。

## 文档

全部文档从 [功能手册总览](docs/README.md) 进；核心三份：[使用说明书](docs/使用说明书.md)、[安装与卸载](docs/安装与卸载.md)、[配置参考](docs/配置参考.md)。

## 隐私

- 包内**不含**任何真实 QQ 号、群号、token、API Key 或服务器路径；示例都是占位值。
- 运行数据（配置、人设、表情库、群记忆、日志）都在你自己的数据目录，不进仓库、不进 npm 包。GitHub 只是发版本的地方，不是聊天记录回收站。

## License

[MIT](LICENSE)

---

> 欢迎同好共同测试和维护——这鱼还没喂饱，欢迎投喂 issue 和 PR。

> [!WARNING]
> 本插件和文档由 AI 生成，内容仅供参考，请仔细甄别。
