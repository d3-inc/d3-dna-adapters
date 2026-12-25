import {
  readAdapterSettings,
  type AdapterSettingName,
  type AdapterSettings,
  type SettingLookup,
} from '@d3-inc/d3-dna-protocol';

/** Options for the D3 middleware; anything omitted falls back to env vars. */
export interface D3MiddlewareConfig {
  /** The org's API key. Set ⇒ DNA is on, calling the default endpoint. */
  apiKey?: string;
  /** Decision endpoint override; empty ⇒ off. */
  endpoint?: string;
  /** `false` turns DNA off without removing the key. */
  enabled?: boolean;
  /** Hot-path budget for the policy call, ms (default 5000). */
  timeoutMs?: number;
  /** Budget for a request presenting a payment, ms (default 15000). Sized in
   *  seconds, not the hot path's milliseconds: settlement happens inside it. */
  paymentTimeoutMs?: number;
  /** "open" (default): pass traffic when the policy call fails; "closed": block. */
  failMode?: 'open' | 'closed';
  /** Forward every request header but the credentials, for the worker's request
   *  record (kept only under its own DEBUG_LOG_RAW_PAYLOAD). Off in production. */
  debugLogRawPayload?: boolean;
  /** Request headers kept back from DNA: it is told the name is kept back and can never ask for it. */
  excludeHeaders?: string | string[];
  /** Cookies kept back from DNA: it is told the name is kept back and can never ask for it. */
  excludeCookies?: string | string[];
  /** Share of requests sent for a decision, as 1/n (default 1); payments and signed requests are always sent. Set, it wins over any of DNA's sample rules that would lower it. */
  sampleRate?: number;
  /** `false` ignores the block rules DNA's profile carries, so every request takes the decision call. */
  localRules?: boolean;
  /** `false` never sends a request to DNA in place of the site, whatever DNA's profile or plan asks. */
  relay?: boolean;
  /** `true` lets a relay DNA marks `carry: "all"` send the visitor's `Authorization` and cookies. Off by default. */
  relayCarry?: boolean;
  /** `false` keeps every request body back from DNA. Otherwise a call carries one only where a rule needs it. */
  sendBody?: boolean;
  /** Headers and cookies whose value DNA always gets. A cookie, or a header that reads like a credential, otherwise goes by name until a rule needs it. */
  sendHeaders?: string | string[];
  sendCookies?: string | string[];
  /** @deprecated `endpoint`. Unlike `apiKey`, the old key names need this set to switch DNA on. */
  policyWorkerUrl?: string;
  /** @deprecated `apiKey` */
  adapterKey?: string;
  /** @deprecated `apiKey` */
  sharedSecret?: string;
}

function envVar(key: AdapterSettingName): string | undefined {
  return typeof process !== 'undefined' ? process.env?.[key] : undefined;
}

// Each option under the env name it stands in for, so the config and the env
// resolve through one rule.
function configLookup(config: D3MiddlewareConfig): SettingLookup {
  const byName: Partial<Record<AdapterSettingName, string>> = {
    DNA_API_KEY: config.apiKey,
    POLICY_ADAPTER_KEY: config.adapterKey,
    POLICY_SHARED_SECRET: config.sharedSecret,
    DNA_ENDPOINT: config.endpoint,
    POLICY_WORKER_URL: config.policyWorkerUrl,
    DNA_ENABLED: config.enabled?.toString(),
    DNA_FAIL_MODE: config.failMode,
    DNA_TIMEOUT_MS: config.timeoutMs?.toString(),
    DNA_PAYMENT_TIMEOUT_MS: config.paymentTimeoutMs?.toString(),
    DNA_DEBUG_LOG_RAW_PAYLOAD: config.debugLogRawPayload?.toString(),
    DNA_EXCLUDE_HEADERS: listSetting(config.excludeHeaders),
    DNA_EXCLUDE_COOKIES: listSetting(config.excludeCookies),
    DNA_SAMPLE_RATE: config.sampleRate?.toString(),
    DNA_LOCAL_RULES: config.localRules?.toString(),
    DNA_RELAY: config.relay?.toString(),
    DNA_RELAY_CARRY: config.relayCarry?.toString(),
    DNA_SEND_BODY: config.sendBody?.toString(),
    DNA_SEND_HEADERS: listSetting(config.sendHeaders),
    DNA_SEND_COOKIES: listSetting(config.sendCookies),
  };
  return (name) => byName[name];
}

function listSetting(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value.join(',') : value;
}

export function resolveConfig(config: D3MiddlewareConfig = {}): AdapterSettings {
  return readAdapterSettings(configLookup(config), envVar);
}
