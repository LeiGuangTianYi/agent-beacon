#!/usr/bin/env node
// End-to-end smoke test for the Agent Beacon HTTP server, run on the PC:
//   node test/smoke.mjs
import assert from 'node:assert/strict';

const BASE = process.env.AGENT_BEACON_TEST_URL || 'http://127.0.0.1:8787';

function parseSseFrames(buffer) {
  return buffer.split('\n\n').map(block => {
    const lines = block.split('\n');
    let event = 'message';
    let id;
    const data = [];
    for (const line of lines) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('id:')) id = Number(line.slice(3).trim());
      else if (line.startsWith('data:')) data.push(line.slice(5).trim());
    }
    return { event, id, data: data.join('\n') };
  });
}

const snapshotResponse = await fetch(`${BASE}/api/snapshot`);
assert.equal(snapshotResponse.status, 200);
const snapshot = await snapshotResponse.json();
const code = snapshot.pairing?.code;
assert.match(code, /^\d{6}$/, 'dashboard snapshot should expose a six digit pairing code');

const pairResponse = await fetch(`${BASE}/api/pair`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ code, deviceName: 'smoke-test' }),
});
const pair = await pairResponse.json();
assert.equal(pairResponse.status, 200, JSON.stringify(pair));
assert.match(pair.token, /^[0-9a-f]{64}$/);

const abort = new AbortController();
const eventsResponse = await fetch(`${BASE}/api/events`, {
  headers: { authorization: `Bearer ${pair.token}` },
  signal: abort.signal,
});
assert.equal(eventsResponse.status, 200);
assert.match(eventsResponse.headers.get('content-type'), /text\/event-stream/);
const reader = eventsResponse.body.getReader();
const decoder = new TextDecoder();
let buffer = '';
const seen = [];
const collectUntil = async (predicate) => {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const frames = parseSseFrames(buffer);
    for (const frame of frames) {
      if (frame.event && frame.event !== 'message' && !frame.event?.startsWith(':')) seen.push(frame);
    }
    if (seen.some(predicate)) return seen.find(predicate);
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    // Remove complete frames so they are evaluated once.
    const last = buffer.lastIndexOf('\n\n');
    if (last >= 0) {
      const complete = buffer.slice(0, last + 2);
      buffer = buffer.slice(last + 2);
      for (const frame of parseSseFrames(complete)) {
        if (frame.event && !frame.event.startsWith(':')) seen.push(frame);
      }
      if (seen.some(predicate)) return seen.find(predicate);
    }
  }
  return null;
};

const snapshotFrame = await collectUntil(frame => frame.event === 'snapshot');
assert.ok(snapshotFrame, 'SSE should begin with a snapshot frame');

const testResponse = await fetch(`${BASE}/api/test`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ kind: 'waiting' }),
});
assert.equal(testResponse.status, 200);
const testResult = await testResponse.json();
assert.equal(testResult.ok, true);
assert.equal(testResult.notification.level, 'waiting');

const notifyFrame = await collectUntil(frame => frame.event === 'notify');
assert.ok(notifyFrame, 'device should receive a notify frame');
const { notification } = JSON.parse(notifyFrame.data);
assert.equal(notification.title, '测试：需要你确认');
assert.equal(notifyFrame.id, notification.id);

// The stream may also replay pending notifications after snapshot. Acknowledge the
// newest notification and verify the server persisted the cursor.
const ack = await fetch(`${BASE}/api/ack`, {
  method: 'POST',
  headers: { authorization: `Bearer ${pair.token}`, 'content-type': 'application/json' },
  body: JSON.stringify({ id: notification.id }),
});
assert.equal(ack.status, 200);
assert.equal((await ack.json()).lastAckId, notification.id);

abort.abort();
console.log(JSON.stringify({
  ok: true,
  usedPairingCode: code,
  deviceId: pair.deviceId,
  notificationId: notification.id,
  title: notification.title,
  seenEvents: [...new Set(seen.map(frame => frame.event))],
}, null, 2));
