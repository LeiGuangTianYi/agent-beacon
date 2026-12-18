#!/usr/bin/env node
/**
 * Agent Beacon - agent status and alert server.
 *
 * The PC serves HTTP/SSE on the local network and Android devices receive
 * events directly. Notifications can optionally be mirrored to WeChat through
 * WxPusher. DSH's plugin posts to /api/ingest.
 */
import http from 'node:http';
import dgram from 'node:dgram';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  existsSync, mkdirSync, readFileSync, writeFileSync,
} from 'node:fs';
import { fileURLToPath } from 'node:url';
import { startMonitors } from './monitors.js';
import { createCloudPusher } from './cloud-push.js';

const VERSION = '0.1.0';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_DIR = path.resolve(__dirname, '..');
const DASHBOARD_FILE = path.join(PROJECT_DIR, 'server', 'dashboard.html');
const PAIR_TTL_MS = 10 * 60 * 1000;
const DEDUPE_TTL_MS = 15 * 60 * 1000;
const NOTIFICATION_KINDS = new Set(['done', 'waiting', 'error']);
const STATUSES = new Set(['working', 'waiting', 'done', 'error', 'idle', 'offline']);
const KINDS = new Set(['working', 'waiting', 'done', 'error', 'idle', 'info']);

// Optional. Reads config.local.json (or AGENT_BEACON_WXPUSHER_SPT) lazily, so
// adding/changing the SPT does not require restarting the service.
const cloudPush = createCloudPusher({
  configPath: path.join(PROJECT_DIR, 'config.local.json'),
  log: message => console.log(message),
});

function cli(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0 && process.argv[index + 1] !== undefined) return process.argv[index + 1];
  return process.env[`AGENT_BEACON_${name.toUpperCase().replaceAll('-', '_')}`] ?? fallback;
}

const PORT = Number(cli('port', 8787));
const UDP_PORT = Number(cli('udp-port', 8788));
const BIND = cli('bind', '0.0.0.0');
const DATA_DIR = path.resolve(cli('data', path.join(os.homedir(), '.agent-beacon')));
const SERVER_NAME = String(cli('name', os.hostname()));

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error(`Invalid --port: ${PORT}`);
  process.exit(2);
}
if (!Number.isInteger(UDP_PORT) || UDP_PORT < 1 || UDP_PORT > 65535) {
  console.error(`Invalid --udp-port: ${UDP_PORT}`);
  process.exit(2);
}

mkdirSync(DATA_DIR, { recursive: true });
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const TOKEN_FILE = path.join(DATA_DIR, 'ingest-token.txt');

function defaultState() {
  return {
    version: 1,
    ingestTokenHash: '',
    devices: [],
    agents: {},
    notifications: [],
    nextNotificationId: 1,
    dedupe: {},
    pairing: { code: '', expiresAt: 0 },
    plugins: {},
  };
}

function loadState() {
  try {
    if (!existsSync(STATE_FILE)) return defaultState();
    const raw = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
    const base = defaultState();
    return {
      ...base,
      ...raw,
      devices: Array.isArray(raw.devices) ? raw.devices : [],
      agents: raw.agents && typeof raw.agents === 'object' ? raw.agents : {},
      notifications: Array.isArray(raw.notifications) ? raw.notifications : [],
      dedupe: raw.dedupe && typeof raw.dedupe === 'object' ? raw.dedupe : {},
      pairing: raw.pairing && typeof raw.pairing === 'object' ? raw.pairing : base.pairing,
      plugins: raw.plugins && typeof raw.plugins === 'object' ? raw.plugins : {},
    };
  } catch (error) {
    console.error(`[state] Cannot read ${STATE_FILE}: ${error.message}. Starting with empty state.`);
    return defaultState();
  }
}

const state = loadState();
state.agents ??= {};
state.devices ??= [];
state.notifications ??= [];
state.dedupe ??= {};
state.plugins ??= {};
state.nextNotificationId = Number.isFinite(state.nextNotificationId) ? state.nextNotificationId : 1;

// Anything that was running when the previous server stopped is stale.
for (const agent of Object.values(state.agents)) {
  if (agent.status !== 'idle') {
    agent.status = 'offline';
    agent.attention = false;
    agent.updatedAt = Date.now();
  }
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

let ingestToken = existsSync(TOKEN_FILE) ? readFileSync(TOKEN_FILE, 'utf8').trim() : '';
if (!ingestToken || !state.ingestTokenHash || sha256(ingestToken) !== state.ingestTokenHash) {
  ingestToken = crypto.randomBytes(24).toString('hex');
  state.ingestTokenHash = sha256(ingestToken);
  writeFileSync(TOKEN_FILE, `${ingestToken}\n`, { mode: 0o600 });
}

function pruneState() {
  const cutoff = Date.now() - DEDUPE_TTL_MS;
  for (const [key, ts] of Object.entries(state.dedupe)) {
    if (!Number.isFinite(ts) || ts < cutoff) delete state.dedupe[key];
  }
  if (state.notifications.length > 200) {
    state.notifications.splice(0, state.notifications.length - 200);
  }
}

function saveState() {
  pruneState();
  try {
    writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  } catch (error) {
    console.error(`[state] Cannot write ${STATE_FILE}: ${error.message}`);
  }
}

function clip(value, max) {
  return String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, max);
}

function oneLine(value, max) {
  return clip(value, max).replace(/\s+/g, ' ');
}

function defaultTitle(kind) {
  if (kind === 'waiting') return '需要你确认';
  if (kind === 'error') return '出错了';
  if (kind === 'done') return '已完成';
  return '状态更新';
}

function lanAddresses() {
  const result = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (!entry || entry.family !== 'IPv4' || entry.internal) continue;
      // Skip link-local adapters and point-to-point VPN /32 interfaces. They
      // are not reachable from a phone on the home Wi-Fi and used to be shown
      // first on the dashboard (e.g. 172.16.14.254).
      if (entry.address.startsWith('169.254.')) continue;
      if (entry.netmask === '255.255.255.255') continue;
      result.push(entry.address);
    }
  }
  // Prefer ordinary home-LAN ranges so the first address shown in the
  // dashboard and returned by UDP discovery is the one the phone can use.
  const rank = (ip) => ip.startsWith('192.168.') ? 0
    : ip.startsWith('10.') ? 1
      : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 2 : 3;
  return [...new Set(result)].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

function newPairingCode() {
  state.pairing = {
    code: String(crypto.randomInt(0, 1_000_000)).padStart(6, '0'),
    expiresAt: Date.now() + PAIR_TTL_MS,
  };
  saveState();
  return state.pairing;
}

function ensurePairing() {
  if (!state.pairing?.code || Number(state.pairing.expiresAt) <= Date.now()) {
    return newPairingCode();
  }
  return state.pairing;
}

function remoteIsLoopback(req) {
  const address = req.socket.remoteAddress || '';
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function tokenFromRequest(req, url) {
  const authorization = req.headers.authorization;
  if (typeof authorization === 'string' && authorization.toLowerCase().startsWith('bearer ')) {
    return authorization.slice(7).trim();
  }
  if (typeof req.headers['x-beacon-token'] === 'string') return req.headers['x-beacon-token'].trim();
  return url.searchParams.get('token') || '';
}

function deviceFromRequest(req, url) {
  const token = tokenFromRequest(req, url);
  if (!token) return null;
  const hash = sha256(token);
  return state.devices.find(device => safeEqual(device.tokenHash || '', hash)) || null;
}

function isIngestAuthorized(req) {
  const token = req.headers['x-ingest-token'];
  return typeof token === 'string' && safeEqual(token, ingestToken);
}

function jsonResponse(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(payload);
}

function textResponse(res, status, body, extraHeaders = {}) {
  const payload = Buffer.from(String(body), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': payload.length,
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(payload);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > 64 * 1024) {
        reject(Object.assign(new Error('Request body is too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

// ---------------------------------------------------------------------------
// SSE clients
// ---------------------------------------------------------------------------

/** @type {Set<{res: import('node:http').ServerResponse, role: 'dashboard' | 'device', deviceId?: string}>} */
const clients = new Set();

function writeSse(client, event, data, id) {
  let frame = '';
  if (id !== undefined && id !== null) frame += `id: ${id}\n`;
  frame += `event: ${event}\n`;
  frame += `data: ${JSON.stringify(data)}\n\n`;
  client.res.write(frame);
}

function broadcast(event, data, id) {
  for (const client of [...clients]) {
    if ((event === 'pairing') && client.role !== 'dashboard') continue;
    try {
      writeSse(client, event, data, id);
    } catch {
      removeClient(client);
      try { client.res.end(); } catch { /* already closed */ }
    }
  }
}

function connectedPhoneCount() {
  return new Set(
    [...clients]
      .filter(client => client.role === 'device' && client.deviceId)
      .map(client => client.deviceId),
  ).size;
}

function snapshotFor(role) {
  if (role === 'dashboard') ensurePairing();
  const snapshot = {
    server: {
      name: SERVER_NAME,
      version: VERSION,
      port: PORT,
      addresses: lanAddresses(),
    },
    agents: Object.values(state.agents).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)),
    notifications: state.notifications.slice(-60).reverse(),
    plugins: state.plugins,
    now: Date.now(),
  };
  if (role === 'dashboard') snapshot.pairing = state.pairing;
  return snapshot;
}

function removeClient(client) {
  if (!clients.delete(client)) return;
  if (client.role === 'device' && client.deviceId) {
    const stillConnected = [...clients].some(
      item => item.role === 'device' && item.deviceId === client.deviceId,
    );
    if (!stillConnected) {
      console.log(`[sse] 手机已断开连接：${client.deviceName || client.deviceId}（${client.deviceId}）`);
    }
  }
}

function keepAlive() {
  setInterval(() => {
    for (const client of [...clients]) {
      try {
        client.res.write(': ping\n\n');
      } catch {
        removeClient(client);
      }
    }
  }, 15_000).unref();
}

// ---------------------------------------------------------------------------
// Ingest + notification fan-out
// ---------------------------------------------------------------------------

function ingest(payload) {
  const now = Date.now();
  const source = oneLine(payload.source || 'unknown', 32) || 'unknown';
  // A plugin heartbeat is not an agent and must never create a notification.
  if (payload.kind === 'hello') {
    const plugin = {
      source,
      version: oneLine(payload.version, 32),
      name: oneLine(payload.name, 80),
      host: oneLine(payload.host, 100),
      pid: Number.isFinite(Number(payload.pid)) ? Number(payload.pid) : null,
      lastSeenAt: now,
    };
    state.plugins[source] = plugin;
    state.plugins = Object.fromEntries(
      Object.entries(state.plugins)
        .sort((a, b) => (b[1]?.lastSeenAt || 0) - (a[1]?.lastSeenAt || 0))
        .slice(0, 20),
    );
    saveState();
    broadcast('plugin', { plugin });
    return { ok: true, hello: true, plugin };
  }
  const id = oneLine(payload.id || `${source}:main`, 160);
  const name = oneLine(payload.name || source, 100) || source;
  const kind = KINDS.has(payload.kind) ? payload.kind : 'info';
  const statusFromKind = { working: 'working', waiting: 'waiting', done: 'done', error: 'error', idle: 'idle' };
  const status = STATUSES.has(payload.status) ? payload.status : (statusFromKind[kind] || 'idle');
  const detail = clip(payload.detail, 600);
  const agent = {
    ...(state.agents[id] || {}),
    id,
    name,
    source,
    status,
    detail,
    kind,
    attention: kind === 'waiting',
    updatedAt: now,
    lastEventAt: now,
  };
  state.agents[id] = agent;

  let notification = null;
  let deduped = false;
  if (NOTIFICATION_KINDS.has(kind)) {
    let duplicate = false;
    if (payload.dedupeKey) {
      const key = `k:${source}:${id}:${String(payload.dedupeKey).slice(0, 160)}`;
      const seen = state.dedupe[key];
      if (seen && now - seen < DEDUPE_TTL_MS) duplicate = true;
      else state.dedupe[key] = now;
    } else {
      const last = [...state.notifications].reverse().find(item => item.agentId === id && item.level === kind);
      if (last && now - last.ts < 1_500) duplicate = true;
    }
    deduped = duplicate;
    if (!duplicate) {
      notification = {
        id: state.nextNotificationId++,
        ts: now,
        level: kind,
        agentId: id,
        agentName: name,
        title: oneLine(payload.title, 100) || defaultTitle(kind),
        body: detail,
        source,
      };
      state.notifications.push(notification);
    }
  }

  saveState();
  broadcast('agent', { agent });
  if (notification) {
    if (connectedPhoneCount() === 0) {
      console.log(`[notify] 通知 #${notification.id} 已生成，但当前没有手机连接；手机重新连接后会补发。`);
    }
    broadcast('notify', { notification }, notification.id);
    // Best effort; LAN/SSE delivery above is never blocked by the cloud push.
    cloudPush.notify(notification).catch(error => {
      console.error(`[cloud] Unexpected error: ${error?.message || error}`);
    });
  }
  return { ok: true, agentId: id, deduped, notification };
}

// ---------------------------------------------------------------------------
// Pairing rate limit
// ---------------------------------------------------------------------------

const pairingFailures = new Map();

function pairingBlockedFor(ip) {
  const entry = pairingFailures.get(ip);
  if (!entry) return 0;
  if (entry.resetAt <= Date.now()) {
    pairingFailures.delete(ip);
    return 0;
  }
  return entry.count >= 10 ? Math.ceil((entry.resetAt - Date.now()) / 1000) : 0;
}

function notePairingFailure(ip) {
  const now = Date.now();
  const entry = pairingFailures.get(ip);
  if (!entry || entry.resetAt <= now) {
    pairingFailures.set(ip, { count: 1, resetAt: now + 10 * 60 * 1000 });
  } else {
    entry.count += 1;
  }
}

// ---------------------------------------------------------------------------
// HTTP routes
// ---------------------------------------------------------------------------

async function handleRequest(req, res) {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const method = req.method || 'GET';
  const loopback = remoteIsLoopback(req);

  if (method === 'GET' && (url.pathname === '/' || url.pathname === '/dashboard')) {
    if (!loopback) {
      return textResponse(res, 403, 'Agent Beacon 控制台只允许在本机访问。请在手机上使用 Agent Beacon App 配对。');
    }
    try {
      const html = readFileSync(DASHBOARD_FILE, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': Buffer.byteLength(html),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      return res.end(html);
    } catch (error) {
      return textResponse(res, 500, `Dashboard file missing: ${error.message}`);
    }
  }

  if (method === 'GET' && url.pathname === '/api/health') {
    return jsonResponse(res, 200, {
      ok: true,
      service: 'agent-beacon',
      name: SERVER_NAME,
      version: VERSION,
      port: PORT,
      cloudPush: cloudPush.status(),
      connectedPhones: connectedPhoneCount(),
      lastPhoneSeenAt: state.devices.reduce((latest, device) => Math.max(latest, device.lastSeenAt || 0), 0),
    });
  }

  if (method === 'GET' && url.pathname === '/api/snapshot') {
    const device = deviceFromRequest(req, url);
    if (!loopback && !device) return jsonResponse(res, 401, { error: 'unauthorized' });
    return jsonResponse(res, 200, snapshotFor(loopback && !device ? 'dashboard' : 'device'));
  }

  if (method === 'GET' && url.pathname === '/api/events') {
    const device = deviceFromRequest(req, url);
    if (!loopback && !device) return jsonResponse(res, 401, { error: 'unauthorized' });
    const role = device ? 'device' : 'dashboard';
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
    });
    res.write('retry: 3000\n\n');
    const client = { res, role, deviceId: device?.id, deviceName: device?.name };
    clients.add(client);
    req.on('close', () => removeClient(client));
    res.on('error', () => removeClient(client));

    writeSse(client, 'snapshot', snapshotFor(role));
    if (device) {
      console.log(`[sse] 手机已连接：${device.name}（${device.id}）`);
      device.lastSeenAt = Date.now();
      const pending = state.notifications.filter(item => item.id > (device.lastAckId || 0));
      for (const notification of pending) {
        writeSse(client, 'notify', { notification }, notification.id);
      }
      saveState();
    }
    return undefined;
  }

  if (method === 'POST' && url.pathname === '/api/ack') {
    const device = deviceFromRequest(req, url);
    if (!device) return jsonResponse(res, 401, { error: 'unauthorized' });
    const body = await readJsonBody(req);
    const id = Number(body.id);
    if (!Number.isFinite(id) || id < 0) return jsonResponse(res, 400, { error: 'invalid id' });
    const previousAckId = Number(device.lastAckId) || 0;
    device.lastAckId = Math.max(previousAckId, id);
    device.lastSeenAt = Date.now();
    saveState();
    if (device.lastAckId > previousAckId) {
      console.log(`[ack] ${device.name} 已确认通知 #${device.lastAckId}`);
    }
    return jsonResponse(res, 200, { ok: true, lastAckId: device.lastAckId });
  }

  if (method === 'POST' && url.pathname === '/api/pair') {
    const ip = req.socket.remoteAddress || 'unknown';
    const blockedFor = pairingBlockedFor(ip);
    if (blockedFor > 0) {
      return jsonResponse(res, 429, { error: 'too_many_attempts', retryAfter: blockedFor });
    }
    const body = await readJsonBody(req);
    const current = ensurePairing();
    const code = String(body.code || '').trim();
    if (!code || !safeEqual(code, current.code)) {
      notePairingFailure(ip);
      return jsonResponse(res, 401, { error: 'invalid_code' });
    }
    const deviceName = oneLine(body.deviceName || 'Android', 48) || 'Android';
    const token = crypto.randomBytes(32).toString('hex');
    const device = {
      id: `dev_${crypto.randomBytes(8).toString('hex')}`,
      name: deviceName,
      tokenHash: sha256(token),
      lastAckId: state.nextNotificationId - 1,
      createdAt: Date.now(),
      lastSeenAt: Date.now(),
    };
    state.devices.push(device);
    pairingFailures.delete(ip);
    const pairing = newPairingCode();
    broadcast('pairing', { pairing });
    saveState();
    return jsonResponse(res, 200, {
      token,
      deviceId: device.id,
      serverName: SERVER_NAME,
      port: PORT,
      addresses: lanAddresses(),
    });
  }

  if (method === 'POST' && url.pathname === '/api/pairing/refresh') {
    if (!loopback) return jsonResponse(res, 403, { error: 'forbidden' });
    const pairing = newPairingCode();
    broadcast('pairing', { pairing });
    return jsonResponse(res, 200, { pairing, addresses: lanAddresses(), port: PORT });
  }

  if (method === 'POST' && url.pathname === '/api/ingest') {
    if (!isIngestAuthorized(req)) return jsonResponse(res, 401, { error: 'unauthorized' });
    const body = await readJsonBody(req);
    const result = ingest(body);
    return jsonResponse(res, 200, result);
  }

  if (method === 'POST' && url.pathname === '/api/test') {
    if (!loopback) return jsonResponse(res, 403, { error: 'forbidden' });
    const body = await readJsonBody(req);
    const kind = NOTIFICATION_KINDS.has(body.kind) ? body.kind : 'waiting';
    const detail = kind === 'done'
      ? '测试完成提醒：电脑到手机的局域网通知已经打通。'
      : kind === 'error'
        ? '测试出错提醒：电脑到手机的局域网通知已经打通。'
        : '测试确认提醒：电脑到手机的局域网通知已经打通，请点开确认按钮试试。';
    const result = ingest({
      source: 'test',
      id: 'test',
      name: '测试提醒',
      status: kind,
      kind,
      title: kind === 'done' ? '测试任务已完成' : kind === 'error' ? '测试任务出错' : '测试：需要你确认',
      detail,
      dedupeKey: `test-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
    });
    return jsonResponse(res, 200, result);
  }

  if (url.pathname.startsWith('/api/')) return jsonResponse(res, 404, { error: 'not found' });
  return textResponse(res, 404, 'Not found');
}

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch(error => {
    const status = Number(error.statusCode) || 500;
    if (!res.headersSent) {
      if (req.url?.startsWith('/api/')) jsonResponse(res, status, { error: error.message || 'server error' });
      else textResponse(res, status, error.message || 'server error');
    } else {
      try { res.end(); } catch { /* already closed */ }
    }
    if (status >= 500) console.error('[http]', error);
  });
});

// ---------------------------------------------------------------------------
// UDP discovery: the phone broadcasts a probe, the PC replies directly.
// ---------------------------------------------------------------------------

const udp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
udp.on('error', error => {
  console.warn(`[discovery] UDP ${UDP_PORT} unavailable: ${error.message}`);
});
udp.on('message', (message, rinfo) => {
  let probe;
  try { probe = JSON.parse(message.toString('utf8')); } catch { return; }
  if (!probe || probe.type !== 'agent-beacon-discover') return;
  console.log(`[discovery] probe from ${rinfo.address}:${rinfo.port}`);
  const reply = Buffer.from(JSON.stringify({
    type: 'agent-beacon-server',
    name: SERVER_NAME,
    version: VERSION,
    port: PORT,
    addresses: lanAddresses(),
  }));
  udp.send(reply, rinfo.port, rinfo.address, () => { /* best effort */ });
});
try {
  udp.bind(UDP_PORT, '0.0.0.0');
} catch (error) {
  console.warn(`[discovery] Cannot bind UDP ${UDP_PORT}: ${error.message}`);
}

keepAlive();

// WorkBuddy / LobsterAI / Doubao monitors. They stay inside this process and
// feed the same ingest pipeline as the DSH plugin, so Android and the
// dashboard receive identical events and notifications.
const monitors = startMonitors({ ingest, log: message => console.log(message) });

server.listen(PORT, BIND, () => {
  ensurePairing();
  console.log('');
  console.log(`Agent Beacon ${VERSION} 正在运行`);
  console.log(`  控制台:    http://127.0.0.1:${PORT}/`);
  console.log(`  手机访问:  ${lanAddresses().map(ip => `http://${ip}:${PORT}`).join('  ') || '未发现局域网 IPv4 地址'}`);
  console.log(`  发现端口:  UDP ${UDP_PORT}`);
  console.log(`  配对码:    ${state.pairing.code}  (10 分钟内有效)`);
  console.log(`  数据目录:  ${DATA_DIR}`);
  console.log(`  DSH 令牌:  ${TOKEN_FILE}`);
  const cloud = cloudPush.status();
  console.log(`  云端推送:  ${cloud.configured ? 'WxPusher 已配置（通知会同步发到微信）' : '未配置（可选，见 README「云端推送」）'}`);
  console.log('');
});

function shutdown() {
  console.log('\nAgent Beacon 正在关闭...');
  monitors.stop();
  saveState();
  for (const client of [...clients]) {
    try { client.res.end(); } catch { /* already closed */ }
  }
  clients.clear();
  try { udp.close(); } catch { /* already closed */ }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
