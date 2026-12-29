import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createKeepAliveFetch, decisionFetchFor } from './keep-alive-fetch';

let server: http.Server;
let url: string;
let connections: Socket[];
let received: { method?: string; body: string; headers: http.IncomingHttpHeaders }[];
let answer: (response: http.ServerResponse) => void;

beforeEach(async () => {
  connections = [];
  received = [];
  answer = (response) => response.end('{"action":"pass"}');
  server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      received.push({ method: request.method, body, headers: request.headers });
      answer(response);
    });
  });
  server.on('connection', (socket) => connections.push(socket));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/decision`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

const post = (body = '{}'): RequestInit => ({
  method: 'POST',
  body,
  headers: { 'content-type': 'application/json', authorization: 'Bearer test-key' },
});

describe('createKeepAliveFetch', () => {
  it('sends the method, headers and body, and returns the status, headers and body', async () => {
    answer = (response) => {
      response.writeHead(401, { 'content-type': 'application/json', 'set-cookie': ['a=1', 'b=2'] });
      response.end('{"error":"unknown-key"}');
    };

    const response = await createKeepAliveFetch()(url, post('{"host":"café"}'));

    expect(received[0]).toMatchObject({
      method: 'POST',
      body: '{"host":"café"}',
      headers: { authorization: 'Bearer test-key', 'content-type': 'application/json' },
    });
    expect(response.status).toBe(401);
    expect(response.headers.getSetCookie()).toEqual(['a=1', 'b=2']);
    expect(await response.json()).toEqual({ error: 'unknown-key' });
  });

  it('keeps one connection from the warm-up to the calls after it', async () => {
    const keepAlive = createKeepAliveFetch();

    await keepAlive(url, { method: 'GET' });
    await keepAlive(url, post());
    await keepAlive(url, post());

    expect(received).toHaveLength(3);
    expect(connections).toHaveLength(1);
  });

  it('opens a new connection once the kept one is too old to trust', async () => {
    let time = 0;
    const keepAlive = createKeepAliveFetch({ now: () => time, reuseWithinMs: 1_000 });

    await keepAlive(url, post());
    time = 1_001;
    await keepAlive(url, post());

    expect(connections).toHaveLength(2);
  });

  it('sends the call once more on a new connection when the kept one was already closed', async () => {
    const keepAlive = createKeepAliveFetch();
    await keepAlive(url, post('first'));
    connections[0]!.resetAndDestroy();

    const response = await keepAlive(url, post('second'));

    expect(response.status).toBe(200);
    expect(received.map(({ body }) => body)).toEqual(['first', 'second']);
    expect(connections).toHaveLength(2);
  });

  it('does not repeat a call that fails on a new connection', async () => {
    answer = (response) => response.socket!.resetAndDestroy();

    await expect(createKeepAliveFetch()(url, post())).rejects.toThrow();

    expect(received).toHaveLength(1);
  });

  it('gives up when the signal aborts, and still works after', async () => {
    const keepAlive = createKeepAliveFetch();
    answer = () => undefined;

    await expect(keepAlive(url, { ...post(), signal: AbortSignal.timeout(30) })).rejects.toThrow();
    expect(received).toHaveLength(1);

    answer = (response) => response.end('{}');
    expect((await keepAlive(url, post())).status).toBe(200);
  });
});

describe('decisionFetchFor', () => {
  it('never sends a payment by the path that can send a call twice', () => {
    expect(decisionFetchFor(true)).toBe(fetch);
    expect(decisionFetchFor(false)).not.toBe(fetch);
  });

  it('is the same one for every other call, so they share the connection', () => {
    expect(decisionFetchFor(false)).toBe(decisionFetchFor(false));
  });
});
