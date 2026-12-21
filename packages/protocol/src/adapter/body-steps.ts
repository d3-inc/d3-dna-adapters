import type { BodyStep, HtmlAnchor, JsonPatchOp } from '../types';
import { SCRIPT_SOURCE_PREFIX } from './edit-body';
import { namesForbiddenRel } from './link-rel';

export const BODY_STEP_LIMITS = {
  patchOps: 32,
  pointerLength: 256,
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
export function parseBodyStep(raw: Record<string, unknown>): BodyStep | null {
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

function parseHtmlInsert(raw: Record<string, unknown>): BodyStep | null {
  if (!ANCHORS.includes(raw.at as HtmlAnchor)) return null;

  const at = raw.at as HtmlAnchor;
  if (raw.tag === 'json') {
    if (!hasOnly(raw, ['do', 'at', 'tag', 'json', 'must', 'when']) || raw.json === undefined) return null;

    return jsonFits(raw.json) ? { do: 'html.insert', at, tag: 'json', json: raw.json } : null;
  }

  if (raw.tag !== 'script' && raw.tag !== 'link' && raw.tag !== 'meta') return null;

  if (!hasOnly(raw, ['do', 'at', 'tag', 'attrs', 'must', 'when'])) return null;

  const rule = TAG_RULES[raw.tag];
  const attrs = raw.attrs;
  if (typeof attrs !== 'object' || attrs === null || Array.isArray(attrs)) return null;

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

function jsonFits(value: unknown): boolean {
  try {
    const text = JSON.stringify(value);
    return text !== undefined && new TextEncoder().encode(text).length <= BODY_STEP_LIMITS.jsonBytes;
  } catch {
    return false;
  }
}

function parseJsonPatch(raw: Record<string, unknown>): BodyStep | null {
  if (!hasOnly(raw, ['do', 'ops', 'must', 'when']) || !Array.isArray(raw.ops)) return null;

  if (raw.ops.length === 0 || raw.ops.length > BODY_STEP_LIMITS.patchOps) return null;

  const ops: JsonPatchOp[] = [];
  for (const entry of raw.ops) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return null;

    const op = entry as Record<string, unknown>;
    if (!isPatchPath(op.path)) return null;

    if (op.op === 'remove') {
      if (!hasOnly(op, ['op', 'path']) || op.path === '') return null;

      ops.push({ op: 'remove', path: op.path });
    } else if (op.op === 'add' || op.op === 'replace') {
      if (!hasOnly(op, ['op', 'path', 'value']) || !('value' in op) || !jsonFits(op.value)) return null;

      ops.push({ op: op.op, path: op.path, value: op.value });
    } else {
      return null;
    }
  }

  return { do: 'json.patch', ops };
}

function isPatchPath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= BODY_STEP_LIMITS.pointerLength &&
    (value === '' || value.startsWith('/')) &&
    !/~[^01]|~$/.test(value) &&
    !value.split('/').includes('__proto__')
  );
}

function parseTextAppend(raw: Record<string, unknown>): BodyStep | null {
  if (!hasOnly(raw, ['do', 'at', 'text', 'must', 'when'])) return null;

  if (raw.at !== 'start' && raw.at !== 'end') return null;

  const { text } = raw;
  if (typeof text !== 'string' || text.length === 0 || text.length > BODY_STEP_LIMITS.textLength) return null;

  return /^[\x20-\x7e\n\t]+$/.test(text) ? { do: 'text.append', at: raw.at, text } : null;
}

function hasOnly(raw: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(raw).every((key) => allowed.includes(key));
}
