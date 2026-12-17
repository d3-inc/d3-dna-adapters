export const CHECK_ENDPOINT = 'https://api.d3.com/v1/check';

export const REQUEST_TIMEOUT_MS = 60_000;

export interface CheckRequest {
  url: string;
  headers: Record<string, string>;
}

export function apiKeyFrom(env: Readonly<Record<string, string | undefined>>): string | null {
  const key = env.D3_API_KEY?.trim();
  return key ? key : null;
}

export const userAgent = (version: string) => `dna-cli/${version} (+https://ai.d3.com/docs/cli)`;

export function buildCheckRequest(
  target: { domain: string; fresh: boolean },
  apiKey: string | null,
  version: string
): CheckRequest {
  const url = new URL(CHECK_ENDPOINT);
  url.searchParams.set('domain', target.domain);
  if (target.fresh) url.searchParams.set('fresh', 'true');

  const headers: Record<string, string> = {
    accept: 'application/json',
    'user-agent': userAgent(version),
  };
  if (apiKey !== null) headers.authorization = `Bearer ${apiKey}`;

  return { url: url.toString(), headers };
}
