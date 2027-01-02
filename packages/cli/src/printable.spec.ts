import { describe, expect, it } from 'vitest';
import { printable } from './printable';

describe('printable', () => {
  it('keeps ordinary text, Unicode included', () => {
    expect(printable('GPTBot, Claude-Web, bücher.de 🤖')).toBe('GPTBot, Claude-Web, bücher.de 🤖');
  });

  it('drops an escape sequence introducer, so a site cannot drive the terminal', () => {
    expect(printable('Evil\u001b]0;pwned\u0007Bot')).toBe('Evil]0;pwnedBot');
  });

  it('drops newlines, carriage returns and tabs', () => {
    expect(printable('a\nb\rc\td')).toBe('abcd');
  });

  it('drops DEL and the C1 controls', () => {
    expect(printable('a\u007fb\u009bc')).toBe('abc');
  });

  it('drops bidirectional overrides', () => {
    expect(printable('a‮b⁦c')).toBe('abc');
  });
});
