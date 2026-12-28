# Dependencies upkeep

> Owned by AI agents (weekly doma-ai dependencies-upkeep task). Humans may edit too. Instructions + memory for future upkeep runs.

Read `CLAUDE.md` first: this repo ships SDKs and pasted recipes that run on customers' sites, so a dependency
change must never change what an installed site runs without a reviewer seeing it.

## Toolchain

| Tool                      | Version                            | Pinned in                                                                                                       |
| ------------------------- | ---------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| pnpm                      | 10.34.10                           | `package.json` `packageManager` (CI `pnpm/action-setup` reads it; corepack locally)                             |
| Node (CI)                 | 22 (test, release-wordpress)       | `.github/workflows/*.yml` `node-version` — floating major, no `.nvmrc` / `engines`                              |
| Node (CI)                 | 24 (publish, registry-check)       | same                                                                                                            |
| `@types/node`             | ^26.6.12                           | root + `packages/vercel-middleware` (ahead of the CI Node majors; deliberate or not, it has not caused trouble) |
| TypeScript                | ^6.0.3                             | root + every package                                                                                            |
| esbuild                   | 0.28.2 (exact)                     | root; builds `cloudflare-snippet/snippet.js` and `cloudflare-worker-bundle/worker.js`                           |
| miniflare                 | 5.20260801.1-alpha (exact)         | root; same build `@cloudflare/vitest-pool-workers@0.20.3` ships                                                 |
| Caddy                     | 2.11.7 / 2.11.8 (sha512)           | `.github/workflows/test.yml` matrix + `caddy/README.md`                                                         |
| OpenResty, nginx, WP, PHP | Docker images by digest            | `openresty/test/run.sh`, `nginx-auth-request/test/run.sh`, `wordpress/test/run.sh`                              |
| GitHub Actions            | pinned by SHA with version comment | `.github/workflows/*.yml`                                                                                       |

Layout: pnpm workspace `packages/*` (`protocol`, `cloudflare-adapter`, `vercel-middleware`, all published to npm).
`cloudflare-worker/` is a customer template with its own `package.json` and **no lockfile**; it is not in the
workspace. No private registries.

## How to verify

```sh
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
pnpm install --frozen-lockfile
pnpm check:snippet && pnpm check:worker && pnpm format:check && pnpm lint && pnpm typecheck && pnpm test && pnpm build
git fetch origin main
node scripts/check-proven-mechanisms.ts origin/main
node scripts/check-recipe-versions.ts origin/main
pnpm audit
```

All run offline-ish with no services (`pnpm test` boots workerd through miniflare). Not run by the upkeep agent:
the `caddy`, `openresty`, `nginx` and `wordpress` CI jobs (Docker / Caddy binaries) — CI runs them on the PR.
Baseline 2026-12-28: all gates green; 303 root + 825 protocol + 110 vercel + 197 cloudflare tests; `pnpm audit`
1 critical (vite 8.3.5, GHSA-p4f5-76q4-ffq7), cleared on the branch.

The gates are independent, so run them side by side: the static checks and `build` first, then the four test suites
(`pnpm exec vitest run` and `pnpm -C packages/<name> test`). About 35 s in total on 6 cores (2026-12-28).

## Update policy

- **Dev dependencies** (root and packages): patch + minor auto-bumped together; exact pins stay exact, caret
  ranges get their floor raised.
- **Runtime dependencies of published packages** (`@logtape/logtape` in protocol, `@vercel/functions` in
  vercel-middleware): refresh the lockfile only, **keep the published range**. Raising the floor changes what
  every customer install resolves. Change it only for a fix the SDK needs, in a reviewed PR.
- **`check:snippet` / `check:worker` must stay green without regenerating.** If a bump (esbuild, logtape,
  protocol deps) changes `snippet.js` or `worker.js`, that is a change to pasted recipes: do not regenerate in
  the upkeep PR — defer it and report, since a changed recipe needs a version bump (`check-recipe-versions`).
- **Report-only:** `cloudflare-worker/package.json` (customer template, range read by installs we cannot
  upgrade), Caddy versions and Docker image digests in CI (each is a "deliberate edit" per the workflow
  comments), `miniflare` alpha pin, Node major in CI, pnpm major.
- **Majors:** one at a time, read the changelog, verify.
- Security overrides live in `pnpm-workspace.yaml` `overrides` (one per audit advisory, scoped to the
  vulnerable range). Drop one only when `pnpm why` shows nothing resolves into that range any more.

## Pinned / blocked dependencies

| Dependency                      | Held at            | Reason                                                                                                                                                                                                                                                                                                                   | Since      | Unblock when                                              |
| ------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------- | --------------------------------------------------------- |
| typescript                      | 6.0.3              | 7.1.2 out (still latest 2026-12-28); `typescript-eslint@8.77` still peers `typescript >=4.8.4 <6.1.0`                                                                                                                                                                                                                    | 2026-12-07 | typescript-eslint supports TS 7                           |
| vitest                          | 4.1.12             | 5.1.2 out (still latest 2026-12-28); `@cloudflare/vitest-pool-workers@0.20.3` peers `vitest ^4.1.0`                                                                                                                                                                                                                      | 2026-12-07 | migrate to `@cloudflare/vitest-plugin` (below), then bump |
| @cloudflare/vitest-pool-workers | 0.20.3             | 0.23.0 out (0.x minor = breaking; bundles miniflare 5.20260815.0-alpha, so the root pin would move too). Deprecated: renamed `@cloudflare/vitest-plugin` (1.13.2 on 2026-12-28, peers vitest ^4 or ^5, bundles miniflare 5.20261217.1). Swapping changes how the adapter suite boots workerd — own PR, not weekly upkeep | 2026-12-07 | a human-reviewed migration PR                             |
| miniflare                       | 5.20260801.1-alpha | Root pin matches the miniflare inside vitest-pool-workers 0.20.3 (`worker.spec.ts`); npm `latest` is now 5.20261217.1 (2026-12-28), but the pin follows vitest-pool-workers, not `latest`                                                                                                                                | 2026-12-04 | move with the vitest-plugin migration                     |
| pnpm                            | 10.x               | 11.29.1 / 12.31.0 out (2026-12-28). Major: `onlyBuiltDependencies` → `allowBuilds`, settings move to `pnpm-workspace.yaml`, lockfile changes; affects the publish workflow. Needs sign-off.                                                                                                                              | 2026-12-07 | a dedicated PR, checked against `publish.yml`             |
| @vercel/functions (runtime)     | ^3.9.0 (3.13.0)    | 4.0.8 out (4.0.0 on 2026-12-11, engines node >= 22). Runtime dep of the published vercel-middleware: a major changes what customer installs resolve. Upstream CHANGELOG on `main` did not list 4.0.0 yet                                                                                                                 | 2026-12-14 | an SDK PR that reads the 4.0 notes and owners approve     |
| Node in CI                      | 22 / 24            | Node 26 is current LTS. 22 in `test.yml` may be the floor the SDKs promise; not raised without owner confirmation                                                                                                                                                                                                        | 2026-12-07 | owners decide the supported Node floor                    |

## Removal candidates

| Dependency                               | Evidence                                                                                                                            | Status    |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | --------- |
| `wrangler` (packages/cloudflare-adapter) | No script calls it; `@cloudflare/vitest-pool-workers` brings its own `wrangler@4.120.0`. May be kept for running `wrangler` by hand | suggested |

## Gotchas

- Owners (PR reviewers): yandrushchak, isingh, kaisung (same roster as d3-edge; set in the upkeep task from 2026-12-14).
- An unmerged previous upkeep PR is superseded by cherry-picking its commit onto the new branch (main had not moved), then adding the week's bumps on top — keeps one PR with all pending work.
- `pnpm update -r` reorders `dependencies` alphabetically in `packages/vercel-middleware/package.json`; restore the original order to keep the diff to versions only.

- `pnpm update -r` raises the floor of **every** range, including published runtime deps — restore
  `@logtape/logtape ^2.3.0` and `@vercel/functions ^3.9.0` afterwards (see Update policy).
- The `pnpm-workspace.yaml` comment "pnpm 11 reads overrides only from this file" is forward-looking: the repo is
  on pnpm 10, which also reads them there.
- `CLAUDE.md` says "pin dependency versions in each package.json", but most dev deps are caret ranges; only
  esbuild, miniflare, prettier, sigstore and root `@cloudflare/workers-types` are exact. Keep each entry's style.
- Peers that pnpm auto-installs (`autoInstallPeers`) stay stuck at their locked version: `pnpm update -r`,
  `--depth Infinity` and even a new `overrides` entry left `vite` (vitest's peer) at 8.3.5. What worked
  (2026-12-21): `pnpm add -D -w vite@<fixed>`, restore `package.json`, `pnpm install` — the lock keeps the new peer.
- `vite` override (2026-12-21): GHSA-p4f5-76q4-ffq7 (critical, dev-server RCE, `>=8.3.0 <8.3.7`); lock now on 8.4.4.
  Dev/test only — vite never ships in the SDKs or recipes.
- GitHub Actions pins are Dependabot's (`.github/dependabot.yml`, SHA and comment together); leave them to it.
  Dependabot's npm group also proposes the majors blocked above, so its dev-tooling PR cannot merge as is.
- `ws` override (2026-12-07): miniflare pins `ws@8.21.0` (GHSA high, fixed in 8.23.0); the override lifts it to
  ^8.23.1 and `worker.spec.ts` still passes under workerd.

## Run log

- 2026-12-07 — initial run; doc created. Patch/minor dev refresh, @stylistic/eslint-plugin 6, pnpm 10.34.9,
  `ws` override; audit 9 → 0. TS 7, vitest 5, pnpm 11/12 deferred.
- 2026-12-14 — supersedes #74 (carried forward). Patch/minor: eslint 10.17, typescript-eslint 8.75, prettier
  3.10.3, sigstore 5.0.2, workers-types 5.20261210.1, wrangler 4.173.1, @types/node 26.6.12, pnpm 10.34.10.
  All gates green, audit 0. @vercel/functions 4 newly deferred (runtime major).
- 2026-12-21 — Patch/minor: typescript-eslint 8.76, sigstore 5.0.3, workers-types 5.20261217.1, wrangler
  4.176.0; lock-only @vercel/functions 3.13.0, @logtape/logtape 2.4.3; vite 8.3.5 → 8.4.4 + override (critical
  advisory), audit 1 → 0. All gates green, snippet/worker unchanged. Same deferrals as last week.
- 2026-12-28 — supersedes #102 (carried forward). Patch: @stylistic/eslint-plugin 6.1.1, globals 17.15.1; minor:
  typescript-eslint 8.77, workers-types 5.20261223.1, wrangler 4.177.0. All gates green, audit 1 → 0 (vite fix from
  #102), snippet/worker unchanged. Same deferrals. Caddy 2.11.9 is out (CI tests 2.11.7 / 2.11.8; report-only).
