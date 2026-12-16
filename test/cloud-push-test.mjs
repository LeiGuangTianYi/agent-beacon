import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCloudPusher } from '../server/cloud-push.js';

const dir = mkdtempSync(path.join(os.tmpdir(), 'agent-beacon-cloud-'));
const configPath = path.join(dir, 'config.local.json');
const requests = [];
let nextResponse = { status: 200, body: { code: 1000, msg: '处理成功' } };

const server = http.createServer((req, res) => {
  let raw = '';
  req.setEncoding('utf8');
  req.on('data', chunk => { raw += chunk; });
  req.on('end', () => {
    requests.push({ method: req.method, headers: req.headers, body: JSON.parse(raw || '{}') });
    res.writeHead(nextResponse.status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(nextResponse.body));
  });
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const endpoint = `http://127.0.0.1:${server.address().port}/simple-push`;

const failures = [];
function check(name, condition, extra = '') {
  if (!condition) {
    failures.push(name);
    console.log(`FAIL ${name} ${extra}`);
  } else {
    console.log(`ok   ${name}`);
  }
}

function writeConfig(config) {
  writeFileSync(configPath, JSON.stringify(config));
}

const notification = {
  id: 42,
  title: 'DSH 需要你确认',
  body: '是否允许执行命令？',
  agentName: 'DSH',
  source: 'dsh',
};

try {
  // 1. No config: nothing is sent, local delivery is not affected.
  let pusher = createCloudPusher({ configPath, endpoint, env: {}, log() {}, retryDelayMs: 1 });
  let result = await pusher.notify(notification);
  check('unconfigured is a no-op', result.reason === 'not-configured' && requests.length === 0, JSON.stringify(result));
  check('unconfigured status', pusher.status().configured === false);

  // 2. File-configured SPT sends title and detail.
  writeConfig({ wxpusher: { spt: 'SPT_file_token', includeDetail: true } });
  pusher = createCloudPusher({ configPath, endpoint, env: {}, log() {}, retryDelayMs: 1 });
  result = await pusher.notify(notification);
  check('file SPT is sent', result.sent === true && requests.length === 1, JSON.stringify(result));
  check('SPT comes from file', requests[0]?.body.spt === 'SPT_file_token');
  check('summary is the title', requests[0]?.body.summary === 'DSH 需要你确认');
  check('detail is included', requests[0]?.body.content.includes('是否允许执行命令？'));
  check('content type is text', requests[0]?.body.contentType === 1);
  check('status reports configured', pusher.status().configured === true && pusher.status().source === 'file');

  // 3. includeDetail=false sends only the title.
  writeConfig({ wxpusher: { spt: 'SPT_file_token', includeDetail: false } });
  pusher = createCloudPusher({ configPath, endpoint, env: {}, log() {}, retryDelayMs: 1 });
  await pusher.notify(notification);
  check('detail can be omitted', requests.at(-1)?.body.content === 'DSH 需要你确认', JSON.stringify(requests.at(-1)?.body));

  // 4. Environment variable wins over the config file.
  writeConfig({ wxpusher: { spt: 'SPT_file_token' } });
  pusher = createCloudPusher({
    configPath,
    endpoint,
    env: { AGENT_BEACON_WXPUSHER_SPT: 'SPT_env_token' },
    log() {},
    retryDelayMs: 1,
  });
  await pusher.notify(notification);
  check('env SPT wins', requests.at(-1)?.body.spt === 'SPT_env_token');
  check('env status source', pusher.status().source === 'env');

  // 5. Invalid SPT is rejected before any HTTP request.
  const before = requests.length;
  writeConfig({ wxpusher: { spt: 'not-a-token' } });
  pusher = createCloudPusher({ configPath, endpoint, env: {}, log() {}, retryDelayMs: 1 });
  result = await pusher.notify(notification);
  check('invalid SPT is rejected', result.reason === 'invalid-config' && requests.length === before, JSON.stringify(result));
  check('invalid SPT status has an error', pusher.status().configured === false && Boolean(pusher.status().error));

  // 6. API-level failure (non-1000) does not retry or throw.
  writeConfig({ wxpusher: { spt: 'SPT_file_token' } });
  nextResponse = { status: 200, body: { code: 1001, msg: 'SPT 不存在' } };
  pusher = createCloudPusher({ configPath, endpoint, env: {}, log() {}, retryDelayMs: 1 });
  const beforeApiFailure = requests.length;
  result = await pusher.notify(notification);
  check('API failure is reported', result.sent === false && result.error.includes('SPT 不存在'), JSON.stringify(result));
  check('API failure does not retry', requests.length === beforeApiFailure + 1);

  // 7. Transient 5xx response is retried once.
  nextResponse = { status: 502, body: { code: 500, msg: 'bad gateway' } };
  pusher = createCloudPusher({ configPath, endpoint, env: {}, log() {}, retryDelayMs: 1 });
  const beforeRetry = requests.length;
  result = await pusher.notify(notification);
  check('5xx is retried once', requests.length === beforeRetry + 2 && result.sent === false, JSON.stringify(result));
  nextResponse = { status: 200, body: { code: 1000, msg: '处理成功' } };

  // 8. Malformed config does not throw.
  writeFileSync(configPath, '{ broken json');
  pusher = createCloudPusher({ configPath, endpoint, env: {}, log() {}, retryDelayMs: 1 });
  result = await pusher.notify(notification);
  check('malformed config does not throw', result.reason === 'invalid-config');
} finally {
  await new Promise(resolve => server.close(resolve));
  rmSync(dir, { recursive: true, force: true });
}

if (failures.length) {
  console.log(`\n${failures.length} cloud-push tests FAILED`);
  process.exit(1);
}
console.log('\nAll cloud-push tests passed');
