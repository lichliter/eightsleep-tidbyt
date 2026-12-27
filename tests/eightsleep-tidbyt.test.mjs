import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { assertTidbytApiBase, loadConfig } from '../src/config.mjs';
import { framePixels, renderFrame, renderPreviewPng } from '../src/display/frame.mjs';
import { mockState } from '../src/display/mocks.mjs';
import { resolveDisplayState } from '../src/display/resolver.mjs';
import { createDisplayController } from '../src/services/display-controller.mjs';
import { runWatch } from '../src/services/polling.mjs';
import { tidbytClient } from '../src/services/tidbyt.mjs';
import { createEightSleepClient } from '../src/sources/eightsleep.mjs';
import { listenForRoom } from '../src/sources/room-receiver.mjs';
import { fahrenheitToLevel, levelToF, levelToStep, normalizeSide } from '../src/sources/temperature.mjs';

const AUTH = 'https://auth-api.8slp.net/v1/tokens';
const ME = 'https://client-api.8slp.net/v1/users/me';
const DEVICE = 'https://client-api.8slp.net/v1/devices/pod-1';
const TEMP = 'https://app-api.8slp.net/v1/users/';
const TRENDS = 'https://client-api.8slp.net/v1/users/alice-id/trends?tz=America%2FLos_Angeles'
  + '&from=2026-01-30&to=2026-02-01&include-main=false&include-all-sessions=true&model-version=v2';
const midnight = Date.parse('2026-02-01T07:58:00Z'); // Still Jan 31 in Los Angeles.
const roomOptions = { includeRoom: true };
const profile = { user: { userId: 'alice-id', devices: ['old-pod'], currentDevice: { id: 'pod-1', side: 'left' } } };
const device = { result: { leftUserId: 'alice-id', rightUserId: 'bob-id', leftPresence: false } };
const cool = { currentState: { type: 'smart', stage: 'bedtime' }, currentLevel: -77, currentDeviceLevel: -63 };
const heat = { currentState: { type: 'manual' }, currentLevel: 100, currentDeviceLevel: 60 };
function cloud(overrides = {}, options = {}) {
  const calls = [];
  const routes = { [ME]: profile, [DEVICE]: device, [TEMP + 'alice-id/temperature']: cool,
    [TEMP + 'bob-id/temperature']: heat, ...overrides };
  let authCount = 0;
  const client = createEightSleepClient({ email: 'private@example.com', password: 'secret-password',
    ...options, fetchImpl: async (url, init) => {
      calls.push({ url, init });
      assert.equal(init.redirect, 'error');
      if (url === AUTH) authCount++;
      let value = routes[url];
      if (url === AUTH && value === undefined) value = { access_token: 'token-' + authCount, expires_in: 1000 };
      if (typeof value === 'function') value = await value(init, authCount);
      if (value === undefined) throw new Error('unmapped test URL');
      return value instanceof Response ? value : Response.json(value);
    },
  });
  return { client, calls };
}

test('dual user reads, public client defaults, endpoint origins and bearer lifetime', async () => {
  let t = 0;
  const { client, calls } = cloud({}, { now: () => t });
  const { left, right } = await client.readState();
  assert.deepEqual(left, { active: true, mode: 'cooling', rawLevel: -63, targetRawLevel: -77,
    step: -6, targetStep: -8, currentTempF: 67, targetTempF: 64, heatingDuration: null, stage: 'bedtime', presence: false });
  assert.equal(right.mode, 'heating');
  assert.equal(right.currentTempF, 100);
  assert.equal(right.targetTempF, 110);
  assert.deepEqual(calls.map(c => c.url), [AUTH, ME, DEVICE, TEMP + 'alice-id/temperature', TEMP + 'bob-id/temperature']);
  const grant = JSON.parse(calls[0].init.body);
  assert.deepEqual([grant.grant_type, grant.username, grant.password], ['password', 'private@example.com', 'secret-password']);
  assert.match(grant.client_id, /^[a-f0-9]{32}$/);
  assert.match(grant.client_secret, /^[a-f0-9]{64}$/);
  assert.equal(calls[0].init.method, 'POST');
  assert.ok(calls.slice(1).every(c => !c.init.method && c.init.headers.Authorization === 'Bearer token-1'));
  t = 899999;
  await client.readState();
  assert.equal(calls.filter(c => c.url === AUTH).length, 1);
  t++;
  await Promise.all([client.readState(), client.readState()]);
  assert.equal(calls.filter(c => c.url === AUTH).length, 2);
  assert.equal(calls.at(-1).init.headers.Authorization, 'Bearer token-2');
});

test('canceling either concurrent reader leaves the other reader’s authentication alive', async () => {
  for (const index of [0, 1]) {
    const { promise, resolve } = Promise.withResolvers();
    const { client, calls } = cloud({ [AUTH]: async () => {
      await promise;
      return { access_token: 'fixture', expires_in: 600 };
    } });
    const controllers = [new AbortController(), new AbortController()];
    const reads = controllers.map(({ signal }) => client.readState({ signal }));
    controllers[index].abort();
    try {
      await assert.rejects(reads[index], /aborted/);
      assert.equal(calls[0].init.signal.aborted, false);
    } finally {
      resolve();
    }
    assert.equal((await reads[1 - index]).left.active, true);
    assert.equal(calls.filter(c => c.url === AUTH).length, 1);
  }
});

test('401 invalidates the rejected session, reauthenticates once and uses custom app credentials', async () => {
  const { client, calls } = cloud({
    [DEVICE]: (_init, count) => count === 1 ? new Response(null, { status: 401 }) : device,
  }, { clientId: 'custom', clientSecret: 'custom-secret' });
  await client.readState();
  assert.equal(calls.filter(c => c.url === AUTH).length, 2);
  assert.equal(calls.filter(c => c.url === DEVICE).length, 2);
  assert.equal(JSON.parse(calls[0].init.body).client_id, 'custom');
  assert.equal(JSON.parse(calls[0].init.body).client_secret, 'custom-secret');
  const denied = cloud({ [ME]: () => new Response('private@example.com', { status: 401 }) });
  await assert.rejects(denied.client.readState(), { message: 'Eight Sleep profile returned HTTP 401' });
  assert.equal(denied.calls.length, 4);
});

test('failed authentication, malformed JSON and transport errors expose only safe context', async () => {
  const secret = 'private@example.com secret-password token-1';
  for (const response of [new Response(secret, { status: 403 }), new Response(secret),
    { access_token: secret }, new Response(secret, { headers: { 'content-length': 2 ** 21 } }),
    () => { throw new Error(secret); }]) {
    const { client, calls } = cloud({ [AUTH]: response });
    await assert.rejects(client.probe(), e => {
      assert.doesNotMatch(e.message, /private|secret-password|token-1/);
      assert.match(e.message, /Eight Sleep/);
      return true;
    });
    assert.equal(calls.length, 1);
  }
});

test('profile device lists, solo side and direct/nested response envelopes', async () => {
  for (const first of ['pod-1', { id: 'pod-1' }, { deviceId: 'pod-1' }]) {
    const { client, calls } = cloud({
      [ME]: { user: { userId: 'alice-id', devices: [first], currentDevice: { side: 'solo' } } },
      [DEVICE]: { device: { rightUserId: null, rightHeatingLevel: 0 } },
      [TEMP + 'alice-id/temperature']: { result: { temperature: cool } },
    });
    const { left, right } = await client.readState();
    assert.equal(left.targetTempF, 64);
    assert.equal(right.mode, 'off');
    assert.equal(calls.length, 4);
  }
});

function trendsFixture(...readings) {
  return { days: [{ sessions: [{ timeseries: {
    heartRate: [['private', 123]], tempBedC: [['2026-02-01T07:58:00Z', 33]], tempRoomC: readings,
  } }] }, { sleepQualityScore: { tempRoomC: { average: 26 } } }] };
}

test('room fallback uses the latest signed-in user sample, respects local dates, and exposes no session details', async () => {
  let time = midnight;
  const nextDay = TRENDS.replace('2026-01-30&to=2026-02-01', '2026-01-31&to=2026-02-02');
  const { client, calls } = cloud({
    [TRENDS]: trendsFixture(
      ['2026-01-31T23:55:00-08:00', '20.5'], ['2026-02-01T07:40:00Z', 18],
      ['2026-02-01T07:56:00Z', 'None'], ['2026-02-01T07:56:00Z', false],
      ['2026-02-01T07:57:00Z', 99], ['2026-02-01T09:00:00Z', 22],
    ),
    [nextDay]: { days: [] },
  }, { timezone: 'America/Los_Angeles', now: () => time });
  const state = await client.readState(roomOptions);
  assert.equal(state.roomTempF, 69);
  assert.equal(calls.at(-1).url, TRENDS);
  assert.equal(calls.at(-1).init.headers.Authorization, 'Bearer token-1');
  assert.equal(calls.at(-1).init.method, undefined);
  assert.doesNotMatch(JSON.stringify([state, await client.probe()]), /heartRate|private|tempRoomC|sessions/);
  time += 60000;
  assert.equal((await client.readState(roomOptions)).roomTempF, 69);
  assert.equal(calls.filter(c => c.url.includes('/trends')).length, 1);
  time += 16 * 60000;
  assert.equal((await client.readState(roomOptions)).roomTempF, 69);
  assert.equal(calls.at(-1).url, nextDay);
});

test('room air survives preheating, failed refreshes and older data until a newer sample arrives', async () => {
  let time = midnight - 3600000;
  let result = trendsFixture(['2026-01-31T07:55:00Z', 22]);
  const { client, calls } = cloud({ [TRENDS]: () => result },
    { timezone: 'America/Los_Angeles', now: () => time });
  const room = async () => (await client.readState(roomOptions)).roomTempF;
  assert.equal(await room(), 72);
  for (const response of [trendsFixture(), new Response(null, { status: 503 }),
    trendsFixture(['2026-01-31T06:55:00Z', 19]), trendsFixture(['2026-02-01T06:55:00Z', null])]) {
    time += 300000;
    result = response;
    assert.equal(await room(), 72);
  }
  time += 300000;
  result = trendsFixture(['2026-02-01T07:20:00Z', 20]);
  assert.equal(await room(), 68);
  assert.equal(calls.filter(c => c.url === TRENDS).length, 6);
});

test('room air stays scoped to the same Pod and sleeper', async () => {
  let current = profile;
  let result = trendsFixture(['2026-01-31T16:00:00Z', 22]);
  const { client } = cloud({
    [ME]: () => current,
    [DEVICE.replace('pod-1', 'pod-2')]: device,
    [TRENDS]: () => result,
    [TRENDS.replace('alice-id', 'bob-id')]: trendsFixture(),
  }, { timezone: 'America/Los_Angeles', now: () => midnight });
  assert.equal((await client.readState(roomOptions)).roomTempF, 72);
  result = trendsFixture();
  current = { userId: 'alice-id', currentDevice: { id: 'pod-2' } };
  assert.equal((await client.readState(roomOptions)).roomTempF, null);
  current = profile;
  result = trendsFixture(['2026-01-31T16:00:00Z', 22]);
  assert.equal((await client.readState(roomOptions)).roomTempF, 72);
  current = { userId: 'bob-id', currentDevice: { id: 'pod-1' } };
  assert.equal((await client.readState(roomOptions)).roomTempF, null);
});

test('unusable room data leaves Pod readings intact, and standby and unknown power never request trends', async () => {
  const options = { timezone: 'America/Los_Angeles', now: () => midnight };
  for (const result of [trendsFixture(), trendsFixture(['2026-02-01T08:55:00Z', 22]),
    { days: [{}] }, { days: 123 }, new Response('private', { status: 403 }),
    new Response('private', { headers: { 'content-length': 2 ** 21 } }),
    new Response('private'), () => { throw new Error('private'); }]) {
    const { client } = cloud({ [TRENDS]: result }, options);
    const state = resolveDisplayState(await client.readState(roomOptions));
    assert.equal(state.power, 'on');
    assert.equal(state.roomTempF, null);
    assert.deepEqual([state.left.targetStep, state.right.targetStep], [-8, 10]);
  }
  const off = { currentState: 'off' };
  for (const right of [off, {}]) {
    const { client, calls } = cloud({ [TEMP + 'alice-id/temperature']: off,
      [TEMP + 'bob-id/temperature']: right }, options);
    if (right === off) assert.deepEqual(resolveDisplayState(await client.readState(roomOptions)), { power: 'standby' });
    else await assert.rejects(client.readState(roomOptions), /power/);
    assert.ok(!calls.some(c => c.url.includes('/trends')));
  }
});

test('room queries can use the signed-in token identity but never guess a partner from side assignments', async () => {
  for (const userId of ['alice-id', 'unassigned', undefined]) {
    const { client, calls } = cloud({
      [AUTH]: { userId, access_token: 'private', expires_in: 60 },
      [ME]: { currentDevice: { id: 'pod-1' } },
      [TRENDS]: trendsFixture(['2026-02-01T07:58:00Z', 20]),
    }, { timezone: 'America/Los_Angeles', now: () => midnight });
    const state = await client.readState(roomOptions);
    assert.equal(state.roomTempF, userId === 'alice-id' ? 68 : null);
    assert.deepEqual(calls.map(c => c.url).filter(url => url.includes('/trends')), userId === 'alice-id' ? [TRENDS] : []);
  }
});

test('cancelling a room fallback cancels the poll without exposing transport details', async () => {
  const abort = new AbortController();
  const { client } = cloud({ [TRENDS]: ({ signal }) => {
    abort.abort(new Error('private'));
    signal.throwIfAborted();
  } }, { timezone: 'America/Los_Angeles', now: () => midnight });
  await assert.rejects(client.readState({ ...roomOptions, signal: abort.signal }),
    { message: 'Eight Sleep request aborted' });
});

test('a shared account reads temperature once and preserves each physical zone', async () => {
  const { client, calls } = cloud({ [DEVICE]: { result: { leftUserId: 'alice-id', rightUserId: 'alice-id',
    leftHeatingLevel: -40, rightHeatingLevel: 60, leftTargetHeatingLevel: -77, rightTargetHeatingLevel: 100 } } });
  const { left, right } = await client.readState();
  assert.equal(left.currentTempF, 72);
  assert.equal(right.currentTempF, 100);
  assert.equal(right.targetStep, 10);
  assert.equal(calls.filter(c => c.url.includes('/temperature')).length, 1);
});

test('solo Pod preserves both physical readings, one shared request and one warm +3', async () => {
  const kelvin = { level: 25, currentTargetLevel: 25, active: true, currentActivity: 'schedule' };
  const physical = {
    leftUserId: 'solo-fixture', rightUserId: 'solo-fixture',
    leftHeatingLevel: 24, leftTargetHeatingLevel: 25, leftNowHeating: true, leftHeatingDuration: 9812,
    rightHeatingLevel: 25, rightTargetHeatingLevel: 25, rightNowHeating: true, rightHeatingDuration: 9559,
    leftKelvin: { ...kelvin, level: 24 }, rightKelvin: kelvin,
  };
  const thermal = { currentLevel: 25, currentDeviceLevel: 26,
    currentState: { type: 'smart:final', instance: { id: 'private-instance' } } };
  const { client, calls } = cloud({
    [ME]: { user: { currentDevice: { id: 'pod-1', side: 'solo' } } },
    [DEVICE]: { device: physical }, [TEMP + 'solo-fixture/temperature']: thermal,
  });
  const state = resolveDisplayState(await client.readState());
  assert.equal(state.layout, 'unified');
  assert.deepEqual([state.left.rawLevel, state.right.rawLevel], [24, 25]);
  assert.deepEqual([state.left.heatingDuration, state.right.heatingDuration], [9812, 9559]);
  assert.deepEqual([state.left, state.right].map(s => [s.active, s.stage, s.targetStep, s.mode,
    Math.round(s.currentTempF), Math.round(s.targetTempF)]), [
    [true, 'final', 3, 'heating', 88, 89], [true, 'final', 3, 'heating', 89, 89],
  ]);
  assert.equal(calls.filter(c => c.url.includes('/temperature')).length, 1);
  const pixels = framePixels(state);
  assert.deepEqual(pixel(pixels, 24, 16), Buffer.from([255, 166, 106])); // Plus
  assert.deepEqual(pixel(pixels, 36, 16), Buffer.from([255, 166, 106])); // Middle of 3
  assert.deepEqual(pixel(pixels, 38, 28), Buffer.from([255, 166, 106])); // Third warm tick
  const probe = await client.probe();
  assert.deepEqual(probe.device.device.leftKelvin, physical.leftKelvin);
  assert.deepEqual(probe.device.device.rightKelvin, physical.rightKelvin);
  assert.equal(probe.temperatures.left.currentState.type, 'smart:final');
  assert.doesNotMatch(JSON.stringify(probe), /solo-fixture|private-instance|pod-1/);
});

test('Kelvin-only physical zones override the shared account, including explicit off and a target of zero', () => {
  const account = { currentState: { type: 'smart:initial' }, currentTempF: 89, targetTempF: 89,
    currentDeviceLevel: 25, currentLevel: 25 };
  for (const [level, mode, step] of [[-40, 'cooling', -4], [25, 'heating', 3],
    [1, 'heating', 0], [-1, 'cooling', 0], [0, 'neutral', 0]]) {
    const telemetry = { level, currentTargetLevel: level, active: true };
    const device = { leftKelvin: telemetry, rightKelvin: { ...telemetry, active: false } };
    const options = { shared: true, requirePower: true };
    const left = normalizeSide(device, 'left', account, options);
    assert.deepEqual([left.mode, left.rawLevel, left.targetRawLevel, left.targetStep], [mode, level, level, step]);
    assert.equal(left.currentTempF, levelToF(level));
    assert.equal(left.targetTempF, levelToF(level));
    assert.equal(normalizeSide(device, 'right', account, options).active, false);
    assert.equal(normalizeSide(device, 'left', null, options).active, true);
  }
});

test('compound active states work without device telemetry and only expose known stage suffixes', async () => {
  for (const base of ['smart', 'manual', 'on']) {
    for (const suffix of ['final', 'bedtime', 'initial', 'private-fixture']) {
      const type = base + ':' + suffix;
      const thermal = { currentState: { type } };
      const side = normalizeSide({}, 'left', thermal, { requirePower: true });
      assert.equal(side.active, true);
      assert.equal(side.stage, suffix === 'private-fixture' ? null : suffix);
      const { client } = cloud({ [TEMP + 'alice-id/temperature']: thermal });
      const probe = await client.probe();
      assert.equal(probe.temperatures.left.currentState.type, suffix === 'private-fixture' ? '[redacted]' : type);
    }
  }
});

for (const status of [403, 404]) {
  test('partner HTTP ' + status + ' falls back to side-specific device telemetry', async () => {
    const { client } = cloud({ [DEVICE]: { result: { ...device.result, rightHeatingDuration: 3600,
      rightHeatingLevel: 44, rightTargetHeatingLevel: 60, rightPresence: true } },
      [TEMP + 'bob-id/temperature']: new Response(null, { status }) });
    const { right } = await client.readState();
    assert.equal(right.active, true);
    assert.equal(right.heatingDuration, 3600);
    assert.equal(right.presence, true);
    assert.equal(right.currentTempF, 95);
    assert.equal(right.targetTempF, 100);
  });
}

test('a rejected login during a temperature retry cannot fall back to a standby device', async () => {
  const { client } = cloud({
    [AUTH]: (_init, count) => count === 1
      ? { access_token: 'fixture', expires_in: 600 } : new Response(null, { status: 403 }),
    [DEVICE]: { result: { ...device.result, leftKelvin: { active: false }, rightKelvin: { active: false } } },
    [TEMP + 'alice-id/temperature']: { currentState: 'off' },
    [TEMP + 'bob-id/temperature']: new Response(null, { status: 401 }),
  });
  await assert.rejects(client.readState(), { message: 'Eight Sleep authentication returned HTTP 403' });
});

test('a failed temperature read, missing power, missing device or invalid identifier cannot resolve to standby', async () => {
  for (const [overrides, pattern] of [
    [{ [TEMP + 'bob-id/temperature']: new Response(null, { status: 503 }) }, /HTTP 503/],
    [{ [TEMP + 'bob-id/temperature']: {} }, /power for the right/],
    [{ [ME]: { user: {} } }, /no Pod/],
    [{ [ME]: { user: { devices: ['../private'] } } }, /invalid.*identifier/],
    [{ [ME]: { user: { devices: ['pod-1'] } }, [DEVICE]: {} }, /power/],
    [{ [DEVICE]: {}, [TEMP + 'alice-id/temperature']: { currentState: 'off' } }, /power for the right/],
    [{ [TEMP + 'alice-id/temperature']: {}, [DEVICE]: { result: { ...device.result, leftNowHeating: false } } },
      /power for the left/],
    [{ [DEVICE]: { result: { rightUserId: '../me' } } }, /invalid.*identifier/],
  ]) await assert.rejects(cloud(overrides).client.readState(), pattern);
});

test('probe preserves nested telemetry, masks account data and can inspect unknown power payloads', async () => {
  const privateData = 'somebody-private';
  const { client } = cloud({
    [ME]: { user: { ...profile.user, name: privateData, password: privateData, email: 'p@example.net' } },
    [DEVICE]: { result: { ...device.result, rightTemperatureC: 20, serialNumber: privateData,
      zip: { level: 5559999 }, wifi: { ssid: privateData, currentLevel: 5559999 },
      leftKelvin: { currentActivity: privateData }, [privateData]: { level: 5559999 },
      schedules: [{ id: privateData, access_token: 'token-123', [privateData]: 5559999 }] } },
    [TEMP + 'alice-id/temperature']: { temperature: { currentLevel: -40, currentState: { type: 'off' } } },
    [TEMP + 'bob-id/temperature']: new Response(null, { status: 403 }),
  });
  const probe = await client.probe();
  assert.doesNotMatch(JSON.stringify(probe), /somebody-private|alice-id|bob-id|p@example|token-123|5559999|pod-1/);
  assert.deepEqual(probe.temperatures.left.temperature, { currentLevel: -40, currentState: { type: 'off' } });
  assert.equal(probe.device.result.rightTemperatureC, 20);
  assert.equal(probe.temperatureHttpStatus.right, 403);
  assert.equal(probe.device.result.schedules.length, 1);
});

test('calibrated fallback, inverse conversion, symmetric steps and invalid readings', () => {
  for (const [raw, f] of [[-100,55], [-77,64], [-40,72], [0,80.75], [10,84], [60,100], [100,110]]) {
    assert.equal(levelToF(raw), f);
    assert.equal(fahrenheitToLevel(f), raw);
  }
  for (let raw = -100; raw <= 100; raw++) {
    assert.ok(levelToF(raw) >= 55 && levelToF(raw) <= 110);
    if (raw < 100) assert.ok(levelToF(raw) <= levelToF(raw + 1));
  }
  assert.equal(levelToStep('-15'), -2);
  assert.equal(levelToStep(15), 2);
  assert.equal(levelToStep(-1), 0);
  for (const invalid of [NaN, false, null, '', [], Infinity, -101, 101]) assert.equal(levelToF(invalid), null);
  assert.equal(fahrenheitToLevel(54), null);
  assert.equal(fahrenheitToLevel(111), null);
});

test('side-specific F and C, device-only power, nested sensors and missing values', () => {
  const both = { status: { left: { isOn: true, currentTempC: 20, targetTempF: 72, heatingLevel: 0 } },
    sides: { right: { active: false, targetHeatingLevel: 100 } } };
  const left = normalizeSide(both, 'left', null, { requirePower: true });
  assert.equal(left.currentTempF, 68);
  assert.equal(left.targetStep, -4);
  assert.equal(left.targetRawLevel, null);
  assert.equal(left.mode, 'heating');
  assert.equal(normalizeSide(both, 'right', null, { requirePower: true }).mode, 'off');
  const nested = normalizeSide({}, 'left', { currentState: 'smart',
    current: { fahrenheit: 64 }, targetTemperature: { celsius: 20 } });
  assert.equal(nested.currentTempF, 64);
  assert.equal(nested.targetTempF, 68);
  assert.equal(normalizeSide({ leftNowHeating: false }, 'left', { currentState: 'smart',
    currentTempF: 72.1, targetTempF: 72.3 }).mode, 'neutral');
  assert.equal(normalizeSide({ leftNowHeating: true }, 'left', { currentState: 'off' }).active, false);
  const unknown = normalizeSide({ leftNowHeating: true }, 'left', {});
  assert.equal(unknown.currentTempF, null);
  assert.equal(unknown.targetStep, null);
  assert.equal(normalizeSide({ rightHeatingDuration: 0, rightTargetHeatingLevel: 100 }, 'right', null).active, false);
});

test('resolver distinguishes equal, conflicting, missing and inactive targets', () => {
  assert.throws(() => resolveDisplayState({ left: {}, right: { active: false } }), /power/);
  const base = mockState('unified-cool').left;
  const off = { ...base, active: false, mode: 'off' };
  assert.deepEqual(resolveDisplayState({ left: off, right: off }), { power: 'standby' });
  for (const right of [off, { ...base, targetStep: -5 }, { ...base, targetStep: null, targetTempF: 76 }]) {
    assert.equal(resolveDisplayState({ left: base, right }).layout, 'split');
  }
  for (const changed of [{ currentTempF: 80 }, { targetTempF: 76 }, { targetTempF: null }, { targetStep: null }]) {
    assert.equal(resolveDisplayState({ left: base, right: { ...base, ...changed } }).layout, 'unified');
  }
  // Opposing signs around zero split even when rounded °F and step 0 match.
  const warmZero = normalizeSide({}, 'left', { currentState: 'smart', currentLevel: 1, currentDeviceLevel: 1 });
  const coolZero = normalizeSide({}, 'right', { currentState: 'smart', currentLevel: -1, currentDeviceLevel: -1 });
  const holdZero = normalizeSide({}, 'right', { currentState: 'smart', currentLevel: 0, currentDeviceLevel: 0 });
  assert.equal(resolveDisplayState({ left: warmZero, right: coolZero }).layout, 'split');
  assert.equal(resolveDisplayState({ left: warmZero, right: holdZero }).layout, 'split');
  const unknown = { ...base, targetTempF: null, targetStep: null };
  assert.equal(resolveDisplayState({ left: unknown, right: unknown }).layout, 'split');
});

test('sides share one number exactly when they would show the same step and color', () => {
  const side = currentLevel => normalizeSide({}, 'left', { currentState: 'smart', currentLevel });
  // Both show -1 even though the estimates round to 78°F and 79°F.
  const [low, high] = [side(-14), side(-9)];
  assert.deepEqual([low.targetStep, high.targetStep], [-1, -1]);
  assert.notEqual(Math.round(low.targetTempF), Math.round(high.targetTempF));
  assert.equal(resolveDisplayState({ left: low, right: high }).layout, 'unified');
  const sides = Array.from({ length: 201 }, (_, i) => side(i - 100));
  for (const left of sides) {
    for (const right of sides) {
      const same = left.targetStep === right.targetStep && left.mode === right.mode;
      assert.equal(resolveDisplayState({ left, right }).layout, same ? 'unified' : 'split',
        left.targetRawLevel + ' and ' + right.targetRawLevel);
    }
  }
});

const bg = Buffer.from([0,0,0]);
function pixel(buffer, x, y, width = 64) {
  const i = (y * width + x) * 3;
  return buffer.subarray(i, i + 3);
}
test('all signed settings and gauges fit with and without room air, including ±10, 122° and OFF', () => {
  const base = mockState('unified-heat').left;
  const off = mockState('split-one-off').right;
  const track = Buffer.from([44, 53, 65]);
  const marker = Buffer.from([140, 151, 160]);
  for (let step = -10; step <= 10; step++) {
    const side = { ...base, targetStep: step, targetRawLevel: step * 10, targetTempF: 110 };
    const ink = Buffer.from(step > 0 ? [255,166,106] : step < 0 ? [112,201,244] : [175,228,206]);
    const other = { ...side, targetStep: -step, targetRawLevel: -step * 10, targetTempF: 55 };
    for (const roomTempF of [null, 122]) {
      for (const [left, right] of [[side, side], [side, other], [other, side], [side, off], [off, side]]) {
        const state = resolveDisplayState({ left, right, roomTempF });
        const pixels = framePixels(state);
        const split = state.layout === 'split';
        const center = split ? (left === side ? 15 : 49) : 32;
        const y = 27;
        for (let n = -10; n <= 10; n++) {
          const lit = Math.sign(step) === Math.sign(n) && Math.abs(n) <= Math.abs(step);
          assert.deepEqual(pixel(pixels, center + n * (split ? 1 : 2), y), n === 0 ? marker : lit ? ink : track);
        }
        for (let x = 0; x < 64; x++) {
          assert.deepEqual(pixel(pixels, x, 0), bg);
          assert.deepEqual(pixel(pixels, x, 31), bg);
        }
        for (let row = 1; row < 31; row++) {
          assert.deepEqual(pixel(pixels, 0, row), bg);
          assert.deepEqual(pixel(pixels, 63, row), bg);
          if (split && row >= 8) {
            for (let x = 29; x <= 34; x++) assert.deepEqual(pixel(pixels, x, row), bg);
          }
        }
      }
    }
  }
  assert.throws(() => framePixels({ power: 'standby' }), /standby/);
});

test('15-pixel settings are optically centered within one pixel on a shared display and on each side', () => {
  const off = mockState('split-one-off').right;
  for (let targetStep = -10; targetStep <= 10; targetStep++) {
    const side = { active: true, targetStep, targetRawLevel: targetStep * 10 };
    for (const [left, right, start, end] of [[side, side, 0, 64], [side, off, 1, 29], [off, side, 35, 63]]) {
      const pixels = framePixels(resolveDisplayState({ left, right }));
      let count = 0;
      let sumX = 0;
      for (let y = 6; y < 26; y++) {
        const previous = count;
        for (let x = start; x < end; x++) {
          if (pixel(pixels, x, y).equals(bg)) continue;
          sumX += x;
          count++;
        }
        assert.equal(count > previous, y >= 9 && y <= 23, 'level ' + targetStep + ' at row ' + y);
      }
      const center = (start + end - 1) / 2;
      assert.ok(Math.abs(sumX / count - center) <= 1, 'level ' + targetStep + ' at ' + center);
    }
  }
});

test('current levels, bed temperatures and inferred modes cannot change a requested setting', () => {
  for (const scenario of ['unified-cool', 'split-diff', 'no-room']) {
    const state = mockState(scenario);
    for (const currentTempF of [55, 84.1, 110, null]) {
      const left = { ...state.left, currentTempF, mode: 'neutral', step: 3, rawLevel: 30 };
      const right = { ...state.right, currentTempF: 60, mode: 'heating', step: -8, rawLevel: -80 };
      const changed = resolveDisplayState({ left, right, roomTempF: state.roomTempF });
      assert.deepEqual(framePixels(changed), framePixels(state));
    }
  }
});

test('two independent settings keep their own signs and gauge positions on either side', () => {
  const state = mockState('split-diff');
  const swapped = resolveDisplayState({ left: state.right, right: state.left, roomTempF: state.roomTempF });
  const original = framePixels(state);
  const reversed = framePixels(swapped);
  for (let y = 8; y < 31; y++) {
    for (let x = 1; x <= 28; x++) {
      assert.deepEqual(pixel(original, x, y), pixel(reversed, x + 34, y));
      assert.deepEqual(pixel(original, x + 34, y), pixel(reversed, x, y));
    }
  }
});

test('a missing requested level shows the same question mark regardless of the current level', () => {
  const state = mockState('split-one-off');
  const left = { ...state.left, targetTempF: null, targetRawLevel: null, targetStep: null };
  const expected = framePixels({ ...state, left: { ...left, step: null } });
  assert.deepEqual(framePixels({ ...state, left: { ...left, step: -4 } }), expected);
});

test('split signage, degree symbol and OFF remain complete and unknown levels have no gauge', () => {
  function mask(buffer, x, y, w, h) {
    return Array.from({ length: h }, (_, dy) => Array.from({ length: w }, (_, dx) =>
      pixel(buffer, x + dx, y + dy).equals(bg) ? '.' : '#').join(''));
  }
  const pixels = framePixels(mockState('split-diff'));
  assert.deepEqual(mask(pixels, 1, 13, 6, 6), ['......','......','######','######','......','......']);
  assert.deepEqual(mask(pixels, 35, 13, 6, 6), ['..##..','..##..','######','######','..##..','..##..']);
  assert.deepEqual(mask(pixels, 59, 1, 3, 3), ['.#.','#.#','.#.']);
  const single = mockState('split-one-off');
  assert.deepEqual(mask(framePixels(single), 41, 13, 17, 1), ['.###..#####.#####']);
  const unknown = framePixels({ ...single, left: { ...single.left, targetRawLevel: null, targetStep: null } });
  assert.deepEqual(mask(unknown, 5, 27, 21, 1), ['.'.repeat(21)]);
});

test('EIGHT stays at the top left, room air changes only the top right, and missing air leaves it blank', () => {
  const reference = framePixels(mockState('unified-cool'));
  for (const scenario of ['unified-cool', 'unified-heat', 'split-diff', 'split-one-off', 'unified-max']) {
    const state = mockState(scenario);
    const original = framePixels(state);
    const changed = framePixels({ ...state, roomTempF: 110 });
    const absent = framePixels({ ...state, roomTempF: null });
    assert.ok(!original.equals(changed));
    for (let y = 0; y < 32; y++) {
      for (let x = 0; x < 64; x++) {
        if (y <= 6 && x >= 45) {
          assert.deepEqual(pixel(absent, x, y), bg);
        } else {
          assert.deepEqual(pixel(changed, x, y), pixel(original, x, y));
          assert.deepEqual(pixel(absent, x, y), pixel(original, x, y));
          if (y <= 6) assert.deepEqual(pixel(original, x, y), pixel(reference, x, y));
        }
      }
    }
  }
  assert.deepEqual(pixel(reference, 2, 1), Buffer.from([140,151,160]));
  assert.deepEqual(pixel(reference, 26, 1), Buffer.from([140,151,160]));
});

test('all mock PNGs and WebPs decode to the same exact pixels as the native renderer', async () => {
  for (const scenario of ['unified-cool','unified-heat','split-diff','split-one-off','unified-max','no-room']) {
    const state = mockState(scenario);
    const raw = framePixels(state);
    const webp = await renderFrame(state);
    assert.equal((await sharp(webp).metadata()).format, 'webp');
    assert.deepEqual(await sharp(webp).raw().toBuffer(), raw);
    const { data, info } = await sharp(await renderPreviewPng(state)).raw().toBuffer({ resolveWithObject: true });
    assert.equal(info.width, 640);
    assert.equal(info.height, 320);
    for (let y = 0; y < 320; y++) {
      const row = Buffer.alloc(640 * 3);
      for (let x = 0; x < 64; x++) row.fill(pixel(raw, x, Math.floor(y / 10)), x * 30, (x + 1) * 30);
      assert.ok(data.subarray(y * 1920, (y + 1) * 1920).equals(row));
    }
  }
});

const tidbyt = { deviceId: 'bedroom', apiToken: 'display-secret' };
const roomToken = 'synthetic-room-token-12345678901234567890';
test('room receiver is opt-in and separate from the Pod fallback', () => {
  assert.deepEqual(loadConfig({}).room, { token: undefined, port: 8787, usePod: true, maxAgeMs: 1200000 });
  const env = { ROOM_TOKEN: roomToken, ROOM_PORT: '8800', EIGHTSLEEP_ROOM: 'false', ROOM_MAX_AGE_MS: '60000' };
  assert.deepEqual(loadConfig(env).room, { token: roomToken, port: 8800, usePod: false, maxAgeMs: 60000 });
  for (const ROOM_PORT of ['0','-1','8888.1','65536','invalid']) assert.throws(() => loadConfig({ ROOM_PORT }), /ROOM_PORT/);
  assert.throws(() => loadConfig({ ROOM_TOKEN: 'private' }), e => !e.message.includes('private'));
  assert.throws(() => loadConfig({ ROOM_MAX_AGE_MS: '0' }), /ROOM_MAX_AGE_MS/);
  assert.throws(() => loadConfig({ EIGHTSLEEP_ROOM: 'yes' }), /EIGHTSLEEP_ROOM/);
});

test('loopback room receiver authenticates, bounds input, converts units, and expires old samples', async t => {
  let time = 0;
  const receiver = await listenForRoom({ token: roomToken, port: 0, maxAgeMs: 60000, now: () => time });
  t.after(() => receiver.close());
  const url = 'http://127.0.0.1:' + receiver.port + '/room';
  const send = async (body, token = roomToken, type = 'application/json') => {
    const response = await fetch(url, { method: 'POST', redirect: 'error', duplex: 'half',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': type }, body });
    assert.equal(await response.text(), '');
    return response.status;
  };
  assert.equal(receiver.temperatureF(), null);
  assert.equal((await fetch(url)).status, 404);
  assert.equal(await send('{"temperatureC":20}', roomToken.slice(1) + 'a'), 401);
  assert.equal(await send('{"temperatureC":20}', ''), 401);
  assert.equal(await send('{"temperatureC":20}', roomToken, 'text/plain'), 415);
  assert.equal(await send(' '.repeat(513)), 413);
  assert.equal(await send(new Blob([' '.repeat(513)]).stream()), 413);
  assert.equal(await send('{"temperatureC":20}', roomToken, 'application/json; charset=UTF-8'), 204);
  await receiver.firstUpdate;
  assert.equal(receiver.temperatureF(), 68);
  time = 59000;
  for (const invalid of ['private', 'null', '{}', '{"temperatureF":"70"}', '{"temperatureF":null}',
    '{"temperatureC":true}', '{"temperatureC":100}', '{"temperatureF":0}', '{"temperatureC":20,"temperatureF":31}']) {
    assert.equal(await send(invalid), 400);
  }
  assert.equal(receiver.temperatureF(), 68);
  time = 60000;
  assert.equal(receiver.temperatureF(), null);
  assert.equal(await send('{"temperatureF":72.6}'), 204);
  assert.equal(receiver.temperatureF(), 73);
});

test('config defaults, validated intervals, timezone, IDs and API bases', () => {
  const config = loadConfig({});
  assert.equal(config.source.timeoutMs, 10000);
  assert.equal(config.pollMs, 60000);
  assert.equal(config.tidbyt.installationId, 'eightsleep');
  assert.equal(config.tidbyt.background, 'true');
  for (const key of ['POLL_MS','TIMEOUT_MS']) {
    for (const value of ['2.5','0','Infinity','2147483648']) assert.throws(() => loadConfig({ [key]: value }), /integer/);
  }
  assert.throws(() => loadConfig({ EIGHTSLEEP_TIMEZONE: 'invalid' }), /timezone/);
  assert.equal(loadConfig({ POLL_MS: '90000' }).pollMs, 90000);
  for (const key of ['deviceId','installationId']) {
    for (const bad of ['/','..','a?b','-bad','x'.repeat(129)]) {
      assert.throws(() => tidbytClient({ ...tidbyt, [key]: bad }), /identifier/);
    }
  }
  assert.throws(() => tidbytClient({ ...tidbyt, background: 'yes' }), /true or false/);
  for (const bad of ['http://example.org/v0','ftp://example.org','https://a:b@example.org',
    'https://example.org/?','https://example.org/#','http://172.32.0.1','http://fd00.example.org']) {
    assert.throws(() => assertTidbytApiBase(bad), /TIDBYT_API_BASE/);
  }
  for (const good of ['https://example.org/v0','http://10.0.0.1:8000','http://home.local','http://[::1]']) {
    assert.equal(assertTidbytApiBase(good + '/'), good);
  }
});

test('Tidbyt serializes concurrent calls, deduplicates rendered pixels and standby and republishes on wake', async () => {
  const calls = [];
  const push = tidbytClient({ ...tidbyt, deduplicateFrames: true, fetchImpl: async (url, init) => {
    calls.push({ url, init });
    return new Response(null, { status: init.method === 'DELETE' ? 404 : 200 });
  } });
  const state = mockState('unified-cool');
  const hiddenChange = { ...state, left: { ...state.left, presence: false } };
  const standby = { power: 'standby' };
  const results = await Promise.all([state, hiddenChange, standby, standby, state].map(s => push(s)));
  assert.deepEqual(results, [true, false, true, false, true]);
  assert.deepEqual(calls.map(c => c.init.method), ['POST','DELETE','POST']);
  assert.equal(calls[1].url, 'https://api.tidbyt.com/v0/devices/bedroom/installations/eightsleep');
  const { init, url } = calls[0];
  assert.equal(url, 'https://api.tidbyt.com/v0/devices/bedroom/push');
  assert.equal(init.redirect, 'error');
  assert.equal(init.headers.Authorization, 'Bearer display-secret');
  const body = JSON.parse(init.body);
  assert.equal(body.installationID, 'eightsleep');
  assert.equal(body.deviceID, 'bedroom');
  assert.equal(body.background, true);
  assert.deepEqual(await sharp(Buffer.from(body.image, 'base64')).raw().toBuffer(), framePixels(state));
});

test('uncertain deletion forces a resend and explicit push remains repeatable', async () => {
  const calls = [];
  const config = { ...tidbyt, fetchImpl: async (_url, init) => {
    calls.push(init.method);
    return new Response('display-secret', { status: calls.length === 2 ? 503 : 200 });
  } };
  const publish = tidbytClient({ ...config, deduplicateFrames: true });
  const state = mockState('split-diff');
  await publish(state);
  await assert.rejects(publish({ power: 'standby' }), { message: 'Tidbyt delete returned HTTP 503' });
  await publish(state);
  await publish(state);
  const once = tidbytClient(config);
  await once(state);
  await once(state);
  assert.deepEqual(calls, ['POST','DELETE','POST','POST','POST']);
});

test('failed polls do not publish standby, failed publishes retry, errors are logged once per outage', async () => {
  const state = mockState('unified-heat');
  const reads = [state, null, null, state, { power: 'standby' }, { power: 'standby' }, state];
  const abort = new AbortController();
  const methods = [];
  const errors = [];
  const sleeps = [];
  await runWatch({
    signal: abort.signal, pollMs: 60000, now: () => 0,
    readState: async ({ signal }) => {
      assert.equal(signal, abort.signal);
      const s = reads.shift();
      if (!s) throw new Error('Eight Sleep temperature returned HTTP 503');
      return s;
    },
    publish: async (s, { signal }) => {
      assert.equal(signal, abort.signal);
      methods.push(s.power);
      if (methods.length === 2) throw new Error('Tidbyt delete returned HTTP 503');
    },
    sleep: async ms => { sleeps.push(ms); if (!reads.length) abort.abort(); },
    logger: { log() {}, error(_date, msg) { errors.push(msg); } },
  });
  assert.deepEqual(methods, ['on','standby','standby','on']);
  assert.deepEqual(errors, ['Eight Sleep temperature returned HTTP 503', 'Tidbyt delete returned HTTP 503']);
  assert.ok(sleeps.every(ms => ms === 60000));
});

test('controller push goes through the Pod, resolver, renderer and publisher', async () => {
  const config = loadConfig({ EIGHTSLEEP_EMAIL: 'test@example.com', EIGHTSLEEP_PASSWORD: 'pwd',
    TIDBYT_DEVICE_ID: 'bed', TIDBYT_API_TOKEN: 'tok' });
  const sent = [];
  let active = true;
  config.source.fetchImpl = async url => {
    if (url === AUTH) return Response.json({ access_token: 'fixture', expires_in: 600 });
    if (url === ME) return Response.json(profile);
    if (url === DEVICE) return Response.json(device);
    if (url.startsWith(TEMP)) return Response.json(active ? cool : { currentState: { type: 'off' } });
    throw new Error();
  };
  config.tidbyt.fetchImpl = async (_, init) => { sent.push(init.method); return new Response(null); };
  const controller = createDisplayController(config);
  assert.equal((await controller.push()).layout, 'unified');
  active = false;
  assert.equal((await controller.push()).power, 'standby');
  assert.deepEqual(sent, ['POST','DELETE']);
});

test('HomePod wins until expiry, then room-only changes, delete retry and wake publish in order', async t => {
  const config = loadConfig({ EIGHTSLEEP_EMAIL: 'private@example.com', EIGHTSLEEP_PASSWORD: 'private',
    EIGHTSLEEP_TIMEZONE: 'America/Los_Angeles', ROOM_TOKEN: roomToken, ROOM_MAX_AGE_MS: '60000' });
  let time = midnight;
  const receiver = await listenForRoom({ ...config.room, port: 0, now: () => time });
  t.after(() => receiver.close());
  async function sendRoom(temperatureF) {
    const response = await fetch('http://127.0.0.1:' + receiver.port + '/room', {
      method: 'POST', headers: { Authorization: 'Bearer ' + roomToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ temperatureF }),
    });
    assert.equal(response.status, 204);
  }
  let trendReads = 0;
  let active = true;
  config.source.now = () => time;
  config.source.fetchImpl = async url => {
    if (url === AUTH) return Response.json({ access_token: 'private', expires_in: 600 });
    if (url === ME) return Response.json(profile);
    if (url === DEVICE) return Response.json(device);
    if (url.startsWith(TEMP)) return Response.json(active ? cool : { currentState: 'off' });
    assert.equal(url, TRENDS);
    trendReads++;
    return Response.json(trendsFixture(['2026-01-31T16:00:00Z', 20]));
  };
  const controller = createDisplayController(config);
  const abort = new AbortController();
  const frames = [];
  const publish = tidbytClient({ ...tidbyt, deduplicateFrames: true, fetchImpl: async (_, init) => {
    if (init.method === 'DELETE') {
      frames.push(null);
      return new Response(null, { status: frames.length === 4 ? 503 : 404 });
    }
    const image = Buffer.from(JSON.parse(init.body).image, 'base64');
    frames.push(await sharp(image).raw().toBuffer());
    return new Response(null);
  } });
  const updates = [
    () => sendRoom(71.1), () => sendRoom(71.3), () => sendRoom(72),
    () => { time += 60000; }, () => { active = false; }, () => sendRoom(71),
    () => { active = true; },
  ];
  const logs = [];
  await runWatch({ signal: abort.signal, pollMs: 1000, publish,
    readState: async ({ signal }) => {
      await updates.shift()();
      return controller.readState({ signal, receiver });
    },
    sleep: () => { if (!updates.length) abort.abort(); },
    logger: { log: (_, line) => logs.push(line), error: (_, line) => logs.push(line) },
  });
  const side = normalizeSide({}, 'left', cool);
  const expected = roomTempF => framePixels(resolveDisplayState({ left: side, right: side, roomTempF }));
  assert.equal(trendReads, 1);
  assert.deepEqual(frames, [expected(71), expected(72), expected(68), null, null, expected(71)]);
  assert.match(logs.join(' '), /Tidbyt delete returned HTTP 503/);
  assert.doesNotMatch(logs.join(' '), /private|token|alice|bob|heartRate|presence|stage|sessions/);
});

test('overlapping controller pushes finish the first update before reading the next state', async () => {
  const config = loadConfig({ EIGHTSLEEP_EMAIL: 'fixture', EIGHTSLEEP_PASSWORD: 'fixture',
    TIDBYT_DEVICE_ID: 'bed', TIDBYT_API_TOKEN: 'fixture' });
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let reads = 0;
  config.source.fetchImpl = async url => {
    if (url === AUTH) return Response.json({ access_token: 'fixture', expires_in: 600 });
    if (url === ME) return Response.json(profile);
    if (url === DEVICE) {
      reads++;
      return Response.json(device);
    }
    return Response.json(reads === 1 ? cool : { currentState: 'off' });
  };
  const methods = [];
  config.tidbyt.fetchImpl = async (_, init) => {
    methods.push(init.method);
    if (methods.length === 1) {
      started.resolve();
      await finish.promise;
    }
    return new Response(null);
  };
  const controller = createDisplayController(config);
  const first = controller.push();
  await started.promise;
  const second = controller.push();
  await new Promise(resolve => setImmediate(resolve));
  try {
    assert.equal(reads, 1);
  } finally {
    finish.resolve();
  }
  await Promise.all([first, second]);
  assert.deepEqual(methods, ['POST', 'DELETE']);
});

test('watch omits presence and sleep stage and ignores changes only to those fields or the countdown', async () => {
  const state = mockState('unified-heat');
  const states = [state, { ...state, left: { ...state.left, presence: true, stage: 'deep', heatingDuration: 1111 } }];
  const abort = new AbortController();
  const logged = [];
  let publishes = 0;
  await runWatch({ signal: abort.signal, pollMs: 1000, readState: () => states.shift(),
    publish: () => { publishes++; }, sleep: () => { if (!states.length) abort.abort(); },
    logger: { log(_time, line) { logged.push(line); } } });
  assert.equal(publishes, 1);
  assert.equal(logged.length, 1);
  assert.doesNotMatch(logged[0], /presence|stage|heatingDuration/);
});

test('watch skips logging when frame deduplication suppresses a sub-degree push', async () => {
  const steady = resolveDisplayState({
    left: normalizeSide({}, 'left', { currentState: 'smart', currentLevel: 25, currentDeviceLevel: 25 }),
    right: normalizeSide({}, 'right', { currentState: 'smart', currentLevel: 25, currentDeviceLevel: 25 }),
  });
  const jitter = resolveDisplayState({
    left: normalizeSide({}, 'left', { currentState: 'smart', currentLevel: 25, currentDeviceLevel: 24 }),
    right: normalizeSide({}, 'right', { currentState: 'smart', currentLevel: 25, currentDeviceLevel: 25 }),
  });
  const cooled = resolveDisplayState({
    left: normalizeSide({}, 'left', { currentState: 'smart', currentLevel: -25, currentDeviceLevel: -25 }),
    right: normalizeSide({}, 'right', { currentState: 'smart', currentLevel: -26, currentDeviceLevel: -26 }),
  });
  const states = [steady, jitter, steady, cooled, { power: 'standby' }];
  const sent = [];
  const logged = [];
  const abort = new AbortController();
  const publish = tidbytClient({ ...tidbyt, deduplicateFrames: true, fetchImpl: async (_url, init) => {
    sent.push(init.method);
    return new Response(null, { status: 200 });
  } });
  await runWatch({ signal: abort.signal, pollMs: 1000, readState: () => states.shift(), publish,
    sleep: () => { if (!states.length) abort.abort(); },
    logger: { log(_time, line) { logged.push(line); } } });
  assert.deepEqual(sent, ['POST', 'POST', 'DELETE']);
  assert.equal(logged.length, 3);
});

test('abort interrupts an in-flight source read and polling sleep', async () => {
  const abort = new AbortController();
  const source = createEightSleepClient({ email: 'test', password: 'pwd', fetchImpl: (_, { signal }) =>
    new Promise((_, reject) => { signal.addEventListener('abort', () => reject(signal.reason), { once: true }); }) });
  const pending = source.readState({ signal: abort.signal });
  abort.abort();
  await assert.rejects(pending, /aborted/);
  const idle = new AbortController();
  await runWatch({ signal: idle.signal, pollMs: 60000, readState: async () => ({ power: 'standby' }),
    logger: { log() { setImmediate(() => idle.abort()); } } });
});

test('push entrypoint prints only the displayed fields', async () => {
  const temperature = { currentLevel: 25, presence: true, currentState: { stage: 'deep' } };
  const responses = {
    [AUTH]: { userId: 'alice-id', access_token: 'private-token', expires_in: 3600 }, [ME]: profile,
    [DEVICE]: { result: { leftUserId: 'alice-id', rightUserId: 'alice-id', leftNowHeating: true,
      rightNowHeating: true, leftHeatingDuration: 1111, leftTargetHeatingLevel: 25, rightTargetHeatingLevel: 25 } },
    [TEMP + 'alice-id/temperature']: temperature,
    'https://api.tidbyt.com/v0/devices/display/push': {},
  };
  const preload = `const responses = ${JSON.stringify(responses)};
    globalThis.fetch = async url => {
      if (!responses[url]) throw new Error('Unexpected request');
      return Response.json(responses[url]);
    };`;
  const cli = fileURLToPath(new URL('../eightsleep-tidbyt.mjs', import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath,
    ['--import', 'data:text/javascript,' + encodeURIComponent(preload), cli, 'push'],
    { env: { EIGHTSLEEP_EMAIL: 'test@example.com', EIGHTSLEEP_PASSWORD: 'private', EIGHTSLEEP_ROOM: 'false',
      TIDBYT_DEVICE_ID: 'display', TIDBYT_API_TOKEN: 'private' } });
  const side = { active: true, targetRawLevel: 25, targetStep: 3 };
  assert.deepEqual(JSON.parse(stdout), { power: 'on', layout: 'unified', roomTempF: null, left: side, right: side });
});

test('preview-mock entrypoint works offline outside the repo and rejects unknown scenario paths', async t => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'eight-preview-'));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  const cli = fileURLToPath(new URL('../eightsleep-tidbyt.mjs', import.meta.url));
  const run = (...args) => promisify(execFile)(process.execPath, [cli, ...args], { cwd, env: {} });
  await run('preview-mock', 'split-one-off');
  const meta = await sharp(await readFile(path.join(cwd, 'previews/split-one-off.png'))).metadata();
  assert.deepEqual([meta.format, meta.width, meta.height], ['png', 640, 320]);
  await assert.rejects(run('preview-mock', '../output'), /Choose a mock scenario/);
  await assert.rejects(run('probe'), /EIGHTSLEEP_EMAIL/);
  await assert.rejects(run('room-check'), /ROOM_TOKEN/);
});

test('physical activity prevents shared-account standby until both zones are off', () => {
  const options = { shared: true, requirePower: true };
  const account = { currentState: 'off' };
  const right = normalizeSide({ rightActive: false }, 'right', account, options);
  for (const fields of [{ nowHeating: true }, { heatingDuration: 60 }]) {
    const left = normalizeSide({ left: fields }, 'left', account, options);
    assert.equal(resolveDisplayState({ left, right }).power, 'on');
  }
  const left = normalizeSide({ leftActive: false }, 'left', account, options);
  assert.equal(resolveDisplayState({ left, right }).power, 'standby');
});

test('physical target degrees determine shared zone mode and step before account level', () => {
  const side = normalizeSide({ leftTargetTempF: 64 }, 'left', heat, { shared: true });
  assert.deepEqual([side.targetTempF, side.targetRawLevel, side.targetStep, side.mode], [64, -77, -8, 'cooling']);
});

test('a requested currentLevel is never a measurement even with an explicit targetLevel', () => {
  const account = { currentState: 'smart', currentLevel: 25, targetLevel: 25 };
  const side = normalizeSide({ leftHeatingLevel: -40 }, 'left', account);
  assert.deepEqual([side.rawLevel, side.currentTempF, side.targetStep], [-40, 72, 3]);
  assert.equal(normalizeSide({}, 'left', account).currentTempF, null);
});
