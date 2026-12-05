/** `dropConnection`: the adapter closes the socket without answering; anywhere else it is an empty 444. */
import http from 'node:http';
import net from 'node:net';
import { describe, expect, it } from 'vitest';
import { createRequestListener, dropConnection } from '../src/index';

describe('dropConnection', () => {
  it('closes the connection without writing a byte', async () => {
    const server = http.createServer(createRequestListener({
      fetch: (req) => Promise.resolve(new URL(req.url).pathname === '/drop' ? dropConnection() : new Response('ok')),
    }));
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    try {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe('ok');
      const received = await new Promise<string>((resolve) => {
        const s = net.connect({ host: '127.0.0.1', port }, () => { s.write('GET /drop HTTP/1.1\r\nHost: x\r\n\r\n'); });
        let data = '';
        s.on('data', (d) => { data += String(d); });
        s.on('error', () => {});
        s.on('close', () => { resolve(data); });
      });
      expect(received).toBe('');
    } finally {
      await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
    }
  });

  it('is an empty 444 outside the adapter', async () => {
    const r = dropConnection();
    expect(r.status).toBe(444);
    expect(await r.text()).toBe('');
  });
});
