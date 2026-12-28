import { describe, expect, it } from 'vitest';
import { CircuitBreaker } from './circuit-breaker';

const options = { failuresToOpen: 3, openForMs: 1_000 };

function failedTimes(breaker: CircuitBreaker, times: number, now: number): void {
  for (let i = 0; i < times; i += 1) breaker.recordFailure(now);
}

describe('CircuitBreaker', () => {
  it('allows calls until the failures in a row reach the limit', () => {
    const breaker = new CircuitBreaker(options);
    failedTimes(breaker, 2, 0);

    expect(breaker.allowsCall(0)).toBe(true);
  });

  it('stops calls once the limit is reached, for the open period', () => {
    const breaker = new CircuitBreaker(options);
    failedTimes(breaker, 3, 0);

    expect(breaker.allowsCall(1)).toBe(false);
    expect(breaker.allowsCall(999)).toBe(false);
  });

  it('allows a trial call once the open period has passed', () => {
    const breaker = new CircuitBreaker(options);
    failedTimes(breaker, 3, 0);

    expect(breaker.allowsCall(1_000)).toBe(true);
  });

  it('stops calls for another full period when the trial fails', () => {
    const breaker = new CircuitBreaker(options);
    failedTimes(breaker, 3, 0);
    breaker.recordFailure(1_000);

    expect(breaker.allowsCall(1_999)).toBe(false);
    expect(breaker.allowsCall(2_000)).toBe(true);
  });

  it('closes on a success, and counts failures from zero again', () => {
    const breaker = new CircuitBreaker(options);
    failedTimes(breaker, 3, 0);
    breaker.recordSuccess();
    failedTimes(breaker, 2, 1_000);

    expect(breaker.allowsCall(1_000)).toBe(true);
  });

  it('does not count failures that a success separates', () => {
    const breaker = new CircuitBreaker(options);
    failedTimes(breaker, 2, 0);
    breaker.recordSuccess();
    failedTimes(breaker, 2, 0);

    expect(breaker.allowsCall(0)).toBe(true);
  });
});
