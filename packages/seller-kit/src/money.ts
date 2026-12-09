const USD = /^(\d+)(?:\.(\d{1,6}))?$/;

export function usdToCents(usd: string): bigint {
  const match = USD.exec(usd);
  if (!match) throw new RangeError('not a USD amount');

  // Truncates sub-cent digits so a paid amount never rounds up past a price it falls short of.
  return BigInt(match[1]!) * 100n + BigInt((match[2] ?? '').padEnd(2, '0').slice(0, 2));
}

export function centsToUsd(cents: bigint | string): string {
  const value = BigInt(cents);
  if (value < 0n) throw new RangeError('negative amount');

  return `${value / 100n}.${(value % 100n).toString().padStart(2, '0')}`;
}
