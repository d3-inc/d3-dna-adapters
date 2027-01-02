import { describe, expect, it } from 'vitest';
import { exitCodeFor, minScoreMessage } from './exit';

describe('exitCodeFor', () => {
  it('exits 0 with no gate, whatever the score', () => {
    expect(exitCodeFor(0, null)).toBe(0);
    expect(exitCodeFor(null, null)).toBe(0);
  });

  it('exits 0 when the score meets the gate exactly', () => {
    expect(exitCodeFor(80, 80)).toBe(0);
  });

  it('exits 0 above the gate', () => {
    expect(exitCodeFor(100, 80)).toBe(0);
  });

  it('exits 1 below the gate', () => {
    expect(exitCodeFor(79, 80)).toBe(1);
  });

  it('exits 2 when a gate is set and there is no score', () => {
    expect(exitCodeFor(null, 80)).toBe(2);
    expect(exitCodeFor(null, 0)).toBe(2);
  });
});

describe('minScoreMessage', () => {
  it('says nothing with no gate or a score that meets it', () => {
    expect(minScoreMessage(10, null)).toBeNull();
    expect(minScoreMessage(80, 80)).toBeNull();
  });

  it('names the score and the gate it missed', () => {
    expect(minScoreMessage(79, 80)).toBe('score 79 is below --min-score 80');
  });

  it('says there is no score to hold against the gate', () => {
    expect(minScoreMessage(null, 80)).toBe('no score to hold against --min-score 80');
  });
});
