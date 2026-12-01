/**
 * What a build does with a request or with DNA's answer. A name's meaning is
 * frozen once a build's record lists it: add a name, never redefine one.
 */
export const ADAPTER_MECHANISMS = [
  'credentials',
  'namespace',
  'namespace-cookies',
  'forward-all',
  'answer',
  'decorate',
  'bare-pass',
  'rewrite-body',
  // Emits every `setCookies` line as a `Set-Cookie` of its own, on an answer and on a decorated pass.
  'set-cookies',
  // Forwards `__Host-d3pay` and `__Host-d3person` up to 4096 characters, where an older build stops at 64.
  'long-credentials',
  // A forward-auth recipe: sends `CF-Connecting-IP` and `CF-Worker` as `x-d3-cf-connecting-ip` and
  // `x-d3-cf-worker`, always replacing a copy the visitor sent under those names.
  'cloudflare-client',
] as const;

export type AdapterMechanism = (typeof ADAPTER_MECHANISMS)[number];

export function isAdapterMechanism(name: string): name is AdapterMechanism {
  return (ADAPTER_MECHANISMS as readonly string[]).includes(name);
}
