import { describe, expect, it } from 'vitest';
import type { RelayTarget, ResponseStep } from '../types';
import vectors from '../vectors/response-steps.json';
import { EDIT_BODY_MAX_BYTES } from './edit-body';
import { NO_EXCLUSIONS } from './forward-all';
import { renderTag } from './html-tag';
import { requestFacts } from './local-rules';
import { parsePlan } from './plan';
import type { ResponseRelay } from './response-relay';
import {
  applyResponseSteps,
  requiredStepFailed,
  standingStepsFor,
  type HtmlInserter,
} from './response-steps';

const GET = { method: 'GET', siteOrigin: 'https://shop.example', decoded: false, relay: null };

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

/** A DNA that answers with `served`, and keeps what it was sent. */
function relayServing(served: () => Response | null, mayShare = true) {
  const sent: { target: RelayTarget; status: number; body: Uint8Array }[] = [];
  const relay: ResponseRelay = {
    mayShare: () => mayShare,
    send: async (target, answer, body) => {
      sent.push({ target, status: answer.status, body });
      return served();
    },
  };
  return { powers: { ...GET, relay }, sent };
}

const EDIT: ResponseStep = { do: 'relay', to: 'edit' };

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
      '<html><head><script src="https://shop.example/.well-known/d3/tag.js" async></script></head><body>hi</body></html>'
    );
    expect(withEditor.response.headers.has('content-length')).toBe(false);
  });

  it('skips a step from a later contract and runs the ones around it', async () => {
    const { response, results } = await applyResponseSteps(
      page(),
      [{ do: 'unread' }, { do: 'header.set', name: 'x-a', value: '1' }],
      GET
    );

    expect(results.map(({ outcome }) => outcome)).toEqual(['unsupported', 'applied']);
    expect(response.headers.get('x-a')).toBe('1');
  });
});

describe('applyResponseSteps: a response relay', () => {
  it("serves DNA's version of the answer, on the origin's headers but those of its old bytes", async () => {
    const { powers, sent } = relayServing(
      () => new Response('{"a":2}', { status: 200, headers: { 'content-type': 'application/ld+json' } })
    );
    const { response, results } = await applyResponseSteps(
      json({ a: 1 }, { etag: '"x"', 'content-length': '7', 'x-origin': 'kept' }),
      [EDIT],
      powers
    );

    expect(new TextDecoder().decode(sent[0].body)).toBe('{"a":1}');
    expect(await response.text()).toBe('{"a":2}');
    expect(response.headers.get('content-type')).toBe('application/ld+json');
    expect(response.headers.get('x-origin')).toBe('kept');
    expect(response.headers.has('etag')).toBe(false);
    expect(response.headers.has('content-length')).toBe(false);
    expect(results[0].outcome).toBe('applied');
  });

  it("replaces an error page, body or none, and runs the next steps on DNA's answer", async () => {
    const { powers, sent } = relayServing(
      () => new Response('found', { status: 200, headers: { 'content-type': 'text/plain' } })
    );
    const { response, results } = await applyResponseSteps(
      new Response(null, { status: 404 }),
      [
        { ...EDIT, when: { status: [404] } },
        { do: 'header.set', name: 'x-ok', value: '1', when: { status: [200] } },
      ],
      powers
    );

    expect(sent[0]).toMatchObject({ status: 404, body: new Uint8Array(0) });
    expect(response.status).toBe(200);
    expect(response.headers.get('x-ok')).toBe('1');
    expect(results.map(({ outcome }) => outcome)).toEqual(['applied', 'applied']);
  });

  it("serves the origin's exact bytes when DNA does not answer", async () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, 0xff, 0x00, 0x41]);
    const { powers } = relayServing(() => null);
    const { response, results } = await applyResponseSteps(
      new Response(bytes, { headers: { 'content-type': 'application/json', 'content-length': '6' } }),
      [EDIT],
      powers
    );

    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    expect(response.headers.get('content-length')).toBe('6');
    expect(results[0].outcome).toBe('failed');
    expect(requiredStepFailed([EDIT], results)).toBe(false);
    expect(requiredStepFailed([{ ...EDIT, onFail: 'error' }], results)).toBe(true);
  });

  it('passes a body past the cap through untouched, and never sends it', async () => {
    const large = 'x'.repeat(EDIT_BODY_MAX_BYTES + 1);
    const { powers, sent } = relayServing(() => new Response('y'));
    const { response, results } = await applyResponseSteps(new Response(large), [EDIT], powers);

    expect((await response.text()).length).toBe(large.length);
    expect(sent).toEqual([]);
    expect(results[0].outcome).toBe('failed');
  });

  it('keeps a private answer from DNA', async () => {
    const { powers, sent } = relayServing(() => new Response('y'), false);
    const { response, results } = await applyResponseSteps(json({ mine: 1 }), [EDIT], powers);

    expect(await response.json()).toEqual({ mine: 1 });
    expect(sent).toEqual([]);
    expect(results[0].outcome).toBe('skipped');
  });

  it('is unsupported on a build that cannot relay', async () => {
    const { response, results } = await applyResponseSteps(json({ a: 1 }), [EDIT], GET);

    expect(await response.json()).toEqual({ a: 1 });
    expect(results[0].outcome).toBe('unsupported');
  });

  it('never touches a body marked no-transform, a part of one, a HEAD answer, or one still encoded', async () => {
    const { powers, sent } = relayServing(() => new Response('y'));
    const text = (headers: Record<string, string>, status = 200) =>
      new Response(status === 304 ? null : 'a', {
        status,
        headers: { 'content-type': 'text/plain', ...headers },
      });
    const outcomes = await Promise.all([
      applyResponseSteps(text({ 'cache-control': 'public, No-Transform' }), [EDIT], powers),
      applyResponseSteps(text({ 'content-range': 'bytes 0-0/1' }, 206), [EDIT], powers),
      applyResponseSteps(text({}, 304), [EDIT], powers),
      applyResponseSteps(text({}), [EDIT], { ...powers, method: 'HEAD' }),
      applyResponseSteps(text({ 'content-encoding': 'gzip' }), [EDIT], powers),
    ]);

    expect(outcomes.map(({ results }) => results[0].outcome)).toEqual(Array(5).fill('skipped'));
    expect(sent).toEqual([]);
  });

  it("reads the origin's no-transform even after a header step removed it", async () => {
    const { powers } = relayServing(() => new Response('y'));
    const { results } = await applyResponseSteps(
      json({ a: 1 }, { 'cache-control': 'no-transform' }),
      [{ do: 'header.remove', name: 'cache-control' }, EDIT],
      powers
    );

    expect(results.map((result) => result.outcome)).toEqual(['applied', 'skipped']);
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
  const SITE = 'https://shop.example';

  it("writes a path with the site's origin, so a page's base element cannot move the script to another host", () => {
    expect(renderTag({ tag: 'script', attrs: { src: '/.well-known/d3/tag.js' } }, SITE)).toBe(
      '<script src="https://shop.example/.well-known/d3/tag.js"></script>'
    );
    expect(renderTag({ tag: 'link', attrs: { rel: 'alternate', href: '/a.md' } }, SITE)).toContain(
      'href="https://shop.example/a.md"'
    );
    expect(
      renderTag({ tag: 'link', attrs: { rel: 'alternate', href: 'https://b.example/a' } }, SITE)
    ).toContain('href="https://b.example/a"');
  });

  it('escapes attribute values and keeps a JSON block from closing its script', () => {
    expect(renderTag({ tag: 'meta', attrs: { name: 'x', content: '"><script>' } }, SITE)).toBe(
      '<meta name="x" content="&quot;&gt;&lt;script&gt;">'
    );
    expect(renderTag({ tag: 'json', json: { a: '</script><b>' } }, SITE)).toBe(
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

describe('the shared header step cases', () => {
  const answerOf = (test: (typeof vectors.cases)[number]) => {
    const headers = new Headers();
    for (const [name, value] of Object.entries(
      test.headers as unknown as Record<string, string | string[]>
    )) {
      for (const each of [value].flat()) headers.append(name, each);
    }

    return new Response(null, { status: test.status, headers });
  };

  // A `Response` cannot be built with a 101, so the platforms that see one run that case.
  it.each(vectors.cases.filter(({ status }) => status !== 101).map((test) => [test.name, test] as const))(
    '%s',
    async (_, test) => {
      const plan = parsePlan({ response: test.steps });
      const { response, results } = await applyResponseSteps(answerOf(test), plan!.response, GET);

      expect(results.map(({ outcome }) => outcome)).toEqual(test.outcomes);
      for (const [name, value] of Object.entries(test.after)) expect(response.headers.get(name)).toBe(value);
    }
  );
});
