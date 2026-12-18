/**
 * Agent Beacon - desktop monitors for local agent apps.
 *
 * All monitors are read-only and use data already present on this PC:
 *  - WorkBuddy : %USERPROFILE%\.workbuddy\workbuddy.db (SQLite)
 *  - LobsterAI : %APPDATA%\LobsterAI\lobsterai.sqlite (SQLite)
 *  - Doubao    : Windows UI Automation state, read by scripts/doubao-state.ps1
 *
 * No app is modified and no network request leaves the LAN.
 */
import { DatabaseSync } from 'node:sqlite';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_DIR = path.resolve(__dirname, '..');
const DOUBAO_STATE_SCRIPT = path.join(PROJECT_DIR, 'scripts', 'doubao-state.ps1');

const HOME = os.homedir();
const WORKBUDDY_DB = process.env.AGENT_BEACON_WORKBUDDY_DB
  || path.join(HOME, '.workbuddy', 'workbuddy.db');
const LOBSTER_DB = process.env.AGENT_BEACON_LOBSTER_DB
  || path.join(process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming'), 'LobsterAI', 'lobsterai.sqlite');

const ACTIVE_STALE_MS = 30 * 60 * 1000;
const POLL_MS = 1200;
// Each Doubao probe spawns PowerShell and walks the whole accessibility tree
// (~0.5-1 s). Polling every 1.2 s kept one core half busy and made slow probes
// look like failures, so only the UI probe is paced gentler.
const DOUBAO_POLL_MS = 2000;
// A missing process is the only honest offline signal. A hidden window, an
// unreadable tree or a timed-out probe only means "cannot observe right now".
const DOUBAO_OFFLINE_AFTER = 3;
const DOUBAO_UNOBSERVABLE_AFTER = 6;
const DOUBAO_PROBE_TIMEOUT_MS = 15000;

function shortTitle(value, max = 48) {
  const text = String(value || '').replace(/\s+/g, ' ').trim() || '未命名任务';
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function classifyStatus(raw) {
  const status = String(raw || '').trim().toLowerCase();
  if (!status) return 'idle';
  if (/wait|approv|confirm|review|授权|确认|审核|待批/.test(status)) return 'waiting';
  if (/^(completed|complete|done|success|succeeded|finished)$/.test(status)) return 'done';
  if (/^(error|failed|failure)$/.test(status)) return 'error';
  if (/^(terminated|cancelled|canceled|stopped|idle|archived|deleted|closed|aborted)$/.test(status)) return 'idle';
  return 'working';
}

/**
 * Watches one SQLite table whose rows describe agent sessions.
 * Existing rows are taken as a silent baseline; only subsequent transitions
 * produce notifications.
 */
class SqliteSessionMonitor {
  constructor({ key, label, dbPath, query, alertOnNewCompleted = false, ingest, log }) {
    this.key = key;
    this.label = label;
    this.dbPath = dbPath;
    this.query = query;
    this.alertOnNewCompleted = alertOnNewCompleted;
    this.ingest = ingest;
    this.log = log;
    this.db = null;
    this.known = new Map();
    this.startedAt = Date.now();
    this.timer = null;
    this.polling = false;
    this.failures = 0;
    this.firstPoll = true;
  }

  start() {
    this.timer = setInterval(() => { void this.poll(); }, POLL_MS);
    void this.poll();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.close();
  }

  close() {
    try { this.db?.close(); } catch { /* best effort */ }
    this.db = null;
  }

  open() {
    if (!existsSync(this.dbPath)) return null;
    if (!this.db) this.db = new DatabaseSync(this.dbPath, { readOnly: true });
    return this.db;
  }

  readRows() {
    const db = this.open();
    if (!db) return null;
    return db.prepare(this.query).all();
  }

  async poll() {
    if (this.polling) return;
    this.polling = true;
    try {
      let rows;
      try {
        rows = this.readRows();
      } catch (error) {
        this.failures += 1;
        this.close();
        if (this.failures === 1 || this.failures % 30 === 0) {
          this.log(`[${this.key}] 读取数据库失败: ${error.message}`);
        }
        return;
      }
      if (rows === null || rows === undefined) {
        this.failures = 0;
        return;
      }
      this.failures = 0;
      const now = Date.now();
      const seen = new Set();
      for (const row of rows) {
        if (!row || !row.id) continue;
        const id = String(row.id);
        seen.add(id);
        const title = shortTitle(row.title);
        const rawStatus = String(row.status || '');
        const activityAt = Number(row.activity_at) || Number(row.updated_at) || Number(row.created_at) || 0;
        let effective = classifyStatus(rawStatus);
        if (effective === 'working' && activityAt > 0 && now - activityAt > ACTIVE_STALE_MS) {
          effective = 'idle';
        }
        const previous = this.known.get(id);
        this.known.set(id, { effective, rawStatus, activityAt, title });

        if (!previous) {
          if (effective === 'working') {
            this.publish(row, title, 'working');
            continue;
          }
          if (this.firstPoll) continue;
          if (this.alertOnNewCompleted && activityAt >= this.startedAt - 1000) {
            if (effective === 'waiting') {
              this.publish(row, title, 'waiting', 'waiting', this.waitDedupeKey(id, rawStatus, activityAt));
            } else if (effective === 'done' || effective === 'error') {
              this.finish(row, title, effective, rawStatus, activityAt);
            }
          }
          continue;
        }
        if (previous.effective === effective && previous.rawStatus === rawStatus) continue;

        if (effective === 'working') {
          this.publish(row, title, 'working');
        } else if (effective === 'waiting') {
          this.publish(row, title, 'waiting', 'waiting', this.waitDedupeKey(id, rawStatus, activityAt));
        } else if (effective === 'done' || effective === 'error') {
          this.finish(row, title, effective, rawStatus, activityAt);
        } else {
          this.publish(row, title, 'idle', 'info');
        }
      }
      for (const id of [...this.known.keys()]) {
        if (!seen.has(id)) this.known.delete(id);
      }
      this.firstPoll = false;
    } finally {
      this.polling = false;
    }
  }

  publish(row, title, status, kind = status, dedupeKey) {
    this.ingest({
      source: this.key,
      id: `${this.key}:${row.id}`,
      name: `${this.label} · ${title}`,
      status,
      kind,
      detail: `任务「${title}」`,
      dedupeKey,
    });
  }

  waitDedupeKey(id, rawStatus, activityAt) {
    return `waiting:${id}:${rawStatus}:${activityAt}`;
  }

  finish(row, title, effective, rawStatus, activityAt) {
    const name = `${this.label} · ${title}`;
    if (effective === 'done') {
      this.ingest({
        source: this.key,
        id: `${this.key}:${row.id}`,
        name,
        status: 'done',
        kind: 'done',
        title: `${this.label} 已完成`,
        detail: `任务「${title}」已完成。`,
        dedupeKey: `finished:${rawStatus}:${activityAt}`,
      });
    } else {
      this.ingest({
        source: this.key,
        id: `${this.key}:${row.id}`,
        name,
        status: 'error',
        kind: 'error',
        title: `${this.label} 出错了`,
        detail: `任务「${title}」执行出错。`,
        dedupeKey: `error:${rawStatus}:${activityAt}`,
      });
    }
  }
}

export class DoubaoMonitor {
  constructor({ ingest, log }) {
    this.ingest = ingest;
    this.log = log;
    this.timer = null;
    this.running = false;
    this.failures = 0;
    this.startedAt = Date.now();
    this.firstResult = true;

    this.state = 'unknown';
    this.idleStreak = 0;
    this.generationStart = 0;
    this.generationTitle = '';
    this.waitingSig = '';
    this.lastError = '';
    // Generation that was in flight when the window became unobservable
    // (minimized to tray, UIA timeout). Kept so the completion is reported
    // once the window is readable again.
    this.hiddenGeneration = null;
  }

  start() {
    this.schedule(0);
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  schedule(delay) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { void this.poll(); }, delay);
    this.timer.unref?.();
  }

  runScript() {
    return new Promise(resolve => {
      const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', DOUBAO_STATE_SCRIPT];
      execFile('powershell.exe', args, {
        timeout: DOUBAO_PROBE_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      }, (error, stdout, stderr) => {
        if (error) {
          resolve({ ok: false, error: error.message, stderr: String(stderr || '').slice(0, 200) });
          return;
        }
        try {
          const lines = String(stdout).trim().split(/\r?\n/).filter(Boolean);
          resolve(JSON.parse(lines[lines.length - 1]));
        } catch (parseError) {
          resolve({ ok: false, error: `bad JSON: ${parseError.message}` });
        }
      });
    });
  }

  async poll() {
    if (this.running) return;
    this.running = true;
    try {
      const result = await this.runScript();
      if (result?.ok) {
        this.failures = 0;
        this.lastError = '';
        this.applyResult(result);
      } else {
        this.failures += 1;
        const message = String(result?.error || 'unknown error');
        if (message !== this.lastError) {
          this.log(`[doubao] UI 探测失败 (${this.failures}): ${message}`);
          this.lastError = message;
        }
        if (message === 'process_not_found') {
          // Doubao itself is gone: that really is offline.
          if (this.failures >= DOUBAO_OFFLINE_AFTER) this.setOffline();
        } else if (this.failures >= DOUBAO_UNOBSERVABLE_AFTER) {
          // Window hidden, tree unreadable or probe timed out. The process is
          // still alive, so report "running in background" instead of offline.
          this.setUnobservable(message === 'window_not_found' ? 'window_hidden' : message);
        }
      }
    } finally {
      this.running = false;
      this.schedule(DOUBAO_POLL_MS);
    }
  }

  setOffline() {
    if (this.state === 'offline') return;
    this.state = 'offline';
    this.idleStreak = 0;
    this.hiddenGeneration = null;
    this.log?.('[doubao] 豆包进程已退出，标记离线');
    this.ingest({
      source: 'doubao',
      id: 'doubao:chat',
      name: '豆包',
      status: 'offline',
      kind: 'info',
      detail: '豆包未在运行。',
    });
  }

  setUnobservable(reason) {
    if (this.state === 'unobservable') return;
    if (this.state === 'working') {
      // Hiding/minimizing Doubao removes its accessibility tree. The app
      // keeps generating, so remember the in-flight generation instead of
      // treating the later idle view as a fresh, silent "resumed".
      this.hiddenGeneration = {
        title: this.generationTitle,
        start: this.generationStart,
      };
    }
    this.state = 'unobservable';
    this.idleStreak = 0;
    this.waitingSig = '';
    this.log?.(`[doubao] 窗口暂不可观测（${reason}），进程仍在运行`);
    this.ingest({
      source: 'doubao',
      id: 'doubao:chat',
      name: '豆包',
      status: 'idle',
      kind: 'info',
      detail: reason === 'window_hidden'
        ? '豆包在后台运行，窗口当前不可见。'
        : '豆包在运行，但当前权限读不到窗口内容。',
    });
  }

  applyResult(result) {
    // Two ways Doubao can be alive but unreadable:
    //  - window closed to the notification area (no visible window at all)
    //  - window visible, but its accessibility tree is refused because Doubao
    //    runs at a higher integrity level than this service; a Chromium window
    //    then yields just the root element.
    // Reading nothing there would look like "idle", so report "not observable"
    // instead of guessing.
    if (result.visible === false || result.readable === false) {
      const reason = result.visible === false ? 'window_hidden' : 'tree_refused';
      this.setUnobservable(reason);
      return;
    }
    const rawTitle = String(result.title || '').replace(/\s+/g, ' ').trim();
    const title = (rawTitle.replace(/\s*[-—–]\s*豆包\s*$/, '') || rawTitle || '豆包').slice(0, 60);
    const generating = Boolean(result.generating);
    const approval = this.approvalFromButtons(Array.isArray(result.buttons) ? result.buttons : []);

    if (approval.length > 0) {
      this.idleStreak = 0;
      this.hiddenGeneration = null;
      const sig = `${title}|${approval.join(' / ')}`;
      this.state = 'waiting';
      if (sig !== this.waitingSig) {
        this.waitingSig = sig;
        this.ingest({
          source: 'doubao',
          id: 'doubao:chat',
          name: `豆包 · ${title}`,
          status: 'waiting',
          kind: 'waiting',
          title: '豆包需要你确认',
          detail: `对话「${title}」正在等待你确认：${approval.join(' / ')}`,
          dedupeKey: `waiting:${sig}`,
        });
      }
      this.firstResult = false;
      return;
    }

    this.waitingSig = '';

    if (generating) {
      this.idleStreak = 0;
      if (this.state !== 'working' && this.state !== 'waiting') {
        const resumed = this.hiddenGeneration && this.hiddenGeneration.title === title
          ? this.hiddenGeneration
          : null;
        this.generationStart = resumed ? resumed.start : Date.now();
        this.generationTitle = title;
        this.hiddenGeneration = null;
        this.state = 'working';
        this.publishWorking(title);
      } else {
        this.hiddenGeneration = null;
        if (this.generationTitle && title !== this.generationTitle) {
          // The user switched conversations while Doubao was generating.
          // Do not report the previous conversation as finished.
          this.generationStart = Date.now();
          this.generationTitle = title;
        }
        if (this.state !== 'working') {
          this.state = 'working';
          this.publishWorking(title);
        }
      }
      this.firstResult = false;
      return;
    }

    // Idle. Debounce a little: Chromium's accessibility tree can briefly
    // omit the stop control while a view is being repainted.
    this.idleStreak += 1;
    if (this.state === 'unobservable' && this.hiddenGeneration) {
      if (this.idleStreak < 2) return;
      const pending = this.hiddenGeneration;
      const elapsed = Date.now() - pending.start;
      const sameConversation = title === pending.title;
      const pendingTitle = pending.title || title;
      this.state = 'idle';
      this.hiddenGeneration = null;
      this.generationStart = 0;
      this.generationTitle = '';
      this.waitingSig = '';
      if (elapsed >= 1500) {
        // Even if Doubao renamed the chat while the window was hidden, the
        // generation we last saw still finished. Report it under its old
        // title rather than dropping the completion.
        this.ingest({
          source: 'doubao',
          id: 'doubao:chat',
          name: `豆包 · ${pendingTitle}`,
          status: 'done',
          kind: 'done',
          title: '豆包已完成',
          detail: sameConversation
            ? `对话「${pendingTitle}」已生成完毕（生成时窗口被隐藏）。`
            : `对话「${pendingTitle}」已生成完毕（生成时窗口被隐藏，当前窗口显示「${title}」）。`,
          dedupeKey: `done:${pendingTitle}:${pending.start}`,
        });
      } else {
        this.ingest({
          source: 'doubao',
          id: 'doubao:chat',
          name: `豆包 · ${title}`,
          status: 'idle',
          kind: 'info',
          detail: '豆包已恢复运行。',
        });
      }
      this.firstResult = false;
      return;
    }
    if (this.state === 'working') {
      if (this.idleStreak < 2) return;
      const elapsed = Date.now() - this.generationStart;
      const sameConversation = title === this.generationTitle;
      this.state = 'idle';
      if (sameConversation && elapsed >= 1500) {
        this.ingest({
          source: 'doubao',
          id: 'doubao:chat',
          name: `豆包 · ${title}`,
          status: 'done',
          kind: 'done',
          title: '豆包已完成',
          detail: `对话「${title}」已生成完毕。`,
          dedupeKey: `done:${title}:${this.generationStart}`,
        });
      }
      this.generationStart = 0;
      this.generationTitle = '';
    } else if (this.state === 'waiting') {
      if (this.idleStreak < 2) return;
      // A prompt was dismissed without an observable generation phase.
      this.state = 'idle';
      this.ingest({
        source: 'doubao',
        id: 'doubao:chat',
        name: `豆包 · ${title}`,
        status: 'idle',
        kind: 'info',
        detail: `对话「${title}」的确认提示已关闭。`,
      });
    } else if (this.state === 'unknown') {
      this.state = 'idle';
      this.ingest({
        source: 'doubao',
        id: 'doubao:chat',
        name: `豆包 · ${title}`,
        status: 'idle',
        detail: '豆包正在运行。',
      });
    } else if (this.state === 'offline' || this.state === 'unobservable') {
      // Either the app came back or its window is visible again. Leave the
      // degraded state instead of staying stuck there forever.
      this.state = 'idle';
      this.log?.('[doubao] UI 探测已恢复');
      this.ingest({
        source: 'doubao',
        id: 'doubao:chat',
        name: `豆包 · ${title}`,
        status: 'idle',
        detail: '豆包已恢复运行。',
      });
    }
    if (this.state !== 'unobservable') this.hiddenGeneration = null;
    this.firstResult = false;
  }

  publishWorking(title) {
    this.ingest({
      source: 'doubao',
      id: 'doubao:chat',
      name: `豆包 · ${title}`,
      status: 'working',
      kind: 'working',
      detail: `对话「${title}」正在生成。`,
    });
  }

  approvalFromButtons(buttons) {
    const ignore = new Set([
      '全部允许', '允许完全访问', '全部允许访问', '始终允许', '总是允许', '自动允许',
      '快速', '音乐生成', '更多技能', '朗读', '完成更新', '对话', '工作', '智能确认',
      '询问', '每次询问', '新建任务', '新工作任务', '新对话', '运行', '继续', '取消',
      '关闭', '确定', '确认', '安装', '保存', '替换',
    ]);
    const allow = /允许|批准|同意|授权|确认|继续|运行|安装|替换|保存/;
    const deny = /拒绝|不允许|不批准|取消|停止/;
    const candidates = buttons
      .map(name => String(name || '').replace(/\s+/g, ' ').trim())
      .filter(name => name && name.length <= 40 && !ignore.has(name))
      .filter(name => allow.test(name) || deny.test(name));
    // A permission confirmation normally offers both a positive and a
    // negative choice. A lone button named "运行" or "确认" is too ambiguous
    // (it can be a normal toolbar control), so require a pair.
    if (candidates.some(name => allow.test(name)) && candidates.some(name => deny.test(name))) {
      return [...new Set(candidates)];
    }
    return [];
  }
}

export function startMonitors({ ingest, log = console.log }) {
  const monitors = [];

  const workbuddy = new SqliteSessionMonitor({
    key: 'workbuddy',
    label: 'WorkBuddy',
    dbPath: WORKBUDDY_DB,
    query: `
      SELECT id,
             COALESCE(NULLIF(custom_title, ''), NULLIF(title, ''), '未命名任务') AS title,
             status,
             COALESCE(last_activity_at, updated_at, created_at) AS activity_at,
             created_at, updated_at
      FROM sessions
      ORDER BY COALESCE(updated_at, created_at) DESC
      LIMIT 80
    `,
    alertOnNewCompleted: true,
    ingest,
    log,
  });
  monitors.push(workbuddy);

  const lobster = new SqliteSessionMonitor({
    key: 'lobsterai',
    label: 'LobsterAI',
    dbPath: LOBSTER_DB,
    query: `
      SELECT id,
             COALESCE(NULLIF(title, ''), '未命名任务') AS title,
             status,
             COALESCE(updated_at, created_at) AS activity_at,
             created_at, updated_at
      FROM cowork_sessions
      ORDER BY COALESCE(updated_at, created_at) DESC
      LIMIT 80
    `,
    alertOnNewCompleted: true,
    ingest,
    log,
  });
  monitors.push(lobster);

  const doubao = new DoubaoMonitor({ ingest, log });
  monitors.push(doubao);

  for (const monitor of monitors) {
    try {
      monitor.start();
    } catch (error) {
      log(`[monitors] 启动 ${monitor.key || monitor.constructor.name} 失败: ${error.message}`);
    }
  }
  log('[monitors] 已启动 WorkBuddy / LobsterAI / Doubao 监控');

  return {
    stop() {
      for (const monitor of monitors) {
        try { monitor.stop(); } catch { /* best effort */ }
      }
    },
  };
}
