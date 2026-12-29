import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = 'scripts/wordpress-affected.sh';
const TESTS = join(ROOT, 'wordpress/test');

/** The files a test names: beside itself, by import, or under /repo, where compose.yml mounts this repo. */
function filesNamedIn(path: string): string[] {
  const source = readFileSync(path, 'utf8');
  const beside = [...source.matchAll(/__DIR__ \. ['"]([^'"$]+)/g), ...source.matchAll(/\sfrom '(\.[^']+)'/g)];
  const mounted = [...source.matchAll(/\/repo\/([\w./-]+)/g)];
  return [
    ...beside.map(([, file]) => join(dirname(path), file)),
    ...mounted.map(([, file]) => join(ROOT, file)),
  ];
}

/** What the WordPress tests read outside wordpress/, through any chain of imports. */
function readOutsideWordpress(): string[] {
  const outside = new Set<string>();
  const queue = readdirSync(TESTS, { recursive: true, encoding: 'utf8' })
    .filter((name) => /\.(php|mjs|sh|yml)$/.test(name))
    .map((name) => join(TESTS, name));
  for (const path of queue) {
    for (const named of filesNamedIn(path)) {
      const file = relative(ROOT, named);
      if (file.startsWith('wordpress/') || outside.has(file)) continue;

      outside.add(file);
      if (file.endsWith('.mjs')) queue.push(named);
    }
  }

  return [...outside].sort();
}

describe('wordpress-affected.sh', () => {
  let repo: string;
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
      cwd: repo,
      stdio: 'pipe',
    });
  const commit = (file: string, text: string) => {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), text);
    git('add', '-A');
    git('commit', '-qm', file);
  };

  const affected = () =>
    execFileSync('bash', [SCRIPT], { cwd: repo, encoding: 'utf8', stdio: 'pipe' }).trim();
  /** Merges a branch into a main that has since changed WordPress, as GitHub does for a pull request. */
  const mergePullRequest = (change: () => void) => {
    git('checkout', '-qb', 'pull-request');
    change();
    git('checkout', '-q', 'main');
    commit('wordpress/merged-meanwhile.php', 'on main');
    git('merge', '-q', '--no-ff', '--no-edit', 'pull-request');
  };

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'wordpress-affected-'));
    git('init', '-qb', 'main');
    mkdirSync(join(repo, 'scripts'));
    copyFileSync(join(ROOT, SCRIPT), join(repo, SCRIPT));
    commit('wordpress/kept.php', 'base');
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  it.each(['lambda-edge/src/handler.ts', 'openresty/test/run.mjs', 'wordpress.md'])(
    'skips the jobs for %s, whatever main changed meanwhile',
    (file) => {
      mergePullRequest(() => commit(file, 'changed'));
      expect(affected()).toBe('false');
    }
  );

  it.each([
    'wordpress/d3-dna/boot.php',
    '.github/workflows/test.yml',
    '.gitattributes',
    SCRIPT,
    ...readOutsideWordpress().map((file) => (/\.\w+$/.test(file) ? file : `${file}/some.json`)),
  ])('runs them for %s', (file) => {
    // A changed script must still be one, so its change is a line added.
    const text = file === SCRIPT ? `${readFileSync(join(repo, SCRIPT), 'utf8')}# changed\n` : 'changed';
    mergePullRequest(() => commit(file, text));
    expect(affected()).toBe('true');
  });

  it('runs them for a file moved out of wordpress/', () => {
    commit('wordpress/old.php', 'moved');
    mergePullRequest(() => {
      git('mv', 'wordpress/old.php', 'old.php');
      git('commit', '-qm', 'move');
    });
    expect(affected()).toBe('true');
  });

  it('runs them on a commit that is no merge, whose parent is not the base', () => {
    commit('lambda-edge/src/handler.ts', 'changed');
    expect(affected()).toBe('true');
  });

  it('runs them when the base was not fetched', () => {
    mergePullRequest(() => commit('lambda-edge/src/handler.ts', 'changed'));
    const full = repo;
    repo = mkdtempSync(join(tmpdir(), 'wordpress-affected-'));
    git('clone', '-q', '--depth=1', `file://${full}`, '.');
    rmSync(full, { recursive: true, force: true });
    expect(affected()).toBe('true');
  });

  it('knows the files the tests read today', () => {
    expect(readOutsideWordpress()).toEqual([
      'openresty/test/mock-decision.mjs',
      'openresty/test/parity.json',
      'packages/protocol/src/vectors',
      'test/site-mcp.mjs',
    ]);
  });
});
