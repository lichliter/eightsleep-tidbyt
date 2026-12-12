import { createEightSleepClient } from '../sources/eightsleep.mjs';
import { listenForRoom } from '../sources/room-receiver.mjs';
import { resolveDisplayState } from '../display/resolver.mjs';
import { runWatch } from './polling.mjs';
import { tidbytClient } from './tidbyt.mjs';

export function createDisplayController(config) {
  const source = createEightSleepClient({ ...config.source, timezone: config.timezone });
  async function readState({ signal, receiver } = {}) {
    const roomMaxAgeMs = config.room?.usePod && receiver?.temperatureF() == null
      ? config.room.maxAgeMs : 0;
    const pod = await source.readState({ signal, roomMaxAgeMs });
    return resolveDisplayState({ ...pod, roomTempF: receiver?.temperatureF() ?? pod.roomTempF });
  }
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
    async watch({ signal, publishToTidbyt = false }) {
      const publish = publishToTidbyt ? tidbytClient({ ...config.tidbyt, deduplicateFrames: true }) : undefined;
      const receiver = config.room?.token ? await listenForRoom(config.room) : undefined;
      try {
        receiver?.firstUpdate.then(() => console.log('First room sensor update received'));
        await runWatch({ readState: () => readState({ signal, receiver }),
          publish, signal, pollMs: config.pollMs, timezone: config.timezone });
      } finally {
        receiver?.close();
      }
    },
  };
}
