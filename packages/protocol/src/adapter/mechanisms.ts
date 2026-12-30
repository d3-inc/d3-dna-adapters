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
  // Holds a profile per host, sends its id, applies its sample rules and budgets, and sends a body when asked.
  'profile',
  // Answers 403 itself for a request a profile block rule matches.
  'local-rules',
  // Reads a decision's plan, skips a step it cannot read, reports each outcome when asked, and answers 502 for a required step it cannot run.
  'plan',
  // Runs the plan's request steps: header, cookie and query edits before the origin.
  'edit-request',
  // Runs the plan's response header steps, with their `when` conditions.
  'edit-headers',
  // Adds a `link` value to every answer from the origin, for a response `header.append` on `link` with no `when`; runs no other response step.
  'append-link',
  // On forward-auth: runs the response header steps that numbered `x-d3-*` headers on the answer carry.
  'response-header-slots',
  // On forward-auth: sets and removes the request headers that numbered `x-d3-request-*` headers on the answer name.
  'request-header-slots',
  // Sends a request to DNA's `/v1/relay` in place of the origin, by a profile rule, a plan step or a forward-auth answer, and streams the answer.
  'relay',
  // Adds a tag from the closed list at a head or body anchor, as the page streams.
  'edit-html',
  // Sends the origin's answer, up to 4 MiB, to DNA's `/v1/relay` for a response relay step, and serves what comes back.
  'relay-response',
  // Runs a profile's standing response steps on every matching answer from the origin.
  'standing',
] as const;

export type AdapterMechanism = (typeof ADAPTER_MECHANISMS)[number];

export function isAdapterMechanism(name: string): name is AdapterMechanism {
  return (ADAPTER_MECHANISMS as readonly string[]).includes(name);
}
