// Answers /v1/decision with the profiles run.mjs's profile phases need, one
// scenario per request (`scenario=` in the request's query), and records each
// decision call with the headers it came with. GET /__log reads them back.
import { createServer } from 'node:http';

const decisions = [];
const askedAgain = new Set();
const verdict = { tier: 'claimed', identity: 'test-bot' };

const profile = (id, extraLift = []) => ({
  id,
  ttlSeconds: 300,
  rules: [
    { id: 'blocked-rule', then: 'block', match: { path: { op: 'exact', value: '/blocked' } } },
    { id: 'dna-paths', then: 'block', match: { path: { op: 'prefix', value: '/.well-known/d3' } } },
    { id: 'priced', then: 'sample', rate: 1, match: { path: { op: 'prefix', value: '/premium' } } },
    { id: 'default', then: 'sample', rate: 0.001, match: {} },
  ],
  credentials: [{ header: { 'x-site-pay': { op: 'present' } } }],
  lift: [
    { match: { path: { op: 'exact', value: '/premium/lift' } }, pointer: '/params/name', as: 'mcp.tool' },
    ...extraLift,
  ],
});

const pass = (extra = {}) => [200, { action: 'pass', verdict, ...extra }];

const SCENARIOS = {
  pass: () => pass(),
  profile: () => pass({ profile: profile('p1') }),
  drop: () => pass({ profile: null }),
  unreadable: () => pass({ profile: { id: 'p-bad', rules: [], extra: 1 } }),
  // The first call asks again under a profile with a lift it lacked; the second, same requestId, decides.
  again: (payload) => {
    if (askedAgain.has(payload.requestId)) return pass();

    askedAgain.add(payload.requestId);
    const lift = {
      match: { path: { op: 'exact', value: '/premium/again' } },
      pointer: '/params/name',
      as: 'again.tool',
    };
    return pass({ again: { budgetMs: 2000 }, profile: profile('p-again', [lift]) });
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

createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', async () => {
    if (req.method === 'GET' && req.url === '/__log') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ decisions, reports: [] }));
    }

    if (req.url === '/v1/report') {
      res.writeHead(202);
      return res.end();
    }

    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    decisions.push({
      adapter: req.headers['dna-adapter'],
      sampleRate: req.headers['x-d3-sample-rate'],
      payload,
    });
    const scenario = new URL(payload.url, 'http://x').searchParams.get('scenario') ?? 'pass';
    const [status, body] = await (SCENARIOS[scenario] ?? SCENARIOS.pass)(payload);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
}).listen(Number(process.env.MOCK_PORT ?? 9011), process.env.MOCK_HOST ?? '127.0.0.1');
