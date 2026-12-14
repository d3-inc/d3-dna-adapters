import { isRecord, isString } from './guards';
import { printable } from './printable';
import { readSiteFacts, type SiteFacts } from './site-facts';

export interface ReadinessCheck {
  id: string;
  state: string;
  reason: string | null;
  blockedAgents?: string[];
  fixes?: string[];
}

export interface CheckBody {
  domain: string;
  checkedAt: string;
  cached: boolean;
  readiness: {
    ready: boolean;
    score: number | null;
    checks: ReadinessCheck[];
  };
  facts: SiteFacts;
}

const isScore = (value: unknown): value is number | null =>
  value === null || (typeof value === 'number' && Number.isFinite(value));

export function readFixes(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;

  return value
    .filter(isString)
    .map(printable)
    .filter((fix) => fix.trim() !== '');
}

function readCheck(value: unknown): ReadinessCheck | null {
  if (!isRecord(value) || !isString(value.id) || !isString(value.state)) return null;

  const check: ReadinessCheck = {
    id: value.id,
    state: value.state,
    reason: isString(value.reason) ? value.reason : null,
  };
  if (Array.isArray(value.blockedAgents)) check.blockedAgents = value.blockedAgents.filter(isString);

  const fixes = readFixes(value.fixes);
  if (fixes !== undefined) check.fixes = fixes;

  return check;
}

export function readCheckBody(value: unknown): CheckBody | null {
  if (!isRecord(value) || !isRecord(value.readiness)) return null;

  const { domain, checkedAt, cached, readiness } = value;
  if (!isString(domain) || !isString(checkedAt) || typeof cached !== 'boolean') return null;

  if (typeof readiness.ready !== 'boolean' || !isScore(readiness.score)) return null;

  if (!Array.isArray(readiness.checks)) return null;

  const checks = readiness.checks.map(readCheck);
  if (checks.includes(null)) return null;

  return {
    domain,
    checkedAt,
    cached,
    readiness: {
      ready: readiness.ready,
      score: readiness.score,
      checks: checks as ReadinessCheck[],
    },
    facts: readSiteFacts(value.result),
  };
}
