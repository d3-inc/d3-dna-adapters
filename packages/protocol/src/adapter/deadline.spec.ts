import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { armDeadline, STALL_GRACE_MS, STALL_LATENESS_MS } from './deadline';

/** Runs the next `timerMs` of timers with the clock `lateMs` ahead, as when a blocked event loop frees up. */
function runLate(timerMs: number, lateMs: number): void {
  vi.setSystemTime(Date.now() + lateMs);
  vi.advanceTimersByTime(timerMs);
}

describe('armDeadline', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('aborts at the deadline when its timer runs on time', () => {
    const controller = new AbortController();
    armDeadline(controller, 2000);

    vi.advanceTimersByTime(1999);
    expect(controller.signal.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(controller.signal.aborted).toBe(true);
  });

  it('aborts at once when its timer runs just under the stall threshold', () => {
    const controller = new AbortController();
    armDeadline(controller, 2000);

    runLate(2000, STALL_LATENESS_MS - 1);
    expect(controller.signal.aborted).toBe(true);
  });

  it('waits the grace period once when its timer ran late', () => {
    const controller = new AbortController();
    armDeadline(controller, 2000);

    runLate(2000, 500);
    expect(controller.signal.aborted).toBe(false);
    vi.advanceTimersByTime(STALL_GRACE_MS - 1);
    expect(controller.signal.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(controller.signal.aborted).toBe(true);
  });

  it('aborts when the grace timer runs, however late it runs', () => {
    const controller = new AbortController();
    armDeadline(controller, 2000);

    runLate(2000, 500);
    runLate(STALL_GRACE_MS, 1000);
    expect(controller.signal.aborted).toBe(true);
  });

  it('never aborts once cancelled before the deadline', () => {
    const controller = new AbortController();
    const cancel = armDeadline(controller, 2000);

    cancel();
    vi.advanceTimersByTime(10_000);
    expect(controller.signal.aborted).toBe(false);
  });

  it('never aborts once cancelled during the grace period', () => {
    const controller = new AbortController();
    const cancel = armDeadline(controller, 2000);

    runLate(2000, 500);
    cancel();
    vi.advanceTimersByTime(10_000);
    expect(controller.signal.aborted).toBe(false);
  });
});
