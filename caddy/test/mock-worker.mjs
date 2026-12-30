// Answers the way /v1/forward-auth would for revision 2, one scenario per
// request (picked by X-Test-Scenario), and records what each subrequest carried.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import { replySiteMcp } from '../../test/site-mcp.mjs';

const seen = [];
const json = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };

const SCENARIOS = {
  pass: () => [200, { 'x-d3-edge': 'pass' }, ''],
  block: () => [403, { ...json, 'x-d3-edge': 'block' }, '{"error":"blocked"}'],
  gate402: () => [
    402,
    {
      ...json,
      'x-d3-edge': 'payment-required',
      'payment-required': 'eyJ4NDAyVmVyc2lvbiI6Mn0=',
      link: '<https://dna.d3.com/approve/h1>; rel="payment"',
      'retry-after': '5',
      'access-control-expose-headers': 'payment-required, www-authenticate, link, retry-after',
    },
    '{"error":"payment_required","priceUsd":"0.001"}',
  ],
  gate402html: () => [
    402,
    {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-d3-edge': 'payment-required',
    },
    '<html><body>Pay to read</body></html>',
  ],
  stub: () => [
    200,
    {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-d3-edge': 'payment-stub',
    },
    '<p>This page costs $0.001</p>',
  ],
  redirect: () => [
    302,
    {
      'cache-control': 'no-store',
      'x-d3-edge': 'payment-redirect',
      location: 'https://dna.d3.com/policy-worker/auth?handoff=h1',
      link: '<https://dna.d3.com/approve/h1>; rel="payment"',
    },
    '',
  ],
  redeem: () => [
    302,
    {
      'cache-control': 'no-store',
      'x-d3-edge': 'payment-redirect',
      location: 'https://site.example/article',
      'set-cookie': '__Host-d3pay=NEWSESSION; Path=/; Secure; HttpOnly; SameSite=Lax',
    },
    '',
  ],
  // The check's 302: its pending pass and a visitor id, each a Set-Cookie of its own.
  check_offer: () => [
    302,
    {
      'cache-control': 'no-store',
      'x-d3-edge': 'payment-redirect',
      location: 'https://dna.d3.com/check?offer=o1',
      'set-cookie': [
        '__Host-d3person=PENDING; Path=/; Secure; HttpOnly',
        '__Host-d3visitor=VISITOR; Path=/; Secure',
      ],
    },
    '',
  ],
  // A pass with two cookies: the second on its numbered header, as /v1/forward-auth sends it.
  paid_dna_visitor: () => [
    200,
    {
      'x-d3-edge': 'pass',
      'payment-receipt': 'eyJzdGF0dXMiOiJzdWNjZXNzIn0=',
      'set-cookie': '__Host-d3pay=ROTATED; Path=/; Secure; HttpOnly; SameSite=Lax',
      'x-d3-set-cookie-1': '__Host-d3visitor=VISITOR; Path=/; Secure',
    },
    '',
  ],
  visitor_only: () => [
    200,
    { 'x-d3-edge': 'pass', 'x-d3-set-cookie-1': '__Host-d3visitor=VISITOR; Path=/; Secure' },
    '',
  ],
  unavailable: () => [502, { ...json, 'x-d3-edge': 'fail-closed' }, '{"error":"payment_unavailable"}'],
  paid_dna: () => [
    200,
    {
      'x-d3-edge': 'pass',
      'payment-receipt': 'eyJzdGF0dXMiOiJzdWNjZXNzIn0=',
      'access-control-expose-headers': 'payment-receipt',
      'set-cookie': '__Host-d3pay=ROTATED; Path=/; Secure; HttpOnly; SameSite=Lax',
    },
    '',
  ],
  paid_x402: () => [
    200,
    {
      'x-d3-edge': 'pass',
      'payment-response': 'eyJzdWNjZXNzIjp0cnVlfQ==',
      'access-control-expose-headers': 'payment-response',
    },
    '',
  ],
  // Not DNA's answers: what Cloudflare or a proxy in between can return.
  infra522: () => [522, { 'content-type': 'text/plain' }, 'origin unreachable'],
  infra500: () => [500, { 'content-type': 'text/plain' }, 'internal error'],
  infra429: () => [429, { 'content-type': 'text/plain' }, 'slow down'],
  // A browser-check pass: on the first page with its cookie, on the next without.
  check_passed: () => [
    200,
    {
      'x-d3-edge': 'pass',
      'cache-control': 'no-store',
      'set-cookie': '__Host-d3person=PASS; Path=/; Secure; HttpOnly; SameSite=Lax',
    },
    '',
  ],
  day_pass: () => [200, { 'x-d3-edge': 'pass', 'cache-control': 'no-store' }, ''],
  // A CDN in front of DNA adding its own caching to the answer.
  pass_cached: () => [200, { 'x-d3-edge': 'pass', 'cache-control': 'max-age=14400' }, ''],
  infra414: () => [414, { 'content-type': 'text/plain' }, 'uri too long'],
  infra431: () => [431, { 'content-type': 'text/plain' }, 'headers too large'],
  // DNA's own failure, answered the way /v1/forward-auth does today.
  worker_fail_open: () => [200, { 'x-d3-edge': 'fail-open', 'x-d3-reason': 'internal-error' }, ''],
  // A relay by decision, as forwardAuthRelayAnswer builds it: a 200 pass a build
  // that cannot relay serves, a fallback to the origin when the relay fails, or the
  // 502 of a relay that must not fall back.
  relay: () => [200, { 'x-d3-edge': 'pass', 'x-d3-relay-to': 'markdown' }, ''],
  relay_or_origin: () => [
    200,
    { 'x-d3-edge': 'pass', 'x-d3-relay-to': 'markdown', 'x-d3-relay-fallback': 'origin' },
    '',
  ],
  relay_or_502: () => [
    502,
    { ...json, 'x-d3-edge': 'fail-closed', 'x-d3-relay-to': 'markdown' },
    '{"error":"relay_unavailable"}',
  ],
  relay_paid: () => [
    200,
    {
      'x-d3-edge': 'pass',
      'x-d3-relay-to': 'markdown',
      'x-d3-relay-fallback': 'origin',
      'payment-receipt': 'eyJzdGF0dXMiOiJzdWNjZXNzIn0=',
      'x-d3-set-cookie-1': '__Host-d3pay=ROTATED; Path=/; Secure; HttpOnly; SameSite=Lax',
      'x-d3-set-cookie-2': '__Host-d3visitor=VISITOR; Path=/; Secure',
    },
    '',
  ],
  relay_or_502_paid: () => [
    502,
    {
      ...json,
      'x-d3-edge': 'fail-closed',
      'x-d3-relay-to': 'markdown',
      'payment-receipt': 'eyJzdGF0dXMiOiJzdWNjZXNzIn0=',
      'x-d3-set-cookie-1': '__Host-d3pay=ROTATED; Path=/; Secure; HttpOnly; SameSite=Lax',
      'x-d3-set-cookie-2': '__Host-d3visitor=VISITOR; Path=/; Secure',
    },
    '{"error":"relay_unavailable"}',
  ],
  paid_x402_v1: () => [
    200,
    {
      'x-d3-edge': 'pass',
      'x-payment-response': 'eyJzdWNjZXNzIjp0cnVlfQ==',
      'access-control-expose-headers': 'x-payment-response',
    },
    '',
  ],
};

// DNA's /v1/relay: echoes what reached it in two chunks, marked as the visitor's
// x-test-relay header asks: served, unmarked, any other value, or a dropped connection.
function replyRelay(req, res, seenRelay) {
  const kind = req.headers['x-test-relay'] ?? 'served';
  if (kind === 'drop') return req.socket.destroy();

  const marker = kind === 'unmarked' ? {} : { 'x-d3-relay': kind };
  res.writeHead(201, { 'content-type': 'application/json', 'x-relay-own': 'kept', ...marker });
  const echo = JSON.stringify({ relay: true, ...seenRelay });
  res.write(echo.slice(0, 10));
  setTimeout(() => res.end(echo.slice(10)), 50);
}

const server = process.env.TEST_KEY
  ? createSecureServer({
      key: readFileSync(process.env.TEST_KEY),
      cert: readFileSync(process.env.SSL_CERT_FILE),
    })
  : createServer();
server
  .on('request', (req, res) => {
    if (req.url === '/__log') {
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(seen));
    }

    if (req.url === '/__reset') {
      seen.length = 0;
      return res.writeHead(200).end('ok');
    }

    let bodyBytes = 0;
    const hash = createHash('sha256');
    req.on('data', (c) => {
      bodyBytes += c.length;
      hash.update(c);
    });
    req.on('end', () => {
      const entry = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        bodyBytes,
        sha256: hash.digest('hex'),
      };
      seen.push(entry);
      if (req.url === '/v1/site-mcp') return replySiteMcp(req, res);

      if (req.url === '/v1/relay') return replyRelay(req, res, entry);

      const scenario = req.headers['x-test-scenario'] ?? 'pass';
      const reply = () => {
        const [status, headers, body] = (SCENARIOS[scenario] ?? SCENARIOS.pass)();
        // What else DNA's answer carries, such as its header steps by slot.
        const added = JSON.parse(req.headers['x-test-answer-headers'] ?? '{}');
        res.writeHead(status, { ...headers, ...added }).end(body);
      };

      const delay = Number(req.headers['x-test-delay-ms'] ?? 0);
      if (delay > 0) setTimeout(reply, delay);
      else reply();
    });
    // MOCK_PORT moves it: the nginx suite runs its own copy.
  })
  .listen(Number(process.env.MOCK_PORT ?? 9000), '127.0.0.1');
