# DSH 集成：`dsh-agent-beacon` 插件

Agent Beacon 对 DeepSeek Harness（DSH）的监控完全建立在一个本地插件上。DSH 的事件流比「读窗口」可靠得多：一轮任务什么时候开始、什么时候结束、因为什么结束、有没有在等用户批准工具，都是明确的事件，不需要猜。本文说明这个插件凭什么能拿到这些事件、拿到后做了什么、以及怎么调试。

## 1. DSH 的插件模型（`plugin/` 为什么长这样）

DSH 是「一切皆插件」的架构（由 Cordis 驱动）：模型、工具、会话、沙箱、存储、循环、UI 都是插件，第三方扩展同样以插件包的形式加入，不修改 DSH 源码。

一个 DSH 插件最小构成两部分：

```
dsh-agent-beacon/
├─ package.json       包元信息 + dsh 清单段（bundle.patch 指向补丁文件）
├─ cordis.patch.yml   往插件树里 insert 一行，告诉 DSH 加载哪个插件
├─ index.js           插件实现：export name / apply(ctx)
├─ icon.svg           界面展示用图标
└─ locale/*.json      中英文名称与描述
```

`package.json` 里与 DSH 相关的字段：

```json
"dsh": {
  "manifestVersion": 1,
  "bundle": { "patch": "./cordis.patch.yml" }
},
"engines": { "node": ">=20", "dsh": ">=0.2.0-rc.2 <0.3.0-0" }
```

`cordis.patch.yml` 只有一句有效的插入：

```yaml
- insert:
    - id: agent-beacon
      name: dsh-agent-beacon
```

插件入口导出一个 `apply(ctx)`，通过 `ctx` 订阅事件、注册资源。**关键纪律：`apply` 里创建的定时器、监听器、队列都必须用 `ctx.effect()` 登记**，插件被卸载或热更新时由框架按逆序回收。本插件的清理段就是：

```js
ctx.effect(() => () => {
  if (timer) clearTimeout(timer);
  timer = undefined;
  clearInterval(heartbeat);
  queue.length = 0;
}, 'agent-beacon queue');
```

没有这一步，热更新会留下野定时器和泄漏的队列——这是「插件能反复挂载卸载」的前提。

## 2. 订阅了哪些事件

```js
ctx.on('session/event', onSessionEvent, { global: true });
ctx.on('user-questions/request', onQuestionRequest, { global: true, prepend: true });
```

`global: true` 表示拿到所有会话的事件，而不只是当前焦点会话。

| DSH 事件 | 判定 | 推给手机的状态 |
| --- | --- | --- |
| `session/title` | 记录最新的会话标题，作为任务说明的首选 | 不改变状态；用于后续上报的 `name` 和正文前缀 |
| `user/message`（人类消息） | 记录首条用户消息的文本块，作为没有标题时的备选 | 同上 |
| `turn/start` | — | `working`（进行中，不发通知） |
| `approval/asked` | `data.toolName` / `data.reason` 组成文案 | `waiting`：「DSH 等待你批准工具调用」 |
| `approval/decided` | — | `working`：「确认已处理」 |
| `turn/end` → `completed` | — | `done`：「DSH 本轮已完成」 |
| `turn/end` → `max-tokens` | 带 `reason.error` | `done`：「上下文达到上限」 |
| `turn/end` → `error` | `errorText(reason.error)` 归一化 | `error`：「DSH 运行出错」 |
| `turn/end` → `blocked` | 若此前已因审批/提问通知过，只发「请处理确认」 | `waiting`：「已暂停，等待你确认」 |
| `turn/end` → 其它 | — | `idle`（停止，不发通知） |
| `user-questions/request` | 取 `questions[0]` 的 `header` + `question`，按 `intent.kind` 分文案 | `waiting`：批准 / 确认计划 / 回答问题 |
| `tool/result`、`user/message`（且此前在等提问） | — | `working`：「已收到你的回答」 |

### 任务说明（`name` 里的“具体在干嘛”）

上报的 `name` 形如 `DSH · <任务> · <会话 id 前 6 位>`，任务按以下优先级取得，**不再使用工作区目录名**：

1. 运行中收到的最新 `session/title`（包含用户在 DSH 里给会话改的名字；这个事件是日志级的，不会进入模型上下文）。
2. 第一次为某个会话上报时，如果还没收到标题事件，就从 `session.snapshotEvents()` 里补读最新的 `session/title`；插件在会话中途被重载后也能拿到标题。
3. 如果这个会话没有标题，退到首条人类 `user/message` 的文本块（不是系统注入的上下文，也不是用户逐条追加的“继续”）。
4. 以上都没有时用 `DSH · 会话 <id 前 6 位>`，不会回退到 `default-workspace` 之类的目录名。

任务说明会清掉控制字符、折叠空白并限 36 个字符；超出时最后一个字符显示 `…`。`waiting`、`done`、`error`、`idle` 的 `detail` 再以 `任务「<任务>」：` 开头，`working` 不带正文。会话标题在首轮结束前可能还没生成，此时第一条通知会用首条用户消息作为说明；之后收到标题事件会自动改用标题。

去抖用的是每个会话一份的 `sessionStates`（上限 500 条，FIFO 淘汰）：记住「这个会话当前在等什么」，从而区分「停下来等用户」和「真正结束」，也避免审批事件与它引发的 `blocked` 各发一条重复提醒。

子代理会话（`session.header.origin === 'subagent'`）直接忽略——子代理的完成不是用户关心的完成。

## 3. 三条不可越界的纪律

1. **只观察，不拦截。** 问题处理器处理完业务逻辑后立刻 `return next()`，把回答权交还原本的界面；插件不回答用户问题、不改会话内容、不向会话追加消息。
2. **不因为监控而拖慢 DSH。** 上报是 fire-and-forget：事件推进队列，队列由独立的定时器异步 drain，HTTP 超时 2.5 秒，失败只影响队列。
3. **不假设服务端在。** 令牌文件不存在或服务端没起来时，内存最多排队 200 条，2 秒起步、最长 30 秒指数退避重试；服务端一起来，积压自动补齐。

## 4. 上报协议

```
POST http://127.0.0.1:8787/api/ingest
x-ingest-token: <--从 %USERPROFILE%\.agent-beacon\ingest-token.txt 读取-->

{
  "source": "dsh",
  "id": "dsh:<sessionId>",
  "name": "DSH · 修复部署脚本 · 4445dc",
  "status": "done", "kind": "done",
  "title": "DSH 本轮已完成",
  "detail": "任务「修复部署脚本」：已完工，可以查看结果了。",
  "dedupeKey": "turn-end:<uuid>"
}
```

- `detail` 截断到 600 字符，标题单行化，避免一条异常把通知糊成一屏；`name` 的任务说明在插件内先限 36 字符，服务端再统一裁到 100 字符。
- `kind: "hello"` 是心跳（60 秒一次，`setInterval` 已 `unref()`），带插件版本、主机名、pid。服务端只把它记进 `plugins` 用于「插件在线」展示，**不生成通知**。
- 服务端地址与令牌路径可用 `AGENT_BEACON_URL`、`AGENT_BEACON_TOKEN_FILE` 覆盖，方便换机或调试。

## 5. 安装与验证

1. 把 `plugin/` 目录作为本地 DSH 插件安装并启用（DSH 侧「插件」入口，或让 DSH 助手执行：「把 `…\agent-beacon\plugin` 作为本地插件安装并启用」）。
2. 确认本机 Agent Beacon 服务在跑：<http://127.0.0.1:8787/api/health>。
3. **新开一个 DSH 会话**（已开的会话不会补发历史事件），让它跑一轮，控制台应出现该项并在一轮结束时收到「DSH 本轮已完成」。
4. 排查顺序：`%USERPROFILE%\.agent-beacon\plugin.log`（插件侧）→ 控制台是否显示该插件在线 → `logs\server.err.log`（服务端侧）。

已验证的组合：DSH 0.2.2-rc.5 + 本插件 0.1.0；0.1.1 的任务说明改动由 `test/plugin-test.mjs` 覆盖（标题、快照补读、标题热更新、首条用户消息回退、超长截断和无标题回退）。审批/提问分支是用模拟 DSH 上下文验证的；当前 DSH 的审批策略是「不询问（danger-full-access）」，所以真实环境很少触发审批通知。

## 6. 版本兼容与已知边界

- `engines.dsh` 限定 `>=0.2.0-rc.2 <0.3.0-0`。DSH 处于快速迭代期，事件名或负载字段变化会直接影响本插件——升级 DSH 后请跑一轮会话确认。
- 插件依赖三类事件：会话事件、问题请求（瀑布）、以及审批事件。若某个版本把审批并入问题请求，`approval/*` 分支会静默失效，但「等待你确认」仍会由问题请求兜住。
- 插件不为启用前的历史事件补发通知；它只在首次为某个会话上报时，从该会话的内存事件快照里补读标题和首条用户消息用于任务名，不枚举或读取磁盘上的历史会话。
