function isTerminalControl(codePoint: number): boolean {
  const c0OrDelete = codePoint < 0x20 || codePoint === 0x7f;
  const c1 = codePoint >= 0x80 && codePoint <= 0x9f;
  const bidiOverride =
    (codePoint >= 0x202a && codePoint <= 0x202e) || (codePoint >= 0x2066 && codePoint <= 0x2069);
  return c0OrDelete || c1 || bidiOverride;
}

export function printable(text: string): string {
  let kept = '';
  for (const character of text) {
    if (!isTerminalControl(character.codePointAt(0) ?? 0)) kept += character;
  }

  return kept;
}
