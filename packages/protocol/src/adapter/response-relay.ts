import type { RelayTarget } from '../types';
import { hasCacheDirective } from './edit-body';
import { linkHeaderNamesForbiddenRel } from './link-rel';
import { isProtectedHeader } from './plan';
import type { ProfileStore } from './profile-store';
import { carriesSiteCredentials, relayRequestHeaders, sendToRelay, type HostRelay } from './relay';

export const ORIGIN_STATUS_HEADER = 'x-d3-origin-status';

/** Sends one origin answer to DNA and returns what to serve in its place. */
export interface ResponseRelay {
  /** False for a private answer unless both `carry` locks are open. */
  mayShare: (target: RelayTarget, answer: Response) => boolean;
  /** Null when DNA did not serve it, or while the host's relays are paused. */
  send: (target: RelayTarget, answer: Response, body: Uint8Array<ArrayBuffer>) => Promise<Response | null>;
}

export type ResponseRelayHost = HostRelay & {
  profiles: Pick<ProfileStore, 'pauseRelays' | 'relaysPaused'>;
};

/** Null when this build has no relay endpoint: a response relay is then one it cannot run. */
export function responseRelayFor(request: Request, relay: ResponseRelayHost): ResponseRelay | null {
  const { at } = relay;
  if (at === null) return null;

  return {
    mayShare: (target, answer) => carriesSiteCredentials(target, at) || !isPrivateAnswer(request, answer),
    send: async (target, answer, body) => {
      if (relay.profiles.relaysPaused(relay.host, Date.now())) return null;

      const headers = responseRelayHeaders(relayRequestHeaders(request, at, target, relay.ip), answer);
      return sendToRelay(target, relay, { method: 'POST', headers, body, budgetMs: target.budgetMs });
    },
  };
}

/** An answer meant for one visitor: a signed-in call, or one the origin marks private or sets a cookie on. */
export function isPrivateAnswer(request: Request, answer: Response): boolean {
  return (
    request.headers.has('authorization') ||
    answer.headers.has('set-cookie') ||
    hasCacheDirective(answer.headers, ['private', 'no-store'])
  );
}

/** The visitor's request headers without those about its own body, then what describes the origin's answer. */
function responseRelayHeaders(visitor: Headers, answer: Response): Headers {
  const headers = new Headers();
  visitor.forEach((value, name) => {
    if (!name.startsWith('content-')) headers.append(name, value);
  });
  const type = answer.headers.get('content-type');
  if (type !== null) headers.set('content-type', type);
  headers.set(ORIGIN_STATUS_HEADER, String(answer.status));
  return headers;
}

/**
 * The origin's headers with DNA's over them. DNA sets the content type its body has, and nothing else a header step
 * may not: the site's own security headers and cookies stay the origin's.
 */
export function relayedHeaders(origin: Headers, served: Headers): Headers {
  const headers = new Headers(origin);
  headers.delete('content-type');
  served.forEach((value, name) => {
    if (name !== 'content-type' && isProtectedHeader('response', name)) return;

    if (name === 'link' && linkHeaderNamesForbiddenRel(value)) return;

    headers.set(name, value);
  });
  return headers;
}
