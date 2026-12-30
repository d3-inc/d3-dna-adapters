import { describe, expect, it } from 'vitest';
import { applyResponseSteps, parsePlan } from '@d3-inc/d3-dna-protocol';
import vectors from '../../protocol/src/vectors/html-insert.json';
import { insertHtmlWithRewriter } from './edit-html';

type Case = (typeof vectors.cases)[number];

function streamOf(bytes: Uint8Array, at: number): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const part of [bytes.slice(0, at), bytes.slice(at)]) {
        if (part.byteLength > 0) controller.enqueue(part);
      }

      controller.close();
    },
  });
}

async function edited(test: Case, splitAt: number) {
  const bytes = new TextEncoder().encode(test.body);
  const answer = new Response(bytes.byteLength === 0 ? null : streamOf(bytes, splitAt), {
    status: test.status,
    headers: test.headers as unknown as Record<string, string>,
  });
  const { response, results } = await applyResponseSteps(
    answer,
    parsePlan({ response: test.steps })!.response,
    {
      method: test.method,
      siteOrigin: 'https://shop.example',
      decoded: false,
      relay: null,
      insertHtml: insertHtmlWithRewriter,
    }
  );
  return { response, body: await response.text(), outcomes: results.map(({ outcome }) => outcome) };
}

describe('the shared page edit cases', () => {
  it.each(vectors.cases.map((test) => [test.name, test] as const))('%s', async (_, test) => {
    const { response, body, outcomes } = await edited(test, test.body.length);

    expect(body).toBe(test.after);
    expect(outcomes).toEqual(test.outcomes);
    for (const name of test.gone) expect(response.headers.has(name)).toBe(false);
  });

  it('gives the same page wherever a chunk ends', async () => {
    for (const test of vectors.cases) {
      const { byteLength } = new TextEncoder().encode(test.body);
      for (let at = 1; at < byteLength; at += 1) {
        expect((await edited(test, at)).body, `${test.name}, cut at ${at}`).toBe(test.after);
      }
    }
  });
});
