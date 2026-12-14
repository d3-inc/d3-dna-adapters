import { describe, expect, it } from 'vitest';
import type { FetchLike } from './api';
import { apiErrorBody, EXAMPLE_CHECK_BODY, exampleCheckBody } from './fixtures';
import { runCli, type CliDeps } from './run';
import { CLI_VERSION } from './version';

interface Reply {
  status?: number;
  body?: string;
  headers?: Record<string, string>;
}

interface Call {
  url: string;
  init: RequestInit;
}

class Captured {
  readonly chunks: (string | Uint8Array)[] = [];
  isTTY = false;

  write(chunk: string | Uint8Array) {
    this.chunks.push(chunk);
    return true;
  }

  get text() {
    return this.chunks.map((c) => (typeof c === 'string' ? c : new TextDecoder().decode(c))).join('');
  }
}

function harness(
  replies: (Reply | Error)[],
  env: Record<string, string> = {},
  overrides: Partial<CliDeps> = {}
) {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  const stdout = new Captured();
  const stderr = new Captured();
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, init });
    const reply = replies[calls.length - 1];
    if (reply === undefined) throw new Error('no reply left');

    if (reply instanceof Error) throw reply;
    return new Response(reply.body ?? '', { status: reply.status ?? 200, headers: reply.headers });
  };

  const deps: CliDeps = {
    fetch,
    env,
    stdout,
    stderr,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    now: () => new Date('2026-12-14T14:00:00.000Z'),
    ...overrides,
  };
  const run = (...argv: string[]) => runCli(argv, deps);
  return { run, calls, sleeps, stdout, stderr };
}

const ok = (body = EXAMPLE_CHECK_BODY): Reply => ({ status: 200, body });

const refused = (status: number, code: string, message: string, headers?: Record<string, string>): Reply => ({
  status,
  body: apiErrorBody(code, message),
  headers,
});

const headerOf = (call: Call, name: string) => new Headers(call.init.headers).get(name);

describe('runCli exit codes', () => {
  it('exits 0 with no gate and prints the report', async () => {
    const { run, stdout, stderr } = harness([ok()]);
    expect(await run('check', 'example.com')).toBe(0);
    expect(stdout.text).toContain('Score: 80/100');
    expect(stderr.text).toBe('');
  });

  it('exits 0 when the score equals --min-score', async () => {
    const { run, stderr } = harness([ok()]);
    expect(await run('check', 'example.com', '--min-score', '80')).toBe(0);
    expect(stderr.text).toBe('');
  });

  it('exits 1 when the score is below --min-score, and says so on stderr', async () => {
    const { run, stdout, stderr } = harness([ok()]);
    expect(await run('check', 'example.com', '--min-score', '81')).toBe(1);
    expect(stdout.text).toContain('Score: 80/100');
    expect(stderr.text).toBe('dna: score 80 is below --min-score 81\n');
  });

  it('exits 0 on a null score with no gate', async () => {
    const body = exampleCheckBody((b) => {
      b.readiness.score = null;
    });
    const { run } = harness([ok(body)]);
    expect(await run('check', 'example.com')).toBe(0);
  });

  it('exits 2 on a null score with a gate', async () => {
    const body = exampleCheckBody((b) => {
      b.readiness.score = null;
    });
    const { run, stderr } = harness([ok(body)]);
    expect(await run('check', 'example.com', '--min-score', '0')).toBe(2);
    expect(stderr.text).toBe('dna: no score to hold against --min-score 0\n');
  });

  it('exits 0 for --help and --version, on stdout', async () => {
    const help = harness([]);
    expect(await help.run('--help')).toBe(0);
    expect(help.stdout.text).toContain('Usage: dna check <domain>');

    const version = harness([]);
    expect(await version.run('--version')).toBe(0);
    expect(version.stdout.text).toBe(`${CLI_VERSION}\n`);
  });

  it.each([[['check']], [['audit', 'example.com']], [['check', 'example.com', '--bogus']]])(
    'exits 2 with usage on stderr for %j, before any request',
    async (argv) => {
      const { run, calls, stdout, stderr } = harness([]);
      expect(await run(...argv)).toBe(2);
      expect(stderr.text).toContain('Usage: dna check <domain>');
      expect(stdout.text).toBe('');
      expect(calls).toHaveLength(0);
    }
  );

  it('exits 2 when the run itself throws', async () => {
    const limited = refused(429, 'rate_limited', 'Slow down.', { 'retry-after': '1' });
    const { run, stderr } = harness([limited], {}, { sleep: () => Promise.reject(new Error('sleep broke')) });
    expect(await run('check', 'example.com')).toBe(2);
    expect(stderr.text).toContain('dna: sleep broke\n');
  });
});

describe('runCli --fresh', () => {
  it('exits 2 without a key, before any request', async () => {
    const { run, calls, stderr } = harness([]);
    expect(await run('check', 'example.com', '--fresh')).toBe(2);
    expect(calls).toHaveLength(0);
    expect(stderr.text).toBe('dna: --fresh needs an API key: set D3_API_KEY\n');
  });

  it('asks for a fresh check with the key', async () => {
    const { run, calls } = harness([ok()], { D3_API_KEY: 'd3_k_test' });
    expect(await run('check', 'example.com', '--fresh')).toBe(0);
    expect(calls[0].url).toBe('https://api.d3.com/v1/check?domain=example.com&fresh=true');
    expect(headerOf(calls[0], 'authorization')).toBe('Bearer d3_k_test');
  });
});

describe('runCli request', () => {
  it('calls the HTTPS API with the User-Agent, a timeout, and no redirects', async () => {
    const { run, calls } = harness([ok()]);
    await run('check', 'example.com');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.d3.com/v1/check?domain=example.com');
    expect(headerOf(calls[0], 'user-agent')).toBe(`dna-cli/${CLI_VERSION} (+https://ai.d3.com/docs/cli)`);
    expect(calls[0].init.signal).toBeInstanceOf(AbortSignal);
    expect(calls[0].init.redirect).toBe('manual');
  });

  it('sends Authorization only when D3_API_KEY is set', async () => {
    const keyless = harness([ok()]);
    await keyless.run('check', 'example.com');
    expect(headerOf(keyless.calls[0], 'authorization')).toBeNull();

    const keyed = harness([ok()], { D3_API_KEY: 'd3_k_test' });
    await keyed.run('check', 'example.com');
    expect(headerOf(keyed.calls[0], 'authorization')).toBe('Bearer d3_k_test');
  });
});

describe('runCli API errors', () => {
  it.each([
    [refused(400, 'bad_domain', 'domain must be a public hostname, such as example.com.')],
    [refused(401, 'missing_key', 'Send your API key as Authorization: Bearer <key>.')],
    [refused(401, 'invalid_key', 'The API key is not valid.')],
    [refused(403, 'https_required', 'Use HTTPS.')],
    [refused(503, 'probe_unavailable', 'The check could not run just now. Try again in a minute.')],
  ])('exits 2 on %j with the API message on stderr', async (reply) => {
    const { run, stdout, stderr } = harness([reply]);
    expect(await run('check', 'example.com', '--json')).toBe(2);
    const { code, message } = JSON.parse(reply.body ?? '').error;
    expect(stderr.text).toBe(`dna: ${message} (${code})\n`);
    expect(stdout.text).toBe('');
  });

  it('exits 2 on a 500', async () => {
    const { run, stderr } = harness([{ status: 500, body: '' }]);
    expect(await run('check', 'example.com')).toBe(2);
    expect(stderr.text).toBe('dna: api.d3.com answered 500\n');
  });

  it('exits 2 on a 200 that is not JSON, such as an edge challenge page', async () => {
    const { run, stdout, stderr } = harness([
      { status: 200, body: '<!DOCTYPE html><title>Just a moment...' },
    ]);
    expect(await run('check', 'example.com', '--json')).toBe(2);
    expect(stdout.text).toBe('');
    expect(stderr.text).toBe('dna: api.d3.com answered 200 with a body that is not JSON\n');
  });

  it('exits 2 on a timeout', async () => {
    const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    const { run, stderr } = harness([timeout]);
    expect(await run('check', 'example.com')).toBe(2);
    expect(stderr.text).toBe('dna: api.d3.com did not answer within 60 seconds\n');
  });

  it('exits 2 on a network error, naming its cause', async () => {
    const error = new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND api.d3.com') });
    const { run, stderr } = harness([error]);
    expect(await run('check', 'example.com')).toBe(2);
    expect(stderr.text).toBe('dna: could not reach api.d3.com: getaddrinfo ENOTFOUND api.d3.com\n');
  });
});

describe('runCli rate limits', () => {
  it('waits a short Retry-After, retries once, and succeeds', async () => {
    const { run, calls, sleeps, stderr } = harness([
      refused(429, 'rate_limited', 'Try again in a minute.', { 'retry-after': '60' }),
      ok(),
    ]);
    expect(await run('check', 'example.com')).toBe(0);
    expect(calls).toHaveLength(2);
    expect(sleeps).toEqual([60_000]);
    expect(stderr.text).toBe('dna: Try again in a minute. (rate_limited) Retrying in 60 s.\n');
  });

  it('exits 2 when the retry is rate limited too', async () => {
    const limited = refused(429, 'rate_limited', 'Try again in a minute.', { 'retry-after': '5' });
    const { run, calls } = harness([limited, limited]);
    expect(await run('check', 'example.com')).toBe(2);
    expect(calls).toHaveLength(2);
  });

  it('exits 2 at once on a long Retry-After', async () => {
    const { run, calls, sleeps, stderr } = harness([
      refused(429, 'rate_limited', 'Try again in 300 seconds.', { 'retry-after': '300' }),
    ]);
    expect(await run('check', 'example.com')).toBe(2);
    expect(calls).toHaveLength(1);
    expect(sleeps).toEqual([]);
    expect(stderr.text).toBe('dna: Try again in 300 seconds. (rate_limited)\n');
  });

  it('exits 2 at once on a 429 with no Retry-After', async () => {
    const { run, calls } = harness([refused(429, 'rate_limited', 'Slow down.')]);
    expect(await run('check', 'example.com')).toBe(2);
    expect(calls).toHaveLength(1);
  });
});

describe('runCli output', () => {
  it('writes the body byte for byte with --json', async () => {
    const body = `${EXAMPLE_CHECK_BODY.replace('"example.com"', '"exämple.com"')}\n`;
    const { run, stdout } = harness([ok(body)]);
    expect(await run('check', 'example.com', '--json')).toBe(0);
    expect(stdout.chunks).toHaveLength(1);
    expect(stdout.chunks[0]).toEqual(new TextEncoder().encode(body));
  });

  it('still gates on the score with --json', async () => {
    const { run } = harness([ok()]);
    expect(await run('check', 'example.com', '--json', '--min-score', '90')).toBe(1);
  });

  it('prints a reason code it does not know as the code', async () => {
    const body = exampleCheckBody((b) => {
      b.readiness.checks[2].reason = 'sitemap_on_fire';
    });
    const { run, stdout } = harness([ok(body)]);
    await run('check', 'example.com');
    expect(stdout.text).toContain('Can find    fail  sitemap_on_fire');
  });

  it('colours a terminal', async () => {
    const { run, stdout } = harness([ok()]);
    stdout.isTTY = true;
    await run('check', 'example.com');
    expect(stdout.text).toContain('\u001b[');
  });

  it('prints no colour on a terminal when NO_COLOR is set', async () => {
    const { run, stdout } = harness([ok()], { NO_COLOR: '1' });
    stdout.isTTY = true;
    await run('check', 'example.com');
    expect(stdout.text).not.toContain('\u001b');
  });

  it('prints no colour through a pipe', async () => {
    const { run, stdout } = harness([ok()]);
    await run('check', 'example.com');
    expect(stdout.text).not.toContain('\u001b');
  });
});

describe('runCli --fix', () => {
  it('prints the prompt instead of the report and exits 0', async () => {
    const { run, stdout, stderr } = harness([ok()]);
    expect(await run('check', 'example.com', '--fix')).toBe(0);
    expect(stdout.text).toMatch(/^Make this site pass the DNA agent readiness check\.\n/);
    expect(stdout.text).not.toContain('Ready:');
    expect(stderr.text).toBe('');
  });

  it('prints no colour on a terminal', async () => {
    const { run, stdout } = harness([ok()], { FORCE_COLOR: '1' });
    stdout.isTTY = true;
    await run('check', 'example.com', '--fix');
    expect(stdout.text).not.toContain('\u001b');
  });

  it('still gates on the score', async () => {
    const { run, stderr } = harness([ok()]);
    expect(await run('check', 'example.com', '--fix', '--min-score', '81')).toBe(1);
    expect(stderr.text).toBe('dna: score 80 is below --min-score 81\n');
  });

  it('asks for a fresh check to verify when D3_API_KEY is set', async () => {
    const { run, stdout } = harness([ok()], { D3_API_KEY: 'd3_k_test' });
    await run('check', 'example.com', '--fix');
    expect(stdout.text).toContain('npx @d3-inc/dna check example.com --fresh\n');
  });

  it('prints one line when the site already passes', async () => {
    const body = exampleCheckBody((b) => {
      b.readiness.checks[2] = { id: 'find', state: 'pass', reason: null };
    });
    const { run, stdout } = harness([ok(body)]);
    expect(await run('check', 'example.com', '--fix')).toBe(0);
    expect(stdout.text).toBe('example.com already passes the DNA agent readiness check.\n');
  });

  it('exits 2 with --json, before any request', async () => {
    const { run, calls, stdout, stderr } = harness([]);
    expect(await run('check', 'example.com', '--json', '--fix')).toBe(2);
    expect(stderr.text).toContain('dna: Use --json or --fix, not both\n');
    expect(stdout.text).toBe('');
    expect(calls).toHaveLength(0);
  });
});
