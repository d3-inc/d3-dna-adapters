// Answers /v1/decision the way the worker would, one scenario per request
// (picked by `scenario=` in the request's query), and records every decision
// payload and outcome report it receives. GET /__log reads them back.
import { readFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { replySiteMcp } from '../../test/site-mcp.mjs';

const decisions = [];
const reports = [];
const relays = [];
const PORT = Number(process.env.MOCK_PORT ?? 9010);

const verdict = { tier: 'claimed', identity: 'test-bot' };
const pass = (extra = {}) => [200, { action: 'pass', verdict, ...extra }];
const paidHeaders = {
  'payment-receipt': 'receipt-1',
  'set-cookie': '__Host-d3pay=NEWSESSION; Path=/; Secure; HttpOnly; SameSite=Lax',
  'access-control-expose-headers': 'payment-receipt',
};

const SCENARIOS = {
  pass: () => pass(),
  early: () => [200, { action: 'pass' }],
  block: () => [200, { action: 'block', ruleId: 'rule-1', verdict }],
  gate402: () =>
    pass({
      payment: {
        status: 402,
        headers: {
          'payment-required': 'eyJ4NDAyVmVyc2lvbiI6Mn0=',
          link: '<https://dna.d3.com/approve/h1>; rel="payment"',
          'access-control-expose-headers': 'payment-required, link',
          'x-bad': 'a\r\nset-cookie: evil=1',
        },
        body: '{"error":"payment_required","priceUsd":"0.001"}',
      },
    }),
  // An MPP offer: a WWW-Authenticate challenge beside the 402.
  gate402mpp: () =>
    pass({
      payment: {
        status: 402,
        headers: { 'www-authenticate': 'Payment id="c1", method="tempo"' },
        body: '{"error":"payment_required"}',
      },
    }),
  gate402html: () =>
    pass({
      payment: {
        status: 402,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: '<p>Pay to read</p>',
      },
    }),
  redirect: () =>
    pass({
      payment: { status: 302, headers: { location: 'https://dna.d3.com/policy-worker/auth?handoff=h1' } },
    }),
  stub: () =>
    pass({
      payment: { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: '<p>copy</p>' },
    }),
  paid: () => pass({ payment: { headers: paidHeaders } }),
  // A cookie in headers and one more beside it (set-cookies), on a redirect and on a paid page.
  redirectcookies: () =>
    pass({
      payment: {
        status: 302,
        headers: {
          location: 'https://dna.d3.com/check',
          'set-cookie': '__Host-d3person=PENDING; Path=/; Secure',
        },
        setCookies: ['__Host-d3visitor=VISITOR; Path=/; Secure'],
      },
    }),
  cookieonly: () => pass({ payment: { setCookies: ['__Host-d3visitor=VISITOR; Path=/; Secure'] } }),
  paidcookies: () =>
    pass({ payment: { headers: paidHeaders, setCookies: ['__Host-d3visitor=VISITOR; Path=/; Secure'] } }),
  paidmeta: () =>
    pass({ payment: { headers: paidHeaders, meta: { 'x402/payment-response': { success: true } } } }),
  meta: () => pass({ payment: { meta: { 'x402/payment-response': { success: true } } } }),
  // What DNA answers in the site's place on a host whose orders it sells to agents.
  discovery: () =>
    pass({
      payment: { status: 200, headers: { 'content-type': 'application/json' }, body: '{"dna":"discovery"}' },
    }),
  discoverylinks: () =>
    pass({
      payment: {
        headers: {
          Link: '<https://dna.d3.com/ucp>; rel="service"',
          'X-Agent-Checkout': 'https://dna.d3.com/ucp',
        },
      },
    }),
  unproved: () => pass({ payment: { status: 403, headers: {}, body: '{"error":"host_not_proved"}' } }),
  noprice: () => pass({ payment: { status: 503, headers: {}, body: '{"error":"price_unavailable"}' } }),
  alreadypaid: () => pass({ payment: { status: 409, headers: {}, body: '{"error":"order_already_paid"}' } }),
  keyarg: () => pass({ mcpKeyArgument: true }),
  keyargoff: () => pass({ mcpKeyArgument: false }),
  jsonrpc402: () =>
    pass({
      payment: {
        status: 402,
        bodyKind: 'json-rpc',
        headers: { 'payment-required': 'eyJ4fQ==' },
        body: '{"content":[{"type":"text","text":"pay first"}],"isError":true}',
      },
    }),
  slow: async () => {
    await new Promise((r) => setTimeout(r, 1200));
    return pass();
  },
  slowpay: async () => {
    await new Promise((r) => setTimeout(r, 4000));
    return pass();
  },
  error500: () => [500, { error: 'internal' }],
  unauthorized: () => [401, { error: 'unknown-key' }],
  badjson: () => [200, 'not json'],
};

const server = process.env.TEST_KEY
  ? createHttpsServer({
      key: readFileSync(process.env.TEST_KEY),
      cert: readFileSync(process.env.SSL_CERT_FILE),
    })
  : createHttpServer();

server.on('request', (req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', async () => {
    const text = Buffer.concat(chunks).toString('utf8');
    if (req.method === 'GET' && req.url === '/__log') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ decisions, reports, relays }));
    }

    if (req.url === '/v1/site-mcp') {
      relays.push({ method: req.method, headers: req.headers, text });
      return replySiteMcp(req, res);
    }

    if (req.url === '/v1/report') {
      reports.push({ auth: req.headers.authorization, report: JSON.parse(text) });
      res.writeHead(202);
      return res.end();
    }

    const payload = JSON.parse(text);
    decisions.push({ auth: req.headers.authorization, adapter: req.headers['dna-adapter'], payload });
    const scenario = new URL(payload.url, 'http://x').searchParams.get('scenario') ?? 'pass';
    // A byte every 100 ms: each read beats a per-read timeout, the whole answer never does.
    if (scenario === 'trickle') {
      res.writeHead(200, { 'content-type': 'application/json' });
      const answer = JSON.stringify({ action: 'pass', verdict });
      let at = 0;
      const timer = setInterval(() => {
        if (at >= answer.length || res.destroyed) {
          clearInterval(timer);
          return res.end();
        }

        res.write(answer[at++]);
      }, 100);
      return undefined;
    }

    const [status, body] = await (SCENARIOS[scenario] ?? SCENARIOS.pass)();
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
});
server.listen(PORT, process.env.MOCK_HOST ?? '127.0.0.1');
