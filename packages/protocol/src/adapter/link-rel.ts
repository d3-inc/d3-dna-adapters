// Each loads, applies or replaces something on the page beyond a hint: a style sheet, a fetch, the canonical address.
const FORBIDDEN_LINK_REL = /^(stylesheet|import|canonical|preload|modulepreload)$/;

/** Whether a `rel` value names a relation no step may add, by tag or by header, whatever its case. */
export function namesForbiddenRel(rel: string): boolean {
  return rel
    .toLowerCase()
    .split(/[^a-z]+/)
    .some((token) => FORBIDDEN_LINK_REL.test(token));
}

// The quoted string comes first, so a bracket inside one never starts a target.
const QUOTED_OR_TARGET = /("(?:\\.|[^"\\])*")|<[^>]*>/g;
const REL_PARAMETER = /\brel\*?\s*=\s*("(?:\\.|[^"\\])*"|[^;,]*)/gi;

/**
 * Whether a `Link` header value gives any link a forbidden relation, by `rel` or `rel*`, quoted or not. The targets
 * are dropped first, so a path holding one of the words is no reason to refuse.
 */
export function linkHeaderNamesForbiddenRel(value: string): boolean {
  const params = value.replace(QUOTED_OR_TARGET, (_target, quoted?: string) => quoted ?? '');
  return [...params.matchAll(REL_PARAMETER)].some(([, rel]) =>
    namesForbiddenRel(rel.replace(/\\(.)/g, '$1'))
  );
}
