# 架构与技术细节

本文说明 Agent Beacon 是怎么做的、为什么这么做，以及每个失败点是怎么被兜住的。功能与使用方式见 [README](../README.md) 和 [USAGE](USAGE.md)。

## 1. 设计目标与取舍

| 目标 | 做法 | 被放弃的方案及原因 |
| --- | --- | --- |
| 不依赖云端 | 单进程本机服务 + 局域网 SSE | 公共推送服务：多一个账号、多一条泄露面，且要公网可达 |
| 不依赖第三方库 | 只用 Node 内置模块；手机端纯 Java + 系统 API | npm 依赖链、Google 推送：离线环境装不上，也不该为一个通知引入运行时 |
| 状态可信 | 事件优先，读库次之，读界面兜底 | 截图/OCR 猜状态：误报一次就毁掉信任 |
| 单机可维护 | 一个 Node 进程 + 一个托盘 exe | 拆成系统服务：需要管理员权限，用户难以自行排障 |

## 2. 组件划分

```
server/index.js      HTTP + SSE + UDP 发现 + 配对/令牌 + 状态落盘（唯一常驻进程）
server/monitors.js   三个采集器：豆包（UIA）、WorkBuddy（SQLite）、LobsterAI（SQLite）
server/cloud-push.js 可选云端镜像（WxPusher SPT）
server/dashboard.html 本机控制台（无框架，原生 JS）
plugin/              DSH 插件，把 DSH 会话事件推给 /api/ingest
tray/AgentBeaconTray.cs  托盘程序：拉起/守护服务、菜单、自启动入口
android/             手机端：前台服务 + SSE 客户端 + 通知通道
```

服务端与采集器同进程：采集是 1.2 秒级的轮询和只读查询，没有隔离收益，反而多一层 IPC 与故障面。

## 3. 数据模型

状态落在 `%USERPROFILE%\.agent-beacon\state.json`（默认数据目录可用 `--data` 覆盖）：

| 字段 | 含义 |
| --- | --- |
| `devices` | 已配对手机：设备 id、名称、令牌**哈希**、最后活跃时间 |
| `agents` | 每个智能体的最新状态：`id`、`name`、`source`、`status`、`detail`、`kind`、`attention`、`updatedAt` |
| `notifications` | 通知历史（快照只取最近 60 条），每条带自增 `id` 作为 SSE 的 `id:` |
| `plugins` | 插件心跳：`source`、`version`、`host`、`pid`、`lastSeenAt`（最多保留 20 个） |
| `pairing` | 当前 6 位配对码及其过期时间 |
| `dedupe` | `dedupeKey → 时间戳`，用于 15 分钟 TTL 去重 |

状态集合是有界集合（`status ∈ working/waiting/done/error/idle/offline`，`kind ∈ working/waiting/done/error/idle/info`），未知值一律归一化，避免上游改字段把控制台打花。

## 4. 采集层

**豆包（UI Automation）**：`scripts/doubao-state.ps1` 用 Windows 无障碍 API 读窗口与按钮，Node 侧只解析它的输出，不注入任何输入。判定「等待确认」要求窗口里同时出现允许类与拒绝类按钮——单选一个按钮容易把普通按钮误判成确认框。进程退出时状态回落为 `offline`；进程还在但窗口最小化/隐藏或读不到树时是 `unobservable`，恢复后自动切回。若在 `working` 时变成 `unobservable`，`DoubaoMonitor` 会把隐藏前那一轮的标题和起始时间保存在 `hiddenGeneration`，窗口恢复并稳定空闲两拍后补发一次 `done`（隐藏期间会话改名也按旧标题补发，正文注明当前标题）；若恢复时仍在生成则沿用原起始时间继续跟踪，不会重复通知。

**WorkBuddy / Lobster AI（SQLite）**：用 `node:sqlite` 的 `DatabaseSync` 以 `readOnly: true` 打开各自的会话库，按会话状态字段做映射。轮询 1.2 秒；会话超过 30 分钟无更新就不再算「进行中」，避免应用崩溃留下永久「跑着」的假状态。库路径可用 `AGENT_BEACON_WORKBUDDY_DB` / `AGENT_BEACON_LOBSTER_DB` 覆盖。

**DSH（事件）**：插件把事件 `POST /api/ingest`，服务端按 `kind` 归一为 `working/waiting/done/error`。详见 [DSH-INTEGRATION](DSH-INTEGRATION.md)。

三条路径的共同约束：**只读**。不写对方数据库、不点对方界面、不接管会话。

## 5. 传输层

单端口 HTTP（默认 8787，`--bind` 决定监听地址），SSE 复用同一端口：

| 接口 | 鉴权 | 说明 |
| --- | --- | --- |
| `GET /` | 仅 `127.0.0.1` | 控制台页面 |
| `GET /api/health` | 无（不含敏感信息） | 健康检查，含 `cloudPush.configured`、`connectedPhones`、`lastPhoneSeenAt`，不返回 SPT/令牌 |
| `GET /api/snapshot` | 手机需设备令牌 | 状态快照；只有控制台角色会带上 `pairing` |
| `GET /api/events` | 手机需设备令牌 | SSE：`snapshot` / `agent` / `notify` / `plugin` 四类事件 |
| `POST /api/pair` | 配对码 | 换取设备令牌，成功后返回令牌明文一次 |
| `POST /api/ack` | 设备令牌 | 手机确认提醒已展示，用于补发判定 |
| `POST /api/ingest` | 本机 ingest 令牌 | 插件/采集器上报 |
| `POST /api/test` | 仅 `127.0.0.1` | 手动发一条测试通知 |
| `POST /api/pairing/refresh` | 仅 `127.0.0.1` | 刷新配对码 |

鉴权用三条互不重叠的凭据：**回环地址**（控制台/测试）、**设备令牌**（手机）、**ingest 令牌**（插件）。令牌比较用定长常量时间比较；设备令牌只在配对时明文出现一次，服务端存 SHA-256。

配对码为 6 位、10 分钟有效；同一 IP 连续失败 10 次限流 10 分钟。

SSE 帧格式：`event:` + `data:`（JSON）+ `id:`（仅通知事件）。

```
event: notify
id: 42
data: {"notification":{"id":42,"level":"done","agentId":"dsh:xxxx","title":"DSH 本轮已完成", ...}}
```

每 15 秒发一个 `: ping` 注释帧保活并探测死连接；写失败即摘除该客户端。

## 6. 去重、回执与补发

- **去重**：带 `dedupeKey` 的上报以 `source:id:key` 为键，TTL 15 分钟；没带 key 时退化为「同一智能体同类通知 1.5 秒内只发一条」。
- **回执**：手机收到并展示后 `POST /api/ack`，服务端记录该通知已被确认。
- **补发**：手机重连时下发快照，未被 ack 的通知仍在「最近提醒」里，手机端据此补弹；因此断网期间漏掉的通知不会永久丢失。
- **心跳独立**：插件的 `hello` 只更新 `plugins`，永不生成通知；否则每 60 秒一条提醒会让人直接关掉通知权限。

## 7. UDP 自动发现

手机向 `255.255.255.255:8788` 及各接口广播地址发探测包；电脑收到 `{"type":"agent-beacon-discover"}` 后**单播**回复自身地址与端口。手机还有一重兜底：向所在 `/24` 的 1–254 逐个单播探测，用于路由器丢弃广播的场景。

这与设备令牌无关：发现只回答「局域网里有哪些 Agent Beacon」，配对仍要配对码。**跨网段（双层 NAT）时发现必然失败**，下拉手填地址才是唯一可靠的路径，这也是文档里反复强调手动地址的原因。

## 8. 云端推送（可选）

`cloud-push.js` 在**局域网投递之后**再做一次镜像：`POST https://wxpusher.zjiecode.com/api/send/message/simple-push`，标题作 `summary`、正文作 `content`，`includeDetail=false` 时只发标题。

顺序是硬约束：云端失败只写日志，本地投递不受影响；云端没有设备回执，所以回执仍只在手机 App 连回局域网后完成。SPT 支持 `config.local.json` 与环境变量，后者优先。

## 9. 手机端

- **前台服务**（`BeaconService`）：常驻通知 + 手写 SSE 客户端（不引第三方库），断线重连退避 2 秒起、上限 30 秒；服务端重启后新连接立即重建。
- **通知通道**：高重要性通道弹横幅；`DismissReceiver` 处理通知侧的操作，`BootReceiver` 处理开机自启（实际是否生效取决于厂商的自启动权限）。
- **配对与切换**：`MainActivity` 保存地址与令牌，支持「更换电脑」，同一时间只与一台电脑保持配对。
- **省电**：App 内提供跳转到电池优化/自启动设置的入口。ColorOS 上必须选「完全允许后台行为」，否则锁屏后被冻结，服务端重启也不会重连。

## 10. 托盘与自启动

`tray/AgentBeaconTray.cs` 是纯 WinForms 程序（系统自带 .NET Framework，无需运行时安装）：没有主窗口，只有通知区域图标；双击打开控制台，右键查看状态、打开日志目录、重启服务、切换开机自启动。

自启动由 `scripts/install-autostart.ps1` 注册 Windows 计划任务 `AgentBeaconTray`（当前用户，登录时触发，`RunLevel=Highest`，交互式令牌）；同时删除旧的 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 项，避免 Medium 权限托盘抢先占用单实例。托盘每 3 秒左右检查一次服务进程，缺失就按 `scripts/start-server.ps1` 拉起；停止时只杀自己记录的 pid，不会误伤别的 Node 程序。安装脚本还会把 `AgentBeaconTray.exe` 的完整性标签设为 High；手工双击启动/停止脚本和安装脚本一样会请求管理员权限。

**完整性级别坑**：DSH 工作区目录带 Low 标签，exe 若保留继承的 Low 或旧方案设置的 Medium 标签，即使计划任务设为「最高权限」也会以低/中完整性启动：Low 写不了 `state.json`，Medium 读不到管理员权限的豆包窗口。安装脚本用 `icacls ... /setintegritylevel High` 修正；重新编译或替换 exe 后需重新运行 `install-autostart.cmd`。

## 11. 失败模式一览

| 现象 | 根因 | 处置 |
| --- | --- | --- |
| 豆包显示「读不到窗口内容」/ 一直「离线」，或 `state.json: EPERM` | 托盘为 Low/Medium 完整性（DSH 工作区继承 Low，或 exe 被设成 Medium），或登录任务未以最高权限运行 | 运行 `install-autostart.cmd`（登记 Highest 计划任务并把 exe 设为 High）；不要设 Medium |
| 手机锁屏后收不到、服务端重启不重连 | 厂商冻结后台应用 | 耗电管理设「完全允许后台行为」，允许自启动 |
| 手机重启后 App 没自动跑 | 缺自启动权限 | 系统设置里允许自启动，重启后检查一次 |
| 「发现电脑」找不到 | 跨网段 / 组播被丢 | 手动填地址；或把路由器改 AP 模式让两端同网段 |
| 服务端起不来 | Node < 22.5（无 `node:sqlite`）、8787 被占用 | 升 Node；看 `logs\server.err.log` |
| 插件没上报 | 令牌文件缺失、服务端未启动 | 看 `%USERPROFILE%\.agent-beacon\plugin.log` |
| 云端推送不生效 | SPT 未配置或填错 | `/api/health` 看 `cloudPush.configured` |
