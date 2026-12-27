export class FixedStepper {
  tick = 0; overruns = 0; droppedMs = 0;
  private accumulator = 0;
  readonly dtMs: number;
  constructor(hz = 30, readonly maxCatchUp = 4) {
    if (!(hz > 0) || !Number.isFinite(hz) || !Number.isInteger(maxCatchUp) || maxCatchUp < 1) throw new RangeError('Invalid tick policy');
    this.dtMs = 1000 / hz;
  }
  advance(elapsedMs: number, step: (dtSeconds: number, tick: number) => void): number {
    if (!Number.isFinite(elapsedMs) || elapsedMs < 0) throw new RangeError('Invalid elapsed time');
    this.accumulator += elapsedMs;
    let n = 0;
    while (this.accumulator + 1e-8 >= this.dtMs && n < this.maxCatchUp) {
      this.accumulator -= this.dtMs; this.tick++; n++; step(this.dtMs / 1000, this.tick);
    }
    if (this.accumulator >= this.dtMs) {
      const discard = Math.floor(this.accumulator / this.dtMs) * this.dtMs;
      this.accumulator -= discard; this.droppedMs += discard; this.overruns++;
    }
    return n;
  }
  get alpha() { return Math.max(0, this.accumulator / this.dtMs); }
}

/** Policy for pacing command production against the observed receiver queue. */
export interface CommandPacerOptions {
  targetDepth?: number;
  gain?: number;
  maxIntervalAdjustment?: number;
  smoothing?: number;
}

/**
 * Adjusts the command-production interval, not the simulation timestep.
 * Observe one fresh queue-depth sample per feedback update (not per render frame).
 */
export class CommandPacer {
  readonly baseIntervalMs: number;
  private readonly targetDepth: number;
  private readonly gain: number;
  private readonly maxIntervalAdjustment: number;
  private readonly smoothing: number;
  private interval: number;

  constructor(hz: number, {
    targetDepth = 2, gain = 0.025, maxIntervalAdjustment = 0.08, smoothing = 0.25,
  }: CommandPacerOptions = {}) {
    const base = 1000 / hz;
    if (!Number.isFinite(hz) || hz <= 0 || !Number.isFinite(base) || base <= 0 ||
        !Number.isSafeInteger(targetDepth) || targetDepth < 0 ||
        !Number.isFinite(gain) || gain < 0 ||
        !Number.isFinite(maxIntervalAdjustment) || maxIntervalAdjustment < 0 || maxIntervalAdjustment >= 1 ||
        !Number.isFinite(smoothing) || smoothing <= 0 || smoothing > 1 ||
        base * (1 - maxIntervalAdjustment) <= 0 || !Number.isFinite(base * (1 + maxIntervalAdjustment))) {
      throw new RangeError('Invalid command pacing policy');
    }
    this.baseIntervalMs = base;
    this.targetDepth = targetDepth;
    this.gain = gain;
    this.maxIntervalAdjustment = maxIntervalAdjustment;
    this.smoothing = smoothing;
    this.interval = base;
  }

  get intervalMs(): number { return this.interval; }

  observe(depth: number): number {
    if (!Number.isSafeInteger(depth) || depth < 0) throw new RangeError('Invalid queue depth');
    const limit = this.maxIntervalAdjustment;
    const adjustment = Math.max(-limit, Math.min(limit, (this.targetDepth - depth) * this.gain));
    const desired = this.baseIntervalMs * (1 - adjustment);
    // Protect the advertised bounds even when floating point rounds the update.
    this.interval = Math.max(this.baseIntervalMs * (1 - limit), Math.min(
      this.baseIntervalMs * (1 + limit), this.interval + (desired - this.interval) * this.smoothing,
    ));
    return this.interval;
  }

  reset(): void { this.interval = this.baseIntervalMs; }
}

export interface FixedTickPlanInput {
  accumulatorMs: number;
  elapsedMs: number;
  dtMs: number;
  maxCatchUp: number;
  /** Maximum whole ticks retained after executing the current batch. */
  maxDebtTicks?: number;
}

export interface FixedTickPlan {
  ticks: number;
  accumulatorMs: number;
  droppedTicks: number;
  droppedMs: number;
}

/**
 * Pure fixed-tick scheduler for callers that own their event loop. Bounds work
 * and retained debt independently. Dropped time is reported, never simulated;
 * the caller decides how to handle overload.
 */
export function planFixedTicks({
  accumulatorMs, elapsedMs, dtMs, maxCatchUp, maxDebtTicks = 0,
}: FixedTickPlanInput): FixedTickPlan {
  if (!Number.isFinite(accumulatorMs) || accumulatorMs < 0 ||
      !Number.isFinite(elapsedMs) || elapsedMs < 0 ||
      !Number.isFinite(dtMs) || dtMs <= 0 ||
      !Number.isSafeInteger(maxCatchUp) || maxCatchUp < 1 ||
      !Number.isSafeInteger(maxDebtTicks) || maxDebtTicks < 0) {
    throw new RangeError('Invalid fixed tick plan');
  }
  const total = accumulatorMs + elapsedMs;
  // Snap within one trillionth of a tick near a tick boundary so repeated
  // fractional millisecond updates (e.g. 60 Hz) do not lose a whole tick to rounding.
  const wanted = Math.floor(total / dtMs + 1e-12);
  if (!Number.isFinite(total) || !Number.isSafeInteger(wanted)) throw new RangeError('Tick debt is too large');
  const ticks = Math.min(wanted, maxCatchUp);
  const retained = Math.min(wanted - ticks, maxDebtTicks);
  const droppedTicks = wanted - ticks - retained;
  const fraction = Math.max(0, total - wanted * dtMs);
  const nextAccumulatorMs = retained * dtMs + fraction;
  const droppedMs = droppedTicks * dtMs;
  if (!Number.isFinite(nextAccumulatorMs) || !Number.isFinite(droppedMs)) throw new RangeError('Tick debt is too large');
  return { ticks, accumulatorMs: nextAccumulatorMs, droppedTicks, droppedMs };
}

export const PROFILES = Object.freeze({
  social: { simulationHz: 20, sendHz: 20, bytesPerSecond: 12 * 1024, interpolationMinMs: 50 },
  action: { simulationHz: 60, sendHz: 30, bytesPerSecond: 24 * 1024, interpolationMinMs: 35 },
  strategy: { simulationHz: 10, sendHz: 10, bytesPerSecond: 12 * 1024, interpolationMinMs: 100 },
  turnBased: { simulationHz: 0, sendHz: 0, bytesPerSecond: 8 * 1024, interpolationMinMs: 0 },
  // a shooter: a snapshot every tick (say 50 players' ~500-byte frames at 64 Hz is ~35 KB/s) and two ticks of render
  // delay; run the server with pumpHz at the tick rate, or flush() each session after its snapshot
  fps64: { simulationHz: 64, sendHz: 64, bytesPerSecond: 96 * 1024, interpolationMinMs: 32 },
  fps128: { simulationHz: 128, sendHz: 128, bytesPerSecond: 192 * 1024, interpolationMinMs: 16 },
});
