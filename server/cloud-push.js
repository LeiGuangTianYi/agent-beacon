/**
 * Optional cloud push through WxPusher's simple-push (SPT) HTTP API.
 *
 * Local delivery is never gated on this module: notifications are pushed in
 * the background and failures are only logged. The SPT is a secret and must
 * never be written to logs.
 */
import { existsSync, readFileSync } from 'node:fs';

export const DEFAULT_WXPUSHER_ENDPOINT = 'https://wxpusher.zjiecode.com/api/send/message/simple-push';

const MAX_CONTENT = 40000;
const MAX_SUMMARY = 100;
const PUSH_TIMEOUT_MS = 12000;
const RETRY_DELAY_MS = 1500;

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function clean(value, max) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .trim()
    .slice(0, max);
}

function oneLine(value, max) {
  return clean(value, max).replace(/\s+/g, ' ');
}

function readConfig({ configPath, env }) {
  let file = {};
  if (configPath && existsSync(configPath)) {
    try {
      file = JSON.parse(readFileSync(configPath, 'utf8').replace(/^\uFEFF/, ''));
    } catch (error) {
      return {
        spt: '',
        includeDetail: true,
        source: 'file',
        error: `无法读取云端推送配置 ${configPath}: ${error.message}`,
      };
    }
  }

  const section = file && typeof file === 'object' ? (file.wxpusher || {}) : {};
  const envSpt = env?.AGENT_BEACON_WXPUSHER_SPT;
  const fileSpt = section.spt;
  const spt = String(envSpt && String(envSpt).trim() ? envSpt : (fileSpt ?? '')).trim();
  const source = envSpt && String(envSpt).trim() ? 'env' : (spt ? 'file' : 'none');
  const rawInclude = env?.AGENT_BEACON_WXPUSHER_INCLUDE_DETAIL ?? section.includeDetail;
  const includeDetail = !(rawInclude === false || rawInclude === 'false' || rawInclude === '0');

  let error = '';
  if (spt && (!spt.startsWith('SPT_') || /\s/.test(spt))) {
    error = 'SPT 格式不正确：应以 SPT_ 开头且不能包含空白';
  }
  return { spt, includeDetail, source, error };
}

/**
 * @param {object} options
 * @param {string} [options.configPath] path to config.local.json
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {string} [options.endpoint]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {(message: string) => void} [options.log]
 */
export function createCloudPusher({
  configPath,
  env = process.env,
  endpoint = DEFAULT_WXPUSHER_ENDPOINT,
  fetchImpl = fetch,
  log = () => {},
  retryDelayMs = RETRY_DELAY_MS,
} = {}) {
  let lastConfigError = '';

  function read() {
    const config = readConfig({ configPath, env });
    if (config.error && config.error !== lastConfigError) {
      lastConfigError = config.error;
      log(`[cloud] ${config.error}`);
    } else if (!config.error) {
      lastConfigError = '';
    }
    return config;
  }

  function status() {
    const config = read();
    return {
      provider: 'wxpusher',
      configured: Boolean(config.spt) && !config.error,
      source: config.source,
      includeDetail: config.includeDetail,
      ...(config.error ? { error: config.error } : {}),
    };
  }

  async function notify(notification) {
    const config = read();
    if (!config.spt || config.error) {
      return { sent: false, reason: config.error ? 'invalid-config' : 'not-configured' };
    }

    const title = oneLine(notification?.title, MAX_SUMMARY) || 'Agent Beacon';
    const detail = oneLine(notification?.body, 600);
    const content = (config.includeDetail && detail ? `${title}\n\n${detail}` : title).slice(0, MAX_CONTENT);
    const payload = JSON.stringify({ content, summary: title, contentType: 1, spt: config.spt });
    let lastError = '';

    for (let attempt = 1; attempt <= 2; attempt += 1) {
      let retryable = false;
      try {
        const response = await fetchImpl(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: payload,
          signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
        });
        let result = null;
        try { result = await response.json(); } catch { /* non-JSON response */ }
        if (!response.ok) {
          lastError = `HTTP ${response.status}`;
          retryable = response.status >= 500;
        } else if (!result || result.code !== 1000) {
          lastError = result?.msg || `WxPusher code=${result?.code ?? 'unknown'}`;
        } else {
          log(`[cloud] WxPusher 已受理通知 #${notification?.id ?? '?'}: ${title}`);
          return { sent: true, code: result.code };
        }
      } catch (error) {
        lastError = error?.message || String(error);
        retryable = true;
      }

      if (retryable && attempt < 2) await wait(retryDelayMs);
      else break;
    }

    log(`[cloud] WxPusher 推送失败通知 #${notification?.id ?? '?'}: ${lastError}`);
    return { sent: false, error: lastError };
  }

  return { status, notify };
}
