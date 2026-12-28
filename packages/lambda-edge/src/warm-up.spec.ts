import { describe, expect, it, vi } from 'vitest';
import { rehearsalConfigOf, warmUp } from './warm-up';

const CONFIG = { apiKey: 'test-key', endpoint: 'https://edge-api.example/v1/decision' };

describe('rehearsalConfigOf', () => {
  it("rehearses at full sampling, whatever the site's rate, and keeps its other settings", () => {
    expect(rehearsalConfigOf({ ...CONFIG, sampleRate: 0.01, failMode: 'closed' })).toEqual({
      ...CONFIG,
      sampleRate: 1,
      failMode: 'closed',
    });
  });
});

describe('warmUp', () => {
  it('connects to the endpoint host without the key and without a decision call', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(null, { status: 404 }));

    await warmUp(CONFIG, { fetchImpl });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe('https://edge-api.example/');
    expect(init?.method).toBe('HEAD');
    expect(init?.headers).toBeUndefined();
    expect(init?.body).toBeUndefined();
  });

  it('does not throw when the endpoint cannot be reached', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      throw new TypeError('fetch failed');
    });

    await expect(warmUp(CONFIG, { fetchImpl })).resolves.toBeUndefined();
  });

  it('makes no connection when DNA is off', async () => {
    const fetchImpl = vi.fn<typeof fetch>();

    await warmUp({}, { fetchImpl });

    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
