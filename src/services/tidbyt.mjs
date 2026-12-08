import { assertTidbytApiBase, assertTidbytId } from '../config.mjs';
import { encodeWebp, framePixels } from '../display/frame.mjs';
import { cancelBody, requestSignal } from '../http.mjs';

export function tidbytClient({
  deviceId, apiToken, installationId = 'eightsleep', background = 'true',
  apiBase = 'https://api.tidbyt.com/v0/devices', timeoutMs = 10000,
  fetchImpl = fetch, deduplicateFrames = false,
}) {
  if (!deviceId || !apiToken) throw new Error('Set TIDBYT_DEVICE_ID and TIDBYT_API_TOKEN in .env');
  assertTidbytId(deviceId, 'TIDBYT_DEVICE_ID');
  assertTidbytId(installationId, 'TIDBYT_INSTALLATION_ID');
  if (!['true', 'false'].includes(String(background))) throw new Error('TIDBYT_BACKGROUND must be true or false');
  const device = assertTidbytApiBase(apiBase) + '/' + deviceId;
  let previous;
  let pending = Promise.resolve();

  async function publish(state, { signal } = {}) {
    signal?.throwIfAborted();
    const standby = state.power === 'standby';
    const pixels = standby ? null : framePixels(state);
    if (deduplicateFrames && (standby ? previous === null : previous?.equals(pixels))) return false;
    const operation = standby ? 'delete' : 'push';
    const url = standby ? device + '/installations/' + installationId : device + '/push';
    const body = standby ? undefined : JSON.stringify({
      deviceID: deviceId, installationID: installationId, background: String(background) === 'true',
      image: (await encodeWebp(pixels)).toString('base64'),
    });
    // Delivery is uncertain even if the client sees an error. Retry the next state.
    previous = undefined;
    const deadline = requestSignal(timeoutMs, signal);
    let res;
    try {
      res = await fetchImpl(url, {
        method: standby ? 'DELETE' : 'POST', redirect: 'error', signal: deadline,
        headers: { Authorization: 'Bearer ' + apiToken, 'Content-Type': 'application/json' }, body,
      });
    } catch {
      throw new Error('Tidbyt ' + operation + (deadline.aborted ? ' interrupted' : ' failed'));
    }
    await cancelBody(res);
    if (!res.ok && !(standby && res.status === 404)) {
      throw new Error('Tidbyt ' + operation + ' returned HTTP ' + res.status);
    }
    if (deduplicateFrames) previous = pixels;
    return true;
  }

  return (state, options) => {
    const result = pending.then(() => publish(state, options));
    pending = result.catch(() => {});
    return result;
  };
}
