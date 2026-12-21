import type { BodyStep, HtmlAnchor, JsonPatchOp } from '../types';
import { SCRIPT_SOURCE_PREFIX } from './edit-body';
import { isJsonPointer, JSON_POINTER_MAX_LENGTH } from './json-pointer';
import { namesForbiddenRel } from './link-rel';
import { fitsJsonBytes, hasOnly, isRecord, parseBoundedList, type Raw } from './parse.utils';

export const BODY_STEP_LIMITS = {
  patchOps: 32,
  pointerLength: JSON_POINTER_MAX_LENGTH,
  textLength: 8192,
  jsonBytes: 8192,
  attrValueLength: 1024,
} as const;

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

/** One body step, or null when any part of it is not exactly what this build understands. */
export function parseBodyStep(raw: Raw): BodyStep | null {
  switch (raw.do) {
    case 'html.insert':
      return parseHtmlInsert(raw);
    case 'json.patch':
      return parseJsonPatch(raw);
    case 'text.append':
      return parseTextAppend(raw);
    default:
      return null;
  }
}

export function isBodyStepName(value: unknown): boolean {
  return value === 'html.insert' || value === 'json.patch' || value === 'text.append';
}

function parseHtmlInsert(raw: Raw): BodyStep | null {
  if (!ANCHORS.includes(raw.at as HtmlAnchor)) return null;

  const at = raw.at as HtmlAnchor;
  if (raw.tag === 'json') {
    if (!hasOnly(raw, ['do', 'at', 'tag', 'json', 'must', 'when']) || raw.json === undefined) return null;

    return fitsJsonBytes(raw.json, BODY_STEP_LIMITS.jsonBytes)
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
      value.length <= BODY_STEP_LIMITS.attrValueLength &&
      ATTR_VALUE.test(value)
  );
  const typed = attrs as Record<string, string>;
  if (!valid || !rule.required.every((name) => name in typed) || !rule.check(typed)) return null;

  return { do: 'html.insert', at, tag: raw.tag, attrs: { ...typed } };
}

function parseJsonPatch(raw: Raw): BodyStep | null {
  if (!hasOnly(raw, ['do', 'ops', 'must', 'when'])) return null;

  const ops = parseBoundedList(raw.ops, { min: 1, max: BODY_STEP_LIMITS.patchOps }, parsePatchOp);
  return ops === null ? null : { do: 'json.patch', ops };
}

function parsePatchOp(raw: unknown): JsonPatchOp | null {
  if (!isRecord(raw) || !isPatchPath(raw.path)) return null;

  if (raw.op === 'remove') {
    return hasOnly(raw, ['op', 'path']) && raw.path !== '' ? { op: 'remove', path: raw.path } : null;
  }

  if (raw.op !== 'add' && raw.op !== 'replace') return null;

  if (!hasOnly(raw, ['op', 'path', 'value']) || !('value' in raw)) return null;

  return fitsJsonBytes(raw.value, BODY_STEP_LIMITS.jsonBytes)
    ? { op: raw.op, path: raw.path, value: raw.value }
    : null;
}

/** The whole document (`""`) may be replaced, but no token may reach an object's prototype. */
function isPatchPath(value: unknown): value is string {
  return isJsonPointer(value) && !value.split('/').includes('__proto__');
}

function parseTextAppend(raw: Raw): BodyStep | null {
  if (!hasOnly(raw, ['do', 'at', 'text', 'must', 'when'])) return null;

  if (raw.at !== 'start' && raw.at !== 'end') return null;

  const { text } = raw;
  if (typeof text !== 'string' || text.length === 0 || text.length > BODY_STEP_LIMITS.textLength) return null;

  return /^[\x20-\x7e\n\t]+$/.test(text) ? { do: 'text.append', at: raw.at, text } : null;
}
