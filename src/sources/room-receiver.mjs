import { timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { freshRoom, roomDegrees } from './room.mjs';

// Tailscale Serve terminates HTTPS. This endpoint accepts only temperature
// updates on loopback. It has no access to Pod or display credentials.
export async function listenForRoom({ token, port, maxAgeMs, now = Date.now }) {
  if (!token) throw new Error('Set ROOM_TOKEN to enable the room receiver');
  const expected = Buffer.from('Bearer ' + token);
  const firstUpdate = Promise.withResolvers();
  let sample;
  const server = createServer({
    maxHeaderSize: 4096, requestTimeout: 5000, headersTimeout: 5000, connectionsCheckingInterval: 1000,
  }, async (req, res) => {
    function finish(status) {
      res.writeHead(status, { Connection: 'close', 'Cache-Control': 'no-store' });
      res.end(status === 204 ? firstUpdate.resolve : undefined);
    }
    if (req.method !== 'POST' || req.url !== '/room') return finish(404);
    const supplied = Buffer.from(req.headers.authorization ?? '');
    if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) return finish(401);
    if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'])) return finish(415);
    if (Number(req.headers['content-length']) > 512) return finish(413);
    try {
      let size = 0;
      const chunks = [];
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > 512) return finish(413);
        chunks.push(chunk);
      }
      const tempF = roomDegrees(JSON.parse(Buffer.concat(chunks).toString()));
      if (tempF == null) return finish(400);
      sample = { tempF, time: now() };
      finish(204);
    } catch {
      finish(400);
    }
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: server.address().port,
    firstUpdate: firstUpdate.promise,
    temperatureF: () => freshRoom(sample, now(), maxAgeMs),
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}
