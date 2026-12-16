import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pluginEntry = pathToFileURL(path.join(ROOT, 'plugin', 'index.js')).href;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beacon-plugin-test-'));
const tokenFile = path.join(tmp, 'ingest-token.txt');
const logFile = path.join(tmp, 'plugin.log');
fs.writeFileSync(tokenFile, 'plugin-test-token\n');

const received = [];
const server = http.createServer((req, res) => {
  assert.equal(req.method, 'POST');
  assert.equal(req.url, '/api/ingest');
  assert.equal(req.headers['x-ingest-token'], 'plugin-test-token');
  const chunks = [];
  req.on('data', chunk => chunks.push(chunk));
  req.on('end', () => {
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    received.push(payload);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

process.env.AGENT_BEACON_URL = `http://127.0.0.1:${port}`;
process.env.AGENT_BEACON_TOKEN_FILE = tokenFile;
process.env.AGENT_BEACON_PLUGIN_LOG = logFile;

const plugin = await import(`${pluginEntry}?test=${Date.now()}`);
const listeners = new Map();
const disposers = [];
const ctx = {
  on(event, listener) {
    listeners.set(event, listener);
    return () => listeners.delete(event);
  },
  effect(factory) {
    disposers.push(factory());
  },
};

function waitFor(predicate, label, timeoutMs = 5000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (predicate()) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error(`timeout waiting for ${label}`));
      setTimeout(poll, 25);
    };
    poll();
  });
}

async function untilCount(count) {
  await waitFor(() => received.length >= count, `${count} payloads (have ${received.length})`);
}

try {
  plugin.apply(ctx);
  await untilCount(1);
  assert.equal(received[0].kind, 'hello');
  assert.equal(received[0].source, 'dsh');
  assert.equal(received[0].version, '0.1.0');
  assert.match(fs.readFileSync(logFile, 'utf8'), /apply: server=/);

  const session = { id: 'sess-1', header: { cwd: 'D:\\work\\demo', origin: 'user' } };
  const firing = (sessionArg, event) => listeners.get('session/event')(sessionArg, event);

  // Subagent traffic must not create a notification.
  firing({ id: 'sub-1', header: { cwd: 'D:\\work\\demo', origin: 'subagent' } }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
  firing(session, { type: 'turn/start', data: {} });
  firing(session, { type: 'approval/asked', data: { id: 'call-1', toolName: 'pwsh', reason: 'run a script' } });
  firing(session, { type: 'approval/decided', data: { id: 'call-1', outcome: 'allow' } });
  firing(session, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
  await untilCount(5);
  assert.deepEqual(received.slice(1, 5).map(item => [item.kind, item.title]), [
    ['working', ''],
    ['waiting', 'DSH 等待你批准工具调用'],
    ['working', '确认已处理'],
    ['done', 'DSH 本轮已完成'],
  ]);

  let nextCalled = false;
  const question = {
    agent: { session },
    questions: [{ header: '部署', question: '是否继续上线？', intent: { kind: 'approval' } }],
    wait: { callId: 'question-1' },
  };
  const returned = listeners.get('user-questions/request')(question, () => {
    nextCalled = true;
    return 'next-result';
  });
  assert.equal(returned, 'next-result');
  assert.equal(nextCalled, true);
  await untilCount(6);
  assert.equal(received[5].kind, 'waiting');
  assert.equal(received[5].title, 'DSH 需要你批准');
  assert.equal(received[5].detail, '部署：是否继续上线？');
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  for (const dispose of disposers) {
    try { dispose(); } catch { /* ignore */ }
  }
  server.closeAllConnections?.();
  await new Promise(resolve => server.close(resolve));
  console.log(`received ${received.length} payloads`);
  for (const payload of received) console.log(JSON.stringify(payload));
}
