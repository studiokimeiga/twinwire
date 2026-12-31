import { GameSession } from '../core/session.js';
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Duplex } from 'node:stream';
import { Endpoint, type EndpointOptions, type Impairment, type StateMessage, type StateOptions } from '../core/endpoint.js';
import { TokenBucket } from '../core/budget.js';
import { readControl, record as isRecord, stringify, VERSION, MAX_CONTROL_BYTES, isUint, type Json, type JsonInput } from '../core/protocol.js';
import { validIceServers, validSignal, type IceServer, type RtcPeer } from '../core/rtc.js';
import type { SavedSessions } from './handover.js';
import type { RtcFactory } from './rtc.js';
import type { WebTransportBinding, WebTransportClaim, WebTransportHost, WebTransportOffer } from '../core/webtransport.js';
interface Ws {
  readyState: number; bufferedAmount: number;
  send(data: string | Uint8Array): void; close(code?: number, reason?: string): void; terminate(): void;
  on(type: 'message', cb: (data: Buffer, binary: boolean) => void): void;
  on(type: 'close' | 'error', cb: () => void): void;
}
interface WsServer { on(type: 'connection', cb: (ws: Ws, req: IncomingMessage) => void): void; close(): void }
interface WsModule { WebSocketServer: new (o: Record<string, unknown>) => WsServer }
export interface GameServerOptions {
  port?: number; host?: string; path?: string;
  /** Exact page origins, or a predicate (for example, any origin for a game without cookies or accounts). */
  origins: string[] | ((origin: string) => boolean);
  allowMissingOrigin?: boolean;
  /** Sessions in all, connected or waiting to resume (default 256). When full, a new player replaces the session that
   * has waited longest to resume (an `expire` follows), so held seats never lock out someone connecting now. */
  maxSessions?: number;
  maxConnections?: number; maxPerIp?: number;
  /** Sessions one address may hold, connected or waiting to resume (default maxPerIp). At the limit, a new session
   * from that address replaces its longest-disconnected one, so a player who reloads a lot recycles their own. */
  maxSessionsPerIp?: number;
  resumeGraceMs?: number; heartbeatTimeoutMs?: number; handshakeTimeoutMs?: number;
  /** Interval of the server's round-trip probes per session, in ms (default 2000; 0 turns them off). See GameSession.rttMs. */
  probeMs?: number;
  /** How often queued states and events go out (default 60 Hz). A game ticking faster (a 64 or 128 Hz shooter) sets
   * its tick rate here, or calls session.flush() after each snapshot; otherwise ticks between pumps are coalesced. */
  pumpHz?: number;
  endpoint?: EndpointOptions; rtc?: RtcFactory;
  webtransport?: WebTransportHost;
  /** STUN/TURN servers handed to each client in its welcome (a function can mint per-session TURN credentials). */
  iceServers?: IceServer[] | ((session: GameSession) => IceServer[] | Promise<IceServer[]>);
  /** Behind one reverse proxy (Caddy, nginx) on this machine: take the client address from X-Forwarded-For. */
  trustProxy?: boolean;
  /** Development only: honour a client's request to impair this server's sends to it. */
  allowImpairment?: boolean;
  /** Messages per second and bytes per second each connection may send (defaults 300 and 256 KiB). */
  rateLimit?: { messages?: number; bytes?: number };
  /** A stable account subject, or null to reject. Omit for anonymous rooms. Revalidated on resume.
   * A throw or rejected promise is a temporary failure: the client keeps its session and retries. */
  authenticate?: (request: { room: string; auth: Json; resuming: boolean; ip: string }) => string | null | Promise<string | null>;
  onSession?: (session: GameSession, resumed: boolean) => void;
  onDisconnect?: (session: GameSession) => void;
  onExpire?: (session: GameSession) => void;
  onError?: (error: Error) => void;
  http?: (req: IncomingMessage, res: ServerResponse) => void;
}
export { GameSession } from '../core/session.js';
/** `pending`: created by a hello that is still being set up (awaiting iceServers), so not yet waiting to resume. */
interface SessionRecord { session: GameSession; token: string; connection?: Connection; pending?: boolean }
/** The disconnected session that has waited longest to resume, if any. A session still being set up doesn't count. */
function longestWaiting(records: Iterable<SessionRecord>): SessionRecord | undefined {
  let best: SessionRecord | undefined;
  for (const r of records) if (!r.session.connected && !r.pending && (!best || r.session.disconnectedAt < best.session.disconnectedAt)) best = r;
  return best;
}
/** The value, or an error once `ms` have passed. (Its own later outcome is then ignored.) */
function within<T>(value: T | Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} took longer than ${Math.round(ms)} ms`)), ms); });
  return Promise.race([Promise.resolve(value), late]).finally(() => clearTimeout(timer));
}
const BATCH_BYTES = 16 * 1024;
/** Everything one tick sends on a connection leaves in one write. A snapshot of eight streams is eight messages, and a
 * system call for each cost more than building them. Nothing waits longer than the code that is already running. */
function batched(raw: Duplex): (write: () => void) => void {
  let corked = false;
  const release = () => { corked = false; raw.uncork(); };
  return write => {
    if (!corked) { corked = true; raw.cork(); process.nextTick(release); }
    write();
    // Bytes held here count as `bufferedAmount`: a few large states must not look like a socket that is falling behind.
    if (raw.writableLength > BATCH_BYTES) { raw.uncork(); raw.cork(); }
  };
}
interface Connection {
  ws: Ws; ip: string; batch: (write: () => void) => void; started: number; lastSeen: number; authenticating: boolean;
  record?: SessionRecord; epoch: number; rtc?: RtcPeer; attempt: number; rtcStarted: number;
  messages: TokenBucket; bytes: TokenBucket;
  wtTicket?: string; wtAttempt: number; wtOfferAt: number; wtClose?: () => void;
}
const HASHED = 'sha256:';   // (a client's token can't contain a colon, so it can't pass for a hash)
const hashToken = (token: string): string =>
  token.startsWith(HASHED) ? token : HASHED + createHash('sha256').update(token).digest('base64url');
type Hook = 'session' | 'disconnect' | 'expire';
type HookFn<H extends Hook> = H extends 'session' ? (s: GameSession, resumed: boolean) => void : (s: GameSession) => void;
export class GameServer {
  readonly sessions = new Map<string, GameSession>();
  readonly stats = { connectionsAccepted: 0, protocolErrors: 0, rateLimited: 0, sessionResumes: 0, expiredSessions: 0 };
  private tokens = new Map<string, SessionRecord>();
  private connections = new Set<Connection>();
  private epoch = randomBytes(2).readUInt16LE(0) || 1;   // (16-bit: it travels in every frame header)
  private timer?: ReturnType<typeof setInterval>;
  private shuttingDown = false;
  /** Clients keep one server clock for as long as their session lives, so a process that takes sessions over continues
   * the clock of the one before it. */
  private clockOffset = 0;
  private restored = false;
  private wsServer: WsServer;
  readonly httpServer: HttpServer;
  private pumpCursor = 0;
  private hooks: { [H in Hook]: HookFn<H>[] } = { session: [], disconnect: [], expire: [] };
  private maxFrame: number;
  constructor(readonly options: GameServerOptions, ws: WsModule) {
    if (typeof options.origins !== 'function' && (!Array.isArray(options.origins) || options.origins.some(s => typeof s !== 'string' || s === '*')))
      throw new Error('Supply exact permitted origins, not a wildcard');
    if (options.pumpHz !== undefined && !(options.pumpHz >= 10 && options.pumpHz <= 250)) throw new RangeError('pumpHz must be 10 to 250');
    this.maxFrame = new Endpoint(options.endpoint).maxFrameBytes;
    this.httpServer = createServer((req, res) => {
      if (options.http) options.http(req, res); else { res.writeHead(404); res.end(); }
    });
    this.wsServer = new ws.WebSocketServer({ server: this.httpServer, path: options.path ?? '/connect',
      maxPayload: Math.max(MAX_CONTROL_BYTES, this.maxFrame), perMessageDeflate: false });
    this.wsServer.on('connection', (socket, req) => this.connect(socket, req));
    options.webtransport?.setAcceptor(claim => this.claimWebTransport(claim));
  }
  /** Add a listener next to the options' callbacks (used by Lobby). */
  on<H extends Hook>(hook: H, fn: HookFn<H>): () => void {
    const list = this.hooks[hook] as HookFn<H>[]; list.push(fn);
    return () => { const i = list.indexOf(fn); if (i >= 0) list.splice(i, 1); };
  }
  private emit(hook: Hook, s: GameSession, resumed = false) {
    const own = hook === 'session' ? this.options.onSession : hook === 'disconnect' ? this.options.onDisconnect : this.options.onExpire;
    for (const fn of [...this.hooks[hook], ...(own ? [own] : [])]) {
      try { (fn as (s: GameSession, r: boolean) => void)(s, resumed); } catch (e) { this.report(e); }
    }
  }
  async listen(): Promise<number> {
    if (this.timer) throw new Error('Already listening');
    await new Promise<void>((resolve, reject) => {
      const error = (e: Error) => reject(e); this.httpServer.once('error', error);
      this.httpServer.listen(this.options.port ?? 0, this.options.host ?? '127.0.0.1', () => { this.httpServer.off('error', error); resolve(); });
    });
    this.timer = setInterval(() => this.pump(), 1000 / (this.options.pumpHz ?? 60));
    return (this.httpServer.address() as { port: number }).port;
  }
  /** A time on this process's `performance.now()` as clients see it (`client.clock.serverTime()`). They are the same
   * unless this server restored sessions. States are converted already; use this for times inside your own messages. */
  clientTime(time = performance.now()): number { return time + this.clockOffset; }
  /** Stop for good and hand over every session, so that the next process can `restore` them and players carry on. All of
   * it happens before this returns: save your game's world in the same tick and the two match. `save` returns what your
   * game needs to find the player again. Then write both somewhere (`saveHandover`), `close()`, and exit. */
  suspend(save: (session: GameSession) => JsonInput | null | void = () => null): SavedSessions {
    if (this.shuttingDown) throw new Error('This server is already closed');
    this.shuttingDown = true; clearInterval(this.timer); this.timer = undefined;
    const now = performance.now(), sessions: SavedSessions['sessions'] = [];
    for (const { session: s, token, pending } of this.tokens.values()) {
      if (pending) continue;   // its player never got the token: they simply join again
      try {
        sessions.push({ id: s.id, room: s.room, subject: s.subject, ip: s.ip, token: hashToken(token),
          waited: s.connected ? null : now - s.disconnectedAt, events: s.endpoint.events.checkpoint(),
          data: JSON.parse(JSON.stringify(save(s) ?? null)) as Json });
      } catch (e) { this.report(e); }
    }
    for (const c of this.connections) {
      this.stopRtc(c, false); this.stopWt(c, false);
      const r = c.record; c.record = undefined;   // (nothing it still sends counts, and closing is not a disconnect)
      if (r?.connection === c) { r.connection = undefined; r.session.connected = false; r.session.endpoint.detach(); }
      c.ws.close(1012, 'restarting');
    }
    return { v: 1, at: Date.now(), clock: this.clientTime(now), sessions };
  }
  /** Take over sessions another process suspended. Call it before `listen()`. `load` gets each session with what `save`
   * returned: rebuild the player and set `onEvent`/`onState` there. When the player is back, `onSession` runs with
   * `resumed: true`. The time without a server doesn't count against `resumeGraceMs`. A session that can't be restored
   * is reported and left out; its player starts a new one. Returns how many were restored. */
  restore(saved: SavedSessions, load: (session: GameSession, data: Json) => void = () => {}): number {
    if (this.timer || this.shuttingDown || this.sessions.size) throw new Error('Restore sessions once, before listen()');
    if (saved?.v !== 1 || !Number.isFinite(saved.at) || !Number.isFinite(saved.clock) || !Array.isArray(saved.sessions)) throw new Error('Invalid saved sessions');
    const now = performance.now(); this.restored = true;
    this.clockOffset = saved.clock + Math.max(0, Date.now() - saved.at) - now;
    for (const e of saved.sessions) {
      let session: GameSession | undefined;
      try {
        if (![e.id, e.room, e.ip, e.token].every(v => typeof v === 'string') || e.token !== hashToken(e.token) || this.sessions.has(e.id)) throw new Error('Invalid saved session');
        session = this.newSession(e.id, e.room, e.subject); session.ip = e.ip;
        session.endpoint.events.restore(e.events);
        session.disconnectedAt = now - Math.max(0, e.waited ?? 0);
        this.sessions.set(session.id, session); this.tokens.set(e.token, { session, token: e.token });
        load(session, e.data);
      } catch (error) { this.report(error); if (session) { this.sessions.delete(session.id); this.tokens.delete(e.token); } }
    }
    return this.sessions.size;
  }
  private newSession(id: string, room: string, subject: string | null): GameSession {
    const session = new GameSession(id, room, subject, this.options.endpoint);
    session.endpoint.onCallbackError = e => this.report(e);
    return session;
  }
  /** The record for a client's token. A restored one is known by its hash until its player returns with the token. */
  private find(token: string): SessionRecord | undefined {
    const known = this.tokens.get(token); if (known || !this.restored) return known;
    const hash = hashToken(token), saved = this.tokens.get(hash);
    if (saved) { this.tokens.delete(hash); saved.token = token; this.tokens.set(token, saved); }
    return saved;
  }
  private report(error: unknown) {
    try { this.options.onError?.(error instanceof Error ? error : new Error(String(error))); }
    catch { /* A diagnostics callback must not stop the room pump. */ }
  }
  /** The client address, honouring one trusted local proxy when configured. */
  addressOf(req: IncomingMessage): string {
    const peer = req.socket.remoteAddress ?? 'unknown';
    if (this.options.trustProxy && /^(127\.|::1$|::ffff:127\.)/.test(peer)) {
      const f = req.headers['x-forwarded-for'], list = (Array.isArray(f) ? f.join(',') : f ?? '').split(',').map(s => s.trim()).filter(Boolean);
      if (list.length) return list[list.length - 1]!.slice(0, 64);
    }
    return peer;
  }
  private connect(ws: Ws, req: IncomingMessage): void {
    const origin = req.headers.origin, ip = this.addressOf(req);
    const allowed = (o: string) => typeof this.options.origins === 'function' ? this.options.origins(o) : this.options.origins.includes(o);
    // Not a refusal: 1012 has the client try again, and by then the next process may be there with its session.
    if (this.shuttingDown) { ws.close(1012, 'restarting'); return; }
    if (origin ? !allowed(origin) : !this.options.allowMissingOrigin) { ws.close(1008, 'origin'); return; }
    let fromIp = 0; for (const c of this.connections) if (c.ip === ip) fromIp++;
    if (this.connections.size >= (this.options.maxConnections ?? 512) || fromIp >= (this.options.maxPerIp ?? 32)) {
      ws.close(1013, 'capacity'); return;
    }
    const now = performance.now(), rate = this.options.rateLimit ?? {};
    const msgs = rate.messages ?? 300, bytes = rate.bytes ?? 256 * 1024;
    const c: Connection = { ws, ip, batch: batched(req.socket), started: now, lastSeen: now, authenticating: false, epoch: 0, attempt: 0, rtcStarted: 0, wtAttempt: 0, wtOfferAt: -Infinity,
      messages: new TokenBucket(msgs, msgs * 2, now), bytes: new TokenBucket(bytes, Math.max(bytes * 2, this.maxFrame * 2), now) };
    this.connections.add(c); this.stats.connectionsAccepted++;
    ws.on('error', () => {});
    ws.on('close', () => this.disconnect(c));
    ws.on('message', (raw, binary) => {
      // A takeover clears the old record before its sender receives the close. Retired frames cannot start another hello.
      if (!this.connections.has(c) || (c.epoch > 0 && !c.record) || c.record && c.record.connection !== c) return;
      const now = performance.now(); c.lastSeen = now;
      if (!c.messages.take(1, now) || !c.bytes.take(raw.byteLength, now)) { this.overRate(c, now); return; }
      try {
        if (binary) {
          if (!c.record || raw.length > this.maxFrame) throw new Error('Unexpected binary frame');
          c.record.session.endpoint.receiveBinary(new Uint8Array(raw), 'ws');
        } else {
          if (c.record) c.record.session.endpoint.stats.bytesReceived += raw.byteLength;
          const m = readControl(raw.toString('utf8')); if (!m) throw new Error('Invalid control');
          if (m.t === 'hello') { void this.hello(c, m).catch(e => { this.report(e); ws.close(1008, 'join'); }); }
          else this.message(c, m);
        }
      } catch (error) { this.stats.protocolErrors++; this.report(error); ws.close(1002, 'protocol'); }
    });
  }
  private overRate(c: Connection, now: number): void {
    if (c.ws.readyState !== 1) return;   // already closing: the rest of the same burst is not another offence
    this.stats.rateLimited++; c.ws.close(c.record ? c.record.session.overRate(now) : 1008, 'rate');
  }
  private async hello(c: Connection, m: Record<string, unknown>): Promise<void> {
    if (c.record || c.authenticating || m.v !== VERSION || typeof m.room !== 'string' ||
        !/^[\w:.-]{1,64}$/.test(m.room) || !(m.token === null || typeof m.token === 'string' && /^[\w-]{20,128}$/.test(m.token)))
      throw new Error('Invalid hello');
    c.authenticating = true;
    const auth = (m.auth ?? null) as Json;
    let subject: string | null = null;
    if (this.options.authenticate) {
      // A throw is the hook failing (a database timeout), not a verdict on the player: the client retries. Null rejects.
      try { subject = await this.options.authenticate({ room: m.room, auth, resuming: !!m.token, ip: c.ip }); }
      catch (e) { this.report(e); c.ws.close(1013, 'authentication unavailable'); return; }
    }
    if (!this.connections.has(c) || c.ws.readyState !== 1 || this.shuttingDown) return;
    if (this.options.authenticate && (typeof subject !== 'string' || !subject)) throw new Error('Authentication rejected');
    let record: SessionRecord | undefined;
    const resumed = typeof m.token === 'string';
    if (resumed) {
      record = this.find(m.token as string);
      if (!record || record.session.room !== m.room || record.session.subject !== subject ||
          !record.session.connected && performance.now() - record.session.disconnectedAt > (this.options.resumeGraceMs ?? 90000)) {
        c.ws.send(JSON.stringify({ t: 'reset', reason: 'session unavailable' })); c.ws.close(4001, 'session unavailable'); return;
      }
      this.stats.sessionResumes++;
    } else {
      const mine = [...this.tokens.values()].filter(r => r.session.ip === c.ip);
      if (mine.length >= (this.options.maxSessionsPerIp ?? this.options.maxPerIp ?? 32)) {
        const idle = longestWaiting(mine);
        if (!idle) { c.ws.close(1013, 'too many sessions from this address'); return; }
        this.expire(idle);
      }
      if (this.sessions.size >= (this.options.maxSessions ?? 256)) {
        // A seat held for someone who may come back must not turn away someone connecting now. Without this, a few
        // addresses could fill the table with sessions they open and abandon, each held for the whole resume grace.
        const idle = longestWaiting(this.tokens.values());
        if (!idle) { c.ws.close(1013, 'room capacity'); return; }
        this.expire(idle);
      }
      const session = this.newSession(randomUUID(), m.room, subject);
      session.disconnectedAt = performance.now();   // not connected yet: the resume grace counts from now, not from process start
      record = { session, token: randomBytes(32).toString('base64url'), pending: true };
      this.sessions.set(session.id, session); this.tokens.set(record.token, record);
    }
    const s = record.session;
    let ice: IceServer[] = [];
    try {
      // Optional help for one transport must not cost the player the game: a lookup that hangs is given up on well before
      // the handshake is, and the session starts without it.
      const wait = Math.min(2000, (c.started + (this.options.handshakeTimeoutMs ?? 5000) - performance.now()) / 2);
      const v = typeof this.options.iceServers === 'function' ? await within(this.options.iceServers(s), wait, 'iceServers') : this.options.iceServers ?? [];
      if (validIceServers(v)) ice = v; else this.report(new Error('Invalid iceServers ignored'));
    } catch (e) { this.report(e); }
    if (!this.connections.has(c) || c.ws.readyState !== 1 || this.shuttingDown) {
      // Nobody ever received this session's token and the game never heard of it, so it just goes away: no expire event.
      if (!resumed && !this.shuttingDown) { this.tokens.delete(record.token); this.sessions.delete(s.id); }
      return;
    }
    if (this.tokens.get(record.token) !== record) {   // kicked or expired during the await: attaching would leave a zombie
      c.ws.send(JSON.stringify({ t: 'reset', reason: 'session unavailable' })); c.ws.close(4001, 'session unavailable'); return;
    }
    const old = record.connection;
    if (old && old !== c) { this.stopRtc(old, false); this.stopWt(old, false); old.record = undefined; old.ws.close(4002, 'session resumed elsewhere'); }
    record.connection = c; c.record = record; c.authenticating = false; record.pending = false;
    c.epoch = this.epoch = (this.epoch + 1) & 0xffff || 1; s.epoch = c.epoch; s.connected = true; s.ip = c.ip; s.hello = auth; s.resetRtt();
    try { s.endpoint.setImpairment(this.options.allowImpairment && isRecord(m.impair) ? m.impair as Impairment : null); }
    catch (e) { this.report(e); s.endpoint.setImpairment(null); }
    const socket = c.ws, base = performance.now();   // the connection's time base: frame times travel relative to it
    s.endpoint.attach(c.epoch, {
      get open() { return socket.readyState === 1; }, get bufferedAmount() { return socket.bufferedAmount; },
      send(data) { if (socket.readyState !== 1) return false; c.batch(() => socket.send(data)); return true; }, close() { socket.close(); },
    }, base, 'probe');
    s.endpoint.onFastDown = via => via === 'wt' ? this.stopWt(c, true) : this.stopRtc(c, true);
    const wt = this.offerWt(c);
    s.endpoint.sendControl({ t: 'welcome', v: VERSION, e: c.epoch, b: this.clientTime(base), id: s.id, token: record.token, resumed, r: s.endpoint.events.received, a: s.endpoint.events.acknowledged, rtc: !!this.options.rtc, ice: ice as unknown as Json,
      ...(wt ? { wt } : {}) });
    this.emit('session', s, resumed); s.endpoint.flush();
  }
  private message(c: Connection, m: Record<string, unknown>): void {
    const r = c.record;
    if (!r || r.connection !== c || m.e !== c.epoch) return;
    const endpoint = r.session.endpoint;
    if (endpoint.receiveControl(m)) return;
    if (m.t === 'ping' && isUint(m.n)) { endpoint.sendControl({ t: 'pong', e: c.epoch, n: m.n, s: this.clientTime() }); return; }
    if (m.t === 'probe-ack') { r.session.probeAnswered(m.n, performance.now()); return; }
    if (m.t === 'leave') { this.expire(r); return; }
    if (m.t === 'wt-request' && this.options.webtransport && performance.now() - c.wtOfferAt >= 1000) {
      endpoint.sendControl({ t: 'wt-offer', e: c.epoch, d: this.offerWt(c) }); return;
    }
    if (m.t === 'wt-reset' && m.a === c.wtAttempt) { this.stopWt(c, false); return; }
    if (m.t === 'rtc-reset' && m.a === c.attempt) { this.stopRtc(c, false); return; }
    if (m.t === 'signal' && isUint(m.a) && m.a > 0 && validSignal(m.d)) {
      if (!this.options.rtc) { endpoint.sendControl({ t: 'rtc-reset', e: c.epoch, a: m.a }); return; }
      if (m.d.kind === 'offer') {
        if (m.a <= c.attempt || performance.now() - c.rtcStarted < 1000 && c.attempt > 0) return;
        this.stopRtc(c, false); c.attempt = m.a; c.rtcStarted = performance.now();
        const a = c.attempt, epoch = c.epoch;
        const current = () => r.connection === c && c.attempt === a && c.epoch === epoch && this.connections.has(c);
        c.rtc = this.options.rtc({
          signal: d => { if (current()) endpoint.sendControl({ t: 'signal', e: epoch, a, d }); },
          open: link => { if (current()) endpoint.attachDatagram(link); else link.close(); },
          data: data => {
            if (!current()) return;
            const now = performance.now();
            if (!c.messages.take(1, now) || !c.bytes.take(data.length, now)) { this.overRate(c, now); return; }
            try { endpoint.receiveBinary(data, 'rtc'); } catch (error) { this.report(error); c.ws.close(1002, 'protocol'); }
          },
          closed: () => { if (current()) this.stopRtc(c, true); },
          error: e => { if (current()) { this.report(e); this.stopRtc(c, true); } },
        });
      }
      if (m.a === c.attempt) {
        try {
          const pending = c.rtc?.signal(m.d);
          if (pending) void pending.catch(error => { this.report(error); this.stopRtc(c, true); });
        } catch (error) { this.report(error); this.stopRtc(c, true); }
      }
    }
  }
  private stopRtc(c: Connection, notify: boolean): void {
    const rtc = c.rtc; c.rtc = undefined;
    if (notify && rtc) c.record?.session.endpoint.sendControl({ t: 'rtc-reset', e: c.epoch, a: c.attempt });
    if (c.record?.connection === c) c.record.session.endpoint.dropDatagram(false, 'rtc');
    rtc?.close();
  }
  private offerWt(c: Connection): WebTransportOffer | undefined {
    if (!this.options.webtransport) return undefined;
    this.stopWt(c, false); c.wtTicket = randomBytes(32).toString('base64url'); c.wtAttempt++; c.wtOfferAt = performance.now();
    return { url: this.options.webtransport.url, ticket: c.wtTicket, a: c.wtAttempt };
  }
  private claimWebTransport(claim: WebTransportClaim): WebTransportBinding | null {
    if (this.shuttingDown || claim.origin && !(typeof this.options.origins === 'function' ? this.options.origins(claim.origin) : this.options.origins.includes(claim.origin))) return null;
    const c = [...this.connections].find(c => c.wtTicket === claim.ticket && c.wtAttempt === claim.attempt && c.epoch === claim.epoch &&
      c.ws.readyState === 1 && c.record?.connection === c && performance.now() - c.wtOfferAt <= 15000);
    if (!c?.record) return null;
    c.wtTicket = undefined; // single use; a retry obtains a fresh ticket over the already authenticated WebSocket
    const record = c.record, endpoint = record.session.endpoint;
    const current = () => record.connection === c && c.wtAttempt === claim.attempt && c.epoch === claim.epoch && this.connections.has(c);
    return {
      open: link => { if (!current()) { link.close(); return; } c.wtClose = () => link.close(); endpoint.attachDatagram(link, 'wt'); },
      data: bytes => {
        if (!current() || !c.wtClose) return;
        const now = performance.now();
        if (!c.messages.take(1, now) || !c.bytes.take(bytes.length, now)) { this.overRate(c, now); return; }
        try { endpoint.receiveBinary(bytes, 'wt'); } catch { this.stopWt(c, true); }
      },
      closed: () => { if (current()) this.stopWt(c, true); },
      error: () => { if (current()) this.stopWt(c, true); },
    };
  }
  private stopWt(c: Connection, notify: boolean): void {
    const close = c.wtClose; c.wtClose = undefined; c.wtTicket = undefined;
    if (c.record?.connection === c) c.record.session.endpoint.dropDatagram(false, 'wt');
    close?.();
    if (notify && close) c.record?.session.endpoint.sendControl({ t: 'wt-reset', e: c.epoch, a: c.wtAttempt });
  }
  private disconnect(c: Connection): void {
    this.connections.delete(c); this.stopRtc(c, false); this.stopWt(c, false);
    const r = c.record;
    if (!r || r.connection !== c) return;
    r.connection = undefined; r.session.connected = false; r.session.disconnectedAt = performance.now();
    r.session.endpoint.detach();
    this.emit('disconnect', r.session);
  }
  private expire(r: SessionRecord): void {
    if (!this.tokens.has(r.token)) return;
    this.tokens.delete(r.token); this.sessions.delete(r.session.id); this.stats.expiredSessions++;
    const c = r.connection;
    if (c) { this.stopRtc(c, false); this.stopWt(c, false); c.record = undefined; c.ws.close(1000, 'left'); }
    r.connection = undefined; r.session.connected = false; r.session.endpoint.detach();
    this.emit('expire', r.session);
  }
  /** End a session now (kick). The client reports session loss and does not reconnect into it. */
  endSession(session: GameSession, reason = 'removed'): void {
    for (const r of this.tokens.values()) if (r.session === session) {
      const c = r.connection;
      if (c?.ws.readyState === 1) try { c.ws.send(stringify({ t: 'reset', reason: reason.slice(0, 100) })); } catch { /* closing anyway */ }
      this.expire(r); return;
    }
  }
  private pump(): void {
    const now = performance.now();
    for (const c of this.connections) {
      if (!c.record && now - c.started > (this.options.handshakeTimeoutMs ?? 5000) ||
          c.record && now - c.lastSeen > (this.options.heartbeatTimeoutMs ?? 15000)) { c.ws.terminate(); continue; }
      // frame times reach about six days from the connection's base: well before that, reconnect (it resumes, with a new base)
      if (c.record && now - c.started > 4 * 86400000) { c.ws.close(4000, 'reconnect'); continue; }
      if (c.rtc && now - c.rtcStarted > 10000 && !c.record?.session.endpoint.datagramProven('rtc')) this.stopRtc(c, true);
      const probe = c.record?.connection === c ? c.record.session.nextProbe(now, this.options.probeMs ?? 2000) : null;
      if (probe !== null) c.record!.session.endpoint.sendControl({ t: 'probe', e: c.epoch, n: probe });
    }
    const sessions = [...this.sessions.values()];
    const start = this.pumpCursor++ % Math.max(1, sessions.length);
    for (let i = 0; i < sessions.length; i++) {
      const s = sessions[(start + i) % sessions.length]!;
      try { if (s.connected) s.endpoint.pump(); } catch (e) { this.report(e); }
    }
    for (const r of [...this.tokens.values()]) if (!r.session.connected && now - r.session.disconnectedAt > (this.options.resumeGraceMs ?? 90000)) this.expire(r);
  }
  /** Broadcast reliable events to every session that joined with this hello room. For snapshots, filter per session. */
  broadcast(room: string, data: JsonInput): { queued: number; rejected: string[] } {
    const result = { queued: 0, rejected: [] as string[] };
    for (const s of this.sessions.values()) if (s.room === room) {
      try { s.sendEvent(data); result.queued++; }
      catch (error) { result.rejected.push(s.id); this.report(error); }
    }
    return result;
  }
  /** Totals for a health endpoint: sessions, connections, transports and traffic. */
  metrics() {
    let rtc = 0, wt = 0, ws = 0, bytesSent = 0, bytesReceived = 0, pendingEvents = 0;
    for (const s of this.sessions.values()) {
      const t = s.transport; if (t === 'rtc') rtc++; else if (t === 'wt') wt++; else if (t === 'ws') ws++;
      bytesSent += s.endpoint.stats.bytesSent; bytesReceived += s.endpoint.stats.bytesReceived; pendingEvents += s.endpoint.events.size;
    }
    return { sessions: this.sessions.size, connections: this.connections.size, rtc, wt, ws, bytesSent, bytesReceived, pendingEvents, ...this.stats };
  }
  async close(): Promise<void> {
    this.shuttingDown = true; clearInterval(this.timer); this.timer = undefined;
    for (const c of this.connections) { this.stopRtc(c, false); this.stopWt(c, false); c.ws.terminate(); }
    await this.options.webtransport?.close();
    this.wsServer.close();
    await new Promise<void>(resolve => this.httpServer.close(() => resolve()));
    this.connections.clear(); this.tokens.clear(); this.sessions.clear();
  }
}
export async function createGameServer(options: GameServerOptions): Promise<GameServer> {
  const name = 'ws'; const module = await import(name) as unknown as WsModule;
  return new GameServer(options, module);
}
