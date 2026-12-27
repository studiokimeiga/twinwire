import test from 'node:test';
import assert from 'node:assert/strict';
import { CommandPacer, planFixedTicks } from '../dist/netcode/index.js';

test('command pacer matches the queue feedback controller used by existing games', () => {
  for (const hz of [30, 60, 64, 128]) {
    const base = 1000 / hz;
    const pacer = new CommandPacer(hz);
    let expected = base;
    for (const depth of [2, 0, 1, 3, 10, 4, 2, 2, 0, 6, 2]) {
      const nudge = Math.max(-0.08, Math.min(0.08, (2 - depth) * 0.025));
      expected += (base * (1 - nudge) - expected) * 0.25;
      assert.equal(pacer.observe(depth), expected);
    }
    pacer.reset();
    assert.equal(pacer.intervalMs, base);
  }
});

test('command pacer approaches but never exceeds configured bounds', () => {
  const pacer = new CommandPacer(64, { targetDepth: 3, gain: 0.1, maxIntervalAdjustment: 0.2, smoothing: 0.5 });
  const first = pacer.observe(0);
  assert.ok(first < pacer.baseIntervalMs);
  for (let i = 0; i < 100; i++) pacer.observe(0);
  assert.ok(Math.abs(pacer.intervalMs - pacer.baseIntervalMs * 0.8) < 1e-12);
  for (let i = 0; i < 100; i++) pacer.observe(100);
  assert.ok(Math.abs(pacer.intervalMs - pacer.baseIntervalMs * 1.2) < 1e-12);
  for (let i = 0; i < 100; i++) pacer.observe(3);
  assert.ok(Math.abs(pacer.intervalMs - pacer.baseIntervalMs) < 1e-12);
});

test('command pacing rejects invalid policies and samples without corrupting state', () => {
  for (const hz of [0, -1, NaN, Infinity, Number.MIN_VALUE]) {
    assert.throws(() => new CommandPacer(hz), RangeError);
  }
  for (const options of [
    { targetDepth: -1 }, { targetDepth: 1.5 }, { gain: Infinity }, { gain: -1 },
    { maxIntervalAdjustment: 1 }, { maxIntervalAdjustment: -0.1 },
    { smoothing: 0 }, { smoothing: 1.01 }, { smoothing: NaN },
  ]) assert.throws(() => new CommandPacer(64, options), RangeError);
  const pacer = new CommandPacer(64);
  const before = pacer.observe(0);
  for (const depth of [-1, 1.5, Infinity, NaN]) {
    assert.throws(() => pacer.observe(depth), RangeError);
    assert.equal(pacer.intervalMs, before);
  }
});

test('fixed tick planner preserves partial ticks and is independent of normal frame cadence', () => {
  const run = (hz, elapsedMs, frames) => {
    const dtMs = 1000 / hz;
    let accumulatorMs = 0, ticks = 0;
    for (let i = 0; i < frames; i++) {
      const p = planFixedTicks({ accumulatorMs, elapsedMs, dtMs, maxCatchUp: 8 });
      ticks += p.ticks;
      accumulatorMs = p.accumulatorMs;
      assert.equal(p.droppedTicks, 0);
    }
    return { ticks, accumulatorMs };
  };
  for (const hz of [30, 60, 64, 128]) {
    for (const [elapsedMs, frames] of [[5, 200], [40, 25]]) {
      const result = run(hz, elapsedMs, frames);
      assert.equal(result.ticks, hz);
      assert.ok(Math.abs(result.accumulatorMs) < 1e-9);
    }
  }
});

test('fixed tick planner bounds work, recovers transient stalls, and reports discarded debt', () => {
  let p = planFixedTicks({ accumulatorMs: 0, elapsedMs: 20 * 15.625 + 3, dtMs: 15.625, maxCatchUp: 5, maxDebtTicks: 15 });
  assert.deepEqual(p, { ticks: 5, accumulatorMs: 15 * 15.625 + 3, droppedTicks: 0, droppedMs: 0 });
  for (let i = 0; i < 3; i++) {
    p = planFixedTicks({ accumulatorMs: p.accumulatorMs, elapsedMs: 0, dtMs: 15.625, maxCatchUp: 5, maxDebtTicks: 15 });
    assert.equal(p.ticks, 5);
    assert.equal(p.droppedTicks, 0);
  }
  assert.equal(p.accumulatorMs, 3);

  p = planFixedTicks({ accumulatorMs: 3, elapsedMs: 100 * 15.625, dtMs: 15.625, maxCatchUp: 5, maxDebtTicks: 15 });
  assert.deepEqual(p, { ticks: 5, accumulatorMs: 15 * 15.625 + 3, droppedTicks: 80, droppedMs: 80 * 15.625 });
  assert.equal(p.ticks * 15.625 + p.accumulatorMs + p.droppedMs, 3 + 100 * 15.625);
});

test('fixed tick planner can discard excess debt immediately', () => {
  const p = planFixedTicks({ accumulatorMs: 0, elapsedMs: 1005, dtMs: 10, maxCatchUp: 4 });
  assert.deepEqual(p, { ticks: 4, accumulatorMs: 5, droppedTicks: 96, droppedMs: 960 });
});

test('fixed tick planner rejects invalid clocks, bounds, and unrepresentable debt', () => {
  const base = { accumulatorMs: 0, elapsedMs: 20, dtMs: 10, maxCatchUp: 4 };
  for (const input of [
    { accumulatorMs: -1 }, { elapsedMs: -1 }, { elapsedMs: NaN }, { elapsedMs: Infinity },
    { dtMs: 0 }, { dtMs: -1 }, { dtMs: Infinity }, { maxCatchUp: 0 }, { maxCatchUp: 1.5 },
    { maxDebtTicks: -1 }, { maxDebtTicks: 1.5 }, { elapsedMs: Number.MAX_VALUE, dtMs: Number.MIN_VALUE },
    { accumulatorMs: Number.MAX_VALUE, elapsedMs: Number.MAX_VALUE },
  ]) assert.throws(() => planFixedTicks({ ...base, ...input }), RangeError);
});
