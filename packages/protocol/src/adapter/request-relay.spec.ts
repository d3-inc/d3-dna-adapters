import { describe, expect, it, vi } from 'vitest';
import type { EdgeMode, RelayTarget, RequestStep, StepResult } from '../types';
import { runRequestRelay, type RequestRelayTurn } from './request-relay';

const stepsEndingIn = (relay: RelayTarget): RequestStep[] => [
  { do: 'header.set', name: 'x-a', value: '1' },
  { do: 'relay', ...relay },
];

function turnWith(relay: RelayTarget, overrides: Partial<RequestRelayTurn> = {}) {
  const built: { mode: EdgeMode; response: Response; results: StepResult[] }[] = [];
  const turn: RequestRelayTurn = {
    relay,
    method: 'GET',
    requestSteps: stepsEndingIn(relay),
    responseSteps: [{ do: 'header.remove', name: 'x-b' }],
    payment: undefined,
    relayInstead: async () => null,
    serveOrigin: async () => new Response('origin'),
    answerBuilt: (mode, response, results) => {
      built.push({ mode, response, results });
      return response;
    },
    answerRelayed: (response) => response,
    ...overrides,
  };
  return { turn, built };
}

async function answerOf(turn: RequestRelayTurn): Promise<Response> {
  const run = await runRequestRelay(turn);
  if (!('answer' in run)) throw new Error('the relay went on to the origin');

  return run.answer;
}

describe('runRequestRelay', () => {
  it('serves the relay, with the receipt and the step applied', async () => {
    const answerRelayed = vi.fn((response: Response, _results: StepResult[]) => response);
    const { turn } = turnWith(
      { to: 'x' },
      {
        relayInstead: async () => new Response('relayed'),
        payment: { headers: { 'payment-response': 'r' } },
        answerRelayed,
      }
    );

    expect(await (await answerOf(turn)).text()).toBe('relayed');
    expect(answerRelayed.mock.calls[0][0].headers.get('payment-response')).toBe('r');
    expect(answerRelayed.mock.calls[0][1]).toEqual([
      { phase: 'request', index: 0, outcome: 'applied' },
      { phase: 'request', index: 1, outcome: 'applied' },
      { phase: 'response', index: 0, outcome: 'skipped' },
    ]);
  });

  it.each(['GET', 'POST'])(
    'goes on to the origin with a %s, the step unsupported, when the build cannot relay: nothing was sent',
    async (method) => {
      const { turn } = turnWith({ to: 'x' }, { relayInstead: undefined, method });

      expect(await runRequestRelay(turn)).toEqual({
        results: [
          { phase: 'request', index: 0, outcome: 'applied' },
          { phase: 'request', index: 1, outcome: 'unsupported' },
        ],
      });
    }
  );

  it('answers 502 under onFail error when the build cannot relay', async () => {
    const { turn, built } = turnWith({ to: 'x', onFail: 'error' }, { relayInstead: undefined });

    expect(await (await answerOf(turn)).json()).toEqual({ error: 'relay_unavailable' });
    expect(built[0].mode).toBe('fail-closed');
    expect(built[0].results[1].outcome).toBe('unsupported');
  });

  it.each([undefined, 'origin'] as const)(
    'serves the origin after a failed relay of a GET with onFail %s, the step failed',
    async (onFail) => {
      const serveOrigin = vi.fn(async (_results: StepResult[]) => new Response('origin'));
      const { turn } = turnWith({ to: 'x', ...(onFail ? { onFail } : {}) }, { serveOrigin });

      expect(await (await answerOf(turn)).text()).toBe('origin');
      expect(serveOrigin.mock.calls[0][0]).toEqual([
        { phase: 'request', index: 0, outcome: 'applied' },
        { phase: 'request', index: 1, outcome: 'failed' },
      ]);
    }
  );

  const PAID = { headers: { 'payment-response': 'r' }, setCookies: ['__Host-d3pay=s; Path=/; Secure'] };

  it.each([
    [
      'a relay the build cannot run, under onFail error',
      { onFail: 'error' as const },
      { relayInstead: undefined },
    ],
    ['a relay not served, under onFail error', { onFail: 'error' as const }, {}],
    ['a failed relay that already sent the body', {}, { method: 'POST' }],
  ])("carries a settled payment's receipt on the 502 for %s", async (_case, target, overrides) => {
    const serveOrigin = vi.fn(async () => new Response('origin'));
    const { turn } = turnWith({ to: 'x', ...target }, { payment: PAID, serveOrigin, ...overrides });

    const answer = await answerOf(turn);

    expect(serveOrigin).not.toHaveBeenCalled();
    expect(answer.status).toBe(502);
    expect(answer.headers.get('payment-response')).toBe('r');
    expect(answer.headers.getSetCookie()).toEqual(['__Host-d3pay=s; Path=/; Secure']);
    expect(answer.headers.get('x-d3-edge')).toBe('fail-closed');
  });
});
