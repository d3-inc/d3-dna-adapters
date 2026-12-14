import { parseArgs } from 'node:util';

export interface CheckCommand {
  kind: 'check';
  domain: string;
  minScore: number | null;
  json: boolean;
  fresh: boolean;
  fix: boolean;
}

export type CliCommand =
  CheckCommand | { kind: 'help' } | { kind: 'version' } | { kind: 'usage_error'; message: string };

export const USAGE = `Usage: dna check <domain> [--min-score <0-100>] [--json | --fix] [--fresh]

Prints the agent readiness score ai.d3.com/check shows for <domain>.

Options:
  --min-score <0-100>  Exit 1 when the score is below this number
  --json               Print the API's answer as JSON
  --fix                Print a prompt for a coding agent to fix the failing checks
  --fresh              Run a new check instead of one up to an hour old (needs D3_API_KEY)
  -h, --help           Show this help
  -v, --version        Show the version

Exit codes: 0 ok, 1 score below --min-score, 2 could not judge.
`;

const OPTIONS = {
  'min-score': { type: 'string' },
  json: { type: 'boolean' },
  fresh: { type: 'boolean' },
  fix: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
} as const;

const usageError = (message: string): CliCommand => ({ kind: 'usage_error', message });

export function parseMinScore(raw: string): number | null {
  if (!/^\d{1,3}$/.test(raw)) return null;

  const score = Number(raw);
  return score <= 100 ? score : null;
}

export function parseCliArgs(argv: readonly string[]): CliCommand {
  let parsed;
  try {
    parsed = parseArgs({ args: [...argv], options: OPTIONS, allowPositionals: true, strict: true });
  } catch (error) {
    return usageError(error instanceof Error ? error.message : String(error));
  }

  const { values, positionals } = parsed;
  if (values.help) return { kind: 'help' };

  if (values.version) return { kind: 'version' };

  const [command, domain, ...extra] = positionals;
  if (command === undefined) return usageError('Name a command: dna check <domain>');

  if (command !== 'check') return usageError(`Unknown command: ${command}`);

  if (domain === undefined || domain.trim() === '') return usageError('Name the domain to check');

  if (extra.length > 0) return usageError(`Unexpected argument: ${extra[0]}`);

  const rawMinScore = values['min-score'];
  const minScore = rawMinScore === undefined ? null : parseMinScore(rawMinScore);
  if (rawMinScore !== undefined && minScore === null) {
    return usageError('--min-score takes a whole number from 0 to 100');
  }

  if (values.json && values.fix) return usageError('Use --json or --fix, not both');

  return {
    kind: 'check',
    domain: domain.trim(),
    minScore,
    json: values.json ?? false,
    fresh: values.fresh ?? false,
    fix: values.fix ?? false,
  };
}
