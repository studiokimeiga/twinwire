/** How often a path is marked while a queue is suspected or limits what is sent, and at most in any case. */
const MARK_INTERVAL_MS = 100;
/** How often otherwise. Marks and echoes are messages like any other, and most paths never have a queue: marking every
 * path every 100 ms cost 15 to 30% more CPU at 50 players and 20 Hz. */
const CALM_INTERVAL_MS = 250;
/** Fewer bytes than this since the last mark (a player's inputs) make no queue worth measuring: marked half as often. */
const FEW_BYTES = 1024;
/** This many are marked sooner. It bounds what is out unmeasured when a link suddenly slows down. */
const MANY_BYTES = 4096;
/** A path is calm again once no mark has been late for this long. */
const CALM_AFTER_MS = 5_000;
/** While states wait for a mark to return, how often another is tried: its echo may be what was dropped. */
const REMARK_INTERVAL_MS = 500;
/** The delivery rate is measured over at least this long, when there is that much history. */
const RATE_SPAN_MS = 200;
/** Above this a window no longer limits anything a game sends. */
const OPEN_WINDOW_BYTES = 256 * 1024;
/** Keeps replaceable state out of queues the sender can't see.
 *
 * `bufferedAmount` counts only what the socket hasn't taken yet. The kernel, SCTP and the routers on the way take
 * megabytes, so on a link slower than the game's traffic, states wait there in order and arrive seconds old while the
 * socket reports an empty buffer. Latest-wins can't help them: they were already sent.
 *
 * So the path is measured instead. A mark is a small message the peer echoes at once. It travels behind everything
 * sent before it, so its echo confirms those bytes, and whatever it took beyond the path's own round trip it spent
 * queued. When that delay stands above `targetMs`, states wait in the endpoint, where a newer one replaces them, and
 * only as much goes in flight as the path has been delivering.
 *
 * What this never does: hold back events or control messages, hold anything before the peer has echoed once, or hold a
 * state when no other is in flight. So states always make progress, one per round trip at worst. */
export class PathWindow {
  private sent = 0;
  private confirmed = 0;
  /** Where the newest state ends in the bytes sent. */
  private stateEnd = 0;
  private marks: { n: number; at: number; bytes: number; rebase: boolean }[] = [];
  private echoes: { at: number; bytes: number }[] = [];
  private lastMark = -Infinity;
  /** The bytes sent when the last mark was. */
  private markedAt = 0;
  /** A state was sent or refused since the last mark. Marks and echoes alone never cause another. */
  private wanted = false;
  /** Round trip without our own queue: the lowest seen, and raised only by a mark that followed an emptied path. */
  private base = Infinity;
  private window = Infinity;
  private limited = false;
  private late = 0;
  private lastLate = -Infinity;
  /** While the emptied path is measured: the round trip when it was late, and the window to go back to if that wasn't us. */
  private suspect: { rtt: number; window: number } | null = null;
  /** Emptying the path: 'mark' until its last byte is marked, then that mark's number, then 'measure' once it is back. */
  private drain: 'mark' | 'measure' | number | null = null;
  /** How long the last echoed mark spent queued. */
  queueMs = 0;
  /** @param lossy Marks can be lost (datagrams), so a missing echo or two doesn't mean the path is stuck. */
  constructor(private readonly targetMs: number, private readonly lossy = false) {}
  /** Bytes were handed to the path. */
  add(bytes: number, state = false): void { this.sent += bytes; if (state) { this.stateEnd = this.sent; this.wanted = true; } }
  /** The path has just been emptied: mark it before the next state, to measure it alone. */
  get emptied(): boolean { return this.drain === 'measure'; }
  /** Whether a state may go on the path now. */
  room(now: number): boolean {
    const free = this.free(now); if (!free) this.wanted = true;
    return free;
  }
  private free(now: number): boolean {
    if (this.base === Infinity || this.stateEnd <= this.confirmed) return true;
    if (this.drain !== null && this.drain !== 'measure') return false;
    // Nothing has come back for longer than an acceptable queue explains: the path is stalled, or far behind.
    const oldest = this.marks[0];
    if (oldest && now - oldest.at > this.base * 1.5 + this.targetMs + (this.lossy ? 2 * MARK_INTERVAL_MS : 0)) return false;
    if (this.sent - this.confirmed < this.window) return true;
    this.limited = true; return false;
  }
  /** Mark the path once although no state uses it yet. Should the path that has them fail because the link is full, this
   * one's own round trip can't be learned any more. */
  prepare(): void { if (this.base === Infinity) this.wanted = true; }
  /** States move here from a path that failed. It was most likely the same slow link, so its limit still holds. */
  inherit(from: PathWindow): void { this.window = Math.min(this.window, from.window); }
  /** Whether the path should be marked now. */
  due(now: number): boolean {
    if (this.targetMs === Infinity) return false;
    if (this.drain === 'mark' || this.drain === 'measure') return true;
    if (!this.wanted) return false;
    const since = now - this.lastMark, last = this.marks[this.marks.length - 1];
    if (!this.lossy && last && this.stateEnd <= last.bytes) return since >= REMARK_INTERVAL_MS;
    if (since < MARK_INTERVAL_MS) return false;
    const oldest = this.marks[0], bytes = this.sent - this.markedAt;
    if (this.base === Infinity || this.limited || this.queueMs > this.targetMs / 2 || now - this.lastLate < CALM_AFTER_MS ||
        (oldest && now - oldest.at > this.base + MARK_INTERVAL_MS) || bytes >= MANY_BYTES) return true;
    return since >= (bytes < FEW_BYTES ? 2 * CALM_INTERVAL_MS : CALM_INTERVAL_MS);
  }
  /** Mark `n` was sent, behind everything added so far. */
  mark(n: number, now: number): void {
    this.marks.push({ n, at: now, bytes: this.sent, rebase: this.drain === 'measure' });
    if (this.marks.length > 64) this.marks.shift();
    this.lastMark = now; this.markedAt = this.sent; this.wanted = false;
    if (this.drain === 'mark') this.drain = n; else if (this.drain === 'measure') this.drain = null;
  }
  /** Mark `n` came back. Returns its round trip, or null when it isn't outstanding. */
  echoed(n: number, now: number): number | null {
    const at = this.marks.findIndex(m => m.n === n); if (at < 0) return null;
    const mark = this.marks[at]!, rtt = Math.max(0, now - mark.at);
    // (earlier marks were lost or overtaken, and this echo covers their bytes; a lost measurement passes to this one)
    const rebase = this.marks.splice(0, at + 1).some(m => m.rebase);
    this.confirmed = mark.bytes;
    if (rebase && this.suspect) {
      // As slow when empty: the delay was never ours (a new route, someone else's download), so sending less won't help.
      if (rtt - this.base >= (this.suspect.rtt - this.base) / 2) this.window = this.suspect.window;
      this.suspect = null; this.limited = false;
    }
    if (rebase || rtt < this.base) this.base = rtt;
    const queue = this.queueMs = rtt - this.base;
    if (queue > this.targetMs) this.lastLate = now;
    this.echoes.push({ at: now, bytes: mark.bytes });
    while (this.echoes.length > 2 && now - this.echoes[1]!.at >= RATE_SPAN_MS) this.echoes.shift();
    if (this.drain !== null) {
      if (typeof this.drain === 'number' && n >= this.drain) this.drain = 'measure';
      return rtt;
    }
    this.late = queue > this.targetMs ? this.late + 1 : 0;
    if (this.late >= 3) {
      // Late three times running is a standing queue; less is jitter or a retransmission. Go on with only what the path
      // delivers in a round trip plus half the target, and let it empty once to learn whether the queue was ours. An
      // open window is cut to that at once, one already in use by at most half: when both directions are slow, echoes
      // also wait behind the other side's states, and answering that in full would leave this side with next to nothing.
      const first = this.echoes[0]!, span = now - first.at;
      this.suspect = { rtt, window: this.window };
      const floor = this.window < Infinity ? this.window / 2 : 1;
      if (span > 0) this.window = Math.max(floor, (mark.bytes - first.bytes) / span * (this.base + this.targetMs / 2));
      this.drain = 'mark'; this.late = 0;
    } else if (this.limited && queue < this.targetMs / 2) {
      this.window *= 1.25; this.limited = false;
      if (this.window > OPEN_WINDOW_BYTES) this.window = Infinity;
    }
    return rtt;
  }
}
