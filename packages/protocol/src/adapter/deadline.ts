/** A timer this late ran behind because the instance itself was busy (a cold start, say), not the server. */
export const STALL_LATENESS_MS = 25;

/** Once, after a stall: long enough for an answer already in the socket to be read. */
export const STALL_GRACE_MS = 100;

/**
 * Aborts `controller` after `timeoutMs`. A timer that runs late may find the answer waiting unread, so it aborts
 * after STALL_GRACE_MS instead of at once. Returns the function that cancels the abort.
 */
export function armDeadline(controller: AbortController, timeoutMs: number): () => void {
  const deadline = Date.now() + timeoutMs;
  const abort = () => controller.abort();
  let timer = setTimeout(() => {
    if (Date.now() - deadline >= STALL_LATENESS_MS) timer = setTimeout(abort, STALL_GRACE_MS);
    else abort();
  }, timeoutMs);
  return () => clearTimeout(timer);
}
