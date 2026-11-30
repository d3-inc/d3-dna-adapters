import { describe, expect, it } from 'vitest';
import { PAY_SESSION_MAX_LENGTH, presentsPayCredential } from './pay-session';

describe('presentsPayCredential', () => {
  const session = (length: number) => ({ 'd3pay-session': 'x'.repeat(length) });

  it('reads a session up to its cap, and one past it as none', () => {
    expect(presentsPayCredential(session(PAY_SESSION_MAX_LENGTH), '/p')).toBe(true);
    expect(presentsPayCredential(session(PAY_SESSION_MAX_LENGTH + 1), '/p')).toBe(false);
  });

  it('reads a session longer than a build before long-credentials forwards', () => {
    expect(presentsPayCredential(session(65), '/p')).toBe(true);
  });
});
