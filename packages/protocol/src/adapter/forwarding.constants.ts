/** The first `ADAPTER_SET` that forwards every header and cookie instead of the allowlist (ADR 0081 decision 6). */
export const FORWARDS_ALL_SINCE = 2;

/** The first `ADAPTER_SET` that lifts an MCP call's payment, strips it before the origin and answers JSON-RPC. */
export const CARRIES_MCP_SINCE = 3;

/**
 * Both ends hold these, so nothing the adapter forwarded is lost at the worker:
 * past either the adapter says so (`droppedUnlisted`), and every name of that
 * kind not on the payload reads as sent but unread.
 */
export const FORWARDED_MAX_COOKIES = 256;

/** Per list: dropped headers, dropped cookies, and each exclusion list. */
export const FORWARDED_MAX_NAMES = 128;

/** SEP-2243's mirrors of the JSON-RPC method and the tool, resource or prompt it names. */
export const MCP_METHOD_HEADER = 'mcp-method';

export const MCP_NAME_HEADER = 'mcp-name';

/** What a conforming client mirrors the `dna_account_key` argument into (`x-mcp-header: "Dna-Key"`). */
export const MCP_DNA_KEY_HEADER = 'mcp-param-dna-key';

/**
 * Headers that conventionally carry a credential for the site or its upstream:
 * API keys, session and CSRF tokens, and the tokens an auth proxy in front of
 * the site injects (AWS ALB, Google IAP, Azure App Service, oauth2-proxy). DNA
 * has no use for any of them, and a site cannot be expected to list each in
 * `DNA_EXCLUDE_HEADERS`.
 */
export const CREDENTIAL_HEADERS: readonly string[] = [
  'x-api-key',
  'api-key',
  'x-api-token',
  'x-auth-token',
  'x-access-token',
  'x-refresh-token',
  'x-id-token',
  'x-session-token',
  'x-session-id',
  'x-csrf-token',
  'x-csrftoken',
  'x-xsrf-token',
  'x-amz-security-token',
  'x-amzn-oidc-accesstoken',
  'x-amzn-oidc-data',
  'x-goog-api-key',
  'x-goog-iap-jwt-assertion',
  'x-ms-token-aad-access-token',
  'x-ms-token-aad-id-token',
  'x-ms-token-aad-refresh-token',
  'x-forwarded-access-token',
];

/**
 * The platform owns the first four. `authorization` and `proxy-authorization`
 * carry tokens ADR 0025 binds to, which the worker must never see, and no
 * setting opts them in. `cookie` goes by name, never whole, and only once the
 * site opts in (`DNA_FORWARD_COOKIES`). The mirrored DNA key reaches the worker
 * lifted into `payment-authorization`, or not at all. Vercel's OIDC token
 * assumes the site's cloud roles, and Cloudflare Access's prove its user.
 */
export const NEVER_FORWARDED_HEADERS: ReadonlySet<string> = new Set([
  'connection',
  'transfer-encoding',
  'content-length',
  'host',
  'authorization',
  'proxy-authorization',
  'cookie',
  MCP_DNA_KEY_HEADER,
  'x-vercel-oidc-token',
  'cf-access-jwt-assertion',
  'cf-access-client-id',
  'cf-access-client-secret',
  ...CREDENTIAL_HEADERS,
]);
