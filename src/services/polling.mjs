import { setTimeout as delay } from 'node:timers/promises';

// The fields used by the display. Presence and sleep stage stay out of command output and logs.
export function displaySummary(state) {
  return JSON.stringify(state, ['power', 'layout', 'roomTempF', 'left', 'right', 'active',
    'targetRawLevel', 'targetStep']);
}

export async function runWatch({
  readState, publish, signal, pollMs, logger = console,
  timezone = 'UTC', sleep = delay, now = () => performance.now(),
}) {
  const clock = new Intl.DateTimeFormat('en-GB', { timeZone: timezone,
    dateStyle: 'short', timeStyle: 'long', hour12: false });
  let previous;
  let lastError;
  while (!signal.aborted) {
    const started = now();
    let publishing = false;
    try {
      const state = await readState({ signal });
      if (signal.aborted) break;
      // Only publish/log changes to the displayed fields.
      const key = displaySummary(state);
      if (key !== previous) {
        publishing = true;
        const sent = await publish?.(state, { signal });
        publishing = false;
        previous = key;
        if (sent !== false) logger.log(clock.format(new Date()), key);
      }
      if (lastError) logger.log(clock.format(new Date()), 'Poll recovered');
      lastError = undefined;
    } catch (error) {
      if (signal.aborted) break;
      if (publishing) previous = undefined;
      if (error.message !== lastError) logger.error(clock.format(new Date()), error.message);
      lastError = error.message;
    }
    try {
      await sleep(Math.max(0, pollMs - (now() - started)), undefined, { signal });
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }
}
