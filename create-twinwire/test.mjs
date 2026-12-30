// What a new user does, with the packed package: create a game, install it, start it, join, drop, and be the same player.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const here = import.meta.dirname, tmp = await mkdtemp(path.join(os.tmpdir(), 'create-twinwire-'));
const npm = (args, cwd) => execFileSync('npm', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], shell: process.platform === 'win32' });
const { RTC, ORIGINS, ...env } = process.env;
let server;
try {
  const [{ filename, files }] = JSON.parse(npm(['pack', '--json', '--pack-destination', tmp], here));
  assert.ok(files.some(f => f.path === 'template/package-lock.json') && !files.some(f => f.path.includes('node_modules')));
  const create = (...args) => npm(['exec', '--yes', `--package=${path.join(tmp, filename)}`, '--', 'create-twinwire', ...args], tmp);
  assert.match(create('My Game'), /cd "My Game"/);
  const dir = path.join(tmp, 'My Game');
  assert.equal(JSON.parse(await readFile(path.join(dir, 'package.json'))).name, 'my-game');
  assert.match(await readFile(path.join(dir, '.gitignore'), 'utf8'), /node_modules/);

  await mkdir(path.join(tmp, 'taken')); await writeFile(path.join(tmp, 'taken', 'novel.txt'), 'chapter 1');
  assert.throws(() => create('taken')); assert.deepEqual(await readdir(path.join(tmp, 'taken')), ['novel.txt'], 'never writes over a folder in use');

  npm(['ci', '--no-audit', '--no-fund'], dir);   // (ci also fails when the lock file doesn't match)
  const port = 20000 + Math.floor(Math.random() * 9000), origin = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ['server.mjs'], { cwd: dir, env: { ...env, HOST: '127.0.0.1', PORT: String(port) }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve, reject) => { server.stdout.once('data', resolve); server.once('exit', code => reject(new Error(`the server stopped: ${code}`))); });
  assert.match(await (await fetch(origin)).text(), /<script type="module"/);
  const { GameClient } = await import(pathToFileURL(path.join(dir, 'node_modules/twinwire/dist/client/index.js')));
  const { default: WebSocket } = await import(pathToFileURL(path.join(dir, 'node_modules/ws/wrapper.mjs')));
  const client = new GameClient({ url: `ws://127.0.0.1:${port}/connect`, room: 'arena', rtc: false, reconnectBaseMs: 50, websocket: url => new WebSocket(url, { origin }) });
  const state = () => new Promise((resolve, reject) => { client.onState = resolve; setTimeout(() => reject(new Error('no state')), 5000).unref(); });
  client.connect(); await state(); const { id } = client;
  client.simulateDrop(); await state(); assert.equal(client.id, id); client.close();
  console.log('create-twinwire: created, installed, started, joined and resumed');
} finally { server?.kill(); await rm(tmp, { recursive: true, force: true }); }
