import {
  readAdapterSettings,
  type AdapterSettingName,
  type AdapterSettings,
  type SettingLookup,
} from '@d3-inc/d3-dna-protocol';

/**
 * A run waits this long for a decision and no longer. Lambda counts a waiting run against the account's
 * concurrency, so the other adapters' 5 s would let a slow endpoint throttle the whole distribution.
 */
export const DEFAULT_LAMBDA_EDGE_TIMEOUT_MS = 1_000;

/** Lambda@Edge gives a function no environment variables, so every setting is built into the bundle. */
export interface LambdaEdgeConfig {
  /** The org's API key. Set ⇒ DNA is on, calling the default endpoint. */
  apiKey?: string;
  /** Decision endpoint override; empty ⇒ off. */
  endpoint?: string;
  /** `false` turns DNA off without removing the key. */
  enabled?: boolean;
  /** Budget for the policy call, ms (default 1000). */
  timeoutMs?: number;
  /** Budget for a request presenting a payment, ms (default 15000). */
  paymentTimeoutMs?: number;
  /** "open" (default): pass traffic when the policy call fails; "closed": block. */
  failMode?: 'open' | 'closed';
  /** Forward every request header but the credentials, for the worker's request record. Off in production. */
  debugLogRawPayload?: boolean;
  /** Share of requests sent for a decision, as 1/n (default 1); payments and signed requests are always sent. */
  sampleRate?: number;
  /**
   * True once the viewer-response function, with the same `apiKey`, is on every cache behavior this one is on.
   * It declares revision 2, which promises our cookies on a passed response, and opens the browser check and rules
   * on any header or cookie.
   */
  viewerResponse?: boolean;
  /** Request headers kept back from DNA. Every other one but the credentials is sent when `viewerResponse` is set. */
  excludeHeaders?: string[];
  /** Cookies kept back from DNA, by name. */
  excludeCookies?: string[];
  /** Headers whose value DNA always gets. One that reads like a credential otherwise goes by name alone. */
  sendHeaders?: string[];
  /** Cookies whose value DNA always gets. A cookie otherwise goes by name alone. */
  sendCookies?: string[];
}

function configLookup(config: LambdaEdgeConfig): SettingLookup {
  const byName: Partial<Record<AdapterSettingName, string>> = {
    DNA_API_KEY: config.apiKey,
    DNA_ENDPOINT: config.endpoint,
    DNA_ENABLED: config.enabled?.toString(),
    DNA_FAIL_MODE: config.failMode,
    DNA_TIMEOUT_MS: (config.timeoutMs ?? DEFAULT_LAMBDA_EDGE_TIMEOUT_MS).toString(),
    DNA_PAYMENT_TIMEOUT_MS: config.paymentTimeoutMs?.toString(),
    DNA_DEBUG_LOG_RAW_PAYLOAD: config.debugLogRawPayload?.toString(),
    DNA_SAMPLE_RATE: config.sampleRate?.toString(),
    DNA_EXCLUDE_HEADERS: config.excludeHeaders?.join(','),
    DNA_EXCLUDE_COOKIES: config.excludeCookies?.join(','),
    DNA_SEND_HEADERS: config.sendHeaders?.join(','),
    DNA_SEND_COOKIES: config.sendCookies?.join(','),
  };
  return (name) => byName[name];
}

export function resolveConfig(config: LambdaEdgeConfig = {}): AdapterSettings {
  return readAdapterSettings(configLookup(config));
}
