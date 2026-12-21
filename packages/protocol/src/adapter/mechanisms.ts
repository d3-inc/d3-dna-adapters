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
  // Holds a profile per host, sends its id, and applies its sample rules and budgets.
  'profile',
  // Answers 403 itself for a request a profile block rule matches.
  'local-rules',
  // Reads a decision's plan, reports each step's outcome when asked, and answers 502 for a `must` step it cannot run.
  'plan',
  // Runs the plan's request steps: header, cookie and query edits before the origin.
  'edit-request',
  // Runs the plan's response header steps, with their `when` conditions.
  'edit-headers',
  // Sends a request to DNA's `/v1/relay` in place of the origin, by a profile rule, a plan step or a forward-auth answer, and streams the answer.
  'relay',
  // Adds a tag from the closed list at a head or body anchor, as the page streams.
  'edit-html',
  // Applies RFC 6902 add, replace and remove to a JSON body of up to 4 MiB, all or nothing.
  'edit-json',
  // Adds lines at the start or end of a text body of up to 4 MiB.
  'edit-text',
  // Runs a profile's standing response steps on every matching answer from the origin.
  'standing',
] as const;

export type AdapterMechanism = (typeof ADAPTER_MECHANISMS)[number];

export function isAdapterMechanism(name: string): name is AdapterMechanism {
  return (ADAPTER_MECHANISMS as readonly string[]).includes(name);
}
