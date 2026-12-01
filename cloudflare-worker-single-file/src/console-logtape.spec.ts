import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type * as EdgeLogging from '../../packages/protocol/src/logging/logger';

const LOGGER = fileURLToPath(new URL('../../packages/protocol/src/logging/logger.ts', import.meta.url));

const STAND_IN = fileURLToPath(new URL('./console-logtape.ts', import.meta.url));

const CONSOLE_METHODS = ['debug', 'info', 'warn', 'error'] as const;

type ConsoleLine = [method: string, ...args: unknown[]];

let scratch: string;
let withLogTape: typeof EdgeLogging;
let withStandIn: typeof EdgeLogging;

// The protocol's logger module, bundled once as the SDK runs it and once as worker.js does.
async function bundledLogger(name: string, alias: Record<string, string>): Promise<typeof EdgeLogging> {
  const outfile = join(scratch, `${name}.mjs`);
  const bundle = await build({ entryPoints: [LOGGER], bundle: true, write: false, format: 'esm', alias });
  writeFileSync(outfile, bundle.outputFiles[0].text);
  return (await import(/* @vite-ignore */ pathToFileURL(outfile).href)) as typeof EdgeLogging;
}

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'console-logtape-'));
  withLogTape = await bundledLogger('logtape', {});
  withStandIn = await bundledLogger('stand-in', { '@logtape/logtape': STAND_IN });
});

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

afterEach(() => vi.restoreAllMocks());

const configured = Symbol.for('@d3-inc/d3-dna-protocol/loggingConfigured');

function linesWritten(logging: typeof EdgeLogging, write: (log: Calls) => void): ConsoleLine[] {
  const lines: ConsoleLine[] = [];
  for (const method of CONSOLE_METHODS) {
    vi.spyOn(console, method).mockImplementation((...args) => void lines.push([method, ...args]));
  }

  // configureEdgeLogging runs once per isolate, so each run here clears its mark first.
  Reflect.deleteProperty(globalThis, configured);
  logging.configureEdgeLogging();
  write(logging.edgeLogger('cloudflare-adapter') as unknown as Calls);
  vi.restoreAllMocks();
  return lines;
}

type Log = (message: string, properties?: Record<string, unknown>) => void;

interface Calls {
  info: Log;
  warn: Log;
  error: Log;
}

// Every shape of call packages/protocol and packages/cloudflare-adapter make.
function adapterCalls(log: Calls): void {
  const err = new Error('The operation was aborted', { cause: new Error('socket closed') });
  err.name = 'AbortError';
  log.info('policy-call', { elapsedMs: 12, action: 'pass' });
  log.error('policy call failed', { err, elapsedMs: 500, paying: false });
  log.error('response report failed', { err });
  log.error('policy call rejected: policy worker HTTP 401 (unknown-key) — check DNA_API_KEY / key status');
  log.warn(
    'DNA_EXCLUDE_HEADERS lists 65 names, past the 64 DNA is sent: it reads any header a request lacks'
  );
}

describe('console-logtape', () => {
  it('writes the lines LogTape writes, through the console methods LogTape uses', () => {
    const expected = linesWritten(withLogTape, adapterCalls);
    expect(expected.map(([method]) => method)).toEqual(['info', 'error', 'error', 'error', 'warn']);
    expect(expected[0][1]).toBe('d3-edge·cloudflare-adapter policy-call {"elapsedMs":12,"action":"pass"}');
    expect(linesWritten(withStandIn, adapterCalls)).toEqual(expected);
  });

  it('writes nothing once logging is silenced, as LogTape does', () => {
    const silenced = (logging: typeof EdgeLogging) =>
      linesWritten(logging, (log) => {
        logging.silenceEdgeLogging();
        adapterCalls(log);
      });
    expect(silenced(withLogTape)).toEqual([]);
    expect(silenced(withStandIn)).toEqual([]);
  });

  it('writes a brace in a message as it is, where LogTape substitutes a property', () => {
    // The one difference. No message the adapter writes holds a brace, unless DNA's own error reason does.
    const braced = (log: Calls) => log.error('policy call rejected: policy worker HTTP 401 ({reason})');
    expect(linesWritten(withStandIn, braced)[0][1]).toContain('({reason})');
    expect(linesWritten(withLogTape, braced)[0][1]).toContain('(undefined)');
  });
});
