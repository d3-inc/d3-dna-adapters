import { configure, dispose } from '@logtape/logtape';
import { createLogRecorder, type LogRecorder } from '@logtape/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { edgeLogger } from '../logging/logger';
import { isTimeout, logPolicyCallFailure } from './policy-failure-log';

const TIMEOUT = new DOMException('This operation was aborted', 'AbortError');

describe('isTimeout', () => {
  it('is true only for an abort', () => {
    expect(isTimeout(TIMEOUT)).toBe(true);
    expect(isTimeout(new TypeError('fetch failed'))).toBe(false);
    expect(isTimeout(new Error('policy worker HTTP 503'))).toBe(false);
    expect(isTimeout('AbortError')).toBe(false);
    expect(isTimeout(null)).toBe(false);
  });
});

describe('logPolicyCallFailure', () => {
  let recorder: LogRecorder;
  const log = edgeLogger('test');

  beforeEach(async () => {
    recorder = createLogRecorder();
    await configure({
      reset: true,
      sinks: { recorder: recorder.sink },
      loggers: [
        { category: ['d3-edge'], lowestLevel: 'debug', sinks: ['recorder'] },
        { category: ['logtape', 'meta'], lowestLevel: 'warning', sinks: [] },
      ],
    });
  });

  afterEach(async () => {
    await dispose();
  });

  const levelOf = (err: unknown, request: { paying: boolean; failMode?: 'open' | 'closed' }) => {
    recorder.clear();
    logPolicyCallFailure(log, err, { failMode: undefined, ...request });
    expect(recorder.records).toHaveLength(1);
    expect(recorder.records[0].message.join('')).toBe('policy call failed');
    return recorder.records[0].level;
  };

  it('warns on a timeout the site serves through', () => {
    expect(levelOf(TIMEOUT, { paying: false })).toBe('warning');
    expect(levelOf(TIMEOUT, { paying: false, failMode: 'open' })).toBe('warning');
  });

  it('errors on a timeout that blocks the request', () => {
    expect(levelOf(TIMEOUT, { paying: true })).toBe('error');
    expect(levelOf(TIMEOUT, { paying: false, failMode: 'closed' })).toBe('error');
  });

  it('errors on any other failure, even one the site serves through', () => {
    expect(levelOf(new Error('policy worker HTTP 401 (revoked)'), { paying: false })).toBe('error');
    expect(levelOf(new TypeError('fetch failed'), { paying: false })).toBe('error');
  });

  it('keeps the facts it was given', () => {
    logPolicyCallFailure(log, TIMEOUT, { paying: false, failMode: 'open', elapsedMs: 2003 });
    expect(recorder.records[0].properties).toMatchObject({ err: TIMEOUT, paying: false, elapsedMs: 2003 });
  });
});
