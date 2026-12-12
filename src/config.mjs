import { BlockList, isIP } from 'node:net';

const TIDBYT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const LOCAL_HTTP_HOSTS = new BlockList();
LOCAL_HTTP_HOSTS.addSubnet('127.0.0.0', 8, 'ipv4');
LOCAL_HTTP_HOSTS.addSubnet('10.0.0.0', 8, 'ipv4');
LOCAL_HTTP_HOSTS.addSubnet('172.16.0.0', 12, 'ipv4');
LOCAL_HTTP_HOSTS.addSubnet('192.168.0.0', 16, 'ipv4');
LOCAL_HTTP_HOSTS.addSubnet('169.254.0.0', 16, 'ipv4');
LOCAL_HTTP_HOSTS.addSubnet('100.64.0.0', 10, 'ipv4');
LOCAL_HTTP_HOSTS.addAddress('::1', 'ipv6');
LOCAL_HTTP_HOSTS.addSubnet('fc00::', 7, 'ipv6');
LOCAL_HTTP_HOSTS.addSubnet('fe80::', 10, 'ipv6');
const MAX_TIMER_MS = 2147483647;

export function parseMillisEnv(name, raw, fallback) {
  if (raw == null || String(raw).trim() === '') return fallback;
  const text = String(raw).trim();
  const value = /^\d+$/.test(text) ? Number(text) : Number.NaN;
  if (!Number.isInteger(value) || value < 1000 || value > MAX_TIMER_MS) {
    throw new Error(`${name} must be an integer from 1000 to ${MAX_TIMER_MS}`);
  }
  return value;
}

function isLocalHttpHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/\.$/, '');
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  const address = bare.split('%')[0];
  if (address === 'localhost' || address.endsWith('.local')) return true;
  const family = isIP(address);
  if (family === 4) return LOCAL_HTTP_HOSTS.check(address, 'ipv4');
  if (family === 6) return LOCAL_HTTP_HOSTS.check(address, 'ipv6');
  return false;
}

export function assertTidbytApiBase(value) {
  const text = String(value || '').trim();
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error('TIDBYT_API_BASE is invalid');
  }
  if (url.username || url.password || url.search || url.hash || /[?#]/.test(text)) {
    throw new Error('TIDBYT_API_BASE must not include credentials, a query, or a fragment');
  }
  if (url.protocol === 'https:') return url.href.replace(/\/+$/, '');
  if (url.protocol === 'http:' && isLocalHttpHost(url.hostname)) return url.href.replace(/\/+$/, '');
  throw new Error('TIDBYT_API_BASE must be https, or http only for a local or private host');
}

export function assertTidbytId(value, where) {
  if (typeof value !== 'string' || !TIDBYT_ID.test(value)) {
    throw new Error(`${where} must be a safe identifier`);
  }
  return value;
}

export function loadConfig(env = process.env) {
  const timeoutMs = parseMillisEnv('TIMEOUT_MS', env.TIMEOUT_MS, 10000);
  const timezone = env.EIGHTSLEEP_TIMEZONE || 'UTC';
  try {
    new Intl.DateTimeFormat('en', { timeZone: timezone });
  } catch {
    throw new Error('EIGHTSLEEP_TIMEZONE must be an IANA timezone');
  }
  const roomToken = env.ROOM_TOKEN;
  if (roomToken && !/^[A-Za-z0-9_-]{32,128}$/.test(roomToken)) {
    throw new Error('ROOM_TOKEN must be 32–128 letters, digits, underscores or hyphens');
  }
  const roomPort = env.ROOM_PORT || '8787';
  if (!/^\d+$/.test(roomPort) || Number(roomPort) < 1024 || Number(roomPort) > 65535) {
    throw new Error('ROOM_PORT must be an integer from 1024 to 65535');
  }
  if (!['true', 'false'].includes(env.EIGHTSLEEP_ROOM ?? 'true')) {
    throw new Error('EIGHTSLEEP_ROOM must be true or false');
  }
  return {
    pollMs: parseMillisEnv('POLL_MS', env.POLL_MS, 60000),
    timezone,
    room: {
      token: roomToken, port: Number(roomPort), usePod: env.EIGHTSLEEP_ROOM !== 'false',
      maxAgeMs: parseMillisEnv('ROOM_MAX_AGE_MS', env.ROOM_MAX_AGE_MS, 20 * 60 * 1000),
    },
    source: {
      email: env.EIGHTSLEEP_EMAIL, password: env.EIGHTSLEEP_PASSWORD,
      clientId: env.EIGHTSLEEP_CLIENT_ID || undefined,
      clientSecret: env.EIGHTSLEEP_CLIENT_SECRET || undefined, timeoutMs,
    },
    tidbyt: {
      deviceId: env.TIDBYT_DEVICE_ID, apiToken: env.TIDBYT_API_TOKEN,
      installationId: env.TIDBYT_INSTALLATION_ID || 'eightsleep',
      apiBase: env.TIDBYT_API_BASE || 'https://api.tidbyt.com/v0/devices',
      background: env.TIDBYT_BACKGROUND ?? 'true', timeoutMs,
    },
  };
}
