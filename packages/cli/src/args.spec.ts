import { describe, expect, it } from 'vitest';
import { parseCliArgs, parseMinScore } from './args';

describe('parseCliArgs', () => {
  it('reads a check with every flag', () => {
    expect(parseCliArgs(['check', 'example.com', '--min-score', '80', '--json', '--fresh'])).toEqual({
      kind: 'check',
      domain: 'example.com',
      minScore: 80,
      json: true,
      fresh: true,
      fix: false,
    });
  });

  it('reads a bare check with no gate', () => {
    expect(parseCliArgs(['check', 'example.com'])).toEqual({
      kind: 'check',
      domain: 'example.com',
      minScore: null,
      json: false,
      fresh: false,
      fix: false,
    });
  });

  it('reads --fix', () => {
    expect(parseCliArgs(['check', 'example.com', '--fix', '--min-score', '80'])).toMatchObject({
      fix: true,
      json: false,
      minScore: 80,
    });
  });

  it('takes --min-score=80 as well as --min-score 80', () => {
    expect(parseCliArgs(['check', 'example.com', '--min-score=80'])).toMatchObject({ minScore: 80 });
  });

  it('answers --help and --version before anything else', () => {
    expect(parseCliArgs(['--help'])).toEqual({ kind: 'help' });
    expect(parseCliArgs(['-h'])).toEqual({ kind: 'help' });
    expect(parseCliArgs(['check', 'example.com', '--version'])).toEqual({ kind: 'version' });
    expect(parseCliArgs(['-v'])).toEqual({ kind: 'version' });
  });

  it.each([
    [[], 'Name a command'],
    [['audit', 'example.com'], 'Unknown command: audit'],
    [['check'], 'Name the domain'],
    [['check', ' '], 'Name the domain'],
    [['check', 'a.com', 'b.com'], 'Unexpected argument: b.com'],
    [['check', 'example.com', '--bogus'], "Unknown option '--bogus'"],
    [['check', 'example.com', '--min-score'], 'min-score'],
    [['check', 'example.com', '--min-score', '101'], '--min-score takes a whole number from 0 to 100'],
    [['check', 'example.com', '--json=yes'], 'json'],
    [['check', 'example.com', '--json', '--fix'], 'Use --json or --fix, not both'],
  ])('refuses %j', (argv, message) => {
    const command = parseCliArgs(argv);
    expect(command.kind).toBe('usage_error');
    expect(command.kind === 'usage_error' && command.message).toContain(message);
  });
});

describe('parseMinScore', () => {
  it.each([
    ['0', 0],
    ['80', 80],
    ['100', 100],
  ])('takes %s', (raw, score) => {
    expect(parseMinScore(raw)).toBe(score);
  });

  it.each(['101', '-1', '80.5', '1e2', '', ' 80', 'eighty', '0x50'])('refuses %j', (raw) => {
    expect(parseMinScore(raw)).toBeNull();
  });
});
