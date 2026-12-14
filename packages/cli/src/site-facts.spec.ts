import { describe, expect, it } from 'vitest';
import { readSiteFacts } from './site-facts';

const resultWith = (sitemap: unknown, llmsTxt: unknown = {}) => ({ find: { sitemap, llmsTxt } });

describe('readSiteFacts', () => {
  it('reads the sitemap, its broken links and /llms.txt', () => {
    const result = resultWith(
      { url: 'https://example.com/sitemap.xml', status: 200, brokenLinks: [{ path: '/gone', status: 404 }] },
      { status: null }
    );
    expect(readSiteFacts(result)).toEqual({
      sitemapUrl: 'https://example.com/sitemap.xml',
      sitemapStatus: 200,
      brokenLinks: [{ path: '/gone', status: 404 }],
      llmsTxtStatus: null,
    });
  });

  it.each([undefined, null, 'x', [], {}, { find: null }, { find: { sitemap: [] } }])(
    'reads no facts from %j',
    (result) => {
      expect(readSiteFacts(result)).toEqual({ brokenLinks: [] });
    }
  );

  it('skips a field of the wrong type', () => {
    const result = resultWith({ url: 42, status: '404', brokenLinks: {} }, { status: 404.5 });
    expect(readSiteFacts(result)).toEqual({ brokenLinks: [] });
  });

  it('drops a broken link with no path, and keeps one whose status it cannot read by its path', () => {
    const result = resultWith({
      brokenLinks: [null, 'gone', { status: 404 }, { path: 7 }, { path: '/old', status: '500' }],
    });
    expect(readSiteFacts(result).brokenLinks).toEqual([{ path: '/old' }]);
  });
});
