import { isRecord, isString } from './guards';

export type HttpStatus = number | null;

export interface BrokenLink {
  path: string;
  status?: HttpStatus;
}

export interface SiteFacts {
  sitemapUrl?: string;
  sitemapStatus?: HttpStatus;
  brokenLinks: BrokenLink[];
  llmsTxtStatus?: HttpStatus;
}

const isHttpStatus = (value: unknown): value is HttpStatus =>
  value === null || (typeof value === 'number' && Number.isInteger(value));

function childRecord(value: unknown, key: string): Record<string, unknown> {
  const child = isRecord(value) ? value[key] : undefined;
  return isRecord(child) ? child : {};
}

function readBrokenLink(value: unknown): BrokenLink | null {
  if (!isRecord(value) || !isString(value.path)) return null;

  return isHttpStatus(value.status) ? { path: value.path, status: value.status } : { path: value.path };
}

function readBrokenLinks(value: unknown): BrokenLink[] {
  if (!Array.isArray(value)) return [];

  return value.map(readBrokenLink).filter((link) => link !== null);
}

export function readSiteFacts(result: unknown): SiteFacts {
  const find = childRecord(result, 'find');
  const sitemap = childRecord(find, 'sitemap');
  const llmsTxt = childRecord(find, 'llmsTxt');

  const facts: SiteFacts = { brokenLinks: readBrokenLinks(sitemap.brokenLinks) };
  if (isString(sitemap.url)) facts.sitemapUrl = sitemap.url;

  if (isHttpStatus(sitemap.status)) facts.sitemapStatus = sitemap.status;

  if (isHttpStatus(llmsTxt.status)) facts.llmsTxtStatus = llmsTxt.status;

  return facts;
}
