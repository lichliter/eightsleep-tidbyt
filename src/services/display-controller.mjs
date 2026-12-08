import { createEightSleepClient } from '../sources/eightsleep.mjs';
import { resolveDisplayState } from '../display/resolver.mjs';
import { runWatch } from './polling.mjs';
import { tidbytClient } from './tidbyt.mjs';

export function createDisplayController(config) {
  const source = createEightSleepClient(config.source);
  const readState = async options => resolveDisplayState(await source.readState(options));
  let pendingPush = Promise.resolve();
  return {
    readState, probe: source.probe,
    push(options) {
      const result = pendingPush.then(async () => {
        const publish = tidbytClient(config.tidbyt);
        const state = await readState(options);
        await publish(state, options);
        return state;
      });
      pendingPush = result.catch(() => {});
      return result;
    },
    watch({ signal, publishToTidbyt = false }) {
      const publish = publishToTidbyt ? tidbytClient({ ...config.tidbyt, deduplicateFrames: true }) : undefined;
      return runWatch({ readState, publish, signal, pollMs: config.pollMs, timezone: config.timezone });
    },
  };
}
