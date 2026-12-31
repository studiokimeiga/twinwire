// The phone test's server: 500 bytes of state 20 times a second and a numbered event every second, to every phone.
// It counts the phone's own numbered events and sends the count back, so the page can report both directions.
// Run: npm run build && npm run phone-test, then see README.md for how a phone gets here.
import { readFile } from 'node:fs/promises';
import { createGameServer, createNativeRtcFactory } from 'twinwire/server';
const port = Number(process.env.PORT ?? 8791), host = process.env.HOST ?? '127.0.0.1', own = process.env.ORIGINS?.split(',') ?? [];
const { version } = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
const files = { '/': [new URL('./index.html', import.meta.url), 'text/html; charset=utf-8'],
  '/twinwire.mjs': [new URL('../../dist/browser/twinwire.mjs', import.meta.url), 'text/javascript'] };

const server = await createGameServer({
  port, host,
  // this machine, your network and Cloudflare's quick tunnels. It keeps no secrets, so that is wide enough to be handy.
  origins: o => own.includes(o) || /^https?:\/\/(localhost|127\.0\.0\.1|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)(:\d+)?$/.test(o) || /^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/.test(o),
  rtc: process.env.RTC === '1' ? await createNativeRtcFactory({ port: Number(process.env.RTC_PORT ?? port + 1), publicIp: process.env.RTC_PUBLIC_IP }) : undefined,
  onError: e => console.error('peer:', e.message),
  onSession: (s, resumed) => {
    if (resumed) return;
    s.data = { down: 0, up: 0, lost: 0, repeated: 0 };
    s.onEvent = e => {
      const d = s.data; if (!Number.isSafeInteger(e?.up)) return;
      if (e.up <= d.up) d.repeated++; else { d.lost += e.up - d.up - 1; d.up = e.up; }
    };
  },
  http: async (req, res) => {
    const f = files[new URL(req.url ?? '/', 'http://x').pathname];
    if (!f) { res.writeHead(404); res.end(); return; }
    let body = await readFile(f[0]); if (f[1].startsWith('text/html')) body = String(body).replace('%VERSION%', version);
    res.writeHead(200, { 'content-type': f[1], 'cache-control': 'no-store' }); res.end(body);
  },
});
let tick = 0;
setInterval(() => {
  tick++;
  for (const s of server.sessions.values()) {
    if (tick % 20 === 0) s.sendEvent({ down: ++s.data.down });   // away or not: this is what must not get lost
    if (!s.connected) continue;
    const b = new Uint8Array(500), v = new DataView(b.buffer);
    [tick, s.data.up, s.data.lost, s.data.repeated].forEach((n, i) => v.setUint32(i * 4, n)); s.sendState(0, b);
  }
}, 50);
await server.listen();
console.log(JSON.stringify({ ready: true, url: `http://${host}:${port}/`, twinwire: version, rtc: process.env.RTC === '1' }));
for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, async () => { await server.close(); process.exit(0); });
