import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEventServer, createGameServer, Lobby, saveHandover, takeHandover } from '../dist/server/index.js';
import { EventClient, GameClient, LobbyClient } from '../dist/client/index.js';
import { until, sleep } from './helpers.mjs';
const start = (options = {}) => createGameServer({ origins: [], allowMissingOrigin: true, ...options });
const json = v => JSON.parse(JSON.stringify(v));
const join = (port, extra = {}) => new GameClient({ url: `ws://127.0.0.1:${port}/connect`, room: 'test', rtc: false, reconnectBaseMs: 20, reconnectMaxMs: 100, ...extra });
const online = c => until(() => c.status === 'online');

test('a restarted server gives players back their session, and events both ways arrive once and in order', async () => {
  const up = [], down = [], errors = [], statuses = []; let session, resumed;
  const play = s => { session = s; s.onEvent = e => { up.push(e); }; };
  const a = await start({ onSession: play }), port = await a.listen();
  const c = join(port); c.onEvent = e => down.push(e); c.onStatus = s => statuses.push(s); c.onError = e => errors.push(e.message);
  let b;
  try {
    c.connect(); await online(c); const id = c.id;
    c.sendEvent('up 1'); session.sendEvent('down 1'); await until(() => up.length === 1 && down.length === 1);
    c.sendEvent('up 2'); session.sendEvent('down 2');   // in flight, unacknowledged or not yet read
    const saved = json(a.suspend(s => ({ score: 7, id: s.id })));
    assert.throws(() => a.suspend(), /already closed/);
    await a.close(); c.sendEvent('up 3'); await sleep(150);
    b = await start({ port, onSession: (s, r) => { resumed = r; } });
    assert.equal(b.restore(saved, (s, data) => { play(s); s.data = data; s.sendEvent('down 3'); }), 1);
    await b.listen(); await online(c); await until(() => up.length === 3 && down.length === 3);
    assert.deepEqual(up, ['up 1', 'up 2', 'up 3']); assert.deepEqual(down, ['down 1', 'down 2', 'down 3']);
    assert.equal(c.id, id); assert.equal(resumed, true); assert.deepEqual(session.data, { score: 7, id });
    c.simulateDrop(); await until(() => c.status !== 'online'); await online(c);
    assert.equal(c.id, id, 'and it is an ordinary session afterwards'); assert.ok(!statuses.includes('lost')); assert.deepEqual(errors, []);
  } finally { c.close(); await a.close(); await b?.close(); }
});
test('a saved session is no use without the token, and lasts as long as its player had left', async () => {
  const a = await start({ resumeGraceMs: 400 }), port = await a.listen(), expired = [];
  const here = join(port, { auth: 'secret' }), away = join(port), stranger = join(port); let b;
  try {
    here.connect(); away.connect(); await online(here); await online(away);
    const token = here.checkpoint().token, awayId = away.id; away.pause(); await until(() => !a.sessions.get(awayId).connected); await sleep(250);
    const saved = json(a.suspend()), text = JSON.stringify(saved); await a.close();
    assert.ok(!text.includes(token) && !text.includes('secret'), 'neither tokens nor credentials are written down');
    await sleep(500);   // longer than the grace: the time without a server is not the players' absence
    b = await start({ port, resumeGraceMs: 400, onExpire: s => expired.push(s.id) }); b.restore(saved); await b.listen();
    const forged = { ...here.checkpoint(), token: saved.sessions[0].token.replace(/[^\w-]/g, '') };
    const thief = join(port, { checkpoint: forged }); thief.connect(); await until(() => thief.status === 'lost');
    await online(here); await until(() => expired.length); assert.deepEqual(expired, [awayId], 'someone who had been gone for a while has only the rest');
    stranger.connect(); await online(stranger); assert.notEqual(stranger.id, here.id); assert.equal(b.sessions.size, 2);
  } finally { here.close(); away.close(); stranger.close(); await a.close(); await b?.close(); }
});
test('a player who reconnects while the server is going down waits for the next one', async () => {
  // the listening socket outlives suspend() for as long as the game takes to save its world
  const a = await start(), port = await a.listen(), statuses = [], c = join(port), late = join(port); let b;
  c.onStatus = late.onStatus = s => statuses.push(s);
  try {
    c.connect(); await online(c); const id = c.id, saved = json(a.suspend());
    late.connect(); await sleep(300); assert.ok(!statuses.includes('lost'), 'turned away, not refused'); await a.close();
    b = await start({ port }); b.restore(saved); await b.listen(); await online(c); await online(late);
    assert.equal(c.id, id); assert.ok(!statuses.includes('lost'));
  } finally { c.close(); late.close(); await a.close(); await b?.close(); }
});
test('one session that cannot be saved or restored does not take the others with it', async () => {
  const errors = [], a = await start({ onError: e => errors.push(e.message) }), port = await a.listen(); let b;
  const list = [join(port), join(port), join(port)];
  try {
    for (const c of list) { c.connect(); await online(c); }
    const [first, second, third] = list.map(c => c.id);
    const saved = json(a.suspend(s => { if (s.id === first) throw new Error('no world'); return null; })); await a.close();
    assert.equal(saved.sessions.length, 2); assert.deepEqual(errors, ['no world']);
    b = await start({ port, onError: e => errors.push(e.message) });
    assert.throws(() => b.restore({ v: 2 }), /Invalid saved sessions/);
    assert.equal(b.restore(saved, s => { if (s.id === second) throw new Error('old format'); }), 1); assert.equal(errors[1], 'old format');
    await b.listen(); assert.throws(() => b.restore(saved), /before listen/);
    await online(list[2]); assert.equal(list[2].id, third);
    await until(() => list[0].status === 'lost' && list[1].status === 'lost');
  } finally { for (const c of list) c.close(); await a.close(); await b?.close(); }
});
test('a lobby keeps its rooms: codes, seats, host, phase and the data of the game', async () => {
  const a = await start(), port = await a.listen(), rooms = new Lobby(a, { ready: false }), errors = [];
  const make = name => { const game = join(port), lobby = new LobbyClient(game); return { name, game, lobby, left: [] }; };
  const [ann, bob, cyd] = ['ANN', 'BOB', 'CYD'].map(make); let b, next;
  try {
    for (const p of [ann, bob, cyd]) { p.lobby.onLeft = r => p.left.push(r); p.game.connect(); await online(p.game); }
    const room = await ann.lobby.create({ name: 'ANN', mode: 'duel', visibility: 'public', maxMembers: 3, meta: { map: 'pier' } });
    await bob.lobby.join(room.code, { name: 'BOB' }); await cyd.lobby.join(room.code, { name: 'CYD' });
    const own = rooms.rooms.get(room.code); own.setPhase('playing'); own.data = { tick: 41 };
    for (const m of own.members.values()) m.data = { hp: 100 - m.seat };
    const sessions = json(a.suspend()), saved = json(rooms.suspend({ room: r => r.data, member: m => m.data })); await a.close();
    b = await start({ port }); next = new Lobby(b, { ready: false }); next.onError = e => errors.push(e.message);
    const back = []; next.onReconnect = (r, m) => back.push(m.name);
    sessions.sessions = sessions.sessions.filter(s => s.id !== cyd.game.id);   // one of them could not be restored
    b.restore(sessions);
    assert.equal(next.restore(saved, { room: (r, d) => { r.data = d; }, member: (m, d) => { m.data = { ...d, tick: m.room.data.tick }; } }), 1);
    ann.game.pause();   // whose browser is back first is chance: here the host's is not
    await b.listen(); await online(bob.game); await until(() => bob.lobby.room.members.find(m => m.host)?.name === 'BOB');
    ann.game.resume(); await online(ann.game); await until(() => back.length === 2 && ann.lobby.room.members.every(m => m.connected));
    const view = ann.lobby.room;
    assert.deepEqual([view.code, view.phase, view.mode, view.visibility, view.meta], [room.code, 'playing', 'duel', 'public', { map: 'pier' }]);
    assert.deepEqual(view.members.map(m => [m.seat, m.name, m.host]), [[0, 'ANN', true], [1, 'BOB', false]]);
    assert.deepEqual([...next.rooms.get(room.code).members.values()].map(m => m.data), [{ hp: 100, tick: 41 }, { hp: 99, tick: 41 }]);
    assert.deepEqual([ann.left, bob.left, errors], [[], [], []]); await until(() => cyd.game.status === 'lost');
    bob.game.close(); await until(() => ann.lobby.room.members.length === 1);
    const dan = make('DAN'); dan.game.connect(); await online(dan.game);
    assert.equal((await dan.lobby.join(room.code, { name: 'DAN' })).you, 1, 'the seat is free again'); dan.game.close();
  } finally { for (const p of [ann, bob, cyd]) p.game.close(); rooms.dispose(); next?.dispose(); await a.close(); await b?.close(); }
});
test('named channels keep their rooms', async () => {
  const options = { origins: [], allowMissingOrigin: true, namespace: 'game' }, a = await createEventServer(options);
  a.onConnection(channel => channel.join('red')); const port = await a.listen(); let b;
  const c = new EventClient({ url: `ws://127.0.0.1:${port}/connect`, room: 'game', rtc: false, reconnectBaseMs: 20, reconnectMaxMs: 100 }), got = [];
  try {
    c.on('news', d => got.push(d)); c.net.connect(); await online(c.net); const id = c.id;
    const saved = json(a.suspend(() => 'kept')); await a.close(); let data;
    b = await createEventServer({ ...options, port }); assert.equal(b.restore(saved, (channel, d) => { data = d; channel.on('hello', x => channel.emit('news', x)); }), 1);
    await b.listen(); await online(c.net); b.room('red').emit('news', 1); c.emit('hello', 2);
    await until(() => got.length === 2); assert.deepEqual(got, [1, 2]); assert.equal(c.id, id); assert.equal(data, 'kept');
  } finally { c.close(); await a.close(); await b?.close(); }
});
test('a handover file is private, complete, and works once', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'twinwire-')), file = path.join(dir, 'players.json');
  try {
    assert.equal(await takeHandover(file), null); await saveHandover(file, { n: 1 }); await saveHandover(file, { n: 2 });
    if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
    const taken = await Promise.all([takeHandover(file), takeHandover(file)]);   // two processes starting at once
    assert.deepEqual(taken.filter(Boolean), [{ n: 2 }]); assert.deepEqual(await readdir(dir), []);
    await writeFile(file, '{"n":'); await assert.rejects(takeHandover(file)); assert.equal(await takeHandover(file), null, 'a broken one does not stop the next start');
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('the party example: a real process is stopped and started, and the game goes on where it was', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'twinwire-')), root = path.resolve(import.meta.dirname, '..');
  const { decodeSnapshot, inputCodec } = await import('../examples/party/shared.js'), { encodeInputs } = await import('../dist/netcode/index.js');
  const port = 20000 + Math.floor(Math.random() * 9000), file = path.join(dir, 'party.json'); let child;
  const run = async () => {
    child = spawn(process.execPath, ['examples/party/server.mjs'], { cwd: root, env: { ...process.env, PORT: String(port), RTC: '', HOST: '127.0.0.1', HANDOVER: file }, stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('exit', code => reject(new Error(`exit ${code}`))); });
  };
  const stop = () => new Promise(resolve => { child.removeAllListeners('exit'); child.once('exit', resolve); child.kill('SIGTERM'); });
  const origin = `http://127.0.0.1:${port}`, { default: WS } = await import('ws'), statuses = [], snaps = [];
  const c = join(port, { websocket: u => new WS(u, { origin }) }), lobby = new LobbyClient(c);
  c.onStatus = s => statuses.push(s);
  c.onState = s => { snaps.push({ ...decodeSnapshot(s.data), time: s.time, age: c.clock.serverTime(performance.now()) - s.time }); };
  let seq = 0; const step = dx => { seq++; c.sendState(1, encodeInputs([{ seq, data: inputCodec.encode({ dx, dy: 0 }) }])); c.flush(); };
  const me = () => snaps.at(-1).players.find(p => p.seat === 0);
  try {
    await run(); c.connect(); await until(() => c.status === 'online' && c.clock.synced); const id = c.id;
    const { code } = await lobby.create({ name: 'ANN' }); await lobby.setReady(true); await until(() => snaps.length > 5, 6000);
    const from = me().x; for (let i = 0; i < 25; i++) { step(1); await sleep(17); }
    step(0); await until(() => snaps.at(-1).ack === seq); await sleep(100);
    const before = { x: me().x, tick: snaps.at(-1).tick, time: snaps.at(-1).time }; assert.ok(before.x > from, 'they moved');
    await stop(); assert.ok(!(await readFile(file, 'utf8')).includes(c.checkpoint().token)); snaps.length = 0;
    await run(); await until(() => c.status === 'online' && snaps.length > 5, 6000);
    assert.equal(c.id, id); assert.equal(lobby.room.code, code); assert.ok(!statuses.includes('lost')); assert.deepEqual(await readdir(dir), []);
    assert.ok(snaps[0].tick > before.tick && snaps[0].tick < before.tick + 120); assert.equal(me().x, before.x, 'nobody was moved');
    // the new process counts its own time from zero; the players' clock must not notice
    assert.ok(snaps[0].time > before.time, `server time went from ${before.time} to ${snaps[0].time}`);
    assert.ok(snaps.every(s => Math.abs(s.age) < 250), `states look ${snaps.map(s => Math.round(s.age))} ms old`);
    step(1); await until(() => snaps.at(-1).ack === seq); await until(() => me().x > before.x);
  } finally { c.close(); child?.kill('SIGKILL'); await rm(dir, { recursive: true, force: true }); }
});
