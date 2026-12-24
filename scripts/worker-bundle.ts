// What the generated Worker bundle must be true of, apart from its content.
// Each of these is a way the build passes every other check and the upload still
// fails or misbehaves, so each is a refusal rather than a warning.
import { createHash } from 'node:crypto';
import { bakedNameProblem } from './release.ts';

/**
 * The newest Cloudflare adapter release the bundle's source holds. Raise it in
 * the change that prepares a release: publish refuses a tag it does not match.
 * Never raise it ahead of a release, since the policy worker grants a version's
 * features to every build that names it.
 */
export const WORKER_RELEASE = '0.14.0';

/** What esbuild bakes in where the version goes, before the build is hashed. */
export const VERSION_SENTINEL = '0.0.0-bundle-version';

/**
 * The version worker.js names: the release, plus build metadata that changes
 * with every byte of the bundle. Build metadata does not count in version
 * order, so the bundle gets the release's features, never a later one's, and a
 * bundle built between releases is told apart from the published adapter.
 */
export function bundleVersion(codeWithSentinel: string, release = WORKER_RELEASE): string {
  const digest = createHash('sha256').update(codeWithSentinel).digest('hex').slice(0, 12);
  return `${release}+bundle.${digest}`;
}

/** Puts the version in place of the sentinel esbuild baked in. */
export function nameBundle(codeWithSentinel: string, version: string): string {
  return codeWithSentinel.replaceAll(JSON.stringify(VERSION_SENTINEL), JSON.stringify(version));
}

/**
 * Why a release must not publish with this bundle, or undefined when it may. A
 * prerelease leaves the bundle on the last release.
 */
export function releaseMismatch(
  tag: { version: string; prerelease: boolean },
  release = WORKER_RELEASE
): string | undefined {
  const tagVersion = tag.version;
  return tag.prerelease || tagVersion === release
    ? undefined
    : `worker.js names release ${release}, not ${tagVersion}: raise WORKER_RELEASE in scripts/worker-bundle.ts and run \`pnpm generate:worker\``;
}

/**
 * An AI agent installs worker.js by writing the whole file out, so its size is
 * a cost paid on every install. The budget stops a dependency arriving unnoticed.
 */
export const MAX_WORKER_BYTES = 128 * 1024;

/** The logger calls src/console-logtape.ts answers. */
const LOGGER_CALLS = ['info', 'warn', 'error'];

const LOGGER_DECLARATION = /\b(?:var|let|const)\s+(\w+)\s*=\s*edgeLogger\(/g;

export interface WorkerBundle {
  code: string;
  /** The version the bundle must name. */
  version: string;
  /** Every file esbuild read, as its metafile names them. */
  inputs: readonly string[];
}

/** Why this bundle must not be written, or undefined when it may be. */
export function bundleProblem({ code, version, inputs }: WorkerBundle): string | undefined {
  // One uploaded module installs nothing. LogTape is aliased away, so anything
  // still reached through node_modules is a package the upload would inline whole.
  const dependency = inputs.find((input) => input.includes('node_modules'));
  if (dependency !== undefined) return `the bundle reached a package: ${dependency}`;

  // esbuild leaves an import it was told to keep external, and the upload has no second module.
  if (/^\s*import\b/m.test(code) || /\b(?:import|require)\(/.test(code)) {
    return 'the bundle still imports a module';
  }

  return bakedNameProblem('worker.js', version, code) ?? loggerCallProblem(code);
}

/**
 * The stand-in logger has three methods where LogTape's has dozens. A call to
 * any other would throw on a customer's request path, so the build is refused
 * until src/console-logtape.ts answers it.
 */
export function loggerCallProblem(code: string): string | undefined {
  const loggers = [...code.matchAll(LOGGER_DECLARATION)].map((match) => match[1]);
  if (loggers.length === 0) return 'the bundle declares no logger, so this check read nothing';

  for (const logger of loggers) {
    const uses = code.matchAll(new RegExp(`\\b${logger}\\b(?!\\s*=\\s*edgeLogger\\()(.{0,24})`, 'g'));
    for (const [, after] of uses) {
      const call = /^\.(\w+)\(/.exec(after)?.[1];
      if (call === undefined || !LOGGER_CALLS.includes(call)) {
        return `the bundle uses its logger as \`${logger}${after.trimEnd()}\`, which the stand-in does not answer`;
      }
    }
  }

  return undefined;
}

/** Why this finished file must not be written, or undefined when it may be. */
export function sizeProblem(source: string): string | undefined {
  const bytes = Buffer.byteLength(source, 'utf8');
  return bytes > MAX_WORKER_BYTES ? `over budget: ${sizeReport(source)}` : undefined;
}

export function sizeReport(source: string): string {
  const bytes = Buffer.byteLength(source, 'utf8');
  const percent = ((bytes / MAX_WORKER_BYTES) * 100).toFixed(1);
  return `${bytes} bytes, ${percent}% of the ${MAX_WORKER_BYTES}-byte budget`;
}
