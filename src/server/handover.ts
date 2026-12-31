import { randomUUID } from 'node:crypto';
import { open, readFile, rename, rm } from 'node:fs/promises';
import type { Json } from '../core/protocol.js';
import type { ReliableCheckpoint } from '../core/reliable.js';
/** What `GameServer.suspend` returns: plain JSON for the process that takes over. */
export interface SavedSessions {
  v: 1;
  /** Date.now() at the time, and the server clock clients were following. */
  at: number; clock: number;
  sessions: SavedSession[];
}
export interface SavedSession {
  id: string; room: string; subject: string | null; ip: string;
  /** A hash. The token itself lets anyone be this player, so it is never written down. */
  token: string;
  /** How long the player had been disconnected, in ms, or null when they were connected. */
  waited: number | null;
  events: ReliableCheckpoint; data: Json;
}
/** Save what the next process needs. The file is complete or absent, and only this user can read it. */
export async function saveHandover(path: string, data: unknown): Promise<void> {
  const text = JSON.stringify(data), temp = `${path}.${randomUUID()}.tmp`;
  try {
    const file = await open(temp, 'wx', 0o600);
    try { await file.writeFile(text); await file.sync(); } finally { await file.close(); }
    await rename(temp, path);
  } catch (e) { await rm(temp, { force: true }); throw e; }
}
/** Read and remove a saved handover; null when there is none. It works once: after a crash an older one would bring back
 * players who have since moved on, with event counters their browsers no longer match. */
export async function takeHandover<T = unknown>(path: string): Promise<T | null> {
  const mine = `${path}.${randomUUID()}.taken`;
  try { await rename(path, mine); } catch (e) { if ((e as { code?: string }).code === 'ENOENT') return null; throw e; }
  try { return JSON.parse(await readFile(mine, 'utf8')) as T; } finally { await rm(mine, { force: true }); }
}
