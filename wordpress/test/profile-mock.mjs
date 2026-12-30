// Answers /v1/decision with the profiles run.mjs's profile phases need, one
// scenario per request (`scenario=` in the request's query), and records each
// decision call with the headers it came with. GET /__log reads them back. An
// `x-test-decision` header is JSON laid over a pass, for the plan phases. Over
// HTTPS too, which a relay needs: `to` names one of RELAYS.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';

const decisions = [];
const reports = [];
const relays = [];
const askedAgain = new Set();
const verdict = { tier: 'claimed', identity: 'test-bot' };

const onPath = (value) => ({ path: { op: 'exact', value } });

const profile = (id, extraBody = []) => ({
  id,
  ttlSeconds: 300,
  rules: [
    { id: 'blocked-rule', then: 'block', match: { path: { op: 'exact', value: '/blocked' } } },
    { id: 'dna-paths', then: 'block', match: { path: { op: 'prefix', value: '/.well-known/d3' } } },
    { id: 'priced', then: 'sample', rate: 1, match: { path: { op: 'prefix', value: '/premium' } } },
    { id: 'default', then: 'sample', rate: 0.001, match: {} },
  ],
  credentials: [{ header: { 'x-site-pay': { op: 'present' } } }],
  sendBody: [{ ...onPath('/premium/body'), method: ['POST'] }, ...extraBody],
});

/** Holds nothing but the values it asks for. */
const valuesProfile = {
  id: 'p-values',
  rules: [],
  sendValues: { headers: ['x-api-key'], cookies: ['tier'] },
};

/** A shop's: one order's link is blocked, and so is the REST API, DNA's own calls to the shop included. */
const shopProfile = {
  id: 'p-shop',
  ttlSeconds: 300,
  rules: [
    {
      id: 'blocked-order',
      then: 'block',
      match: { path: { op: 'prefix', value: '/checkout/order-pay/66' } },
    },
    { id: 'blocked-rest', then: 'block', match: { path: { op: 'prefix', value: '/wp-json' } } },
    { id: 'default', then: 'sample', rate: 0.001, match: {} },
  ],
};

const pass = (extra = {}) => [200, { action: 'pass', verdict, ...extra }];

const SCENARIOS = {
  pass: () => pass(),
  profile: () => pass({ profile: profile('p1') }),
  shopprofile: () => pass({ profile: shopProfile }),
  drop: () => pass({ profile: null }),
  unreadable: () => pass({ profile: { id: 'p-bad', rules: [{ id: 'r', then: 'later', match: {} }] } }),
  // The first call asks again under a profile that wants this path's body; the second, same requestId, decides.
  again: (payload) => {
    if (askedAgain.has(payload.requestId)) return pass();

    askedAgain.add(payload.requestId);
    return pass({ again: { budgetMs: 2000 }, profile: profile('p-again', [onPath('/premium/again')]) });
  },
  // Asks for the body itself, beside a name this build does not know.
  againbody: (payload) => {
    if (askedAgain.has(payload.requestId)) return pass();

    askedAgain.add(payload.requestId);
    return pass({ again: { send: ['later', 'body'] } });
  },
  valuesprofile: () => pass({ profile: valuesProfile }),
  // Asks for two held values, beside names no build may send.
  againvalues: (payload) => {
    if (askedAgain.has(payload.requestId)) return pass();

    askedAgain.add(payload.requestId);
    return pass({
      again: {
        send: ['values'],
        values: { headers: ['authorization', 'x-api-key'], cookies: ['sid', 'tier'] },
      },
    });
  },
  againtwice: () => pass({ again: {} }),
  // The profile the again carries names a credential the request presents; the second call then fails.
  againpaying: (payload) => {
    if (askedAgain.has(payload.requestId)) return [500, { error: 'internal' }];

    askedAgain.add(payload.requestId);
    return pass({ again: {}, profile: profile('p-pay') });
  },
  slowish: async () => {
    await new Promise((r) => setTimeout(r, 1200));
    return pass();
  },
  error500: () => [500, { error: 'internal' }],
};

const SERVED = { 'x-d3-relay': 'served', 'content-type': 'text/markdown' };

const RELAYS = {
  page: (res) => {
    res.writeHead(200, {
      ...SERVED,
      'set-cookie': ['dna=1; Path=/', 'dna2=2; Path=/'],
      'cache-control': 'public, max-age=60',
    });
    res.end('# from DNA');
  },
  missing: (res) => {
    res.writeHead(404, SERVED);
    res.end('# not here');
  },
  parts: (res) => {
    res.writeHead(200, SERVED);
    res.write('one\n');
    setTimeout(() => res.end('two\n'), 1500);
  },
  refused: (res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('an error page of the relay itself');
  },
  // Answers nothing, until the caller gives up.
  silent: () => {},
};

const handle = (req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', async () => {
    if (req.method === 'GET' && req.url === '/__log') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ decisions, reports, relays }));
    }

    if (req.url === '/v1/report') {
      reports.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(202);
      return res.end();
    }

    if (req.url === '/v1/relay') {
      const body = Buffer.concat(chunks);
      const sha256 = createHash('sha256').update(body).digest('hex');
      relays.push({ method: req.method, headers: req.headers, bytes: body.length, sha256 });
      return RELAYS[req.headers['x-d3-relay-service']](res);
    }

    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    decisions.push({
      adapter: req.headers['dna-adapter'],
      sampleRate: req.headers['x-d3-sample-rate'],
      payload,
    });
    const scenario = new URL(payload.url, 'http://x').searchParams.get('scenario') ?? 'pass';
    const given = payload.headers['x-test-decision'];
    if (given !== undefined) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ action: 'pass', verdict, ...JSON.parse(given) }));
    }

    const [status, body] = await (SCENARIOS[scenario] ?? SCENARIOS.pass)(payload);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
};

const host = process.env.MOCK_HOST ?? '127.0.0.1';
createServer(handle).listen(Number(process.env.MOCK_PORT ?? 9011), host);
createHttpsServer(
  { cert: readFileSync(process.env.TEST_CERT), key: readFileSync(process.env.TEST_KEY) },
  handle
).listen(Number(process.env.MOCK_TLS_PORT ?? 9443), host);
