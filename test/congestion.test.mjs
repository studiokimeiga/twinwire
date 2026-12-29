// A link slower than the game's traffic. Every buffer on the way accepts what it is given, as the kernel, SCTP and
// routers do, so `bufferedAmount` stays 0 throughout and only the time messages take shows that they are queueing.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { Endpoint } from '../dist/core/endpoint.js';
import { readControl } from '../dist/core/protocol.js';
import { createGameServer } from '../dist/server/index.js';
import { GameClient } from '../dist/client/index.js';
import { until, sleep } from './helpers.mjs';

const kbit = n => n / 8;   // bytes per ms
/** One FIFO bottleneck with an unlimited buffer from a to b, then a one-way delay. The way back is only delayed, or with
 * `both` it is the same bottleneck carrying the same states. */
function play({ seconds = 12, hz = 30, bytes = 500, rate = () => kbit(20000), delay = () => 15, datagrams = false, lose = () => false,
  eventsHz = 0, echo = 'probe', options = {}, stopAt = Infinity, both = false } = {}) {
  let now = 0, order = 0, free = 0, tail = 0, freeBack = 0, tailBack = 0;
  const wire = [], states = [], back = [], events = [], sent = { marks: 0, states: 0 };
  const a = new Endpoint({ now: () => now, bytesPerSecond: 96 * 1024, ...options }), b = new Endpoint({ now: () => now });
  const copy = d => typeof d === 'string' ? d : d.slice();
  const down = (d, fast) => {
    free = Math.max(free, now) + (d.length + 60) / rate(now);
    if (fast && lose()) return true;
    const at = fast ? free + delay(now) : tail = Math.max(tail, free + delay(now));
    wire.push({ at, order: order++, to: b, d: copy(d), fast }); return true;
  };
  const up = (d, fast) => {
    if (fast && lose()) return true;
    freeBack = both ? Math.max(freeBack, now) + (d.length + 60) / rate(now) : now;
    const at = fast ? freeBack + delay(now) : tailBack = Math.max(tailBack, freeBack + delay(now));
    wire.push({ at, order: order++, to: a, d: copy(d), fast }); return true;
  };
  const link = send => ({ open: true, bufferedAmount: 0, close() {}, send });
  a.attach(1, link(d => down(d, false)), 0, echo); b.attach(1, link(d => up(d, false)), 0, both ? 'ping' : undefined);
  if (datagrams) { a.attachDatagram(link(d => down(d, true))); b.attachDatagram(link(d => up(d, true))); }
  a.onState = s => { back.push({ at: now, age: now - s.time }); };
  b.onState = s => { states.push({ at: now, age: now - s.time, via: s.via }); }; b.onEvent = e => { events.push(e); };
  for (; now < seconds * 1000; now++) {
    if (now < stopAt && now % Math.round(1000 / hz) === 0) { a.sendState(1, new Uint8Array(bytes), now); sent.states++; if (both) b.sendState(1, new Uint8Array(bytes), now); }
    if (eventsHz && now < stopAt && now % Math.round(1000 / eventsHz) === 0) a.sendEvent({ n: now });
    if (now % 16 === 0) { a.pump(); b.pump(); }
    wire.sort((x, y) => x.at - y.at || x.order - y.order);
    while (wire.length && wire[0].at <= now) {
      const { to, d, fast } = wire.shift();
      if (typeof d !== 'string') { to.receiveBinary(d, fast ? 'rtc' : 'ws'); continue; }
      const m = readControl(d);
      if (to === b && m.t === 'probe') { sent.marks++; b.sendControl({ t: 'probe-ack', e: 1, n: m.n }); }
      else if (to === a && m.t === 'ping') a.sendControl({ t: 'pong', e: 1, n: m.n, s: now }); else to.receiveControl(m);
    }
  }
  const window = (from, to = seconds, list = states) => {
    const some = list.filter(s => s.at >= from * 1000 && s.at < to * 1000);
    return { hz: some.length / (to - from), worst: Math.max(...some.map(s => s.age)) };
  };
  return { a, b, states, back, events, sent, window };
}
/** 20 Mbit/s, then 96 kbit/s from the third second (the game offers about 135 kbit/s), then 20 Mbit/s again. */
const dip = now => now >= 3000 && now < 13000 ? kbit(96) : kbit(20000);

for (const datagrams of [false, true]) test(`states stay fresh on a link slower than the game (${datagrams ? 'datagrams' : 'WebSocket'})`, () => {
  const r = play({ seconds: 16, rate: dip, datagrams });
  const slow = r.window(4, 13), after = r.window(15);
  assert.ok(slow.worst < 600, `a state arrived ${slow.worst} ms old: it queued in the network instead of being replaced`);
  assert.ok(slow.hz > 13, `the link carries about 21 states/s and got ${slow.hz.toFixed(1)}`);
  assert.ok(after.hz > 29 && after.worst < 60, `full rate comes back with the link: ${after.hz}/s, ${after.worst} ms`);
  assert.ok(r.a.stats.coalesced > 50, 'states the link had no room for were replaced by newer ones');
  if (datagrams) assert.equal(r.states.filter(s => s.via === 'ws' && s.at > 500).length, 0, 'a short queue keeps the datagram path proven');
});
test('states stay fresh both ways when both directions are slow at once', () => {
  // each side's echoes now wait behind the other side's states, so the round trip measures both queues
  const r = play({ seconds: 20, both: true, rate: dip, hz: 60 });
  for (const list of [r.states, r.back]) {
    const slow = r.window(5, 13, list), after = r.window(16, 20, list);
    assert.ok(slow.worst < 700, `a state arrived ${slow.worst} ms old`);
    assert.ok(slow.hz > 10, `the link carries about 21 states/s and got ${slow.hz.toFixed(1)}`);
    assert.ok(after.hz > 55 && after.worst < 80, `full rate comes back: ${after.hz}/s, ${after.worst} ms`);
  }
});
test('distance, jitter and loss alone do not hold states back', () => {
  for (const ms of [2, 75, 300]) {
    const r = play({ delay: () => ms, hz: 50 });
    assert.equal(r.a.stats.congested, 0, `${ms * 2} ms round trip: nothing is queueing`);
    assert.ok(r.window(2).hz > 49, `${ms * 2} ms round trip`);
  }
  let n = 0; const jitter = () => 20 + (n = (n * 1103515245 + 12345) % 2147483648) / 2147483648 * 60;
  assert.ok(play({ delay: jitter }).window(2).hz > 27, 'up to 120 ms of jitter in the round trip');
  let sent = 0; const lossy = play({ datagrams: true, lose: () => ++sent % 12 === 0 });
  assert.equal(lossy.a.stats.congested, 0, 'lost marks are not a queue');
});
test('delay from somewhere else is measured once and then accepted', () => {
  // a slower route, or a download filling the same router: sending less would not make it any shorter
  const r = play({ delay: now => now < 4000 ? 15 : 265 }), later = r.window(7);
  assert.ok(later.hz > 29, `states run at ${later.hz}/s once the new round trip is known`);
});
test('events are never held back, and arrive once and in order beside the states of a slow link', () => {
  const r = play({ seconds: 16, rate: dip, eventsHz: 20, stopAt: 14000 });
  assert.deepEqual(r.events.map(e => e.n), Array.from({ length: 280 }, (_, i) => i * 50));
  assert.equal(r.a.events.size, 0);
  assert.ok(r.window(5, 13).worst < 700);
});
test('nothing is held without an echo to measure by, or with maxQueueMs: Infinity', () => {
  for (const o of [{ echo: null }, { options: { maxQueueMs: Infinity } }]) {
    const r = play({ seconds: 6, rate: dip, ...o });
    assert.equal(r.sent.marks, 0); assert.equal(r.a.stats.congested, 0); assert.equal(r.a.stats.statesSent, r.sent.states);
  }
  for (const maxQueueMs of [0, -1, NaN]) assert.throws(() => new Endpoint({ maxQueueMs }), RangeError);
});
test('marks are few, and stop with the states', () => {
  const busy = play({ seconds: 5 }); assert.ok(busy.sent.marks >= 10 && busy.sent.marks <= 22, `${busy.sent.marks} marks in 5 s`);
  const inputs = play({ seconds: 5, bytes: 20 }); assert.ok(inputs.sent.marks <= 12, `${inputs.sent.marks} marks for 5 s of small inputs`);
  const slow = play({ seconds: 5, rate: () => 12 }); assert.ok(slow.sent.marks > 25, `a slow link is measured closely: ${slow.sent.marks} marks`);
  const idle = play({ seconds: 20, stopAt: 1000 }); assert.ok(idle.sent.marks <= 11, `${idle.sent.marks} marks for one second of states`);
});
test('an echo that never came back does not stop the states for good', () => {
  let now = 0; const out = [];
  const e = new Endpoint({ now: () => now });
  e.attach(1, { open: true, bufferedAmount: 0, close() {}, send: d => (out.push(d), true) }, 0, 'ping');
  let deaf = false, states = 0;
  for (; now < 6000; now += 10) {
    if (now === 2000) deaf = true; if (now === 3000) deaf = false;
    if (now % 30 === 0) e.sendState(1, new Uint8Array(100), now);
    e.pump();
    for (const d of out.splice(0)) {
      if (typeof d !== 'string') { if (now > 4000) states++; continue; }
      const m = readControl(d); if (m.t === 'ping' && !deaf) e.receiveControl({ t: 'pong', e: 1, n: m.n, s: 0 });
    }
  }
  assert.ok(states > 55, `${states} of about 66 states in the last two seconds`);
});

/** A TCP hop that forwards at a limited rate: everything it hasn't read waits in the kernel, out of the sockets' sight. */
async function slowHop(port) {
  let rate = Infinity; const sockets = new Set();
  const pipe = (from, to) => {
    from.on('data', async d => {
      if (rate === Infinity) { to.write(d); return; }
      from.pause();
      for (let at = 0, due = performance.now(); at < d.length && !to.destroyed; at += 256) {
        to.write(d.subarray(at, at + 256)); due += 256 / rate; await sleep(Math.max(0, due - performance.now()));
      }
      from.resume();
    });
    from.on('close', () => to.destroy()); from.on('error', () => {});
  };
  const hop = net.createServer(near => {
    const far = net.connect({ port, host: '127.0.0.1' });
    for (const s of [near, far]) { s.setNoDelay(true); sockets.add(s); } pipe(near, far); pipe(far, near);
  });
  await new Promise(r => hop.listen(0, '127.0.0.1', r));
  return { url: `ws://127.0.0.1:${hop.address().port}/connect`, limit: r => { rate = r; },
    close: () => { for (const s of sockets) s.destroy(); return new Promise(r => hop.close(r)); } };
}
test('real sockets: both directions stay fresh through a slow hop, in the same session', async () => {
  const up = [], down = []; let session, timer;
  const server = await createGameServer({ origins: [], allowMissingOrigin: true, endpoint: { bytesPerSecond: 200_000 }, onSession: s => {
    session = s; s.onState = m => { up.push(performance.now() - new DataView(m.data.buffer, m.data.byteOffset).getFloat64(0)); };
  } });
  const hop = await slowHop(await server.listen());
  const c = new GameClient({ url: hop.url, room: 'slow', rtc: false, endpoint: { bytesPerSecond: 200_000 } });
  c.onState = m => { down.push(performance.now() - new DataView(m.data.buffer, m.data.byteOffset).getFloat64(0)); };
  const stamp = () => { const b = new Uint8Array(400); new DataView(b.buffer).setFloat64(0, performance.now()); return b; };
  try {
    c.connect(); await until(() => c.status === 'online' && c.clock.synced); const id = c.id;
    timer = setInterval(() => { session.sendState(1, stamp()); c.sendState(1, stamp()); }, 16);
    await sleep(600); hop.limit(12);   // 12 KB/s each way for about 25 KB/s of states
    await sleep(2500); up.length = down.length = 0; await sleep(2500);
    for (const [name, ages] of [['server to client', down], ['client to server', up]]) {
      // (about 65 would fit. How many do depends on this machine's timers, so the rate is checked in the model above.)
      assert.ok(ages.length >= 8, `${name}: only ${ages.length} states in 2.5 s`);
      assert.ok(Math.max(...ages) < 1200, `${name}: a state arrived ${Math.round(Math.max(...ages))} ms old`);
    }
    assert.equal(c.status, 'online'); assert.equal(c.id, id);
  } finally { clearInterval(timer); c.close(); await hop.close(); await server.close(); }
});
