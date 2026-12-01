import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  MAX_WORKER_BYTES,
  WORKER_RELEASE,
  bundleProblem,
  loggerCallProblem,
  sizeProblem,
} from './worker-bundle.ts';

const LOGGER = "var log = edgeLogger('policy-client');\n";

const OK = {
  code: `var name = adapterNameOf('cloudflare', "${WORKER_RELEASE}");\n${LOGGER}log.error('policy call failed');\n`,
  inputs: [
    'packages/cloudflare-adapter/src/index.ts',
    'cloudflare-worker-single-file/src/console-logtape.ts',
  ],
};

describe('bundleProblem', () => {
  it('passes a bundle that installs nothing, imports nothing and names its release', () => {
    expect(bundleProblem(OK)).toBeUndefined();
  });

  it('refuses a bundle that reached a package', () => {
    const inputs = [...OK.inputs, 'node_modules/.pnpm/@logtape+logtape@2.4.2/dist/logger.js'];
    expect(bundleProblem({ ...OK, inputs })).toMatch(/reached a package.*logtape/);
  });

  it.each([
    ['a static import', "import { getLogger } from '@logtape/logtape';"],
    ['a dynamic import', "const logtape = await import('@logtape/logtape');"],
    ['a require', "const logtape = require('@logtape/logtape');"],
  ])('refuses a bundle left with %s', (_kind, statement) => {
    // The upload is one module: there is nothing for the import to load.
    expect(bundleProblem({ ...OK, code: `${statement}\n${OK.code}` })).toMatch(/still imports a module/);
  });

  it('refuses a bundle that names no build', () => {
    const code = OK.code.replace(`"${WORKER_RELEASE}"`, '__DNA_ADAPTER_VERSION__');
    expect(bundleProblem({ ...OK, code })).toMatch(/names no build/);
  });

  it('refuses a bundle that names another release', () => {
    const code = OK.code.replace(WORKER_RELEASE, '0.0.1');
    expect(bundleProblem({ ...OK, code })).toMatch(/does not name itself/);
  });
});

describe('loggerCallProblem', () => {
  it('passes the three calls the stand-in answers, on every logger the bundle declares', () => {
    const code =
      `${LOGGER}var log2 = edgeLogger('adapter-settings');\n` +
      "log.info('policy-call', { elapsedMs });\nlog2.warn(overflow);\nlog.error(`rejected: ${detail}`);\n";
    expect(loggerCallProblem(code)).toBeUndefined();
  });

  it.each([
    ['a level it lacks', "log.debug('payload', { payload });"],
    ['a child logger', "const child = log.getChild('mcp');"],
    ['a tagged template', 'log.info`policy-call ${action}`;'],
    ['the logger passed on', 'report(log);'],
  ])('refuses %s, which would throw on a request', (_kind, use) => {
    expect(loggerCallProblem(`${LOGGER}${use}\n`)).toMatch(/the stand-in does not answer/);
  });

  it('refuses a bundle whose loggers it cannot find, rather than pass having checked nothing', () => {
    expect(loggerCallProblem("getLogger(['d3-edge']).debug('x');\n")).toMatch(/declares no logger/);
  });
});

describe('sizeProblem', () => {
  it('passes a file inside the budget', () => {
    expect(sizeProblem('x'.repeat(MAX_WORKER_BYTES))).toBeUndefined();
  });

  it('refuses a file past it, by bytes rather than characters', () => {
    expect(sizeProblem('x'.repeat(MAX_WORKER_BYTES + 1))).toMatch(/over budget/);
    expect(sizeProblem('→'.repeat(MAX_WORKER_BYTES / 2))).toMatch(/over budget/);
  });

  it('passes the file this repo ships', () => {
    const worker = readFileSync(
      new URL('../cloudflare-worker-single-file/worker.js', import.meta.url),
      'utf8'
    );
    expect(sizeProblem(worker)).toBeUndefined();
  });
});
