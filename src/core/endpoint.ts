import { TrafficBudget } from './budget.js';
import { PathWindow } from './congestion.js';
import type { StateTrace, TraceSink } from './diagnostics.js';
import { EventRejected, ReliableEvents, type ReliableOptions } from './reliable.js';
import {
  decodeFrame, encodeFrame, FrameKind, DEFAULT_STATE_BYTES, HEADER_BYTES, MAX_STATE_BYTES, MAX_TIME_SPAN_MS, newer, stringify,
  isUint, utf8, fromUtf8, utf8Length, type Frame, type Json, type JsonInput,
} from './protocol.js';
export interface ReliableLink {
  readonly open: boolean; readonly bufferedAmount: number;
  send(data: string | Uint8Array): boolean; close(): void;
}
export interface DatagramLink {
  readonly open: boolean; readonly bufferedAmount: number;
  /** Maximum complete encoded message. RTC may fragment; a QUIC datagram must fit this limit. */
  readonly maxMessageBytes?: number;
  send(data: Uint8Array): boolean; close(): void;
}
export type FastTransport = 'rtc' | 'wt';
interface FastPath {
  link: DatagramLink; attachedAt: number; lastProbe: number; proofAt: number; proven: boolean; rttMs: number;
  window: PathWindow;
}
/** A control message the peer answers at once with the same number: a client's `ping` (`pong`), a server's `probe` (`probe-ack`). */
export type EchoKind = 'ping' | 'probe';
/** Marks are numbered apart from clock pings and round-trip probes, which use the same messages. */
const FIRST_MARK = 0x80000000;
/** `late`: older than the newest state seen on its stream but not seen before (only with `lateStates: 'deliver'`). */
export interface StateMessage { stream: number; seq: number; time: number; data: Uint8Array; via: 'ws' | FastTransport; late?: boolean }
/** Simulated network trouble on this endpoint's outgoing traffic (tests and tuning). lagMs is one way.
 * `loss` drops datagrams. On the WebSocket nothing is lost, but with `stallMs` a lost segment is retransmitted: with
 * probability `loss` a send (and everything queued behind it, in order) waits `stallMs` longer, as TCP's head-of-line
 * blocking does. Without `stallMs` the WebSocket is only delayed. */
export interface Impairment { lagMs?: number; jitterMs?: number; loss?: number; duplicate?: number; stallMs?: number }
export interface StateOptions { ttlMs?: number; priority?: number; ack?: boolean }
interface QueuedState { frame: Frame; deadline: number; first: number; enqueued: number; priority: number }
export interface EndpointOptions {
  /** Optional metadata observer; exceptions are counted and cannot interrupt networking. */
  trace?: TraceSink;
  /** Clock in the state timestamp's domain. GameClient supplies its synchronized estimate automatically. */
  traceClock?: () => { serverTimeMs: number; uncertaintyMs: number } | null;
  /** State's protected share when both classes are busy (default .5). Idle positive credit can be borrowed. */
  stateBudgetShare?: number;
  preferredDatagram?: FastTransport;
  pathSwitchHoldMs?: number;
  pathSwitchMarginMs?: number;
  now?: () => number; bytesPerSecond?: number; burstBytes?: number; maxBufferedBytes?: number;
  /** How long states may queue in the network, beyond the path's own round trip, before new ones wait here and replace
   * each other instead (default 100 ms). `bufferedAmount` can't see that queue. Infinity turns the check off. */
  maxQueueMs?: number;
  maxStreams?: number; probeIntervalMs?: number; probeTimeoutMs?: number;
  /** Largest state payload accepted (default 64 KiB, at most 256 KiB). */
  maxStateBytes?: number;
  /** States larger than this use the WebSocket even when datagrams are up (default 8 KiB). */
  datagramStateBytes?: number;
  /** Mirror reliable events on the datagram path so they arrive at UDP latency (default true). */
  datagramEvents?: boolean;
  /** A state overtaken by a newer one on its stream: 'drop' it (default), or 'deliver' it once with `late: true` if it
   * is one of the last 32 and wasn't seen (for snapshots that feed an interpolation buffer). */
  lateStates?: 'drop' | 'deliver';
  /** How often state acknowledgements go back to the sender (default 50 ms). */
  stateAckIntervalMs?: number;
  events?: ReliableOptions;
  impair?: Impairment;
}
const DATAGRAM_EVENT_BYTES = 960;
export class Endpoint {
  readonly events: ReliableEvents;
  readonly stats = { bytesSent: 0, bytesReceived: 0, statesSent: 0, statesReceived: 0,
    stale: 0, expired: 0, coalesced: 0, congested: 0, invalid: 0, fastTransitions: 0, datagramRttMs: 0,
    eventsViaDatagram: 0, datagramEventFrames: 0, stateAcksSent: 0, stateAcksReceived: 0, impairedDrops: 0,
    impairedStalls: 0, eventsRejected: 0, eventsDropped: 0, callbackErrors: 0, traceErrors: 0,
    /** Time the last measured message spent queued in the network on the path states use. */
    queueMs: 0 };
  /** Return false (or throw) when the state can't be used, for example a delta whose base you don't have: a state sent
   * with `ack: true` is acknowledged only when this accepts it. Returning nothing accepts. */
  onState: (state: StateMessage) => boolean | void = () => {};
  /** A throw means "not accepted": the event is offered again (in order) shortly after, up to `events.maxRejections` attempts. */
  onEvent: (data: Json, seq: number) => void = () => {};
  /** An application callback threw (onEvent, onState, onStateAck). The connection carries on. */
  onCallbackError: (error: unknown) => void = () => {};
  private eventRetryAt = 0;
  onFastDown: (via: FastTransport) => void = () => {};
  onFastChange: (fast: boolean) => void = () => {};
  onEventAck: (seq: number) => void = () => {};
  /** The peer has accepted state `seq` on `stream` (only for states sent with `ack: true`): its newest usable one. */
  onStateAck: (stream: number, seq: number) => void = () => {};
  private reliable?: ReliableLink;
  private paths = new Map<FastTransport, FastPath>();
  private selected?: FastTransport;
  private switchedAt = -Infinity;
  private preferred: FastTransport;
  private switchHold: number;
  private switchMargin: number;
  private epoch = 0;
  /** The connection's time base (from the welcome): frame times travel relative to it. */
  private timeBase = 0;
  private sequence = new Map<number, number>();
  private received = new Map<number, number>();
  /** Per stream: bit i set = the state i+1 before the newest was seen (late delivery only). */
  private seen = new Map<number, number>();
  private deliverLate: boolean;
  private queued = new Map<number, QueuedState>();
  private acksOut = new Map<number, number>();
  private acksIn = new Map<number, number>();
  private lastAckSentAt = -Infinity;
  private lastEventSent = 0;
  private datagramAcked = 0;
  private ackDue = false;
  private probeSeq = 0;
  readonly now: () => number;
  private budget: TrafficBudget;
  private lastStateAt = -Infinity;
  private lastStateBytes = 0;
  private highWater: number;
  private maxQueueMs: number;
  /** The WebSocket's window, and how to mark it. Without an echo (a bare Endpoint) it is never measured, so never held. */
  private wire: PathWindow;
  private echo?: EchoKind;
  private markSeq = 0;
  private maxStreams: number;
  private probeInterval: number;
  private probeTimeout: number;
  readonly maxStateBytes: number;
  private datagramStateBytes: number;
  private datagramEvents: boolean;
  private stateAckInterval: number;
  private impairment?: Impairment;
  private trace?: TraceSink;
  private traceClock?: EndpointOptions['traceClock'];
  constructor(o: EndpointOptions = {}) {
    this.trace = o.trace; this.traceClock = o.traceClock;
    this.preferred = o.preferredDatagram ?? 'wt'; this.switchHold = o.pathSwitchHoldMs ?? 1000; this.switchMargin = o.pathSwitchMarginMs ?? 5;
    if (!['rtc', 'wt'].includes(this.preferred) || !Number.isFinite(this.switchHold) || this.switchHold < 0 ||
        !Number.isFinite(this.switchMargin) || this.switchMargin < 0) throw new RangeError('Invalid path selection policy');
    this.now = o.now ?? (() => performance.now());
    const rate = o.bytesPerSecond ?? 32 * 1024;
    this.budget = new TrafficBudget(rate, o.burstBytes ?? Math.max(rate / 2, 16 * 1024), o.stateBudgetShare ?? .5, this.now());
    this.highWater = o.maxBufferedBytes ?? 64 * 1024; this.maxStreams = o.maxStreams ?? 1024;
    this.maxQueueMs = o.maxQueueMs ?? 100; this.wire = new PathWindow(this.maxQueueMs);
    this.probeInterval = o.probeIntervalMs ?? 250; this.probeTimeout = o.probeTimeoutMs ?? 1500;
    this.maxStateBytes = o.maxStateBytes ?? DEFAULT_STATE_BYTES;
    this.datagramStateBytes = o.datagramStateBytes ?? 8 * 1024;
    this.datagramEvents = o.datagramEvents ?? true; this.deliverLate = o.lateStates === 'deliver';
    this.stateAckInterval = o.stateAckIntervalMs ?? 50;
    this.events = new ReliableEvents(o.events);
    this.events.onRejected = error => this.eventRejected(error);
    this.events.onDropped = (seq, attempts, error) => this.eventDropped(seq, attempts, error);
    if (!(this.highWater > 0) || !(this.maxQueueMs > 0) || !isUint(this.maxStreams, 65536) || this.maxStreams < 1 ||
        !(this.probeInterval >= 10) || !(this.probeTimeout >= this.probeInterval * 2) ||
        !isUint(this.maxStateBytes, MAX_STATE_BYTES) || this.maxStateBytes < 1 ||
        !isUint(this.datagramStateBytes, MAX_STATE_BYTES) || !(this.stateAckInterval >= 0)) throw new RangeError('Invalid endpoint limits');
    if (o.impair) this.setImpairment(o.impair);
  }
  get active() { return !!this.reliable?.open; }
  get fastActive() { return this.fastTransport !== undefined; }
  datagramProven(via: FastTransport): boolean {
    const path = this.paths.get(via);
    return !!path?.link.open && path.proven && this.now() - path.proofAt <= this.probeTimeout;
  }
  /** Proven paths only. Hysteresis avoids oscillating between comparable RTT measurements. */
  get fastTransport(): FastTransport | undefined {
    if (!this.paths.size) {
      if (this.selected !== undefined) { this.selected = undefined; this.switchedAt = this.now(); this.stats.fastTransitions++; this.onFastChange(false); }
      return undefined;
    }
    const now = this.now(), candidates = [...this.paths.keys()].filter(v => this.datagramProven(v));
    let next = this.selected && this.datagramProven(this.selected) ? this.selected : undefined;
    const better = (a: FastTransport, b: FastTransport) => {
      const ar = this.paths.get(a)!.rttMs, br = this.paths.get(b)!.rttMs;
      return ar < br - this.switchMargin || a === this.preferred && b !== this.preferred && ar <= br + this.switchMargin;
    };
    for (const candidate of candidates)
      if (!next || ((now - this.switchedAt >= this.switchHold || !this.selected || !this.datagramProven(this.selected)) && better(candidate, next))) next = candidate;
    if (next !== this.selected) {
      this.selected = next; this.switchedAt = now; this.stats.fastTransitions++; this.onFastChange(next !== undefined);
    }
    if (next) this.stats.datagramRttMs = this.paths.get(next)!.rttMs;
    return next;
  }
  get datagramPaths() {
    return [...this.paths].map(([via, p]) => ({ via, proven: this.datagramProven(via), rttMs: p.proven ? p.rttMs : null,
      maxMessageBytes: p.link.maxMessageBytes ?? null, bufferedAmount: p.link.bufferedAmount }));
  }
  get pendingStates() { return this.queued.size; }
  get connectionEpoch() { return this.epoch; }
  get maxFrameBytes() { return this.maxStateBytes + HEADER_BYTES; }
  /** Mark application/playback/render boundaries with the same correlation metadata as transport traces. */
  traceState(stage: StateTrace['stage'], state: Pick<StateMessage, 'stream' | 'seq' | 'time'> & { data?: Uint8Array; via?: StateMessage['via'] },
    details: Pick<StateTrace, 'queueMs' | 'playbackTimeMs' | 'playbackDelayMs' | 'reason'> = {}): void {
    if (!this.trace) return;
    try {
      const clock = this.traceClock?.();
      this.trace({ stage, epoch: this.epoch, stream: state.stream, seq: state.seq, localTimeMs: this.now(),
        sourceTimeMs: state.time, bytes: state.data?.length ?? 0, via: state.via, ...details,
        ...(clock && Number.isFinite(clock.serverTimeMs) && Number.isFinite(clock.uncertaintyMs) ?
          { snapshotAgeMs: clock.serverTimeMs - state.time, clockUncertaintyMs: clock.uncertaintyMs } : {}) });
    } catch { this.stats.traceErrors++; }
  }
  /** Newest seq the peer reported for an acknowledged stream in this connection epoch. */
  stateAck(stream: number): number | undefined { return this.acksIn.get(stream); }
  setImpairment(i: Impairment | null): void {
    if (!i) { this.impairment = undefined; return; }
    const { lagMs = 0, jitterMs = 0, loss = 0, duplicate = 0, stallMs = 0 } = i;
    if (![lagMs, jitterMs, stallMs].every(v => Number.isFinite(v) && v >= 0 && v <= 10000) ||
        ![loss, duplicate].every(v => Number.isFinite(v) && v >= 0 && v <= 1)) throw new RangeError('Invalid impairment');
    this.impairment = lagMs || jitterMs || loss || duplicate ? { lagMs, jitterMs, loss, duplicate, stallMs } : undefined;
  }
  get impaired(): Impairment | undefined { return this.impairment && { ...this.impairment }; }
  /** Apply the peer's event counters from a resumed welcome; call before `attach`. Returns how many inbound events are gone for good. */
  resumeEvents(peerReceived: number, peerAcknowledged: number): number {
    const before = this.events.acknowledged, missed = this.events.realign(peerReceived, peerAcknowledged);
    if (this.events.acknowledged > before) this.eventAcked(this.events.acknowledged);
    return missed;
  }
  /** `echo`: the control message this side's peer answers at once, used to measure queueing on the WebSocket. */
  attach(epoch: number, reliable: ReliableLink, timeBase = 0, echo?: EchoKind): void {
    if (!isUint(epoch, 0xffff) || !epoch || !Number.isFinite(timeBase)) throw new Error('Invalid epoch');
    this.detach(); this.epoch = epoch; this.timeBase = timeBase; this.reliable = this.impairReliable(reliable);
    this.echo = echo; this.wire = new PathWindow(this.maxQueueMs); this.stats.queueMs = 0;
    this.ackDue = this.events.received > 0; this.lastEventSent = this.events.acknowledged; this.datagramAcked = 0;
    this.sequence.clear(); this.received.clear(); this.seen.clear(); this.acksOut.clear(); this.acksIn.clear();
    for (const e of this.events.entries()) { e.datagramAt = -Infinity; e.datagramTries = 0; }
  }
  detach(): void {
    this.dropDatagram(false); this.reliable = undefined; this.queued.clear();
  }
  attachDatagram(link: DatagramLink, via: FastTransport = 'rtc'): void {
    if (!['rtc', 'wt'].includes(via) || link.maxMessageBytes !== undefined &&
        (!Number.isSafeInteger(link.maxMessageBytes) || link.maxMessageBytes < 1024)) throw new RangeError('Invalid datagram capabilities');
    this.dropDatagram(false, via);
    this.paths.set(via, { link: this.impairDatagram(link), attachedAt: this.now(), lastProbe: -Infinity,
      proofAt: -Infinity, proven: false, rttMs: 0, window: new PathWindow(this.maxQueueMs, true) });
  }
  dropDatagram(notify = true, via?: FastTransport): void {
    for (const kind of via ? [via] : [...this.paths.keys()]) {
      const path = this.paths.get(kind); if (!path) continue;
      this.paths.delete(kind); this.wire.inherit(path.window);
      try { path.link.close(); } catch { /* already closed */ }
      if (notify) this.onFastDown(kind);
    }
    void this.fastTransport;
  }
  sendControl(m: unknown): boolean {
    const data = stringify(m), ws = this.reliable;
    if (!ws?.open || ws.bufferedAmount > this.highWater) return false;
    try { if (!ws.send(data)) return false; } catch { return false; }
    const bytes = utf8Length(data);
    this.stats.bytesSent += bytes; this.wire.add(bytes); return true;
  }
  sendEvent(data: JsonInput): number { const seq = this.events.push(data); this.flush(); return seq; }
  /** Retains only the newest unsent payload per stream. Returns the state's seq (0 when offline).
   * An accepted enqueue is not a delivery guarantee; use `ack: true` and onStateAck to learn what arrived. */
  sendState(stream: number, data: Uint8Array, time: number, o: StateOptions = {}): number {
    if (!this.active) return 0;
    // (the time must fit its frame: within MAX_TIME_SPAN_MS of the connection's time base, or flush would throw later)
    if (!isUint(stream, 65535) || !(Math.abs(time - this.timeBase) <= MAX_TIME_SPAN_MS) || data.length > this.maxStateBytes ||
        !(o.ttlMs === undefined || Number.isFinite(o.ttlMs) && o.ttlMs > 0) ||
        !(o.priority === undefined || Number.isFinite(o.priority) && o.priority >= 0)) throw new RangeError('Invalid state');
    if (!this.sequence.has(stream) && this.sequence.size >= this.maxStreams) throw new Error('State stream limit');
    const seq = ((this.sequence.get(stream) ?? 0) + 1) >>> 0 || 1; this.sequence.set(stream, seq);
    const old = this.queued.get(stream);
    if (old) { this.stats.coalesced++; if (this.trace) this.traceState('discarded', { ...old.frame, data: old.frame.payload }, { reason: 'coalesced' }); }
    const now = this.now();
    this.lastStateAt = now;
    this.lastStateBytes = data.length + HEADER_BYTES;
    this.queued.set(stream, { frame: { kind: o.ack ? FrameKind.stateAcked : FrameKind.state, epoch: this.epoch, stream, seq, time, payload: new Uint8Array(data) },
      first: old?.first ?? now, enqueued: now, deadline: now + (o.ttlMs ?? 100), priority: o.priority ?? 1 });
    if (this.trace) this.traceState('queued', { stream, seq, time, data });
    return seq;
  }
  receiveControl(m: Record<string, unknown>): boolean {
    if (m.e !== this.epoch || !this.active) return false;
    if (m.t === 'event') {
      if (typeof m.s !== 'number' || !('d' in m)) throw new Error('Invalid event');
      try { this.events.receive(m.s, m.d as Json, this.onEvent); }
      catch (e) { if (!(e instanceof EventRejected)) throw e; }
      this.ackDue = !this.sendControl({ t: 'ack', e: this.epoch, s: this.events.received }); return true;
    }
    if (m.t === 'ack') {
      if (typeof m.s !== 'number') throw new Error('Invalid acknowledgement');
      if (this.events.ack(m.s)) this.eventAcked(m.s); return true;
    }
    if ((m.t === 'pong' || m.t === 'probe-ack') && isUint(m.n) && m.n >= FIRST_MARK) {
      if (this.wire.echoed(m.n, this.now()) !== null && !this.fastActive) this.stats.queueMs = this.wire.queueMs;
      return true;
    }
    return false;
  }
  receiveBinary(bytes: Uint8Array, via: StateMessage['via']): void {
    this.stats.bytesReceived += bytes.length;
    if (!this.active) return;
    const f = decodeFrame(bytes, this.maxFrameBytes, this.timeBase);
    if (!f) { this.stats.invalid++; return; }
    if (f.epoch !== this.epoch || (via !== 'ws' && !this.paths.has(via))) { this.stats.stale++; return; }
    switch (f.kind) {
      case FrameKind.probe:
        if (via !== 'ws') this.sendFast(encodeFrame({ ...f, kind: FrameKind.reply }, this.timeBase), via);
        return;
      case FrameKind.reply: {
        if (via === 'ws') return;
        const path = this.paths.get(via)!;
        const rtt = path.window.echoed(f.seq, this.now());   // (matched by seq; the time is ours, kept there)
        if (rtt === null || rtt > this.probeTimeout) return;
        if (via === this.selected) this.stats.queueMs = path.window.queueMs;
        path.proofAt = this.now(); path.rttMs = path.proven ? path.rttMs + .25 * (rtt - path.rttMs) : rtt;
        if (!path.proven) this.wire.prepare();
        path.proven = true; void this.fastTransport; return;
      }
      case FrameKind.events: return this.receiveDatagramEvents(f);
      case FrameKind.sack: return this.receiveStateAcks(f);
    }
    const prior = this.received.get(f.stream);
    let late = false;
    if (prior !== undefined && !newer(f.seq, prior)) {
      // overtaken: dropped, or delivered once if recent and unseen (acks keep following the newest)
      const back = (prior - f.seq) >>> 0, mask = this.seen.get(f.stream) ?? 0, bit = back >= 1 && back <= 32 ? (1 << (back - 1)) >>> 0 : 0;
      if (!this.deliverLate || !bit || (mask & bit)) { this.stats.stale++; return; }
      this.seen.set(f.stream, (mask | bit) >>> 0); late = true;
    } else {
      if (prior === undefined && this.received.size >= this.maxStreams) { this.stats.invalid++; return; }
      if (this.deliverLate) {
        const d = prior === undefined ? 0 : (f.seq - prior) >>> 0, mask = this.seen.get(f.stream) ?? 0;
        this.seen.set(f.stream, !d || d > 32 ? 0 : ((d < 32 ? (mask << d) >>> 0 : 0) | (1 << (d - 1))) >>> 0);
      }
      this.received.set(f.stream, f.seq);
    }
    this.stats.statesReceived++;
    if (this.trace) this.traceState('received', { stream: f.stream, seq: f.seq, time: f.time, data: f.payload, via });
    let accepted: boolean;
    try { accepted = this.onState({ stream: f.stream, seq: f.seq, time: f.time, data: f.payload, via, late }) !== false; }
    catch (e) { accepted = false; this.callbackError(e); }
    // Acknowledge only what the application kept: a sender diffing against an ack must never build on a snapshot the
    // receiver couldn't use. Late copies are never acknowledged; acks follow the newest.
    if (accepted && !late && f.kind === FrameKind.stateAcked) this.acksOut.set(f.stream, f.seq);
  }
  private callbackError(e: unknown): void {
    this.stats.callbackErrors++;
    try { this.onCallbackError(e); } catch { /* a diagnostics callback must not break delivery */ }
  }
  private eventAcked(seq: number): void { try { this.onEventAck(seq); } catch (e) { this.callbackError(e); } }
  private eventRejected(error: unknown): void {
    this.stats.eventsRejected++; this.eventRetryAt = this.now() + 100; this.callbackError(error);
  }
  private eventDropped(seq: number, attempts: number, error: unknown): void {
    this.stats.eventsDropped++; this.eventRetryAt = 0;
    this.callbackError(new Error(`Event ${seq} dropped after ${attempts} rejected attempt(s): ${error instanceof Error ? error.message : String(error)}`));
  }
  private receiveDatagramEvents(f: Frame): void {
    if (f.seq <= this.events.sentThrough && this.events.ack(f.seq)) this.eventAcked(f.seq);
    if (!f.payload.length) return;
    let list: unknown;
    try { list = JSON.parse(fromUtf8(f.payload)); } catch { this.stats.invalid++; return; }
    if (!Array.isArray(list) || list.length > 64) { this.stats.invalid++; return; }
    const before = this.events.received, droppedBefore = this.stats.eventsDropped;
    try {
      for (const item of list) {
        if (!Array.isArray(item) || item.length !== 2 || !Number.isSafeInteger(item[0])) { this.stats.invalid++; return; }
        try { this.events.receive(item[0] as number, item[1] as Json, this.onEvent); }
        catch (e) {
          if (!(e instanceof EventRejected)) { this.stats.invalid++; return; }
          if (this.events.holding) return;               // otherwise it was dropped, and the rest of the frame can follow
        }
      }
    } finally {
      const advanced = this.events.received - before;
      if (advanced > 0) { this.stats.eventsViaDatagram += advanced - (this.stats.eventsDropped - droppedBefore); this.ackDue = true; }
    }
  }
  private receiveStateAcks(f: Frame): void {
    const p = f.payload;
    if (p.length % 6) { this.stats.invalid++; return; }
    const v = new DataView(p.buffer, p.byteOffset, p.byteLength);
    for (let at = 0; at < p.length; at += 6) {
      const stream = v.getUint16(at, true), seq = v.getUint32(at + 2, true), sent = this.sequence.get(stream);
      if (sent === undefined || newer(seq, sent)) continue;
      const prior = this.acksIn.get(stream);
      if (prior !== undefined && !newer(seq, prior)) continue;
      this.acksIn.set(stream, seq); this.stats.stateAcksReceived++;
      try { this.onStateAck(stream, seq); } catch (e) { this.callbackError(e); }
    }
  }
  private sendFast(b: Uint8Array, via = this.fastTransport, state = false): boolean {
    const d = via && this.paths.get(via)?.link;
    if (!d || !d.open || d.bufferedAmount > this.highWater || b.length > (d.maxMessageBytes ?? Infinity)) return false;
    try { if (!d.send(b)) return false; } catch { return false; }
    this.stats.bytesSent += b.length; this.paths.get(via)!.window.add(b.length, state); return true;
  }
  /** Binary on the datagram path when it is proven, else the WebSocket. A `state` stays here while the path it belongs
   * on has a standing queue: spilling onto the other one would only fill the same slow link twice. */
  private sendBinary(b: Uint8Array, preferFast: boolean, state = false): StateMessage['via'] | null {
    const ws = this.reliable;
    const via = this.fastTransport;
    if (state) {
      const fits = (v: FastTransport) => this.datagramProven(v) && b.length <= (this.paths.get(v)!.link.maxMessageBytes ?? Infinity);
      const on = !preferFast || !via ? undefined : fits(via) ? via : (['wt', 'rtc'] as const).find(v => v !== via && fits(v));
      if (!(on ? this.paths.get(on)!.window : this.wire).room(this.now())) return null;
    }
    if (preferFast && via && this.sendFast(b, via, state)) return via;
    // RTC may fit a larger message than a QUIC datagram. Keep that useful path before falling back to TCP.
    const other = via === 'wt' ? 'rtc' : 'wt';
    if (preferFast && this.datagramProven(other) && this.sendFast(b, other, state)) return other;
    if (!ws?.open || ws.bufferedAmount > this.highWater) return null;
    try { if (!ws.send(b)) return null; } catch { return null; }
    this.stats.bytesSent += b.length; this.wire.add(b.length, state); return 'ws';
  }
  /** Send something the peer echoes, to learn when everything before it has arrived and how long it queued. */
  private mark(now: number, via?: FastTransport): void {
    const path = via && this.paths.get(via);
    if (path) {
      const seq = this.probeSeq = (this.probeSeq + 1) >>> 0;
      path.lastProbe = now;
      this.sendFast(encodeFrame({ kind: FrameKind.probe, epoch: this.epoch, stream: 0, seq, time: this.timeBase, payload: new Uint8Array() }, this.timeBase), via);
      path.window.mark(seq, now);
    } else if (this.echo) {
      const n = FIRST_MARK + (this.markSeq = (this.markSeq + 1) % FIRST_MARK);
      if (this.sendControl({ t: this.echo, e: this.epoch, n })) this.wire.mark(n, now);
    }
  }
  pump(): void {
    const now = this.now();
    if (this.events.waiting && now >= this.eventRetryAt) {
      // an event the application rejected (or early copies that caught up): offer it again, in order
      const before = this.events.received;
      try { this.events.drain(this.onEvent); } catch (e) { if (!(e instanceof EventRejected)) throw e; }
      if (this.events.received > before) this.ackDue = true;
    }
    for (const [via, path] of this.paths) {
      if ((!path.link.open && now - path.attachedAt > this.probeTimeout) ||
          (path.proven && now - path.proofAt > this.probeTimeout) ||
          (!path.proven && now - path.attachedAt > this.probeTimeout * 2)) this.dropDatagram(true, via);
      else if (path.link.open && now - path.lastProbe >= this.probeInterval) this.mark(now, via);
    }
    this.flush();
  }
  flush(maxPackets = 8): void {
    const ws = this.reliable, now = this.now();
    if (!ws?.open) return;
    if (this.ackDue) this.ackDue = !this.sendControl({ t: 'ack', e: this.epoch, s: this.events.received });
    let protectedState = now - this.lastStateAt <= 250 ? this.lastStateBytes : 0;
    if (this.queued.size) protectedState = [...this.queued.values()].reduce((total, q) => total + q.frame.payload.length + HEADER_BYTES, 0);
    for (const e of this.events.entries()) {
      if (e.seq <= this.lastEventSent) continue;
      const encoded = `{"t":"event","e":${this.epoch},"s":${e.seq},"d":${e.text}}`;
      const size = utf8Length(encoded);
      if (ws.bufferedAmount > this.highWater) break;
      const refund = this.budget.reserve('event', size, now, protectedState);
      if (!refund) break;
      try { if (!ws.send(encoded)) { refund(); break; } } catch { refund(); break; }
      this.events.sent(e.seq); this.lastEventSent = e.seq; this.stats.bytesSent += size; this.wire.add(size);
    }
    if (this.fastActive) this.flushDatagramEvents(now);
    if (this.acksOut.size && now - this.lastAckSentAt >= this.stateAckInterval) this.flushStateAcks(now);
    for (const [id, q] of this.queued) if (q.deadline <= now) {
      this.queued.delete(id); this.stats.expired++; if (this.trace) this.traceState('discarded', { ...q.frame, data: q.frame.payload }, { reason: 'expired' });
    }
    if (this.wire.emptied) this.mark(now);
    for (const [via, path] of this.paths) if (path.window.emptied) this.mark(now, via);
    if (this.queued.size) this.flushStates(now, maxPackets);
    if (this.wire.due(now)) this.mark(now);
    for (const [via, path] of this.paths) if (path.window.due(now)) this.mark(now, via);
  }
  private flushStates(now: number, maxPackets: number): void {
    const queue = [...this.queued.values()].sort((a, b) =>
      (b.priority + (now - b.first) / 100) - (a.priority + (now - a.first) / 100));
    let count = 0;
    for (const q of queue) {
      if (count >= maxPackets) break;
      const b = encodeFrame(q.frame, this.timeBase);
      const refund = this.budget.reserve('state', b.length, now, this.events.queuedThrough <= this.lastEventSent ? 0 : Infinity);
      if (!refund) continue;
      const via = this.sendBinary(b, q.frame.payload.length <= this.datagramStateBytes, true);
      if (!via) { refund(); this.stats.congested++; continue; }
      count++;
      if (this.trace) this.traceState('sent', { ...q.frame, data: q.frame.payload, via }, { queueMs: now - q.enqueued });
      this.stats.statesSent++; this.queued.delete(q.frame.stream);
    }
  }
  /** Copies of WebSocket-sent, unacknowledged events, retried on the datagram path for UDP-like latency. */
  private flushDatagramEvents(now: number): void {
    const retry = Math.max(40, Math.min(200, this.stats.datagramRttMs * 1.5 + 10));
    const items: string[] = []; let bytes = 2;
    if (this.datagramEvents) for (const e of this.events.entries()) {
      if (e.seq > this.lastEventSent) break;
      if (e.datagramTries >= 6 || now - e.datagramAt < retry || e.bytes - 64 > DATAGRAM_EVENT_BYTES) continue;
      const item = `[${e.seq},${e.text}]`, size = utf8Length(item) + 1;
      if (bytes + size > DATAGRAM_EVENT_BYTES || items.length >= 64) break;
      items.push(item); bytes += size; e.datagramAt = now; e.datagramTries++;
    }
    const ackChanged = this.events.received !== this.datagramAcked;
    if (!items.length && !ackChanged) return;
    const payload = utf8('[' + items.join(',') + ']');
    if (this.sendFast(encodeFrame({ kind: FrameKind.events, epoch: this.epoch, stream: 0, seq: this.events.received >>> 0, time: this.timeBase, payload }, this.timeBase))) {
      this.datagramAcked = this.events.received; this.stats.datagramEventFrames++;
    }
  }
  private flushStateAcks(now: number): void {
    const pairs = [...this.acksOut].slice(0, 150), p = new Uint8Array(pairs.length * 6), v = new DataView(p.buffer);
    pairs.forEach(([stream, seq], i) => { v.setUint16(i * 6, stream, true); v.setUint32(i * 6 + 2, seq, true); });
    if (this.sendBinary(encodeFrame({ kind: FrameKind.sack, epoch: this.epoch, stream: 0, seq: 0, time: this.timeBase, payload: p }, this.timeBase), true)) {
      for (const [stream, seq] of pairs) if (this.acksOut.get(stream) === seq) this.acksOut.delete(stream);
      this.lastAckSentAt = now; this.stats.stateAcksSent++;
    }
  }
  /** Delays a stream-like link without ever reordering it: one queue, one timer. */
  private impairReliable(link: ReliableLink): ReliableLink {
    let tail = 0, timer: ReturnType<typeof setTimeout> | undefined;
    const queue: { at: number; data: string | Uint8Array }[] = [];
    const drain = () => {
      timer = undefined;
      const t = performance.now();
      while (queue.length && queue[0]!.at <= t + 1) {
        const { data } = queue.shift()!;
        if (link.open) try { link.send(data); } catch { /* reconnect owns recovery */ }
      }
      if (queue.length) timer = setTimeout(drain, queue[0]!.at - t);
    };
    const self = this;
    return {
      get open() { return link.open; }, get bufferedAmount() { return link.bufferedAmount; },
      close: () => { queue.length = 0; clearTimeout(timer); timer = undefined; link.close(); },
      send(data) {
        const i = self.impairment;
        if (!i && !queue.length) return link.send(data);
        if (!link.open) return false;
        const stall = i?.stallMs && Math.random() < (i.loss ?? 0) ? i.stallMs : 0;
        if (stall) self.stats.impairedStalls++;
        const t = performance.now(), at = Math.max(tail, t + (i?.lagMs ?? 0) + Math.random() * (i?.jitterMs ?? 0) + stall); tail = at;
        queue.push({ at, data: typeof data === 'string' ? data : data.slice() });
        if (!timer) timer = setTimeout(drain, at - t);
        return true;
      },
    };
  }
  private impairDatagram(link: DatagramLink): DatagramLink {
    const self = this;
    return {
      get open() { return link.open; }, get bufferedAmount() { return link.bufferedAmount; },
      get maxMessageBytes() { return link.maxMessageBytes; }, close: () => link.close(),
      send(data) {
        const i = self.impairment;
        if (!i) return link.send(data);
        if (!link.open) return false;
        const copies = Math.random() < i.loss! ? 0 : Math.random() < i.duplicate! ? 2 : 1;
        if (!copies) self.stats.impairedDrops++;
        for (let n = 0; n < copies; n++) {
          const copy = data.slice();
          setTimeout(() => { if (link.open) try { link.send(copy); } catch { /* dropped */ } }, i.lagMs! + Math.random() * i.jitterMs!);
        }
        return true;
      },
    };
  }
}
