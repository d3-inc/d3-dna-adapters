import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { compareAdapterVersions, parseAdapterName } from '../packages/protocol/src/adapter/adapter-name.ts';
import {
  MAX_WORKER_BYTES,
  VERSION_SENTINEL,
  WORKER_RELEASE,
  bundleProblem,
  bundleVersion,
  nameBundle,
  releaseMismatch,
  loggerCallProblem,
  sizeProblem,
} from './worker-bundle.ts';

const LOGGER = "var log = edgeLogger('policy-client');\n";

const VERSION = `${WORKER_RELEASE}+bundle.0123456789ab`;

const OK = {
  code: `var name = adapterNameOf('cloudflare', "${VERSION}");\n${LOGGER}log.error('policy call failed');\n`,
  version: VERSION,
  inputs: ['packages/cloudflare-adapter/src/index.ts', 'cloudflare-worker-bundle/src/console-logtape.ts'],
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
    const code = OK.code.replace(`"${VERSION}"`, '__DNA_ADAPTER_VERSION__');
    expect(bundleProblem({ ...OK, code })).toMatch(/names no build/);
  });

  it('refuses a bundle that names another release', () => {
    const code = OK.code.replace(VERSION, '0.0.1');
    expect(bundleProblem({ ...OK, code })).toMatch(/does not name itself/);
  });
});

describe('bundleVersion', () => {
  const built = `var name = adapterNameOf('cloudflare', ${JSON.stringify(VERSION_SENTINEL)});`;

  it('names the release, with build metadata the policy worker orders as that release', () => {
    const version = bundleVersion(built);
    const name = parseAdapterName(`cloudflare:${version}`);

    expect(version).toMatch(new RegExp(`^${WORKER_RELEASE.replaceAll('.', '\\.')}\\+bundle\\.[0-9a-f]{12}$`));
    expect(name).toEqual({ type: 'cloudflare', version });
    expect(compareAdapterVersions(version, WORKER_RELEASE)).toBe(0);
  });

  it('changes when any byte of the build changes, and only then', () => {
    expect(bundleVersion(built)).toBe(bundleVersion(built));
    expect(bundleVersion(`${built}\n`)).not.toBe(bundleVersion(built));
  });

  it('puts the version in place of the sentinel', () => {
    const version = bundleVersion(built);
    expect(nameBundle(built, version)).toBe(`var name = adapterNameOf('cloudflare', "${version}");`);
  });
});

describe('releaseMismatch', () => {
  it('lets the release WORKER_RELEASE names publish, and any prerelease', () => {
    expect(releaseMismatch({ version: WORKER_RELEASE, prerelease: false })).toBeUndefined();
    expect(releaseMismatch({ version: '9.9.9-next.1', prerelease: true })).toBeUndefined();
  });

  it('refuses a release the bundle does not name', () => {
    expect(releaseMismatch({ version: '9.9.9', prerelease: false })).toMatch(
      /names release .*, not 9\.9\.9: raise WORKER_RELEASE/
    );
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
    const worker = readFileSync(new URL('../cloudflare-worker-bundle/worker.js', import.meta.url), 'utf8');
    expect(sizeProblem(worker)).toBeUndefined();
  });
});
