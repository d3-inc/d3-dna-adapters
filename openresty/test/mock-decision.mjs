// Answers /v1/decision the way the worker would, one scenario per request
// (picked by `scenario=` in the request's query), and records every decision
// payload and outcome report it receives. GET /__log reads them back.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { replySiteMcp } from '../../test/site-mcp.mjs';

const decisions = [];
const reports = [];
const relays = [];
const relayed = [];
const PORT = Number(process.env.MOCK_PORT ?? 9010);

const verdict = { tier: 'claimed', identity: 'test-bot' };
const pass = (extra = {}) => [200, { action: 'pass', verdict, ...extra }];
const paidHeaders = {
  'payment-receipt': 'receipt-1',
  'set-cookie': '__Host-d3pay=NEWSESSION; Path=/; Secure; HttpOnly; SameSite=Lax',
  'access-control-expose-headers': 'payment-receipt',
};

// A block, the well-known guard, a priced path, a coin toss and a near-silent default; a credential; a wanted body.
const PROFILE = {
  id: 'p1',
  ttlSeconds: 300,
  rules: [
    { id: 'env', then: 'block', match: { path: { op: 'exact', value: '/.env' } } },
    { id: 'txt', then: 'block', match: { path: { op: 'suffix', value: '.txt' } } },
    { id: 'priced', then: 'sample', rate: 1, match: { path: { op: 'prefix', value: '/premium' } } },
    { id: 'coin', then: 'sample', rate: 0.5, match: { path: { op: 'prefix', value: '/coin' } } },
    { id: 'default', then: 'sample', rate: 0.001, match: {} },
  ],
  credentials: [{ header: { 'x-site-pay': { op: 'present' } } }],
  sendBody: [{ path: { op: 'exact', value: '/premium/body' } }],
};
const AGAIN_PROFILE = {
  id: 'p2',
  rules: [],
  sendBody: [{ path: { op: 'exact', value: '/again' } }],
};
const AGAIN_PAYING_PROFILE = {
  id: 'p3',
  rules: [],
  credentials: [{ header: { 'x-site-pay': { op: 'present' } } }],
};
const VALUES_PROFILE = {
  id: 'p4',
  rules: [],
  sendValues: { headers: ['x-api-key'], cookies: ['session'] },
};
const askedAgain = new Set();

const relayRule = (path, target) => ({
  id: path.slice(1).replace('/', '-'),
  then: 'relay',
  match: { path: { op: 'prefix', value: path } },
  ...target,
});
const RELAY_PROFILE = {
  id: 'p5',
  rules: [
    relayRule('/docs', { to: 'markdown' }),
    relayRule('/due/gone', { to: 'refuse' }),
    relayRule('/due', { to: 'markdown' }),
    relayRule('/gone', { to: 'refuse' }),
    relayRule('/strict', { to: 'refuse', onFail: 'error' }),
    { id: 'txt', then: 'relay', to: 'markdown', match: { path: { op: 'suffix', value: '.txt' } } },
  ],
};
const relayTo = (to, more = {}) => ({ do: 'relay', to, ...more });

const set = (name, value, more = {}) => ({ do: 'header.set', name, value, ...more });
const RESPONSE_STEPS = [
  set('x-robots-tag', 'noai'),
  { do: 'header.append', name: 'link', value: '</.well-known/poppy.json>; rel="alternate"' },
  { do: 'header.remove', name: 'x-powered-by' },
  set('x-on-404', '1', { when: { status: [404] } }),
  set('cache-control', 'public, max-age=5'),
  { do: 'header.remove', name: 'content-security-policy' },
];
const REQUEST_STEPS = [
  set('x-dna-agent', 'GPTBot'),
  { do: 'header.append', name: 'x-tag', value: 'b' },
  { do: 'header.remove', name: 'x-debug' },
  { do: 'cookie.remove', name: 'tracking' },
  { do: 'query.remove', name: 'utm_source' },
  set('x-forwarded-for', '127.0.0.1'),
];
const INSERTS = [
  { do: 'header.set', name: 'etag', value: '"ours"' },
  {
    do: 'html.insert',
    at: 'head-end',
    tag: 'script',
    attrs: { async: '', src: '/.well-known/d3/tag.js' },
    must: true,
  },
  { do: 'html.insert', at: 'body-start', tag: 'json', json: { a: '</script>' } },
  { do: 'html.insert', at: 'body-end', tag: 'meta', attrs: { content: '1', name: 'dna' } },
];
const planned = (plan, extra = {}) => pass({ ...extra, plan: { report: true, ...plan } });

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
  lateprice: () =>
    pass({
      payment: { status: 503, headers: { 'retry-after': '2' }, body: '{"error":"price_unavailable"}' },
    }),
  paymentunavailable: () =>
    pass({
      payment: {
        status: 502,
        headers: { 'retry-after': '7' },
        body: '{"error":"payment_unavailable","money_moved":"no","retry":"same_payment","detail":"Wait."}',
      },
    }),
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
  profile: () => pass({ profile: PROFILE }),
  profilenull: () => pass({ profile: null }),
  profilebad: () => pass({ profile: { ...PROFILE, rules: [{ id: 'later', then: 'later', match: {} }] } }),
  // Once per request: the second call, under the profile the first carried, decides.
  again: (payload) => {
    if (askedAgain.has(payload.requestId)) return pass();

    askedAgain.add(payload.requestId);
    return [200, { action: 'pass', again: { budgetMs: 1000 }, profile: AGAIN_PROFILE }];
  },
  // No profile: the answer itself asks for the body, beside a name from a later contract.
  againbody: (payload) => {
    if (askedAgain.has(payload.requestId)) return pass();

    askedAgain.add(payload.requestId);
    return [200, { action: 'pass', again: { send: ['later', 'body'] } }];
  },
  profilevalues: () => pass({ profile: VALUES_PROFILE }),
  againvalues: (payload) => {
    if (askedAgain.has(payload.requestId)) return pass();

    askedAgain.add(payload.requestId);
    return [
      200,
      {
        action: 'pass',
        again: { send: ['values'], values: { headers: ['x-api-key'], cookies: ['session'] } },
      },
    ];
  },
  steps: () => planned({ response: RESPONSE_STEPS }),
  stepspaid: () => planned({ response: RESPONSE_STEPS }, { payment: { headers: paidHeaders } }),
  stepsquiet: () => pass({ plan: { response: RESPONSE_STEPS } }),
  stepsmust: () =>
    planned(
      { request: [{ do: 'later.step', must: true }], response: RESPONSE_STEPS },
      { payment: { headers: paidHeaders } }
    ),
  planrefused: () => pass({ payment: { headers: paidHeaders }, plan: { response: 'header.set' } }),
  request: () => planned({ request: REQUEST_STEPS }),
  requestrelay: () => planned({ request: [...REQUEST_STEPS, relayTo('markdown')] }),
  requestfailed: () => planned({ request: [...REQUEST_STEPS, relayTo('refuse')] }),
  insert: () => planned({ response: INSERTS }),
  insertpaid: () => planned({ response: INSERTS }, { payment: { headers: paidHeaders } }),
  relayprofile: () => pass({ profile: RELAY_PROFILE }),
  relay: () => planned({ request: [relayTo('markdown')], response: RESPONSE_STEPS }),
  relaypaid: () => planned({ request: [relayTo('markdown')] }, { payment: { headers: paidHeaders } }),
  relayslow: () => planned({ request: [relayTo('slow')] }),
  relaycut: () => planned({ request: [relayTo('cut')] }),
  relaynotype: () => planned({ request: [relayTo('notype')] }),
  relayrefuse: () =>
    planned(
      { request: [relayTo('refuse')], response: RESPONSE_STEPS },
      { payment: { headers: paidHeaders } }
    ),
  relayunmarked: () => planned({ request: [relayTo('unmarked')] }),
  relayhang: () => planned({ request: [relayTo('hang', { budgetMs: 1000 })] }),
  relaystrict: () =>
    planned({ request: [relayTo('refuse', { onFail: 'error' })] }, { payment: { headers: paidHeaders } }),
  againtwice: () => [200, { action: 'pass', again: {} }],
  // The profile the again carries names a credential; the second call then fails.
  againpaying: (payload) => {
    if (askedAgain.has(payload.requestId)) return [500, { error: 'internal' }];

    askedAgain.add(payload.requestId);
    return [200, { action: 'pass', again: {}, profile: AGAIN_PAYING_PROFILE }];
  },
};

const MARKDOWN = {
  'x-d3-relay': 'served',
  'content-type': 'text/markdown',
  'cache-control': 'public, max-age=60',
  'set-cookie': ['dna_a=1; Path=/', 'dna_b=2; Path=/'],
};

/** DNA's relay, one service per behaviour a visitor can meet. */
const SERVICES = {
  markdown: (res) => {
    res.writeHead(200, { ...MARKDOWN, 'keep-alive': 'timeout=5' });
    res.end('# From DNA\n');
  },
  notype: (res) => {
    res.writeHead(404, { 'x-d3-relay': 'served' });
    res.end();
  },
  slow: (res) => {
    res.writeHead(200, MARKDOWN);
    res.write('first\n');
    setTimeout(() => res.end('last\n'), 1000);
  },
  cut: (res) => {
    res.writeHead(200, MARKDOWN);
    res.write('first\n');
    setTimeout(() => res.destroy(), 100);
  },
  refuse: (res) => {
    res.writeHead(421, { 'content-type': 'text/plain' });
    res.end('not here');
  },
  unmarked: (res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('an error page');
  },
  hang: () => undefined,
};

function serveRelay(req, res, body) {
  relayed.push({
    method: req.method,
    headers: req.headers,
    bytes: body.length,
    sha256: createHash('sha256').update(body).digest('hex'),
  });
  return SERVICES[req.headers['x-d3-relay-service']](res);
}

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
      return res.end(JSON.stringify({ decisions, reports, relays, relayed }));
    }

    if (req.url === '/v1/site-mcp') {
      relays.push({ method: req.method, headers: req.headers, text });
      return replySiteMcp(req, res);
    }

    if (req.url === '/v1/relay') return serveRelay(req, res, Buffer.concat(chunks));

    if (req.url === '/v1/report') {
      reports.push({ auth: req.headers.authorization, report: JSON.parse(text) });
      res.writeHead(202);
      return res.end();
    }

    const payload = JSON.parse(text);
    decisions.push({
      auth: req.headers.authorization,
      adapter: req.headers['dna-adapter'],
      sampleRate: req.headers['x-d3-sample-rate'],
      payload,
    });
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

    const [status, body] = await (SCENARIOS[scenario] ?? SCENARIOS.pass)(payload);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
});
server.listen(PORT, process.env.MOCK_HOST ?? '127.0.0.1');
