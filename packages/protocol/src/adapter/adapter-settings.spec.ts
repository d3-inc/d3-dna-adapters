import { configure, dispose } from '@logtape/logtape';
import { createLogRecorder } from '@logtape/testing';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DNA_ENDPOINT,
  dnaEndpoint,
  readAdapterSettings,
  type SettingLookup,
} from './adapter-settings';
import { DEFAULT_PAYMENT_TIMEOUT_MS, DEFAULT_POLICY_TIMEOUT_MS } from './http-policy-client';
import { isSwitchedOff } from './settings.utils';

const KEY = 'd3_k_new';
const OLD_KEY = 'd3_k_old';
const CUSTOM = 'https://edge-api.example/v1/decision';

const from =
  (vars: Record<string, string | undefined>): SettingLookup =>
  (name) =>
    vars[name];

describe('dnaEndpoint', () => {
  it('should call the default endpoint when a DNA_API_KEY is all there is', () => {
    expect(dnaEndpoint({ hasDnaApiKey: true })).toBe(DEFAULT_DNA_ENDPOINT);
  });

  it('should call a named endpoint, with or without a key', () => {
    expect(dnaEndpoint({ endpoint: CUSTOM, hasDnaApiKey: true })).toBe(CUSTOM);
    expect(dnaEndpoint({ endpoint: CUSTOM, hasDnaApiKey: false })).toBe(CUSTOM);
  });

  it('should stay off with neither a key nor an endpoint', () => {
    expect(dnaEndpoint({ hasDnaApiKey: false })).toBeUndefined();
  });

  it('should stay off on an empty endpoint even with a key', () => {
    expect(dnaEndpoint({ endpoint: '', hasDnaApiKey: true })).toBeUndefined();
  });

  it('should stay off under DNA_ENABLED=false, in any case, whatever else is set', () => {
    expect(dnaEndpoint({ hasDnaApiKey: true, enabled: 'false' })).toBeUndefined();
    expect(dnaEndpoint({ endpoint: CUSTOM, hasDnaApiKey: false, enabled: ' FALSE ' })).toBeUndefined();
  });

  it('should ignore any DNA_ENABLED value but false', () => {
    expect(dnaEndpoint({ hasDnaApiKey: true, enabled: 'true' })).toBe(DEFAULT_DNA_ENDPOINT);
    expect(dnaEndpoint({ hasDnaApiKey: true, enabled: 'no' })).toBe(DEFAULT_DNA_ENDPOINT);
  });
});

describe('readAdapterSettings: an exclusion list past the cap', () => {
  it('warns once per isolate, not on every request', async () => {
    const recorder = createLogRecorder();
    await configure({
      reset: true,
      sinks: { recorder: recorder.sink },
      loggers: [
        { category: ['d3-edge'], lowestLevel: 'debug', sinks: ['recorder'] },
        { category: ['logtape', 'meta'], lowestLevel: 'warning', sinks: [] },
      ],
    });
    const env = { DNA_EXCLUDE_HEADERS: Array.from({ length: 131 }, (_, i) => `x-w-${i}`).join(',') };
    try {
      readAdapterSettings((name) => env[name as keyof typeof env]);
      readAdapterSettings((name) => env[name as keyof typeof env]);
      const warnings = recorder.records.filter((r) => r.level === 'warning');
      expect(warnings).toHaveLength(1);
      expect(warnings[0].category).toEqual(['d3-edge', 'adapter-settings']);
    } finally {
      await dispose();
    }
  });
});

describe('readAdapterSettings', () => {
  it('should switch on from DNA_API_KEY alone', () => {
    const s = readAdapterSettings(from({ DNA_API_KEY: KEY }));
    expect(s.endpoint).toBe(DEFAULT_DNA_ENDPOINT);
    expect(s.apiKey).toBe(KEY);
  });

  it('should leave a legacy key with no URL switched off, as it was before DNA_API_KEY', () => {
    expect(readAdapterSettings(from({ POLICY_ADAPTER_KEY: OLD_KEY })).endpoint).toBeUndefined();
    expect(readAdapterSettings(from({ POLICY_SHARED_SECRET: OLD_KEY })).endpoint).toBeUndefined();
  });

  it('should run a legacy install exactly as configured', () => {
    const s = readAdapterSettings(
      from({
        POLICY_WORKER_URL: CUSTOM,
        POLICY_ADAPTER_KEY: OLD_KEY,
        POLICY_TIMEOUT_MS: '700',
        POLICY_PAYMENT_TIMEOUT_MS: '9000',
        FAIL_MODE: 'closed',
        DEBUG_LOG_RAW_PAYLOAD: 'true',
      })
    );
    expect(s).toEqual({
      endpoint: CUSTOM,
      apiKey: OLD_KEY,
      timeoutMs: 700,
      paymentTimeoutMs: 9000,
      failMode: 'closed',
      debugLogRawPayload: true,
      exclude: { headers: [], cookies: [] },
      sampleRate: 1,
      localRules: true,
      relay: true,
      relayCarry: false,
      sendBody: true,
      sendValues: { headers: [], cookies: [] },
      chosenBySite: { timeoutMs: true, paymentTimeoutMs: true, sampleRate: false },
    });
  });

  it('keeps request bodies back only for false, in any case', () => {
    expect(readAdapterSettings(from({ DNA_API_KEY: KEY })).sendBody).toBe(true);
    for (const value of ['false', 'False', ' FALSE ']) {
      expect(readAdapterSettings(from({ DNA_API_KEY: KEY, DNA_SEND_BODY: value })).sendBody).toBe(false);
    }
  });

  it('should read the values the site always sends, header names in any case', () => {
    const settings = readAdapterSettings(
      from({ DNA_API_KEY: KEY, DNA_SEND_HEADERS: 'X-Api-Key, x-token', DNA_SEND_COOKIES: 'Tier' })
    );
    expect(settings.sendValues).toEqual({ headers: ['x-api-key', 'x-token'], cookies: ['Tier'] });
  });

  it('should open the carry lock only on exactly true', () => {
    expect(readAdapterSettings(from({ DNA_API_KEY: KEY, DNA_RELAY_CARRY: 'true' })).relayCarry).toBe(true);
    for (const value of ['TRUE', '1', 'yes', '']) {
      expect(readAdapterSettings(from({ DNA_API_KEY: KEY, DNA_RELAY_CARRY: value })).relayCarry).toBe(false);
    }
  });

  it('should keep the empty legacy URL as an off switch', () => {
    expect(readAdapterSettings(from({ POLICY_WORKER_URL: '', DNA_API_KEY: KEY })).endpoint).toBeUndefined();
  });

  it('should still read POLICY_SHARED_SECRET as the key', () => {
    expect(
      readAdapterSettings(from({ POLICY_WORKER_URL: CUSTOM, POLICY_SHARED_SECRET: OLD_KEY })).apiKey
    ).toBe(OLD_KEY);
  });

  it('should prefer each DNA_ name over the name it replaces', () => {
    const s = readAdapterSettings(
      from({
        DNA_API_KEY: KEY,
        POLICY_ADAPTER_KEY: OLD_KEY,
        DNA_ENDPOINT: CUSTOM,
        POLICY_WORKER_URL: 'https://old.example/v1/decision',
        DNA_TIMEOUT_MS: '300',
        POLICY_TIMEOUT_MS: '700',
        DNA_PAYMENT_TIMEOUT_MS: '4000',
        POLICY_PAYMENT_TIMEOUT_MS: '9000',
        DNA_FAIL_MODE: 'open',
        FAIL_MODE: 'closed',
        DNA_DEBUG_LOG_RAW_PAYLOAD: 'false',
        DEBUG_LOG_RAW_PAYLOAD: 'true',
      })
    );
    expect(s).toEqual({
      endpoint: CUSTOM,
      apiKey: KEY,
      timeoutMs: 300,
      paymentTimeoutMs: 4000,
      failMode: 'open',
      debugLogRawPayload: false,
      exclude: { headers: [], cookies: [] },
      sampleRate: 1,
      localRules: true,
      relay: true,
      relayCarry: false,
      sendBody: true,
      sendValues: { headers: [], cookies: [] },
      chosenBySite: { timeoutMs: true, paymentTimeoutMs: true, sampleRate: false },
    });
  });

  it('should read the exclusions as names: headers lowercase, cookies as sent, blanks and repeats dropped', () => {
    const s = readAdapterSettings(
      from({
        DNA_EXCLUDE_HEADERS: ' X-Api-Key, ,x-api-key,X-Partner ',
        DNA_EXCLUDE_COOKIES: 'SessionId, cart,SessionId',
      })
    );
    expect(s.exclude).toEqual({ headers: ['x-api-key', 'x-partner'], cookies: ['SessionId', 'cart'] });
    expect(readAdapterSettings(from({ DNA_EXCLUDE_HEADERS: '' })).exclude).toEqual({
      headers: [],
      cookies: [],
    });
  });

  it('should switch on a half-migrated install: DNA_API_KEY beside the legacy URL', () => {
    const s = readAdapterSettings(from({ DNA_API_KEY: KEY, POLICY_WORKER_URL: CUSTOM }));
    expect(s.endpoint).toBe(CUSTOM);
  });

  it('should switch on a half-migrated install: DNA_ENDPOINT beside the legacy key', () => {
    const s = readAdapterSettings(from({ DNA_ENDPOINT: CUSTOM, POLICY_ADAPTER_KEY: OLD_KEY }));
    expect(s).toMatchObject({ endpoint: CUSTOM, apiKey: OLD_KEY });
  });

  it('should fall back to the default budgets and fail open on missing or unusable values', () => {
    const s = readAdapterSettings(
      from({ DNA_TIMEOUT_MS: 'soon', DNA_PAYMENT_TIMEOUT_MS: '0', DNA_FAIL_MODE: 'shut' })
    );
    expect(s).toMatchObject({
      timeoutMs: DEFAULT_POLICY_TIMEOUT_MS,
      paymentTimeoutMs: DEFAULT_PAYMENT_TIMEOUT_MS,
      failMode: 'open',
      debugLogRawPayload: false,
    });
  });

  it('should let an earlier source win per setting, whatever name the later one uses', () => {
    const config = from({ DNA_FAIL_MODE: 'closed', DNA_API_KEY: KEY });
    const env = from({ FAIL_MODE: 'open', POLICY_WORKER_URL: CUSTOM, DNA_TIMEOUT_MS: '300' });
    const s = readAdapterSettings(config, env);
    expect(s).toMatchObject({ apiKey: KEY, failMode: 'closed', timeoutMs: 300, endpoint: CUSTOM });
  });

  it('should switch on by the name the sent key came from, not by a DNA_API_KEY elsewhere', () => {
    const config = from({ POLICY_ADAPTER_KEY: OLD_KEY });
    const env = from({ DNA_API_KEY: KEY });
    const s = readAdapterSettings(config, env);
    expect(s).toMatchObject({ apiKey: OLD_KEY, endpoint: undefined });
  });
});

describe('isSwitchedOff', () => {
  it('should read DNA_ENABLED=false, in any case and with spaces, as off', () => {
    expect(isSwitchedOff('false')).toBe(true);
    expect(isSwitchedOff(' FALSE ')).toBe(true);
    expect(isSwitchedOff(false)).toBe(true);
  });

  it('should read any other value, or none, as not switched off', () => {
    expect(isSwitchedOff(undefined)).toBe(false);
    expect(isSwitchedOff('')).toBe(false);
    expect(isSwitchedOff('no')).toBe(false);
  });
});

describe('readAdapterSettings: empty values', () => {
  it('should not let an empty DNA_ name hide the setting it replaces', () => {
    const s = readAdapterSettings(
      from({
        POLICY_WORKER_URL: CUSTOM,
        DNA_API_KEY: '',
        POLICY_ADAPTER_KEY: OLD_KEY,
        DNA_FAIL_MODE: '',
        FAIL_MODE: 'closed',
        DNA_TIMEOUT_MS: '',
        POLICY_TIMEOUT_MS: '700',
      })
    );
    expect(s).toMatchObject({ endpoint: CUSTOM, apiKey: OLD_KEY, failMode: 'closed', timeoutMs: 700 });
  });

  it('should stay off on an empty DNA_API_KEY alone', () => {
    expect(readAdapterSettings(from({ DNA_API_KEY: '' })).endpoint).toBeUndefined();
  });

  it('should treat an empty DNA_ENABLED as unset', () => {
    expect(readAdapterSettings(from({ DNA_API_KEY: KEY, DNA_ENABLED: '' })).endpoint).toBe(
      DEFAULT_DNA_ENDPOINT
    );
  });
});

describe('readAdapterSettings: generic legacy names', () => {
  it('should ignore a host app DEBUG_LOG_RAW_PAYLOAD on a DNA_API_KEY install', () => {
    const s = readAdapterSettings(from({ DNA_API_KEY: KEY, DEBUG_LOG_RAW_PAYLOAD: 'true' }));
    expect(s.debugLogRawPayload).toBe(false);
  });

  it('should still read DEBUG_LOG_RAW_PAYLOAD on an install configured with POLICY_WORKER_URL', () => {
    const s = readAdapterSettings(from({ POLICY_WORKER_URL: CUSTOM, DEBUG_LOG_RAW_PAYLOAD: 'true' }));
    expect(s.debugLogRawPayload).toBe(true);
  });

  it('should read FAIL_MODE everywhere, so a half-finished migration never loosens fail-closed', () => {
    expect(readAdapterSettings(from({ DNA_API_KEY: KEY, FAIL_MODE: 'closed' })).failMode).toBe('closed');
    expect(readAdapterSettings(from({ DNA_ENDPOINT: CUSTOM, FAIL_MODE: 'closed' })).failMode).toBe('closed');
  });
});

describe('readAdapterSettings: sample rate', () => {
  it('should read a rate in (0, 1]', () => {
    expect(readAdapterSettings(from({ DNA_SAMPLE_RATE: '0.25' })).sampleRate).toBe(0.25);
    expect(readAdapterSettings(from({ DNA_SAMPLE_RATE: '1' })).sampleRate).toBe(1);
  });

  it('should round a rate to 1/n, no lower than 1/1000, so each sent request stands for a whole number', () => {
    expect(readAdapterSettings(from({ DNA_SAMPLE_RATE: '0.6' })).sampleRate).toBe(0.5);
    expect(readAdapterSettings(from({ DNA_SAMPLE_RATE: '0.3' })).sampleRate).toBe(1 / 3);
    expect(readAdapterSettings(from({ DNA_SAMPLE_RATE: '0.0001' })).sampleRate).toBe(0.001);
  });

  it('should send everything on a missing or unusable rate', () => {
    for (const raw of [undefined, '', '0', '-0.5', '1.5', 'abc', 'Infinity']) {
      expect(readAdapterSettings(from({ DNA_SAMPLE_RATE: raw })).sampleRate, String(raw)).toBe(1);
    }
  });
});

describe('readAdapterSettings: what a profile may change', () => {
  it('should apply local rules unless DNA_LOCAL_RULES is false', () => {
    expect(readAdapterSettings(from({})).localRules).toBe(true);
    expect(readAdapterSettings(from({ DNA_LOCAL_RULES: 'true' })).localRules).toBe(true);
    expect(readAdapterSettings(from({ DNA_LOCAL_RULES: ' False ' })).localRules).toBe(false);
  });

  it("should record nothing as the site's choice when nothing is set", () => {
    expect(readAdapterSettings(from({})).chosenBySite).toEqual({
      timeoutMs: false,
      paymentTimeoutMs: false,
      sampleRate: false,
    });
  });

  it('should record each value the site set, under any of its names, even one it cannot read', () => {
    const s = readAdapterSettings(
      from({ POLICY_TIMEOUT_MS: '3000', DNA_PAYMENT_TIMEOUT_MS: '20000', DNA_SAMPLE_RATE: 'abc' })
    );
    expect(s.chosenBySite).toEqual({ timeoutMs: true, paymentTimeoutMs: true, sampleRate: true });
  });
});

describe('the relay switch', () => {
  it('is on unless the site sets DNA_RELAY=false', () => {
    expect(readAdapterSettings(() => undefined).relay).toBe(true);
    expect(readAdapterSettings((name) => (name === 'DNA_RELAY' ? 'false' : undefined)).relay).toBe(false);
  });
});
