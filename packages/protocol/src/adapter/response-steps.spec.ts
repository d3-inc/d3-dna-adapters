import { describe, expect, it } from 'vitest';
import type { ResponseStep } from '../types';
import vectors from '../vectors/json-patch.json';
import { applyJsonPatch, EDIT_BODY_MAX_BYTES, renderTag } from './edit-body';
import { NO_EXCLUSIONS } from './forward-all';
import { requestFacts } from './local-rules';
import { applyResponseSteps, standingStepsFor, type HtmlInserter } from './response-steps';

const GET = { method: 'GET', decoded: false };

const page = (headers: Record<string, string> = {}) =>
  new Response('<html><head></head><body>hi</body></html>', {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8', 'content-length': '41', etag: '"a"', ...headers },
  });

const json = (body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json', ...headers },
  });

const fakeInserter: HtmlInserter = (response, inserts) =>
  new Response(
    response.body === null
      ? null
      : response.body.pipeThrough(
          new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
              const text = new TextDecoder().decode(chunk);
              controller.enqueue(
                new TextEncoder().encode(
                  text.replace('</head>', `${inserts.map((i) => i.html).join('')}</head>`)
                )
              );
            },
          })
        ),
    response
  );

describe('applyJsonPatch: the shared vectors', () => {
  for (const vector of vectors.cases) {
    it(vector.name, () => {
      expect(applyJsonPatch(vector.doc, vector.ops as never)).toEqual(vector.expect);
    });
  }
});

describe('applyResponseSteps', () => {
  it('runs a header step whose when holds, and skips one whose when fails', async () => {
    const { response, results } = await applyResponseSteps(
      page(),
      [
        {
          do: 'header.set',
          name: 'x-robots-tag',
          value: 'noai',
          when: { status: [200], type: ['text/html'] },
        },
        { do: 'header.set', name: 'x-json-only', value: '1', when: { type: ['application/json'] } },
      ],
      GET
    );

    expect(response.headers.get('x-robots-tag')).toBe('noai');
    expect(response.headers.has('x-json-only')).toBe(false);
    expect(results.map((result) => result.outcome)).toEqual(['applied', 'skipped']);
    expect(await response.text()).toBe('<html><head></head><body>hi</body></html>');
  });

  it('patches a JSON body all or nothing, and drops what described the old bytes', async () => {
    const steps: ResponseStep[] = [
      { do: 'json.patch', ops: [{ op: 'add', path: '/tools/-', value: { name: 'dna_pay' } }] },
    ];
    const { response, results } = await applyResponseSteps(
      json({ tools: [{ name: 'search' }] }, { etag: '"x"', 'content-length': '30' }),
      steps,
      GET
    );

    expect(await response.json()).toEqual({ tools: [{ name: 'search' }, { name: 'dna_pay' }] });
    expect(response.headers.has('etag')).toBe(false);
    expect(response.headers.has('content-length')).toBe(false);
    expect(results[0].outcome).toBe('applied');
  });

  it('leaves the body as it was when a patch cannot apply', async () => {
    const { response, results } = await applyResponseSteps(
      json({ a: 1 }),
      [{ do: 'json.patch', ops: [{ op: 'replace', path: '/missing', value: 2 }] }],
      GET
    );

    expect(await response.json()).toEqual({ a: 1 });
    expect(results[0].outcome).toBe('failed');
  });

  it('appends lines to a text body', async () => {
    const robots = new Response('User-agent: *\nAllow: /', { headers: { 'content-type': 'text/plain' } });
    const { response } = await applyResponseSteps(
      robots,
      [{ do: 'text.append', at: 'end', text: 'User-agent: GPTBot\nDisallow: /private' }],
      GET
    );

    expect(await response.text()).toBe('User-agent: *\nAllow: /\nUser-agent: GPTBot\nDisallow: /private\n');
  });

  it('reports html.insert unsupported on a build with no HTML editor, and inserts with one', async () => {
    const step: ResponseStep = {
      do: 'html.insert',
      at: 'head-end',
      tag: 'script',
      attrs: { src: '/.well-known/d3/tag.js', async: '' },
    };
    const without = await applyResponseSteps(page(), [step], GET);
    const withEditor = await applyResponseSteps(page(), [step], { ...GET, insertHtml: fakeInserter });

    expect(without.results[0].outcome).toBe('unsupported');
    expect(await withEditor.response.text()).toBe(
      '<html><head><script src="/.well-known/d3/tag.js" async></script></head><body>hi</body></html>'
    );
    expect(withEditor.response.headers.has('content-length')).toBe(false);
  });

  it('never edits a body marked no-transform, a range, a HEAD answer, or one still encoded', async () => {
    const step: ResponseStep = { do: 'text.append', at: 'end', text: 'x' };
    const text = (headers: Record<string, string>, status = 200) =>
      new Response('a', { status, headers: { 'content-type': 'text/plain', ...headers } });
    const outcomes = await Promise.all([
      applyResponseSteps(text({ 'cache-control': 'public, no-transform' }), [step], GET),
      applyResponseSteps(text({ 'content-range': 'bytes 0-0/1' }, 206), [step], GET),
      applyResponseSteps(text({}), [step], { ...GET, method: 'HEAD' }),
      applyResponseSteps(text({ 'content-encoding': 'gzip' }), [step], GET),
    ]);

    expect(outcomes.map(({ results }) => results[0].outcome)).toEqual([
      'skipped',
      'skipped',
      'skipped',
      'skipped',
    ]);
  });

  it('passes a body past the cap through untouched, and reports the edit failed', async () => {
    const large = 'x'.repeat(EDIT_BODY_MAX_BYTES + 1);
    const { response, results } = await applyResponseSteps(
      new Response(large, { headers: { 'content-type': 'text/plain' } }),
      [{ do: 'text.append', at: 'end', text: 'y' }],
      GET
    );

    expect((await response.text()).length).toBe(large.length);
    expect(results[0].outcome).toBe('failed');
  });
});

describe('applyResponseSteps: what a step may not open', () => {
  it('never appends to script, style or a component stream', async () => {
    const step: ResponseStep = { do: 'text.append', at: 'end', text: 'alert(1)' };
    const outcomes = await Promise.all(
      ['text/javascript', 'text/css', 'text/x-component', 'text/event-stream'].map((type) =>
        applyResponseSteps(new Response('a', { headers: { 'content-type': type } }), [step], GET)
      )
    );

    expect(outcomes.map(({ results }) => results[0].outcome)).toEqual([
      'skipped',
      'skipped',
      'skipped',
      'skipped',
    ]);
  });

  it("reads the origin's no-transform even after a header step removed it", async () => {
    const { results } = await applyResponseSteps(
      json({ a: 1 }, { 'cache-control': 'no-transform' }),
      [
        { do: 'header.remove', name: 'cache-control' },
        { do: 'json.patch', ops: [{ op: 'replace', path: '/a', value: 2 }] },
      ],
      GET
    );

    expect(results.map((result) => result.outcome)).toEqual(['applied', 'skipped']);
  });

  it('gives back the exact bytes, BOM and all, when a patch cannot apply', async () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('{"a":1}')]);
    const { response, results } = await applyResponseSteps(
      new Response(bytes, { headers: { 'content-type': 'application/json', 'content-length': '10' } }),
      [{ do: 'json.patch', ops: [{ op: 'replace', path: '/missing', value: 2 }] }],
      GET
    );

    expect(results[0].outcome).toBe('failed');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    expect(response.headers.get('content-length')).toBe('10');
  });
});

describe('standingStepsFor', () => {
  const profile = {
    id: 'p',
    ttlSeconds: 300,
    rules: [],
    standing: [{ match: {}, response: [{ do: 'header.set', name: 'x-a', value: '1' }] as ResponseStep[] }],
  };
  const facts = (path: string | null) => ({
    ...requestFacts(new Request('https://a.example/'), NO_EXCLUSIONS),
    path,
  });

  it('runs on an ordinary page and never on a well-known one', () => {
    expect(standingStepsFor(profile, facts('/pricing'))).toHaveLength(1);
    expect(standingStepsFor(profile, facts('/robots.txt'))).toEqual([]);
    expect(standingStepsFor(profile, facts('/.well-known/security.txt'))).toEqual([]);
    expect(standingStepsFor(profile, facts(null))).toEqual([]);
  });
});

describe('renderTag', () => {
  it('escapes attribute values and keeps a JSON block from closing its script', () => {
    expect(renderTag({ tag: 'meta', attrs: { name: 'x', content: '"><script>' } })).toBe(
      '<meta name="x" content="&quot;&gt;&lt;script&gt;">'
    );
    expect(renderTag({ tag: 'json', json: { a: '</script><b>' } })).toBe(
      '<script type="application/ld+json">{"a":"\\u003c/script\\u003e\\u003cb\\u003e"}</script>'
    );
  });
});

describe('applyResponseSteps: headers', () => {
  it('passes a protocol switch untouched, since a rebuilt response would lose its socket', async () => {
    const upgrade = new Response(null, { status: 200 });
    Object.defineProperty(upgrade, 'status', { value: 101 });
    const { response, results } = await applyResponseSteps(
      upgrade,
      [{ do: 'header.set', name: 'x-a', value: '1' }],
      GET
    );

    expect(response).toBe(upgrade);
    expect(results.map((result) => result.outcome)).toEqual(['skipped']);
  });

  it('appends beside an existing value rather than replacing it', async () => {
    const origin = new Response(null, { headers: { link: '</a>; rel="next"' } });
    const { response } = await applyResponseSteps(
      origin,
      [{ do: 'header.append', name: 'link', value: '</.well-known/poppy.json>; rel="alternate"' }],
      GET
    );

    expect(response.headers.get('link')).toBe('</a>; rel="next", </.well-known/poppy.json>; rel="alternate"');
  });
});
