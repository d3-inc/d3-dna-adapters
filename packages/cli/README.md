# @d3-inc/dna

Prints a site's agent readiness score, the one [ai.d3.com/check](https://ai.d3.com/check) shows, and fails a CI
build below a score you set. It asks the [DNA API](https://ai.d3.com/docs/api/readiness): no check runs on your
machine.

## Install

Needs Node 18.3 or later. No install needed:

```sh
npx @d3-inc/dna check example.com
```

Or add it to a project: `npm i -D @d3-inc/dna`, then run `dna check example.com`.

## Usage

```sh
dna check <domain> [--min-score <0-100>] [--json | --fix] [--fresh]
```

| Flag                  | What it does                                                               |
| --------------------- | -------------------------------------------------------------------------- |
| `--min-score <0-100>` | Exit 1 when the score is below this number. A score equal to it passes     |
| `--json`              | Print the API's answer as received, instead of the report                  |
| `--fix`               | Print a prompt for a coding agent instead of the report. Not with `--json` |
| `--fresh`             | Run a new check instead of one up to an hour old. Needs `D3_API_KEY`       |
| `-h`, `--help`        | Show usage                                                                 |
| `-v`, `--version`     | Show the version                                                           |

- `D3_API_KEY`: your DNA API key (`d3_k_…`). Optional, except for `--fresh`. Sent as `Authorization: Bearer`.
- Without a key: up to 10 checks a minute from one IP address.
- Errors go to stderr. `--json` writes only the API's answer to stdout.
- Colour only on a terminal, never with `--fix`. `NO_COLOR` turns it off, `FORCE_COLOR` turns it on.

Under each failing check, the report prints one `Fix:` line for each change the API suggests:

```text
  Can find    fail  No working sitemap that lists a page on the site
                    Fix: Publish a sitemap and name it in robots.txt
```

Fix lines, here and in the `--fix` prompt, show once the API sends them. Until then there are none.

## Fix with Claude Code

`--fix` prints a plain-text prompt for a coding agent: the score, each failing check with its reason, fixes and
the facts behind it (blocked agents, broken sitemap links), and the command to check again. Run it in the
site's repository:

```sh
npx @d3-inc/dna check example.com --fix | claude
```

Or paste the output into your agent. A site with no failing check gets one line instead of a prompt. Values from
the site are quoted in the prompt, as data. `--fix` keeps the exit codes, `--min-score` included.

## Exit codes

| Code | Meaning                                                                                 |
| ---- | --------------------------------------------------------------------------------------- |
| `0`  | Checked. No `--min-score`, or the score meets it                                        |
| `1`  | The score is below `--min-score`                                                        |
| `2`  | Could not judge: bad arguments, an API or network error, or no score with `--min-score` |

There is no score when the site cannot be reached, or when no check failed but one could not be judged. Each
check and reason code is explained in the [readiness docs](https://ai.d3.com/docs/api/readiness).

## GitHub Actions

```yaml
name: agent readiness

on:
  push:
    branches: [main]

jobs:
  readiness:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npx --yes @d3-inc/dna check example.com --fresh --min-score 80
        env:
          D3_API_KEY: ${{ secrets.D3_API_KEY }}
```

`--fresh` checks the site as it is now, not as it was up to an hour ago. Run it after the deploy that changes
the site.
