import { describe, expect, it } from 'vitest';
import { retryAfterSeconds, retryWaitSeconds } from './retry';

const NOW = new Date('2026-12-14T14:00:00.000Z');

describe('retryAfterSeconds', () => {
  it('reads seconds', () => {
    expect(retryAfterSeconds('30', NOW)).toBe(30);
    expect(retryAfterSeconds(' 0 ', NOW)).toBe(0);
  });

  it('reads an HTTP date as the seconds until it', () => {
    expect(retryAfterSeconds('Mon, 14 Dec 2026 14:00:45 GMT', NOW)).toBe(45);
  });

  it('reads a date already past as no wait', () => {
    expect(retryAfterSeconds('Mon, 14 Dec 2026 13:00:00 GMT', NOW)).toBe(0);
  });

  it('reads nothing from a missing or unreadable header', () => {
    expect(retryAfterSeconds(null, NOW)).toBeNull();
    expect(retryAfterSeconds('soon', NOW)).toBeNull();
    expect(retryAfterSeconds('-5', NOW)).toBeNull();
  });
});

describe('retryWaitSeconds', () => {
  it('waits up to 60 seconds', () => {
    expect(retryWaitSeconds('60', NOW)).toBe(60);
  });

  it('does not wait longer than 60 seconds', () => {
    expect(retryWaitSeconds('61', NOW)).toBeNull();
    expect(retryWaitSeconds('300', NOW)).toBeNull();
  });

  it('does not wait without a Retry-After', () => {
    expect(retryWaitSeconds(null, NOW)).toBeNull();
  });
});
