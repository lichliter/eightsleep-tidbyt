import { mkdir, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { loadConfig } from './src/config.mjs';
import { mockState } from './src/display/mocks.mjs';
import { renderFrame, renderPreviewPng } from './src/display/frame.mjs';
import { createDisplayController } from './src/services/display-controller.mjs';
import { displaySummary } from './src/services/polling.mjs';
import { listenForRoom } from './src/sources/room-receiver.mjs';

async function checkRoom(room, signal) {
  const receiver = await listenForRoom(room);
  try {
    console.log('Waiting for a room update on 127.0.0.1:' + receiver.port + '/room');
    if (signal.aborted) return;
    await Promise.race([receiver.firstUpdate, once(signal, 'abort')]);
    if (!signal.aborted) console.log('Room sensor reported ' + receiver.temperatureF() + '°F');
  } finally {
    receiver.close();
  }
}

async function main([command, ...args]) {
  if (command === 'preview-mock') {
    if (args.length !== 1) throw new Error('Usage: preview-mock <scenario>');
    const state = mockState(args[0]);
    const output = 'previews/' + args[0] + '.png';
    await mkdir('previews', { recursive: true });
    await writeFile(output, await renderPreviewPng(state));
    console.log(output);
    return;
  }
  if (!['probe', 'preview', 'push', 'watch', 'start', 'room-check'].includes(command) ||
      args.length > (command === 'preview' ? 1 : 0)) {
    throw new Error('Usage: probe | preview [frame.webp] | preview-mock <scenario> | push | watch | start | room-check');
  }
  const config = loadConfig();
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const options = { signal: abort.signal };
    if (command === 'room-check') return await checkRoom(config.room, abort.signal);
    const controller = createDisplayController(config);
    switch (command) {
      case 'probe':
        console.log(JSON.stringify(await controller.probe(options), null, 2));
        break;
      case 'preview': {
        const state = await controller.readState(options);
        if (state.power === 'standby') {
          console.log('Pod is in standby. No frame to render.');
          break;
        }
        const output = args[0] || 'frame.webp';
        await writeFile(output, await renderFrame(state));
        console.log(output);
        break;
      }
      case 'push':
        console.log(displaySummary(await controller.push(options)));
        break;
      default:
        await controller.watch({ ...options, publishToTidbyt: command === 'start' });
    }
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
