import { describe, expect, it } from 'vitest';
import { PAY_SESSION_LONG_MAX_LENGTH, PAY_SESSION_MAX_LENGTH, presentsPayCredential } from './pay-session';

describe('presentsPayCredential', () => {
  const session = (length: number) => ({ 'd3pay-session': 'x'.repeat(length) });

  it('reads a session past 64 as none, unless the caller forwards the long cap', () => {
    expect(presentsPayCredential(session(PAY_SESSION_MAX_LENGTH), '/p')).toBe(true);
    expect(presentsPayCredential(session(PAY_SESSION_MAX_LENGTH + 1), '/p')).toBe(false);
    expect(
      presentsPayCredential(session(PAY_SESSION_MAX_LENGTH + 1), '/p', PAY_SESSION_LONG_MAX_LENGTH)
    ).toBe(true);
  });

  it('reads a session past the long cap as none', () => {
    expect(
      presentsPayCredential(session(PAY_SESSION_LONG_MAX_LENGTH + 1), '/p', PAY_SESSION_LONG_MAX_LENGTH)
    ).toBe(false);
  });
});
