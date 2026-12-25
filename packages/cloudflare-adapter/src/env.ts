export interface Env {
  /**
   * The policy worker, bound only by our own workers. Bound ⇒ it is the address
   * and DNA_ENDPOINT goes unread. The fleet deployment binds its `Fleet`
   * entrypoint and holds no key (wrangler.fleet.toml); our own sites bind the
   * default entrypoint and send DNA_API_KEY, checked as on the public endpoint.
   */
  POLICY_WORKER?: Fetcher;
  /** The org's API key, a secret. Set ⇒ DNA is on, calling the default endpoint. */
  DNA_API_KEY?: string;
  /** Decision endpoint override; empty ⇒ off. */
  DNA_ENDPOINT?: string;
  /** "false" turns DNA off without removing the key. */
  DNA_ENABLED?: string;
  /** "open" (default): pass traffic when the policy call fails (§8); "closed": block. */
  DNA_FAIL_MODE?: string;
  /** Hot-path budget for the policy call, ms (default 5000, §11). */
  DNA_TIMEOUT_MS?: string;
  /** Budget for a request presenting a payment, ms (default 15000). Sized in
   *  seconds, not the hot path's milliseconds: settlement happens inside this
   *  call, and the caller is waiting for it. */
  DNA_PAYMENT_TIMEOUT_MS?: string;
  /** "true" forwards every request header but the credentials, for the request record
   *  (kept only under the policy worker's own flag). Unset in production. */
  DNA_DEBUG_LOG_RAW_PAYLOAD?: string;
  /** Request headers kept back from DNA, comma-separated: it is told the name is kept back and can never ask for it. */
  DNA_EXCLUDE_HEADERS?: string;
  /** Cookies kept back from DNA, comma-separated: it is told the name is kept back and can never ask for it. */
  DNA_EXCLUDE_COOKIES?: string;
  /** Share of requests sent for a decision, as 1/n (default 1); payments and signed requests are always sent. Set, it wins over any of DNA's sample rules that would lower it. */
  DNA_SAMPLE_RATE?: string;
  /** `false` ignores the block rules DNA's profile carries, so every request takes the decision call. */
  DNA_LOCAL_RULES?: string;
  /** `false` never sends a request to DNA in place of the origin, whatever DNA's profile or plan asks. */
  DNA_RELAY?: string;
  /** `true` lets a relay DNA marks `carry: "all"` send the visitor's `Authorization` and cookies. Off by default. */
  DNA_RELAY_CARRY?: string;
  /** `false` keeps every request body back from DNA. Otherwise a call carries one only where a rule needs it. */
  DNA_SEND_BODY?: string;
  /** Headers whose value DNA always gets, comma-separated. One that reads like a credential otherwise goes by name until a rule needs it. */
  DNA_SEND_HEADERS?: string;
  /** Cookies whose value DNA always gets, comma-separated. A cookie otherwise goes by name until a rule needs it. */
  DNA_SEND_COOKIES?: string;
  /** @deprecated DNA_ENDPOINT. Unlike DNA_API_KEY, the old key names need this set to switch DNA on. */
  POLICY_WORKER_URL?: string;
  /** @deprecated DNA_API_KEY */
  POLICY_ADAPTER_KEY?: string;
  /** @deprecated DNA_API_KEY */
  POLICY_SHARED_SECRET?: string;
  /** @deprecated DNA_TIMEOUT_MS */
  POLICY_TIMEOUT_MS?: string;
  /** @deprecated DNA_PAYMENT_TIMEOUT_MS */
  POLICY_PAYMENT_TIMEOUT_MS?: string;
  /** @deprecated DNA_FAIL_MODE */
  FAIL_MODE?: string;
  /** @deprecated DNA_DEBUG_LOG_RAW_PAYLOAD. Read only alongside POLICY_WORKER_URL. */
  DEBUG_LOG_RAW_PAYLOAD?: string;
  /** Origin that is itself a Worker (no public hop). Takes precedence over ORIGIN_URL. */
  ORIGIN?: Fetcher;
  /** Origin override for proxying; default re-fetches the incoming request (zone routing). */
  ORIGIN_URL?: string;
}
