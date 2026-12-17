/**
 * dsh-agent-beacon — forward DSH task completion, approvals and questions to
 * Agent Beacon on the same PC. The server then pushes them to the phone over
 * the LAN. This plugin never claims or delays an interaction and never appends
 * to a session from inside a session/event listener.
 *
 * @module dsh-agent-beacon
 */
import path from 'node:path';
import os from 'node:os';
import { readFileSync, mkdirSync, appendFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

export const name = 'agent-beacon';

const SERVER_URL = (process.env.AGENT_BEACON_URL || 'http://127.0.0.1:8787').replace(/\/+$/, '');
const TOKEN_FILE = process.env.AGENT_BEACON_TOKEN_FILE
  || path.join(os.homedir(), '.agent-beacon', 'ingest-token.txt');
const LOG_FILE = process.env.AGENT_BEACON_PLUGIN_LOG
  || path.join(os.homedir(), '.agent-beacon', 'plugin.log');
const PLUGIN_VERSION = '0.1.1';

function pluginLog(message) {
  try {
    mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    appendFileSync(LOG_FILE, `${new Date().toISOString()} ${message}\n`);
  } catch { /* diagnostics must never break the plugin */ }
}

/** @type {Array<Record<string, unknown>>} */
const queue = [];
let timer;
let busy = false;
let backoff = 2_000;
let failureLogged = false;

function schedule(ms) {
  if (timer || busy) return;
  timer = setTimeout(() => {
    timer = undefined;
    void drain();
  }, ms);
}

function enqueue(payload) {
  queue.push(payload);
  if (queue.length > 200) queue.shift();
  schedule(0);
}

async function postOne(payload) {
  let token;
  try {
    token = readFileSync(TOKEN_FILE, 'utf8').trim();
  } catch {
    if (!failureLogged) {
      console.warn(`[agent-beacon] 等待服务端令牌文件：${TOKEN_FILE}`);
      failureLogged = true;
    }
    return false;
  }
  if (!token) return false;
  try {
    const response = await fetch(`${SERVER_URL}/api/ingest`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-ingest-token': token,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(2_500),
    });
    if (!response.ok) {
      if (!failureLogged) {
        console.warn(`[agent-beacon] 服务端返回 HTTP ${response.status}`);
        failureLogged = true;
      }
      return false;
    }
    failureLogged = false;
    return true;
  } catch (error) {
    if (!failureLogged) {
      console.warn(`[agent-beacon] 暂时无法连接 ${SERVER_URL}：${error?.message || error}`);
      failureLogged = true;
    }
    return false;
  }
}

async function drain() {
  if (busy) return;
  busy = true;
  let failed = false;
  try {
    while (queue.length > 0) {
      const ok = await postOne(queue[0]);
      if (!ok) {
        failed = true;
        break;
      }
      queue.shift();
      backoff = 2_000;
    }
  } finally {
    busy = false;
    if (queue.length > 0) {
      if (failed) backoff = Math.min(backoff * 2, 30_000);
      schedule(backoff);
    }
  }
}

/** @type {Map<string, {waiting?: string, title?: string, firstUserText?: string, factsLoaded?: boolean}>} */
const sessionStates = new Map();

const TASK_MAX_CHARS = 36;

function cleanTaskText(value) {
  return String(value || '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

function shortTask(value, max = TASK_MAX_CHARS) {
  const chars = Array.from(cleanTaskText(value));
  if (chars.length <= max) return chars.join('');
  return `${chars.slice(0, max - 1).join('').trimEnd()}…`;
}

function userMessageText(data) {
  if (data?.source?.kind !== 'user') return '';
  const blocks = Array.isArray(data.content) ? data.content : [];
  return blocks
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join(' ');
}

function readSessionFacts(session) {
  const facts = {};
  try {
    const events = session?.snapshotEvents?.();
    if (!Array.isArray(events)) return facts;
    for (const event of events) {
      if (event?.type === 'session/title') {
        const title = shortTask(event.data?.title);
        if (title) facts.title = title;
      } else if (event?.type === 'user/message' && event.data?.source?.kind === 'user') {
        const text = shortTask(userMessageText(event.data));
        if (text && !facts.firstUserText) facts.firstUserText = text;
      }
    }
  } catch { /* live title/message events still populate the task */ }
  return facts;
}

function sessionTask(session, state) {
  if (!state.factsLoaded && typeof session?.snapshotEvents === 'function') {
    state.factsLoaded = true;
    const facts = readSessionFacts(session);
    if (!state.title && facts.title) state.title = facts.title;
    if (!state.firstUserText && facts.firstUserText) state.firstUserText = facts.firstUserText;
  }
  return state.title || state.firstUserText || '';
}

function sessionState(session) {
  const id = String(session.id);
  let state = sessionStates.get(id);
  if (!state) {
    state = {};
    sessionStates.set(id, state);
    if (sessionStates.size > 500) {
      const oldest = sessionStates.keys().next().value;
      if (oldest !== undefined) sessionStates.delete(oldest);
    }
  }
  return state;
}

function isSubagent(session) {
  return session?.header?.origin === 'subagent';
}

function sessionLabel(session, task) {
  const id = String(session?.id || 'unknown');
  return task ? `DSH · ${task} · ${id.slice(0, 6)}` : `DSH · 会话 ${id.slice(0, 6)}`;
}

function send(session, kind, title, detail, dedupeKey) {
  const state = sessionState(session);
  const task = sessionTask(session, state);
  let body = String(detail || '');
  if (task && kind !== 'working' && body) body = `任务「${task}」：${body}`;
  enqueue({
    source: 'dsh',
    id: `dsh:${session.id}`,
    name: sessionLabel(session, task),
    status: kind,
    kind,
    title: title || '',
    detail: body.slice(0, 600),
    dedupeKey: dedupeKey || undefined,
  });
}

function errorText(error) {
  if (error === undefined || error === null) return '本轮运行失败。';
  if (typeof error === 'string') return error.slice(0, 500);
  const parts = [];
  if (typeof error.message === 'string') parts.push(error.message);
  else if (typeof error.code === 'string') parts.push(error.code);
  if (typeof error.code === 'string' && typeof error.message === 'string') parts.push(`(${error.code})`);
  if (parts.length === 0) {
    try { parts.push(JSON.stringify(error)); } catch { parts.push(String(error)); }
  }
  return parts.join(' ').slice(0, 500) || '本轮运行失败。';
}

function handleSessionEvent(session, event) {
  if (!session?.id || !event || isSubagent(session)) return;
  const type = event.type;
  const data = event.data || {};
  const state = sessionState(session);

  if (type === 'session/title') {
    const task = shortTask(data.title);
    if (task) state.title = task;
    return;
  }

  if (type === 'user/message') {
    if (data?.source?.kind === 'user') {
      const text = shortTask(userMessageText(data));
      if (text && !state.firstUserText) state.firstUserText = text;
    }
  }

  if (type === 'turn/start') {
    state.waiting = undefined;
    send(session, 'working', '', '', undefined);
    return;
  }

  if (type === 'approval/asked') {
    state.waiting = 'approval';
    const action = data.toolName ? `工具：${data.toolName}` : '工具调用需要你的许可。';
    const reason = data.reason ? `；原因：${data.reason}` : '';
    send(session, 'waiting', 'DSH 等待你批准工具调用', `${action}${reason}`, `approval:${data.id || randomUUID()}`);
    return;
  }

  if (type === 'approval/decided') {
    if (state.waiting === 'approval') state.waiting = undefined;
    send(session, 'working', '确认已处理', 'DSH 继续处理中。', undefined);
    return;
  }

  if (type === 'turn/end') {
    const reason = data.reason || {};
    const kind = reason.kind || 'completed';
    if (kind === 'completed') {
      state.waiting = undefined;
      send(session, 'done', 'DSH 本轮已完成', '已完工，可以查看结果了。', `turn-end:${randomUUID()}`);
    } else if (kind === 'max-tokens') {
      state.waiting = undefined;
      send(session, 'done', 'DSH 本轮已结束', `上下文达到上限：${errorText(reason.error)}`, `turn-end:${randomUUID()}`);
    } else if (kind === 'error') {
      state.waiting = undefined;
      send(session, 'error', 'DSH 运行出错', errorText(reason.error), `turn-end:${randomUUID()}`);
    } else if (kind === 'blocked') {
      if (state.waiting) {
        // Already told the user through approval/asked or the question prompt.
        send(session, 'waiting', 'DSH 正在等待你处理', '请处理确认或回答问题后继续。', `blocked:${randomUUID()}`);
      } else {
        state.waiting = 'blocked';
        send(session, 'waiting', 'DSH 已暂停，等待你确认', '已暂停，等你决定是否继续。', `blocked:${randomUUID()}`);
      }
    } else {
      state.waiting = undefined;
      send(session, 'idle', '', '本轮已停止。', undefined);
    }
    return;
  }

  if (state.waiting === 'question' && (type === 'tool/result' || type === 'user/message')) {
    state.waiting = undefined;
    send(session, 'working', '已收到你的回答', 'DSH 继续处理中。', undefined);
  }
}

function handleQuestionRequest(request, next) {
  try {
    const session = request?.agent?.session;
    if (session && !isSubagent(session)) {
      const state = sessionState(session);
      state.waiting = 'question';
      const first = request.questions?.[0];
      const header = first?.header ? `${first.header}：` : '';
      const question = `${header}${first?.question || '需要你回答一个问题'}`;
      const intent = first?.intent?.kind;
      const title = intent === 'approval'
        ? 'DSH 需要你批准'
        : intent === 'plan-review'
          ? 'DSH 等待你确认计划'
          : 'DSH 需要你回答问题';
      const callId = request.wait?.callId || randomUUID();
      send(session, 'waiting', title, question, `question:${String(callId)}`);
    }
  } catch (error) {
    console.warn(`[agent-beacon] question handler: ${error?.message || error}`);
  }
  return next();
}

export function apply(ctx) {
  const hello = () => enqueue({
    source: 'dsh',
    id: 'dsh-plugin',
    name: 'DSH 监控插件',
    kind: 'hello',
    version: PLUGIN_VERSION,
    host: os.hostname(),
    pid: process.pid,
  });

  ctx.on('session/event', (session, event) => {
    try {
      handleSessionEvent(session, event);
    } catch (error) {
      pluginLog(`session handler: ${error?.message || error}`);
      console.warn(`[agent-beacon] session handler: ${error?.message || error}`);
    }
  }, { global: true });

  ctx.on('user-questions/request', handleQuestionRequest, { global: true, prepend: true });

  hello();
  const heartbeat = setInterval(hello, 60_000);
  heartbeat.unref?.();

  ctx.effect(() => () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    clearInterval(heartbeat);
    queue.length = 0;
  }, 'agent-beacon queue');

  pluginLog(`apply: server=${SERVER_URL} tokenFile=${TOKEN_FILE} pid=${process.pid}`);
  console.info(`[agent-beacon] 已启用，服务端 ${SERVER_URL}`);
}
