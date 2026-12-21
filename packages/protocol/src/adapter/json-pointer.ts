export const JSON_POINTER_MAX_LENGTH = 256;

/** RFC 6901, under the cap: empty for the whole document, or `/` tokens with only `~0` and `~1` escapes. */
export function isJsonPointer(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= JSON_POINTER_MAX_LENGTH &&
    (value === '' || value.startsWith('/')) &&
    !/~[^01]|~$/.test(value)
  );
}

export function pointerTokens(pointer: string): string[] {
  return pointer === '' ? [] : pointer.slice(1).split('/').map(unescapeToken);
}

/** Read only. A missing member, an index past the end or `-` reads as undefined. */
export function readPointer(document: unknown, pointer: string): unknown {
  return readTokens(document, pointerTokens(pointer));
}

export function readTokens(document: unknown, tokens: readonly string[]): unknown {
  let node = document;
  for (const token of tokens) {
    if (Array.isArray(node)) {
      const index = arrayIndexOf(token);
      if (index === null || index >= node.length) return undefined;

      node = node[index];
    } else if (isMember(node, token)) {
      node = node[token];
    } else {
      return undefined;
    }
  }

  return node;
}

export function arrayIndexOf(token: string): number | null {
  return /^(0|[1-9][0-9]*)$/.test(token) ? Number(token) : null;
}

function isMember(node: unknown, key: string): node is Record<string, unknown> {
  return (
    typeof node === 'object' &&
    node !== null &&
    !Array.isArray(node) &&
    Object.prototype.hasOwnProperty.call(node, key)
  );
}

function unescapeToken(token: string): string {
  return token.replace(/~1/g, '/').replace(/~0/g, '~');
}
