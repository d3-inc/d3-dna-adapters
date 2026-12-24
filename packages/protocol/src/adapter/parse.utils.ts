export type Raw = Record<string, unknown>;

export const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9a-z-]{1,256}$/;
export const COOKIE_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,256}$/;
export const QUERY_NAME = /^[\x21-\x7e]{1,256}$/;

export function isRecord(value: unknown): value is Raw {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function hasOnly(raw: Raw, allowed: readonly string[]): boolean {
  return Object.keys(raw).every((key) => allowed.includes(key));
}

/** False for a value JSON cannot write, as well as for one past the cap. */
export function fitsJsonBytes(value: unknown, maxBytes: number): boolean {
  try {
    const text = JSON.stringify(value);
    return text !== undefined && new TextEncoder().encode(text).length <= maxBytes;
  } catch {
    return false;
  }
}

export function parseBoundedList<T>(
  raw: unknown,
  bounds: { min: number; max: number },
  parseOne: (entry: unknown) => T | null
): T[] | null {
  if (!Array.isArray(raw) || raw.length < bounds.min || raw.length > bounds.max) return null;

  const parsed: T[] = [];
  for (const entry of raw) {
    const one = parseOne(entry);
    if (one === null) return null;

    parsed.push(one);
  }

  return parsed;
}

export function mustOf(raw: Raw): { must?: true } {
  return raw.must === true ? { must: true } : {};
}
