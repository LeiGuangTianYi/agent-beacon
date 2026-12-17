# Agent Beacon 使用手册

> 本文是 Agent Beacon 的完整操作与排障手册，按「这台机器当时怎么配的」如实记录，包含实测结论与已知限制。
> 仓库首页的功能介绍见 [README](../README.md)，技术实现见 [ARCHITECTURE](ARCHITECTURE.md)。
局域网智能体状态提醒。实时查看这台电脑上 **DSH、豆包、WorkBuddy、Lobster AI** 正在做什么；当某个任务完成、出错、或者停下来等你确认/批准时，手机直接收到系统通知。

默认**没有云端、没有中转服务器、没有第三方推送**：电脑上运行一个本机小服务，手机和电脑通过家里的 Wi-Fi / 路由器直接连接；电脑插网线、手机连 Wi-Fi 也可以。以后换到笔记本，同样只需要在笔记本上运行这份程序，手机和笔记本连在同一个局域网即可。

如果希望手机不在家时也能收到，或网络不允许手机直接访问电脑，可以另外开启后文的 [云端推送（WxPusher 极简推送）](#云端推送可选手机不在家也能收到)。它只是额外的通知副本，不配置时程序完全在本地运行。

> 本机控制台：<http://127.0.0.1:8787/>（仅电脑本机可打开，手机端使用 Android App）  
> 当前电脑与手机已完成配对；手机安装包见 [dist/AgentBeacon-0.1.0.apk](../dist/AgentBeacon-0.1.0.apk)，可移植整包见 [dist/agent-beacon-0.1.0.zip](../dist/agent-beacon-0.1.0.zip)。
>
> **2026-12-16 22:33 状态**：手机已切回 `HomeWiFi_5G`，重新连上电脑并恢复收通知。此前切到 `OtherWiFi_5G` 时手机无法访问电脑；若你在别的 Wi‑Fi 下看到“暂时连不上电脑”，先检查网络是否允许手机访问电脑（见[发现电脑与跨网段](#发现电脑与跨网段)）。另外，手机重启后若 App 没有自动启动，请在 ColorOS 中允许“自启动”。
>
> **2026-12-18 00:55 状态**：登录自启动已改为最高权限计划任务 `AgentBeaconTray`；托盘和服务都以 High 完整性运行，豆包窗口恢复可读。`install-autostart.cmd` 与 `start-beacon.cmd` / `stop-beacon.cmd` 都会请求管理员权限。

![本机控制台](screenshots/dashboard.png)

![手机端](screenshots/phone.png)

## 当前状态

| 项目 | 状态 |
| --- | --- |
| 本机服务 | 已运行，TCP 8787 / UDP 8788，控制台 <http://127.0.0.1:8787/> |
| 手机 App | 一加 `OPD2413`与小米 `2512BPNDAC`均已安装并配对。一加需在 ColorOS 中允许“自启动”；小米已允许自启动，但尚未做整机重启验证。若手机重启或切换 Wi‑Fi 后显示“暂时连不上电脑”，先检查 App 是否在运行以及网络是否可达 |
| 网络 | 电脑 `192.168.1.177:8787`（手动静态 IP，DHCP 关闭）；手机已连回 `HomeWiFi_5G`，地址 `192.168.0.197`（Tenda 后，双 NAT）。2026-12-16 22:33 手机已重新连上电脑；若手机改连其他不可互访的 Wi‑Fi，会显示“暂时连不上电脑” |
| DSH 插件 | 本机 DSH 已安装并启用 `dsh-agent-beacon`，心跳正常（DSH 0.2.2-rc.5） |
| 通知权限/保活 | 两台手机通知均已允许，均忽略电池优化；一加 ColorOS 耗电管理设为“完全允许后台行为”，小米已开启“自启动” |
| 自动化验证 | 在手机连可用局域网时：真实 DSH 完工通知、真实豆包完工/待确认通知、真实 WorkBuddy 完工通知、真实 LobsterAI 出错通知均到达手机；重启服务后手机在锁屏状态下自动重连并继续收到通知 |
| 云端推送 | 可选功能，代码已支持并通过本地测试；当前尚未填写 SPT（未配置） |
| 网络提示 | 手机在 `192.168.0.x`（Tenda 后），电脑在主路由 `192.168.1.x`，两者不是同一子网，所以“发现电脑”广播跨不过去，需手动填地址；要自动发现请把 Tenda 改 AP 模式或让手机连主路由 Wi‑Fi，详见[发现电脑与跨网段](#发现电脑与跨网段) |

## 默认如何实现“无中转”

```
┌─────────────── 这台电脑（PC 或以后的笔记本） ───────────────┐
│ DSH 插件 ──┐                                                │
│ 豆包 UIA  ──┤  本机 Agent Beacon 服务（Node.js）             │
│ WorkBuddy DB─┼─▶  读取状态/事件 → 去重 → 保存 → SSE 推送      │
│ LobsterAI DB─┘      TCP 8787  +  UDP 8788（局域网发现）       │
└───────────────────────────┬────────────────────────────────┘
                            │ 家庭路由器 / Wi-Fi（无外网）
                     ┌──────┴──────┐
                     │ Android App │  前台服务 + 系统通知
                     └─────────────┘
```

- 只有一个**本机进程**，它是程序的一部分，不需要单独部署服务器；默认不经过任何外部网络（开启后文可选云端推送后，通知会额外发给 WxPusher）。
- 手机通过同一局域网访问电脑的 IP；如果手机和电脑分别在不同网段，只要路由器允许互访 TCP，也仍然可用。
- 手机端是原生 Android App（Java，无第三方库），使用系统通知通道；不依赖 Google 服务或第三方推送。
- 服务端只接受本机控制台访问；配对使用 6 位一次性验证码；配对后设备使用各自随机令牌；令牌只保存哈希。

## 云端推送（可选：手机不在家也能收到）

默认的局域网直连不需要互联网。如果希望人在外面、手机用移动网络时也能收到通知，或者手机根本无法直接访问电脑，可以让程序把每条通知**额外镜像**到微信。这里直接使用 **WxPusher 的极简推送（SPT）**：不需要注册账号、创建应用或申请 appToken，也无需电脑有公网 IP；中转由 WxPusher 官方服务提供。

- 通知会通过 `POST https://wxpusher.zjiecode.com/api/send/message/simple-push` 发送，标题作为 `summary`，正文作为 `content`。
- 默认正文包含会话标题/提示详情；把 `includeDetail` 设为 `false` 后只发送“WorkBuddy 已完成 / 豆包需要你确认”这类标题，不发送正文。
- 服务端仍然**先**通过局域网把通知发给手机；云端请求在后台进行，失败只写日志，不影响本地送达。
- 云端通知没有手机 App 回执。你人在外面时微信能收到云端副本；回到家、手机 App 重新连上局域网后，仍未回执的本地通知仍会补发一次，可能同时看到微信和 App 两份。
- WxPusher 返回成功只代表发送任务已受理，不保证最终送达；免费额度、频率限制与可用地区以 WxPusher 官方说明为准。不建议用它发送秒级高频通知。

### 开启步骤

1. 在电脑浏览器打开 WxPusher 官方文档的「极简推送 / 获取 SPT」一节：<https://wxpusher.zjiecode.com/docs/#/?id=spt>，用微信扫描页面中的二维码，复制以 `SPT_` 开头的推送令牌。**SPT 等同于“给你发消息的密码”**，不要发到群里或提交到代码仓库。
2. 把 [config.example.json](../config.example.json) 复制为项目目录下的 `config.local.json`，将 `spt` 替换为你的令牌。也可以用环境变量 `AGENT_BEACON_WXPUSHER_SPT`（优先级更高）；不想把正文发到云端时，把 `includeDetail`（或环境变量 `AGENT_BEACON_WXPUSHER_INCLUDE_DETAIL`）设为 `false`。
3. 当前电脑需要先重启一次服务以加载新版代码：双击 [stop-beacon.cmd](../stop-beacon.cmd)，再双击 [start-beacon.cmd](../start-beacon.cmd)，或直接在运行中的托盘图标上选择重启。**之后修改 `config.local.json` 不需要重启服务**，下一次通知就会读取新配置。
4. 访问 <http://127.0.0.1:8787/api/health>，确认 `cloudPush.configured` 为 `true`，且 `source` 为 `file` 或 `env`。然后在控制台点一次“发送：需要确认测试”或“发送：已完成测试”；测试通知也会走云端通道，确认微信里收到即可。

如果暂时不想用云端推送，不创建 `config.local.json`、也不设置环境变量即可；或清空 `spt`，下一则通知起就不再发送。`config.local.json` 只保存在本机，打包脚本会跳过它。

## 立即使用（这台电脑）

### 电脑端

1. 本机已设置**当前用户登录后自动启动** [AgentBeaconTray.exe](../AgentBeaconTray.exe)（托盘程序），由最高权限计划任务 `AgentBeaconTray` 触发。它会驻留在任务栏右下角的通知区域，并在监控服务没运行时自动拉起服务；不需要先打开控制台。
2. 也可以双击 [start-beacon.cmd](../start-beacon.cmd) 手动启动服务并打开控制台；它和停止脚本都会请求管理员权限，不需要按顺序手动开两个程序。
3. 关闭控制台页面不会停止服务；日志在 `logs/`。
4. 停止：在托盘图标上右键 → “退出（停止监控）”，或双击 [stop-beacon.cmd](../stop-beacon.cmd)。只会停止 Agent Beacon 自己的托盘和 Node 进程，不会误杀别的 Node 程序。
5. 托盘图标双击打开控制台；右键还可以查看状态、打开日志文件夹、重启监控服务、切换开机自启动。

### 托盘和开机自启动（本机已设置）

- 本机已注册计划任务 `AgentBeaconTray`（Task Scheduler 根目录）：当前用户 `PC\Administrator` 登录时以「最高权限」启动 `AgentBeaconTray.exe`，工作目录为项目根目录。这是当前用户的交互式登录任务，不是 Windows 服务，也不会在登录前运行。旧的 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 启动项已删除，避免 Medium 权限托盘抢先占用单实例。
- Windows 登录后会运行托盘程序。它是纯托盘程序（没有主窗口），图标是绿色圆底白色 B；Windows 11 默认可能把它收进右下角的 `^` 折叠菜单，可以拖到任务栏上，或展开后右键操作。
- 已实测：任务运行级别为 Highest；托盘和其拉起的 Node 服务都为 High 完整性，豆包窗口恢复可读；停掉监控服务后，托盘在约 3 秒内自动重新拉起服务；手机锁屏状态下自动重连，并继续收到 LobsterAI 完工通知。**没有模拟完整的注销/重启登录过程**，登录自启依赖上述计划任务；建议下次重启电脑后确认托盘图标和状态。
- 如果托盘菜单里的“开机自启动”或登录任务设置失败，或者要在新电脑/笔记本上设置，双击 [install-autostart.cmd](../install-autostart.cmd)（会请求管理员权限）：它会登记任务、把 `AgentBeaconTray.exe` 的完整性标签设为 High、删除旧 Run 项，并立即重启托盘和服务。取消用 [uninstall-autostart.cmd](../uninstall-autostart.cmd)（删除计划任务和旧 Run 项，不停止当前运行中的托盘）。查看 `logs/tray.log` 可以诊断托盘启动和服务拉起。
- 不是通过双击 `start-beacon.cmd` 才生效：开机登录后任务会让托盘自己完成这一流程；`start-beacon.cmd` 主要用于首次手动启动或调试，也会请求管理员权限。

控制台首页会显示 6 位配对码（10 分钟有效）和手机访问地址。页面上的“刷新配对码”“发送：需要确认测试”“发送：已完成测试”用于手动检查和重发。

### 手机端

1. 安装 [dist/AgentBeacon-0.1.0.apk](../dist/AgentBeacon-0.1.0.apk)（已装可跳过）。
2. 打开 Agent Beacon，允许通知权限。
3. 在“电脑地址”填控制台右侧“手机访问地址”里**当前可达**的地址（例如 `http://192.168.1.177:8787`；地址会随电脑联网方式变化，以控制台为准），输入控制台上的 6 位配对码，点“配对并连接”。如果手机连不上该地址，先检查手机和电脑是否在允许互访的网络。
4. 若手机和电脑在**同一网段**，可以直接点“发现电脑”自动填入地址；否则请手动填写。
5. 配对成功后保持前台服务运行即可。之后在手机上点“更换电脑”可以切换到另一台电脑（例如笔记本）。

### 让手机锁屏后仍可靠收到（重要）

Android 省电策略会冻结后台 App 并断开网络。本机已经在设置中调整过；换手机或恢复默认设置后，请在系统里确认：

- 允许 Agent Beacon 发送通知（高优先级）；
- 电池优化中把 Agent Beacon 设为“不限制 / 忽略电池优化”（App 内“后台保活设置”可跳转）；
- **OPPO/一加 ColorOS**：设置 → 应用 → Agent Beacon → 耗电管理 → 选“完全允许后台行为”，并允许“自启动”；
- 其他品牌：允许自启动 / 后台运行，并在最近任务里锁定该 App。

已验证：ColorOS 上仅加系统电池白名单还不够，必须把耗电管理设为“完全允许后台行为”；否则锁屏后服务会卡住，服务端重启时手机也不会重连。

> 2026-12-16 手机重启后的实测：App 没有随系统启动（此前“允许自启动”没有设置/验证），所以服务端重启后手机也没有自动重连；手动打开 App 后前台服务才恢复。请务必在 ColorOS 中允许 Agent Beacon 自启动，并在手机重启后检查一次它是否已自动运行。

## 能监控什么、准确度如何

| 智能体 | 监控方式 | 可识别状态 | 本机实际验证 |
| --- | --- | --- | --- |
| **DSH** | 本机 DSH 插件 `dsh-agent-beacon` | 一轮完成、出错、因等待用户而暂停、等待工具批准、等待用户回答问题 | 真实一轮对话完成 → 手机收到“DSH 本轮已完成”；工具批准、提问、完成用模拟 DSH 事件验证并已到达插件接口 |
| **豆包** | Windows UI Automation 读取窗口/按钮状态（只读） | 生成中、完成、确认弹窗（需同时出现允许类/拒绝类按钮） | 真实长文生成完成 → 手机收到“豆包已完成”；真实确认弹窗 → 手机收到“豆包需要你确认” |
| **WorkBuddy** | 只读本地 SQLite 会话库 | 进行中、完成、出错、等待确认（依据会话状态字段） | 真实对话从进行中到完成 → 手机收到“WorkBuddy 已完成”；等待/出错等转换用临时库验证 |
| **Lobster AI** | 只读本地 SQLite 会话库 | 进行中、完成、出错、等待确认（依据会话状态字段） | 真实对话出错 → 手机收到“LobsterAI 任务出错”；正常完成/等待/出错转换用临时库验证 |

需要知道的边界：

- **DSH** 的完成/错误/审批/提问事件来自插件本身，最准确。当前 DSH 的审批策略是“不询问（danger-full-access）”，所以审批通知只在真正出现审批请求时才会触发；本轮仅用模拟事件验证过审批/提问分支。
- **WorkBuddy / Lobster AI** 的“等待你确认”目前只能通过它们的本地会话状态字段判断；如果某个版本的应用在弹窗等确认时不写这种状态，监控就看不到该弹窗。本次实际使用中这两款的正常完工和 LobsterAI 的出错都验证过，但真实“待确认”弹窗尚未实测到。
- **豆包** 的确认检测依赖 Windows 无障碍树中存在成对的“允许/拒绝”（或同类）按钮，且需豆包已登录、窗口正常存在。如果豆包改版改了按钮标签，需要更新 `scripts/doubao-state.ps1` 的识别规则。
- 默认情况下，手机不在家（移动网络）时收不到通知；回到同一局域网后，会补发尚未在手机上确认（回执）的通知。开启可选的 WxPusher 云端推送后，手机只要有网就能在微信里收到云端副本，但本地回执仍只在手机 App 连回局域网后完成。
- 这些应用更新到新版本后，数据库字段/界面类名可能变化；失效时先看控制台是否还显示它们的“进行中/完成”状态。

## 已验证的可靠性和安全行为

> 以下可靠性测试均在手机与电脑处于可互访网络时完成。2026-12-16 22:29 手机曾切到 `OtherWiFi_5G` 而连不上电脑，22:33 切回 `HomeWiFi_5G` 后恢复；若手机换到不可互访的 Wi‑Fi，会暂时收不到通知。

- 手机锁屏时重启电脑端服务：手机上现有前台服务自动重连（TCP 新连接），锁屏期间收到“测试确认”通知并回执成功；不需要打开 App。
- 手机锁屏期间豆包完工提醒和真实确认提醒均正常到达。
- 托盘程序在本机实测：停止服务约 3 秒后由托盘自动拉起；手机在锁屏状态自动重连，并在重启后的新服务上继续收到通知。托盘自身的开机自启动入口已写入当前用户 Run 注册表项，待下次真实重启/注销登录时最终确认。
- ColorOS 未设置“完全允许后台行为”时，锁屏后能观测到系统冻结 App 的日志，导致服务端重启后无法自动重连；设置后冻结日志消失，重连恢复正常。
- 监控和插件都不修改智能体会话内容；对 DSH 的审批/提问只旁路观察并立刻交还原处理流程。
- 服务端控制台、测试接口、刷新配对码只允许本机 `127.0.0.1` 调用；手机端访问需要配对令牌。
- 配对码 6 位、10 分钟有效；同一 IP 连续输错 10 次会被限流 10 分钟。
- 云端推送为可选功能：用本地假 HTTP 服务完成了 17 项单元测试（未配置不发送、文件/环境变量读取、正文开关、非法 SPT、接口失败、5xx 重试等）；真实 WxPusher 送达尚未测试（还没有提供 SPT）。

## 换到笔记本 / 在新电脑上部署

这套程序不绑定这台电脑。把 [dist/agent-beacon-0.1.0.zip](../dist/agent-beacon-0.1.0.zip) 拷到笔记本解压即可（或直接拷整个 `agent-beacon` 文件夹；压缩包不含构建缓存和运行日志）。

1. **安装 Node.js 22.5 或更新版本**（本机是 26.13.1；监控 SQLite 使用 Node 内置的 `node:sqlite`）。
2. 解压/拷贝项目文件夹，先双击 [install-autostart.cmd](../install-autostart.cmd)（会请求管理员权限）：它会登记当前用户的最高权限登录计划任务、把托盘设为 High 完整性并立即启动托盘，由托盘拉起服务。如果只想临时运行一次，也可以双击 `start-beacon.cmd`（同样会请求管理员权限）。Windows 若询问防火墙，允许“专用网络”；否则手机无法连接 8787 端口。当前家用路由器下，电脑插网线、手机连 Wi-Fi 也能工作。
3. 在手机 App 点“更换电脑”，填写笔记本控制台显示的地址和配对码；如果手机和笔记本处于同一网段，可以直接点“发现电脑”。如果笔记本和手机连的是同一个 Wi‑Fi（例如 `HomeWiFi_5G`），它们应同在 `192.168.0.x`；如果笔记本有线接在主路由、手机仍在 Tenda 后面，则依旧跨网段，要手动填地址。电脑的 IP 可能因网络变化而不同，换网络后以那台电脑控制台显示的地址为准。
4. 如果要笔记本上的 **DSH** 也上报事件：把本文件夹的 `plugin` 目录作为本地 DSH 插件安装并启用。可以让笔记本上的 DSH 助手执行：“把 `…\agent-beacon\plugin` 作为本地插件安装并启用”。当前这台电脑已装好，无需操作。安装后新开一个 DSH 会话验证。
5. 如果还想监控笔记本上的 WorkBuddy / Lobster AI / 豆包，它们安装并登录后，监控会自动读取本机对应用户目录下的数据库或窗口。
6. 手机同一时间只保持与一台电脑的配对；需要来回切换时点“更换电脑”重新配对即可。

## 项目结构

```
agent-beacon/
├─ server/
│  ├─ index.js           本机 HTTP/SSE + UDP 发现服务
│  ├─ monitors.js        豆包/WorkBuddy/LobsterAI 状态监控
│  ├─ cloud-push.js      可选的 WxPusher 云端推送
│  └─ dashboard.html     本机控制台页面
├─ scripts/
│  ├─ start-server.ps1   后台启动服务
│  ├─ stop-server.ps1    只停止 Agent Beacon 服务
│  ├─ stop-beacon.ps1    托盘+服务一起停止
│  ├─ install-autostart.ps1  登记/删除最高权限计划任务并设置托盘完整性标签
│  └─ doubao-state.ps1   只读读取豆包窗口状态
├─ tray/
│  ├─ AgentBeaconTray.cs 托盘程序源码（WinForms，系统自带 .NET Framework）
│  └─ agent-beacon*.ico  托盘图标
├─ AgentBeaconTray.exe   托盘程序；登录自启动入口（High 完整性）
├─ plugin/               DSH 插件 dsh-agent-beacon（本地安装目录）
├─ android/              Android 工程（Java，minSdk 26）
├─ test/                 监控、插件、云端推送、HTTP 端到端测试
├─ config.example.json   云端推送配置示例（复制为 config.local.json 后填写 SPT）
├─ dist/AgentBeacon-0.1.0.apk  可直接安装的 APK
├─ docs/screenshots/     界面截图
├─ logs/                 运行日志（server.out.log / server.err.log / server.pid / tray.log）
├─ start-beacon.cmd      手动启动服务并打开控制台，同时启动托盘（会请求管理员权限）
├─ stop-beacon.cmd       停止托盘和服务（会请求管理员权限）
├─ install-autostart.cmd 登记最高权限登录计划任务并重启托盘
└─ uninstall-autostart.cmd 取消登录自启动（不停止运行中的托盘）
```

## 运行细节与开发

### 服务端参数

```powershell
node server/index.js [--port 8787] [--udp-port 8788] [--bind 0.0.0.0] [--name PC] [--data DIR]
```

同名环境变量：`AGENT_BEACON_PORT`、`AGENT_BEACON_UDP_PORT`、`AGENT_BEACON_BIND`、`AGENT_BEACON_NAME`、`AGENT_BEACON_DATA`。

云端推送环境变量：`AGENT_BEACON_WXPUSHER_SPT`（优先于 `config.local.json`）、`AGENT_BEACON_WXPUSHER_INCLUDE_DETAIL`。

主要接口：

| 接口 | 说明 |
| --- | --- |
| `GET /` | 控制台（仅本机） |
| `GET /api/health` | 健康检查（含 `cloudPush` 配置状态，不返回 SPT） |
| `GET /api/snapshot` | 状态快照（手机需令牌；本机可直接访问） |
| `GET /api/events` | SSE：快照 + 智能体状态变化 + 通知（手机需令牌） |
| `POST /api/pair` | 用配对码换取设备令牌 |
| `POST /api/ack` | 手机确认已收到提醒（需设备令牌） |
| `POST /api/ingest` | 插件/监控上报事件（需本地 ingest 令牌） |
| `POST /api/test` | 发送测试通知（仅本机） |
| `POST /api/pairing/refresh` | 刷新配对码（仅本机） |

数据目录默认是 `C:\Users\<你>\.agent-beacon\`：

- `state.json`：已配对设备（只存令牌哈希）、智能体状态、通知历史、配对码；
- `ingest-token.txt`：DSH 插件上报用令牌（仅本机插件使用）；
- `plugin.log`：插件运行日志。

DSH 插件默认向 `http://127.0.0.1:8787/api/ingest` 上报；可用 `AGENT_BEACON_URL` 和 `AGENT_BEACON_TOKEN_FILE` 覆盖。

### 测试

```powershell
cd agent-beacon
node test/monitors-test.mjs   # 使用临时 SQLite，不会读写真实智能体数据
node test/plugin-test.mjs     # 用模拟 DSH 上下文验证插件的各分支
node test/cloud-push-test.mjs # 用本机假 HTTP 服务测试云端推送，不需要真实 SPT
```

`test/smoke.mjs` 会向正在运行的服务新增一个 `smoke-test` 设备和一条测试通知，仅建议在测试实例上运行：

```powershell
node test/smoke.mjs
```

注意：该文件操作的是当前服务状态；跑完后需要手工清理 `state.json` 中的 `smoke-test` 设备和 `test` 来源通知（本机已清理过测试数据）。

### 重新构建 Android APK

需要 JDK 17、Android SDK Platform 34 和 Gradle 8.5（本机路径如下）：

```powershell
cd agent-beacon\android
$env:JAVA_HOME='D:\apkbuild\jdk17\jdk-17.0.20+8'
$env:ANDROID_HOME='D:\apkbuild\android-sdk'
$env:ANDROID_SDK_ROOT=$env:ANDROID_HOME
D:\apkbuild\gradle\gradle-8.5\bin\gradle.bat assembleDebug --no-daemon
```

产物在 `android\app\build\outputs\apk\debug\app-debug.apk`，本仓库的 [dist/AgentBeacon-0.1.0.apk](../dist/AgentBeacon-0.1.0.apk) 是它的拷贝。安装：`adb -s <手机序列号> install -r dist\AgentBeacon-0.1.0.apk`。

## 发现电脑与跨网段

手机 App 的“发现电脑”会做两件事：

1. 向 `255.255.255.255` 和各网络接口的广播地址发送 UDP 8788 探测；
2. 备用：向手机所在 `/24` 网段的 1–254 号地址逐个发 UDP 8788 探测，用于路由器丢弃广播/组播的场景。

**只有手机与电脑处于同一 IP 子网时，自动发现才可能成功。**

### 当前这台电脑的实际网络

- 电脑：`vEthernet (Ubuntu-VM-External)` 的 `192.168.1.177/24` 是**手动静态地址**（`Dhcp=Disabled`，`PrefixOrigin/SuffixOrigin=Manual`），默认网关是主路由 `192.168.1.1`。因此这台电脑当前不会因为 DHCP 租期变化而换 IP。
- 手机：连接 Wi‑Fi `HomeWiFi_5G` 后拿到 `192.168.0.197/24`，网关 `192.168.0.1` 是 Tenda 路由器。
- 主路由给 Tenda 的 WAN 口分配了 `192.168.1.89`，所以电脑看到的手机连接来源是 `192.168.1.89`，不是手机自己的 `192.168.0.197`。这是**双层 NAT**：手机在 Tenda 内网、电脑在主路由内网，两者不在同一个二层局域网。
- 因此：手机主动连接 `http://192.168.1.177:8787` 可以成功（当前 App 就是这样工作的）；电脑不能主动连接手机；手机发出的 UDP 广播到不了电脑，所以“发现电脑”找不到。
- 已实测：这种网络下广播发现失败；从手机向电脑 `192.168.1.177:8788` 发单播 UDP 能收到应答；手动填地址配对正常。
- 2026-12-16 22:29 手机曾短暂切到 `OtherWiFi_5G`（手机 `192.168.1.51`；当时电脑还短暂有 WLAN `192.168.1.39`），但手机到 `.177` 和 `.39` 的 TCP 都报 `No route to host`，电脑也 ping 不通手机；22:33 手机切回 `HomeWiFi_5G` 后恢复连接。可见**只看 IP 前三段相同还不够，手机和电脑必须接在允许互访的网络里**。如果以后又连不上，先对比手机当前 Wi‑Fi 和控制台显示的“手机访问地址”。

### 想自动发现，或者以后用笔记本

- 如果手机连的是另一个无法访问电脑的 Wi‑Fi（例如之前的 `OtherWiFi_5G`），先切回 `HomeWiFi_5G` 或任何两者可互访的网络；否则手动填地址也连不上，只能改用[云端推送](#云端推送可选手机不在家也能收到)。
- **不改网络**：在手机 App 手动填写控制台显示的地址和配对码；更换电脑时也一样，当前即可正常使用。
- **让手机和电脑处于同一子网**：
  1. 把 Tenda 改成 AP/桥接模式（或把手机接到主路由 Wi‑Fi），让手机从主路由获取 `192.168.1.x` 地址；或
  2. 让手机连接主路由的 Wi‑Fi，而不是 Tenda 的 Wi‑Fi。
  改完后确认手机和电脑地址前三段相同，再试“发现电脑”；同时确认没有开启“访客网络/客户端隔离”。
- **以后用笔记本**：如果笔记本和手机连的是同一个 Wi‑Fi（例如 `HomeWiFi_5G`），它们应同在 `192.168.0.x`，此时“发现电脑”应可用（尚未在真实笔记本上验证）。如果笔记本有线接在主路由，则可能是 `192.168.1.x`，仍跨网段，继续手动填写笔记本控制台显示的地址。换网络后一律以那台电脑控制台显示的地址为准。
- “发现电脑”的第二重逐地址扫描也已编译进 APK，但在当前双 NAT 网络下同样到不了电脑，因此还没有在真正同网段的网络里做成功发现验证。

## 常见问题

**手机收不到通知？**  
先确认手机状态是“已连接”，且控制台“最近提醒”里有记录。再用控制台测试按钮发一条；如果手机亮了但没弹窗，检查系统通知权限/免打扰；如果锁屏后失联，按上面的 ColorOS/电池设置处理。默认情况下手机和电脑不在同一网络时收不到，这是正常的。**如果手机状态是“暂时连不上电脑”**：这台电脑当前应让手机连 `HomeWiFi_5G`、地址填 `http://192.168.1.177:8787`；手机切到其他不可互访的 Wi‑Fi（例如 `OtherWiFi_5G`）时会连不上，切回即可。

**手机重启后没有自动恢复？**  
需要 ColorOS 的“允许自启动”权限。2026-12-16 实测：未开启该权限时，手机重启后 Agent Beacon 没有随之启动，服务端重启也就不会自动重连；手动打开 App 并确认连上可用 Wi‑Fi 后恢复。请到 设置 → 应用 → Agent Beacon → 耗电管理/自启动 中允许“自启动”，重启后检查一次。

**电脑 IP 会不会变？需要固定 IP 吗？**  
当前这台电脑的 `192.168.1.177` 本身就是手动静态地址（DHCP 关闭），不会因 DHCP 到期而改变，所以这次连不上不是“没固定 IP”造成的。换笔记本或换网络时 IP 仍可能不同，以那台电脑控制台显示的“手机访问地址”为准；如果手机里保存的地址过时，点“更换电脑”重新填写并配对即可。

**人在外面、手机用移动流量，也想收通知？**  
配置 [云端推送（可选）](#云端推送可选手机不在家也能收到) 的 WxPusher SPT 即可，云端副本会在微信里到达；电脑仍然需要开机并运行 Agent Beacon。云端与手机 App 是两条独立通道，回到局域网后 App 可能再补发一次未回执的本地通知。

**服务端起不来？**  
看 `logs\server.err.log`。常见原因：Node 版本低于 22.5（没有 `node:sqlite`）、8787 端口被别的程序占用、或从别的目录启动了错误的脚本。直接双击 `start-beacon.cmd` 即可（会请求管理员权限）。

**豆包一直显示“离线 / 当前窗口不可用 / 读不到窗口内容”？**
先确认电脑上的豆包窗口确实开着。若服务启动后 `logs\server.err.log` 还在持续追加 `[state] Cannot write ...state.json: EPERM`（旧日志里的历史行不算），或者豆包以管理员身份（High 完整性）运行而托盘是 Medium，通常是因为 `AgentBeaconTray.exe` 的完整性标签不对（DSH 工作区会继承 Low），或登录任务不是以最高权限运行。在管理员 PowerShell 中运行（或直接双击）[install-autostart.cmd](../install-autostart.cmd)，它会登记最高权限计划任务，并把 exe 的完整性标签设为 High。诊断时可执行：

```powershell
icacls .\AgentBeaconTray.exe | Select-String 'Mandatory Label'
(Get-ScheduledTask -TaskName AgentBeaconTray).Principal | Format-List RunLevel,LogonType,UserId
```

正确时文件标签应为 `High Mandatory Level`，任务的 `RunLevel` 应为 `Highest`。**重新编译或用新 exe 覆盖后，请再运行一次 `install-autostart.cmd`**：新文件仍会从 DSH 工作区继承 Low，而安装脚本会重新把它设为 High；同时不要手工执行 `icacls ... /setintegritylevel Medium`，那会让托盘只能以 Medium 启动，无法读取管理员权限的豆包。若只是临时关掉豆包窗口后重新打开，当前版本会在探测恢复后自动从“离线”切回“在线”。

**开机后没看到托盘图标？**  
托盘程序是当前 Windows 用户登录后由计划任务 `AgentBeaconTray` 启动的，不是系统服务；先确认已经登录。展开任务栏右下角的 `^` 折叠菜单找绿色圆底白色 B 图标：双击打开控制台，右键查看“状态：运行中”。若没有，看 `logs\tray.log`，并检查计划任务：

```powershell
Get-ScheduledTask -TaskName AgentBeaconTray | Format-List TaskName,State
Get-ScheduledTaskInfo -TaskName AgentBeaconTray | Format-List LastRunTime,LastTaskResult
```

任务正在运行时 `LastTaskResult` 为 `0x41301`（267009）是正常的。重新设置可双击 `install-autostart.cmd`；安装脚本会同时清理旧 Run 项，避免两个入口互相抢占，托盘菜单的“开机自启动”在安全策略拦截时也会给出提示，此时同样用这个脚本。

**DSH 没有状态？**  
看控制台有没有 DSH 会话项；没有的话检查 DSH 的 `dsh-agent-beacon` 插件是否启用（当前电脑已启用）。若刚装/更新插件，重新打开一轮 DSH 会话。`%USERPROFILE%\.agent-beacon\plugin.log` 会记录插件上报错误。

**WorkBuddy / LobsterAI 没状态？**  
它们必须是在这台电脑上运行并已登录的版本，且本机用户目录下存在对应数据库。首次打开时如果没有活动会话，控制台里可能暂时不显示它们；运行一轮对话后会更新。若应用升级改了数据库字段，需要相应调整 `server/monitors.js`。

**“发现电脑”一直找不到？**  
先确认手机和电脑在同一网段；当前环境下请直接手动填写。手动地址就在控制台右侧“手机访问地址”。如果想让自动发现可用，参考上面的[发现电脑与跨网段](#发现电脑与跨网段)：把 Tenda 改 AP 模式或让手机连主路由 Wi‑Fi。

## 安全说明

- 默认所有数据只在你的家庭局域网内传输，没有云端或第三方。开启可选的 WxPusher 云端推送后，通知标题/正文会发送给 WxPusher 官方服务并由其通过微信送达；SPT 等同于发送密码，不要分享 `config.local.json`。HTTPS 未启用（局域网内明文 HTTP），不要将 8787/8788 端口映射到公网。
- 控制台、测试和配对码刷新接口只允许本机访问；手机配对后使用随机令牌。配对码有效期为 10 分钟，错误尝试有限流。
- 监控程序只读：不会改智能体的会话、数据库或配置；DSH 插件的提问处理器会立刻把控制权交还原界面。
- 日志和状态里可能包含智能体会话标题/摘要，请按个人隐私数据对待 `state.json` 和 `logs/`。
