// The template is examples/starter itself, copied when the package is packed, so there is one starter to keep working.
import { cp, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
const from = fileURLToPath(new URL('../examples/starter/', import.meta.url)), to = fileURLToPath(new URL('./template/', import.meta.url));
await rm(to, { recursive: true, force: true });
for (const name of ['package.json', 'package-lock.json', 'server.mjs', 'public', 'README.md']) await cp(from + name, to + name, { recursive: true });
