# dsh-agent-beacon

DSH 的局域网通知插件。它把以下事件发给本机的 Agent Beacon 服务：

- 一轮任务完成（`turn/end` → `completed` / `max-tokens`）
- 一轮任务出错（`turn/end` → `error`）
- 等待工具调用许可（`approval/asked`）
- 等待用户回答或确认（`user-questions/request` 瀑布事件）
- 因等待用户处理而暂停（`turn/end` → `blocked`）

它只观察事件，不拦截审批、不回答问题、不向会话追加消息。问题请求的处理函数会立即 `return next()`，把回答权交给原本的界面。

## 服务端地址

默认向 `http://127.0.0.1:8787/api/ingest` 上报，令牌从
`%USERPROFILE%\.agent-beacon\ingest-token.txt` 读取。可用环境变量覆盖：

- `AGENT_BEACON_URL`
- `AGENT_BEACON_TOKEN_FILE`

服务端未启动时，事件最多在内存中排队 200 条，并以 2 秒起步、最长 30 秒的退避重试。
