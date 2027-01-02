import { describe, expect, it } from 'vitest';
import { paintWith, useColour } from './colour';

describe('useColour', () => {
  it('colours a terminal and not a pipe', () => {
    expect(useColour(true, {})).toBe(true);
    expect(useColour(false, {})).toBe(false);
  });

  it('turns colour off for NO_COLOR', () => {
    expect(useColour(true, { NO_COLOR: '1' })).toBe(false);
  });

  it('ignores an empty NO_COLOR', () => {
    expect(useColour(true, { NO_COLOR: '' })).toBe(true);
  });

  it('turns colour on for FORCE_COLOR, even through a pipe', () => {
    expect(useColour(false, { FORCE_COLOR: '1' })).toBe(true);
    expect(useColour(false, { FORCE_COLOR: '' })).toBe(true);
    expect(useColour(false, { FORCE_COLOR: 'true' })).toBe(true);
  });

  it('turns colour off for FORCE_COLOR=0 or false, even on a terminal', () => {
    expect(useColour(true, { FORCE_COLOR: '0' })).toBe(false);
    expect(useColour(true, { FORCE_COLOR: 'false' })).toBe(false);
  });

  it('lets FORCE_COLOR win over NO_COLOR', () => {
    expect(useColour(false, { FORCE_COLOR: '1', NO_COLOR: '1' })).toBe(true);
  });
});

describe('paintWith', () => {
  it('wraps text in an ANSI style when colour is on', () => {
    expect(paintWith(true)('fail', 'red')).toBe('\u001b[31mfail\u001b[0m');
  });

  it('leaves text alone when colour is off', () => {
    expect(paintWith(false)('fail', 'red')).toBe('fail');
  });
});
