import type { CheckBody, ReadinessCheck } from './check-body';
import { paintWith, type ANSI, type Paint } from './colour';
import { printable } from './printable';
import { CHECK_LABELS, REASON_TEXT } from './reasons';

export const READINESS_DOCS_URL = 'https://ai.d3.com/docs/api/readiness';

const STATE_STYLE: ReadonlyMap<string, keyof typeof ANSI> = new Map([
  ['pass', 'green'],
  ['fail', 'red'],
  ['unknown', 'yellow'],
]);

export function reportUrl(domain: string): string {
  const url = new URL('https://ai.d3.com/check');
  url.searchParams.set('domain', domain);
  url.searchParams.set('utm_source', 'cli');
  return url.toString();
}

export const checkLabel = (id: string) => CHECK_LABELS.get(id) ?? printable(id);

export function reasonOrStateText(check: ReadinessCheck): string | null {
  if (check.reason !== null) return REASON_TEXT.get(check.reason) ?? printable(check.reason);

  return check.state === 'unknown' ? 'Could not be judged' : null;
}

export function reasonText(check: ReadinessCheck): string | null {
  const text = reasonOrStateText(check);
  const agents = check.blockedAgents?.length ? printable(check.blockedAgents.join(', ')) : null;
  if (text !== null && agents !== null) return `${text}: ${agents}`;

  return text ?? agents;
}

export function fixLines(check: ReadinessCheck): string[] {
  if (check.state !== 'fail') return [];

  return (check.fixes ?? []).map((fix) => `Fix: ${fix}`);
}

export const scoreText = (score: number | null) =>
  score === null ? 'none, the site could not be judged' : `${score}/100`;

export function cachedText(cached: boolean): string {
  return cached ? 'cached, up to an hour old. Set D3_API_KEY and add --fresh for a new check' : 'new check';
}

interface Columns {
  labelWidth: number;
  stateWidth: number;
}

function checkLine(check: ReadinessCheck, columns: Columns, paint: Paint): string {
  const style = STATE_STYLE.get(check.state);
  const state = printable(check.state).padEnd(columns.stateWidth);
  const reason = reasonText(check);
  return [
    `  ${checkLabel(check.id).padEnd(columns.labelWidth)}`,
    style ? paint(state, style) : state,
    ...(reason === null ? [] : [reason]),
  ]
    .join('  ')
    .trimEnd();
}

function checkRows(check: ReadinessCheck, columns: Columns, paint: Paint): string[] {
  const reasonColumn = ' '.repeat(2 + columns.labelWidth + 2 + columns.stateWidth + 2);
  return [checkLine(check, columns, paint), ...fixLines(check).map((fix) => `${reasonColumn}${fix}`)];
}

export function renderReport(body: CheckBody, options: { colour: boolean }): string {
  const paint = paintWith(options.colour);
  const { checks } = body.readiness;
  const columns = {
    labelWidth: Math.max(...checks.map((check) => checkLabel(check.id).length), 0),
    stateWidth: Math.max(...checks.map((check) => printable(check.state).length), 0),
  };
  const checkLines = checks.flatMap((check) => checkRows(check, columns, paint));

  const domain = printable(body.domain);
  return [
    paint(domain, 'bold'),
    `Score: ${scoreText(body.readiness.score)}`,
    `Ready: ${body.readiness.ready ? 'yes' : 'no'}`,
    '',
    ...checkLines,
    '',
    `Checked: ${printable(body.checkedAt)} (${cachedText(body.cached)})`,
    `Report: ${reportUrl(domain)}`,
    `Docs: ${READINESS_DOCS_URL}`,
    '',
  ].join('\n');
}
