# dsh-qqbot-onebot

把 QQ（通过 **SnowLuma** 暴露的 OneBot v11 接口）接入 DeepSeek Harness / DSH 的 IM 通道插件。

> 本插件按 OneBot v11 标准编写，当前实际使用 **SnowLuma 2.x** 运行；NapCat 等其他兼容 OneBot v11 的实现也可用。

QQ 消息收进来后交给 DSH 的 agent loop 处理，模型回复再经 OneBot 发回 QQ。插件不碰模型路由、不改 agent loop，只做传输层和聊天周边能力。

## 特性

- **收消息**：私聊 / 群聊文字、@、图片、引用；群聊历史缓冲并在被 @ 时带上上下文
- **发消息**：按 QQ 风格拆成短气泡连发；可随机附表情包；可按概率把短回复合成语音条；可从曲库截 15 秒原曲当「唱歌」
- **系统提示词**：把 DSH 默认的编码助手指令替换成你自己的人设，并附加当前时间、身份卡、三层长期记忆、她正在琢磨的念头、学到的说法、token 用量
- **工具**：记事/提醒、电脑操作、长期记忆、QQ 流行语学习、图片理解、安卓真机（adb）、token 用量查询等
- **危险操作确认码**：`power` / `control` / `admin` 需要先回一条 `确认 1234` 才真的执行
- **主动搭话 / 自主思考 / 自主学习 / 自主活动**：安静久了会主动找人说话。主动搭话不套固定话题：每次随机抽灵感角度、表达方式和语气，禁用「在吗 / 吃了吗 / 最近怎么样」这类开场白，并避开最近说过的话；走真实会话，人设、记忆和上下文保持一致。闲时还能生成念头、从聊天里积累说法、挑一件事去做（均可按配置开关）
- **多会话隔离**：每个 QQ 私聊 / 群聊对应独立会话；后台临时 agent 固定 sessionKey，可 resume

## 环境要求

- Windows（电脑操作 / 语音兜底 / 安卓辅助脚本按 Windows 写的）
- 已安装并运行的 DeepSeek Harness 桌面版（带插件系统）
- 已配置好的 OneBot v11 服务端（当前使用 SnowLuma；NapCat 等兼容实现也可），提供 OneBot v11 WebSocket（默认 `ws://127.0.0.1:3001`）
- Node.js >= 20.3（DSH 自带运行时即可；离线单测直接用 node 跑）
- 可选：ffmpeg / ffprobe（唱歌截取原曲）、adb + Python(Pillow)（安卓真机控制）、MOSS 或系统 SAPI（语音合成）

## 安装

在 PowerShell 里：

```powershell
git clone https://github.com/xzxxnxdt/dsh-qqbot-onebot.git
cd dsh-qqbot-onebot
.\install.ps1
```

`install.ps1` 会：

1. 在 DSH 的 desktop profile（`%USERPROFILE%\.dsh\profiles\desktop`）的 `package.json` 里登记 `dsh-qqbot-onebot` 和 `dsh.profile.bundles`
2. 在 profile 的 `node_modules` 下建立指向本目录的 junction
3. 如果 profile 的 `cordis.patch.yml` 里还没有 `im-onebot` 条目，就补一段默认配置（默认 `disabled: true`）

然后配置并启用，重启 DSH：

1. 复制密钥模板并填写：把 `.env.secret.example` 复制成 `.env.secret`，至少填 `QQONEBOT_SELF_ID`（机器人 QQ 号）、`QQONEBOT_OWNER_QQ`（你的 QQ 号）、`QQONEBOT_TOKEN`（OneBot 服务端的 access token）和 `QQONEBOT_WS_URL`
2. 编辑 `%USERPROFILE%\.dsh\profiles\desktop\cordis.patch.yml`：找到 `im-onebot`，按需改 `wsUrl` / `selfId` / `ownerQq` / `token`，把 `disabled: true` 改成 `false`
3. 重启 DeepSeek Harness；在 QQ 里给机器人发条消息，看 `data/plugin.log` 里有没有连接和收发记录

> 配置里的 `token` / `selfId` 等如果不写，插件会从自己目录下的 `.env.secret` 兜底读取；插件启动时也会读它。
> 卸载：`.\install.ps1 -Remove`，然后重启 DSH。

## 配置

完整 schema 在 `src/config.js`，常用项：

| 配置 | 说明 | 默认 |
|---|---|---|
| `wsUrl` | OneBot v11 WebSocket 地址（SnowLuma 的 WS 服务端） | `ws://127.0.0.1:3001` |
| `token` | OneBot access token | 空（从 `.env.secret` 兜底） |
| `selfId` | 机器人自己的 QQ 号；用于 @ 判定和排除自己 | 从 `.env.secret` 兜底 |
| `ownerQq` | 主人 QQ 号（可逗号分隔）；只有主人能使用助理工具 | 空（不设主人时助理工具对所有人关闭） |
| `requireMention` | 群聊是否必须 @ 机器人才触发 | `true` |
| `bubbleMaxChars` / `maxBubbles` | QQ 气泡每段字数 / 最多连发条数 | `90` / `3` |
| `textChunkLimit` | 超长单条硬切的阈值 | `4500` |
| `sessionIdleTimeout` | 会话闲置回收毫秒数 | `1800000`（30 分钟） |
| `historyLimit` | 群聊历史缓冲条数 | `10` |
| `dataDir` | 运行时数据目录（日志、记忆、聊天流水、图片、缓存等） | 插件目录下的 `data/` |
| `personaFile` | 人设文件路径；填 `false` 可关掉人设替换 | `prompts/persona.txt` |
| `groupPrompt` / `directPrompt` | 群聊 / 私聊额外追加的提示词 | 空 |
| `proactive.*` | 主动搭话开关、频率、冷却、安静时段；主人与非主人两套参数 | 默认关闭 |
| `mind.*` | 定时生成「内心念头」 | 默认关闭 |
| `learn.*` | 从聊天流水学习流行语 / 梗 / 口癖 | 开启 |
| `autonomous.*` | 自主活动（真的去挑一件事做） | 开启 |
| `vision.*` | 图片下载、识图、本地图片上限、可选独立视觉模型 | 开启 |
| `tts.*` | 语音合成概率、provider（`auto` / `moss` / `sapi`）、MOSS 配置 | 开启 |
| `android.*` | 安卓 adb 控制、允许的包名、截图上限 | 默认关闭 |
| `access.*` | 私聊 / 群聊访问控制：`open` / `allowlist` / `disabled` + 白名单 | 默认 open |
| `debug` | 把 session/event 原始事件写进 `plugin.log`（排查用，平时关） | `false` |

`.env.secret` 支持的键：`QQONEBOT_TOKEN`、`QQONEBOT_SELF_ID`、`QQONEBOT_OWNER_QQ`、`QQONEBOT_WS_URL`、`MOSS_API_KEY`、`MOSS_VOICE_ID`、`MOSS_BASE_URL`、`MOSS_MODEL`、`MOSS_LANGUAGE`。

## 工具

共 27 个（24 个注册在 `src/tools/register.js`，另 3 个在 `src/runtime/extra-tools.js`；部分会按配置/素材是否齐全自动跳过）：

- **记事 / 提醒 / 时间**：`memo`、`remind`、`now`
- **电脑操作**：`system_info`、`screenshot`、`media`、`open_app`、`power`、`control`、`admin`、`token_usage`
- **长期记忆**：`remember`、`recall`、`forget_memory`
- **语言学习**：`qq_learn`、`qq_forget`
- **识图 / 媒体**：`describe_image`（`identify=true` 时联网认人）、`send_sticker`、`sing_song`
- **安卓**：`android_ui`、`android_screen`、`android_tap`、`android_swipe`、`android_text`、`android_key`、`android_apps`、`android_shell`

## 素材与人设

仓库自带一个**通用聊天助手**人设 `prompts/persona.txt`，可以直接改写或换成自己的；也可以配置 `personaFile: false` 不用人设替换。
`stickers/` 和 `songs/` 目录默认是空的（只带说明）：把表情包图片放进 `stickers/`（可分子目录），把音频放进 `songs/`，插件会自动扫描。为避免泄露隐私，`.gitignore` 默认忽略这两处的个人素材。

## 目录结构

```
.
├── src/
│   ├── index.js                 插件入口：装配全部能力
│   ├── config.js                配置 schema
│   ├── session/session-manager.js  会话映射、闲置回收
│   ├── transport/               OneBot 客户端、消息段解析、出站、气泡拆分
│   ├── runtime/                 系统提示词、入站、回复、额外工具、后台循环等
│   ├── util/quiet.js            安静时段判断
│   └── tools/                   工具与人设/记忆/学习/语音/视觉/安卓/自主能力
├── assets/                      Windows 电脑操作脚本与安卓控件叠图脚本
├── prompts/persona.txt          默认人设（通用占位）
├── stickers/                    表情包目录（自己放图）
├── songs/                       曲库目录（自己放歌）
├── data/                        运行时数据（不进 git；首次运行自动创建）
├── tests/                       单元测试 / 联调测试
├── cordis.patch.yml             插件自带 patch
├── install.ps1                  挂载 / 卸载到 DSH profile
└── package.json
```

数据目录（默认 `data/`）包含：`plugin.log`、`error.log`、`memory.json`、`learning.json`、`thoughts.json`、`chatlog.json`、`self_state.json`、`proactive_state.json`、`usage.json`、`media/` 等；均为运行时生成，已在 `.gitignore` 中忽略。

## 测试

离线单测（不需要 DSH 运行时）：

```powershell
node tests/unit.mjs
node tests/android.mjs
node tests/autonomous.mjs
node tests/features.mjs
node tests/identify.mjs
node tests/isolation.mjs
node tests/learning.mjs
node tests/onebot-client.mjs
node tests/proactive.mjs
node tests/prune.mjs
node tests/usage.mjs
```

合计 612 项。

`tests/e2e.mjs`、`tests/tools.mjs`、`tests/load-sim.mjs`、`tests/image-block.mjs`、`tests/web-search.mjs` 需要本机安装 DeepSeek Harness，用 Electron 作为 Node 运行（`ELECTRON_RUN_AS_NODE=1`），并依赖本机 DSH 的安装路径；它们会自动探测常见安装位置，或用环境变量指定。`tests/e2e.mjs` 还会找 profile 里的插件链接，可用 `QQBOT_PLUGIN_PATH` 覆盖插件入口路径。

## 说明

- 插件只负责消息通道和配套工具；模型、会话与 agent 循环由 DSH 宿主和其配置决定。
- 主动搭话 / 自主思考默认关闭；自主活动 / 自主学习默认开启，可在配置里关闭或调整安静时段、概率和每日上限。
- 若运行时出现异常，先看 `data/plugin.log` 和 `data/error.log`；`data/` 不会被提交。

## License

[MIT](LICENSE) © 2026 xzxxnxdt
