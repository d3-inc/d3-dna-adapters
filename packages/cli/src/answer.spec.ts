import { describe, expect, it } from 'vitest';
import { apiErrorMessage, classifyAnswer } from './answer';
import { apiErrorBody, EXAMPLE_CHECK_BODY, exampleCheckBody } from './fixtures';

const bytesOf = (text: string) => new TextEncoder().encode(text);

const answer = (status: number, body: string, retryAfter: string | null = null) => ({
  status,
  retryAfter,
  bytes: bytesOf(body),
});

describe('classifyAnswer', () => {
  it('reads a check from a 200', () => {
    const outcome = classifyAnswer(answer(200, EXAMPLE_CHECK_BODY));
    expect(outcome.kind).toBe('checked');
    expect(outcome.kind === 'checked' && outcome.body.readiness.score).toBe(80);
  });

  it('keeps the bytes it was given', () => {
    const given = answer(200, EXAMPLE_CHECK_BODY);
    const outcome = classifyAnswer(given);
    expect(outcome.kind === 'checked' && outcome.bytes).toBe(given.bytes);
  });

  it('fails a 200 whose body is not JSON', () => {
    expect(classifyAnswer(answer(200, '<html>Just a moment...</html>'))).toEqual({
      kind: 'failed',
      message: 'api.d3.com answered 200 with a body that is not JSON',
    });
  });

  it('fails a 200 whose JSON is not a check', () => {
    expect(classifyAnswer(answer(200, '{"ok":true}'))).toEqual({
      kind: 'failed',
      message: 'api.d3.com answered 200 with a body this version of dna cannot read',
    });
  });

  it.each([
    [400, 'bad_domain', 'domain must be a public hostname, such as example.com.'],
    [401, 'missing_key', 'Send your API key as Authorization: Bearer <key>.'],
    [401, 'invalid_key', 'The API key is not valid.'],
    [403, 'https_required', 'Use HTTPS.'],
    [503, 'probe_unavailable', 'The check could not run just now. Try again in a minute.'],
  ])('fails a %i with the API message and code (%s)', (status, code, message) => {
    expect(classifyAnswer(answer(status, apiErrorBody(code, message)))).toEqual({
      kind: 'failed',
      message: `${message} (${code})`,
    });
  });

  it('fails an error page that is not JSON by its status', () => {
    expect(classifyAnswer(answer(502, '<html>Bad gateway</html>'))).toEqual({
      kind: 'failed',
      message: 'api.d3.com answered 502',
    });
  });

  it('fails a 500 with an empty body by its status', () => {
    expect(classifyAnswer(answer(500, ''))).toEqual({ kind: 'failed', message: 'api.d3.com answered 500' });
  });

  it('fails a redirect rather than follow it', () => {
    expect(classifyAnswer(answer(301, ''))).toEqual({ kind: 'failed', message: 'api.d3.com answered 301' });
  });

  it('marks a 429 as rate limited, with its Retry-After', () => {
    const body = apiErrorBody('rate_limited', 'Try again in a minute.');
    expect(classifyAnswer(answer(429, body, '60'))).toEqual({
      kind: 'rate_limited',
      retryAfter: '60',
      message: 'Try again in a minute. (rate_limited)',
    });
  });

  it('reads a check with a null score', () => {
    const body = exampleCheckBody((b) => {
      b.readiness.score = null;
    });
    const outcome = classifyAnswer(answer(200, body));
    expect(outcome.kind === 'checked' && outcome.body.readiness.score).toBeNull();
  });
});

describe('apiErrorMessage', () => {
  it('reads no message from a body without error.code and error.message', () => {
    expect(apiErrorMessage(null)).toBeNull();
    expect(apiErrorMessage({ error: 'nope' })).toBeNull();
    expect(apiErrorMessage({ error: { code: 'x' } })).toBeNull();
    expect(apiErrorMessage({ message: 'x', code: 'y' })).toBeNull();
  });

  it('drops terminal control characters from the message', () => {
    expect(apiErrorMessage({ error: { code: 'x', message: 'a\u001b[2Jb' } })).toBe('a[2Jb (x)');
  });
});
