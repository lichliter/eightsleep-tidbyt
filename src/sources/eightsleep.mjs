import { cancelBody, readBoundedJson, requestSignal } from '../http.mjs';
import { sanitizeProbe } from './probe.mjs';
import { freshRoom, latestRoom } from './room.mjs';
import { normalizeSide } from './temperature.mjs';

const AUTH = 'https://auth-api.8slp.net/v1/tokens';
const CLIENT = 'https://client-api.8slp.net/v1';
const APP = 'https://app-api.8slp.net/v1';
const SIDES = ['left', 'right'];

// Public application defaults used by pyEight. Account credentials remain in .env.
const CLIENT_ID = '0894c7f33bb94800a03f1f4df13a4f38';
const CLIENT_SECRET = 'f0954a3ed5763ba3d06834c73731a32f15f168f47d4f164751275def86db0c76';

class HttpError extends Error {
  constructor(operation, status) {
    super('Eight Sleep ' + operation + ' returned HTTP ' + status);
    this.operation = operation;
    this.status = status;
  }
}

function segment(id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) {
    throw new Error('Eight Sleep returned an invalid account or device identifier');
  }
  return encodeURIComponent(id);
}

export function createEightSleepClient({
  email, password, clientId = CLIENT_ID, clientSecret = CLIENT_SECRET,
  timeoutMs = 10000, fetchImpl = fetch, now = Date.now, timezone = 'UTC',
}) {
  if (!email || !password) throw new Error('Set EIGHTSLEEP_EMAIL and EIGHTSLEEP_PASSWORD in .env');
  let cached;
  let refreshing;
  let roomCache;

  async function request(url, init, operation, signal) {
    const deadline = requestSignal(timeoutMs, signal);
    try {
      const res = await fetchImpl(url, { ...init, redirect: 'error', signal: deadline });
      if (!res.ok) {
        await cancelBody(res);
        throw new HttpError(operation, res.status);
      }
      const json = await readBoundedJson(res, 1024 * 1024);
      if (!json || typeof json !== 'object' || Array.isArray(json)) throw new Error();
      return json;
    } catch (error) {
      if (error instanceof HttpError) throw error;
      // URLs, transport errors, upstream bodies and JSON syntax errors can all contain PII.
      if (signal?.aborted) throw new Error('Eight Sleep request aborted');
      throw new Error('Eight Sleep ' + operation + (deadline.aborted ? ' timed out' : ' request failed'));
    }
  }

  async function authenticate(signal) {
    const body = await request(AUTH, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ grant_type: 'password', username: email, password,
        client_id: clientId, client_secret: clientSecret }),
    }, 'authentication', signal);
    const lifetime = Number(body.expires_in) * 1000;
    if (typeof body.access_token !== 'string' || !body.access_token ||
        !Number.isFinite(lifetime) || lifetime <= 0) throw new Error('Invalid Eight Sleep token response');
    signal.throwIfAborted();
    return { token: body.access_token, userId: body.userId,
      refreshAt: now() + lifetime - Math.min(120000, lifetime / 10) };
  }

  async function session(signal) {
    signal?.throwIfAborted();
    if (cached && now() < cached.refreshAt) return cached;
    if (!refreshing) {
      const controller = new AbortController();
      const pending = { controller, waiters: 0 };
      pending.promise = authenticate(controller.signal).then(auth => {
        if (refreshing === pending) cached = auth;
        return auth;
      }).finally(() => {
        if (refreshing === pending) refreshing = undefined;
      });
      refreshing = pending;
    }
    const pending = refreshing;
    pending.waiters++;
    let cancel;
    try {
      if (!signal) return await pending.promise;
      const aborted = new Promise((_, reject) => {
        cancel = () => reject(new Error('Eight Sleep request aborted'));
        signal.addEventListener('abort', cancel, { once: true });
      });
      return await Promise.race([pending.promise, aborted]);
    } finally {
      if (cancel) signal.removeEventListener('abort', cancel);
      if (--pending.waiters === 0 && refreshing === pending) {
        refreshing = undefined;
        pending.controller.abort();
      }
    }
  }

  async function get(url, operation, signal) {
    for (let attempt = 0; ; attempt++) {
      const auth = await session(signal);
      try {
        return await request(url, { headers: { Authorization: 'Bearer ' + auth.token } }, operation, signal);
      } catch (error) {
        if (error.status !== 401) throw error;
        if (auth === cached) cached = undefined;
        if (attempt === 1) throw error;
      }
    }
  }

  async function snapshot({ signal } = {}) {
    const me = await get(CLIENT + '/users/me', 'profile', signal);
    const profile = me.user ?? me.result?.user ?? me.result ?? me;
    const first = profile.devices?.[0];
    const deviceId = profile.currentDevice?.id ?? profile.currentDevice?.deviceId ?? profile.deviceId
      ?? first?.id ?? first?.deviceId ?? first;
    if (!deviceId) throw new Error('Eight Sleep profile has no Pod');
    const payload = await get(CLIENT + '/devices/' + segment(deviceId), 'device', signal);
    const device = payload.result?.device ?? payload.result ?? payload.device ?? payload;
    const ids = {};
    const unassigned = {};
    const temperatures = {};
    const statuses = {};
    const byUser = new Map();
    for (const side of SIDES) {
      const meSide = profile.currentDevice?.side;
      const ownSide = side === meSide || meSide === 'both' || (side === 'left' && meSide === 'solo');
      const assignments = [device[side + 'UserId'], device.sides?.[side]?.userId, device[side]?.userId];
      unassigned[side] = assignments.includes(null);
      ids[side] = assignments.find(id => id != null)
        ?? (ownSide ? profile.userId ?? profile.id : null);
      const id = ids[side];
      if (id != null && !byUser.has(id)) {
        try {
          const temperature = await get(APP + '/users/' + segment(id) + '/temperature', 'temperature', signal);
          byUser.set(id, { temperature, status: 200 });
        } catch (error) {
          // Some partner/older accounts only expose their device-level telemetry.
          if (error.operation !== 'temperature' || ![403, 404].includes(error.status)) throw error;
          byUser.set(id, { temperature: null, status: error.status });
        }
      }
      temperatures[side] = byUser.get(id)?.temperature ?? null;
      statuses[side] = byUser.get(id)?.status ?? null;
    }
    return { me, userId: cached?.userId ?? profile.userId ?? profile.id, deviceId,
      payload, device, ids, unassigned, temperatures, statuses };
  }

  async function readRoom({ userId, deviceId, ids }, maxAgeMs, signal) {
    // Session trends include unrelated personal data. Query only the signed-in
    // sleeper and retain just the newest room sample, never the response.
    if (!userId || !Object.values(ids).includes(userId)) return null;
    const time = now();
    const previous = roomCache?.userId === userId && roomCache.deviceId === deviceId ? roomCache : null;
    if (previous && time >= previous.checkedAt && time - previous.checkedAt < Math.min(300000, maxAgeMs)) {
      return freshRoom(previous.sample, time, maxAgeMs);
    }
    // Sleep days can span midnight or carry tomorrow's wake-up date.
    const day = new Intl.DateTimeFormat('sv-SE', { timeZone: timezone }).format(time);
    const date = delta => new Date(Date.parse(day) + delta * 86400000).toISOString().slice(0, 10);
    const params = new URLSearchParams({ tz: timezone, from: date(-1), to: date(1),
      'include-main': 'false', 'include-all-sessions': 'true', 'model-version': 'v2' });
    let sample = previous?.sample;
    try {
      const trends = await get(CLIENT + '/users/' + segment(userId) + '/trends?' + params, 'room', signal);
      sample = latestRoom(trends, now());
    } catch {
      // A missing session, a rejected request or bad room data cannot turn off
      // either side. A previous sample still expires at its original timestamp.
    }
    if (signal?.aborted) throw new Error('Eight Sleep request aborted');
    roomCache = { userId, deviceId, checkedAt: time, sample };
    return freshRoom(sample, now(), maxAgeMs);
  }

  return {
    async probe(options) {
      const { me, payload, temperatures, statuses } = await snapshot(options);
      return { profile: sanitizeProbe(me), device: sanitizeProbe(payload),
        temperatures: sanitizeProbe(temperatures), temperatureHttpStatus: statuses };
    },
    async readState({ signal, roomMaxAgeMs } = {}) {
      const data = await snapshot({ signal });
      const { device, ids, unassigned, temperatures } = data;
      const shared = ids.left != null && ids.left === ids.right;
      // With no assignments, require power evidence from the device itself.
      // An empty or unrecognized device payload must never remove the installation.
      const deviceOnly = ids.left == null && ids.right == null;
      const state = Object.fromEntries(SIDES.map(side => [
        side, normalizeSide(device, side, temperatures[side], { requirePower: deviceOnly || ids[side] != null || !unassigned[side], shared }),
      ]));
      if (roomMaxAgeMs && (state.left.active || state.right.active)) {
        state.roomTempF = await readRoom(data, roomMaxAgeMs, signal);
      }
      return state;
    },
  };
}
