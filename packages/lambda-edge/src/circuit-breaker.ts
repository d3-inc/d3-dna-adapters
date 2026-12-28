export interface CircuitBreakerOptions {
  /** Failed calls in a row before calls stop. */
  failuresToOpen: number;
  /** How long calls stay stopped before one is tried again, ms. */
  openForMs: number;
}

export const DEFAULT_CIRCUIT_BREAKER: CircuitBreakerOptions = { failuresToOpen: 5, openForMs: 30_000 };

/**
 * Stops the decision call after repeated failures, so a slow or dead endpoint holds no run for its timeout.
 * One per function instance: Lambda runs one request at a time in an instance, so each learns on its own.
 */
export class CircuitBreaker {
  private failuresInARow = 0;
  private openedAt = 0;

  constructor(private readonly options: CircuitBreakerOptions = DEFAULT_CIRCUIT_BREAKER) {}

  /** True while closed, and again once the open period has passed: the next call is the trial. */
  allowsCall(now: number): boolean {
    if (this.failuresInARow < this.options.failuresToOpen) return true;

    return now - this.openedAt >= this.options.openForMs;
  }

  recordSuccess(): void {
    this.failuresInARow = 0;
  }

  /** A failed trial opens it again at once, for a full period. */
  recordFailure(now: number): void {
    this.failuresInARow += 1;
    if (this.failuresInARow >= this.options.failuresToOpen) this.openedAt = now;
  }
}
