#!/usr/bin/env node
import { cp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const arg = process.argv[2] ?? 'my-twinwire-game';
const stop = (message, code = 1) => { console.log(message); process.exit(code); };
if (arg.startsWith('-')) stop('Usage: npm create twinwire [folder]\n\nCreates a small multiplayer game to build on: a Node server and a browser page.', arg === '--help' || arg === '-h' ? 0 : 1);
if (Number(process.versions.node.split('.')[0]) < 22) stop(`Twinwire needs Node 22 or newer. This is ${process.version}.`);

const dir = path.resolve(arg), there = await readdir(dir).catch(e => { if (e.code === 'ENOENT') return []; throw e; });
// (a new repository is fine, anything else might be someone's work)
if (there.some(name => name !== '.git')) stop(`${dir} is not empty. Choose another folder: npm create twinwire <folder>`);
await mkdir(dir, { recursive: true });
await cp(fileURLToPath(new URL('./template/', import.meta.url)), dir, { recursive: true });
await writeFile(path.join(dir, '.gitignore'), 'node_modules/\n.env\n');   // (npm leaves .gitignore out of packages)

const name = path.basename(dir).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[._-]+|-+$/g, '') || 'my-twinwire-game';
for (const file of ['package.json', 'package-lock.json']) {
  const json = JSON.parse(await readFile(path.join(dir, file), 'utf8'));
  json.name = name; if (json.packages) json.packages[''].name = name;
  await writeFile(path.join(dir, file), JSON.stringify(json, null, 2) + '\n');
}
const cd = path.relative(process.cwd(), dir);
console.log(`Created ${name}. Next:

${cd ? `  cd ${/\s/.test(cd) ? `"${cd}"` : cd}\n` : ''}  npm install
  npm start

Then open http://127.0.0.1:8787 in two tabs. The game is in server.mjs and public/game.mjs.
Guide: https://studiokimeiga.github.io/twinwire/guide/getting-started`);
