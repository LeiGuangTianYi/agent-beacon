import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(os.tmpdir(), 'agent-beacon-monitors-'));
const workbuddyDb = path.join(dir, 'workbuddy.db');
const lobsterDb = path.join(dir, 'lobsterai.sqlite');
const workbuddy = new DatabaseSync(workbuddyDb);
const lobster = new DatabaseSync(lobsterDb);

workbuddy.exec(`
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY, title TEXT, custom_title TEXT, status TEXT,
    last_activity_at INTEGER, created_at INTEGER, updated_at INTEGER
  )
`);
lobster.exec(`
  CREATE TABLE cowork_sessions (
    id TEXT PRIMARY KEY, title TEXT, status TEXT,
    updated_at INTEGER, created_at INTEGER
  )
`);
workbuddy.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,?)')
  .run('old-done', '旧任务', '旧任务', 'completed', 1000, 1000, 1000);
lobster.prepare('INSERT INTO cowork_sessions VALUES (?,?,?,?,?)')
  .run('old-done', '旧任务', 'completed', 1000, 1000);

process.env.AGENT_BEACON_WORKBUDDY_DB = workbuddyDb;
process.env.AGENT_BEACON_LOBSTER_DB = lobsterDb;

const { startMonitors, DoubaoMonitor } = await import('../server/monitors.js');
const events = [];
const monitor = startMonitors({
  ingest(event) { if (event.source !== 'doubao') events.push({ ...event, at: Date.now() }); },
  log() {},
});
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const failures = [];
function check(name, condition, extra = '') {
  if (!condition) {
    failures.push(name);
    console.log(`FAIL ${name} ${extra}`);
  } else {
    console.log(`ok   ${name}`);
  }
}

try {
  // Wait for the silent baseline poll.
  await sleep(1600);
  check('baseline is silent', events.length === 0, JSON.stringify(events));

  const now = Date.now();
  workbuddy.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,?)')
    .run('wb-working', '完成测试', '完成测试', 'working', now, now, now);
  await sleep(1500);
  check('WorkBuddy working detected', events.some(e => e.id === 'workbuddy:wb-working' && e.kind === 'working'));

  const now2 = Date.now();
  workbuddy.prepare('UPDATE sessions SET status=?, last_activity_at=?, updated_at=? WHERE id=?')
    .run('completed', now2, now2, 'wb-working');
  await sleep(1500);
  check('WorkBuddy working -> completed send done',
    events.some(e => e.id === 'workbuddy:wb-working' && e.kind === 'done' && e.title === 'WorkBuddy 已完成'));

  const now3 = Date.now();
  workbuddy.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,?)')
    .run('wb-waiting', '确认测试', '确认测试', 'waiting', now3, now3, now3);
  await sleep(1500);
  check('WorkBuddy waiting detected',
    events.some(e => e.id === 'workbuddy:wb-waiting' && e.kind === 'waiting'));

  const now4 = Date.now();
  workbuddy.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,?)')
    .run('wb-quick', '秒完成', '秒完成', 'completed', now4, now4, now4);
  await sleep(1500);
  check('WorkBuddy new completed between polls still notifies',
    events.some(e => e.id === 'workbuddy:wb-quick' && e.kind === 'done'));

  const now5 = Date.now();
  lobster.prepare('INSERT INTO cowork_sessions VALUES (?,?,?,?,?)')
    .run('lb-working', 'Lobster 测试', 'working', now5, now5);
  await sleep(1500);
  check('LobsterAI working detected',
    events.some(e => e.id === 'lobsterai:lb-working' && e.kind === 'working'));

  const now6 = Date.now();
  lobster.prepare('UPDATE cowork_sessions SET status=?, updated_at=? WHERE id=?')
    .run('error', now6, 'lb-working');
  await sleep(1500);
  check('LobsterAI working -> error sends alert',
    events.some(e => e.id === 'lobsterai:lb-working' && e.kind === 'error'));
  check('LobsterAI error dedupe key is stable on repeated polls',
    events.filter(e => e.id === 'lobsterai:lb-working' && e.kind === 'error').length === 1);

  const doubaoEvents = [];
  const doubao = new DoubaoMonitor({
    ingest(event) { doubaoEvents.push(event); },
    log() {},
  });
  doubao.setOffline();
  doubao.applyResult({ title: '问候 - 豆包', generating: false, buttons: [] });
  check('Doubao recovers from offline when its window is available again',
    doubao.state === 'idle'
      && doubaoEvents.some(e => e.id === 'doubao:chat' && e.status === 'idle'
        && e.detail === '豆包已恢复运行。'));

  // A window closed to the notification area is not an offline agent.
  const probe = { result: { ok: false, error: 'window_not_found' } };
  doubao.runScript = async () => probe.result;
  const beforeHidden = doubaoEvents.length;
  for (let i = 0; i < 6; i++) await doubao.poll();
  const hiddenAdded = doubaoEvents.slice(beforeHidden);
  check('Doubao hidden window degrades to idle, never offline',
    doubao.state === 'unobservable'
      && !hiddenAdded.some(e => e.status === 'offline')
      && hiddenAdded.some(e => e.status === 'idle'
        && e.detail === '豆包在后台运行，窗口当前不可见。'));

  doubao.applyResult({ visible: false, title: '', buttons: [] });
  check('Doubao keeps hidden probe results off the offline path',
    doubao.state === 'unobservable');

  // Doubao runs elevated, so a Medium-integrity service only gets the window
  // root back. That must read as "cannot observe", never as "idle".
  const beforeRefused = doubaoEvents.length;
  doubao.state = 'idle';
  doubao.applyResult({ visible: true, readable: false, title: '项目 - 豆包', generating: false, buttons: [] });
  const refusedAdded = doubaoEvents.slice(beforeRefused);
  check('Doubao refused accessibility tree is not mistaken for idle',
    doubao.state === 'unobservable'
      && refusedAdded.some(e => e.detail === '豆包在运行，但当前权限读不到窗口内容。')
      && !refusedAdded.some(e => e.status === 'done' || e.status === 'offline'));

  probe.result = { ok: false, error: 'process_not_found' };
  const beforeGone = doubaoEvents.length;
  for (let i = 0; i < 3; i++) await doubao.poll();
  const goneAdded = doubaoEvents.slice(beforeGone);
  check('Doubao reports offline only when the process is gone',
    doubao.state === 'offline'
      && goneAdded.some(e => e.id === 'doubao:chat' && e.status === 'offline'
        && e.detail === '豆包未在运行。'));
  doubao.stop();
} finally {
  monitor.stop();
  try { workbuddy.close(); } catch {}
  try { lobster.close(); } catch {}
  await sleep(100);
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
}

if (failures.length) {
  console.error(`\n${failures.length} monitor test(s) failed`);
  process.exit(1);
}
console.log('\nall monitor tests passed');
process.exit(0);
