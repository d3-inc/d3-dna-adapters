import type { HtmlAnchor, HtmlInsertStep } from '../types';
import { SCRIPT_SOURCE_PREFIX } from './html-tag';
import { namesForbiddenRel } from './link-rel';
import { fitsJsonBytes, hasOnly, isRecord, type Raw } from './parse.utils';

export const HTML_INSERT_LIMITS = { jsonBytes: 8192, attrValueLength: 1024 } as const;

const ANCHORS: readonly HtmlAnchor[] = ['head-start', 'head-end', 'body-start', 'body-end'];
const ATTR_VALUE = /^[\x20-\x7e]*$/;
const PATH_ONLY = /^\/[A-Za-z0-9\-._~/%]*$/;

interface TagRule {
  allowed: readonly string[];
  required: readonly string[];
  check: (attrs: Record<string, string>) => boolean;
}

// The closed list: what each tag may carry, and the one value each must hold to keep a page safe.
const TAG_RULES: Record<'script' | 'link' | 'meta', TagRule> = {
  script: {
    allowed: ['src', 'async', 'defer', 'type', 'crossorigin'],
    required: ['src'],
    check: (attrs) =>
      isOwnScript(attrs.src) &&
      (attrs.type === undefined || attrs.type === 'module') &&
      (attrs.async === undefined || attrs.async === '') &&
      (attrs.defer === undefined || attrs.defer === ''),
  },
  link: {
    allowed: ['rel', 'href', 'type', 'title', 'hreflang'],
    required: ['rel', 'href'],
    check: (attrs) =>
      /^[a-z ]{1,64}$/.test(attrs.rel) && !namesForbiddenRel(attrs.rel) && isLinkTarget(attrs.href),
  },
  meta: {
    allowed: ['name', 'property', 'content'],
    required: ['content'],
    check: (attrs) =>
      (attrs.name !== undefined) !== (attrs.property !== undefined) && !isPageControlMeta(attrs.name ?? ''),
  },
};

/** A script under DNA's prefix on the site's own origin, nothing else: no other host, no scheme, no escape. */
export function isOwnScript(src: string | undefined): boolean {
  return (
    src !== undefined &&
    src.startsWith(SCRIPT_SOURCE_PREFIX) &&
    PATH_ONLY.test(src) &&
    !src.includes('..') &&
    !/%2e|%2f|%5c/i.test(src)
  );
}

/** A meta name that overrides a header steps may not touch, or tells a crawler what to do with the page. */
export function isPageControlMeta(name: string): boolean {
  return /^(http-equiv|refresh|referrer|robots)$/i.test(name) || /bot/i.test(name);
}

function isLinkTarget(href: string | undefined): boolean {
  if (href === undefined) return false;

  if (PATH_ONLY.test(href) && !href.startsWith('//')) return true;

  try {
    return new URL(href).protocol === 'https:';
  } catch {
    return false;
  }
}

/** The step, or null when any part of it is not exactly what this build understands. */
export function parseHtmlInsert(raw: Raw): HtmlInsertStep | null {
  if (!ANCHORS.includes(raw.at as HtmlAnchor)) return null;

  const at = raw.at as HtmlAnchor;
  if (raw.tag === 'json') {
    if (!hasOnly(raw, ['do', 'at', 'tag', 'json', 'must', 'when']) || raw.json === undefined) return null;

    return fitsJsonBytes(raw.json, HTML_INSERT_LIMITS.jsonBytes)
      ? { do: 'html.insert', at, tag: 'json', json: raw.json }
      : null;
  }

  if (raw.tag !== 'script' && raw.tag !== 'link' && raw.tag !== 'meta') return null;

  if (!hasOnly(raw, ['do', 'at', 'tag', 'attrs', 'must', 'when'])) return null;

  const rule = TAG_RULES[raw.tag];
  const attrs = raw.attrs;
  if (!isRecord(attrs)) return null;

  const entries = Object.entries(attrs);
  const valid = entries.every(
    ([name, value]) =>
      rule.allowed.includes(name) &&
      typeof value === 'string' &&
      value.length <= HTML_INSERT_LIMITS.attrValueLength &&
      ATTR_VALUE.test(value)
  );
  const typed = attrs as Record<string, string>;
  if (!valid || !rule.required.every((name) => name in typed) || !rule.check(typed)) return null;

  return { do: 'html.insert', at, tag: raw.tag, attrs: { ...typed } };
}
