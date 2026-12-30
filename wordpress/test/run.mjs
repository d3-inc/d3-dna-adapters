// Drives real WordPress (run.sh starts it) and checks what the visitor,
// WordPress and DNA each saw. `node run.mjs <phase>`, one per install run.sh starts.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { request } from 'node:http';
import { gunzipSync } from 'node:zlib';

// PHP-FPM can end a response before PHP finishes, so only it reports.
const SITES = {
  fpm: { port: 8130, reports: true },
  apache: { port: 8131, reports: false },
  php74: { port: 8132, reports: false },
};
const MOCK = 'http://127.0.0.1:9020';
const MCP = '/wp-json/dna-test/v1/mcp';
const phase = process.argv[2] ?? 'live';
let failed = 0;
let passed = 0;
let seq = 0;

function check(name, ok, detail) {
  if (ok) {
    passed += 1;
  } else {
    failed += 1;
    console.log(
      `  FAIL ${name}${detail === undefined ? '' : `\n       ${JSON.stringify(detail).slice(0, 600)}`}`
    );
  }
}

function send(port, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const framed = body === undefined ? headers : { 'content-length': Buffer.byteLength(body), ...headers };
    const req = request({ host: '127.0.0.1', port, path, method, headers: framed }, (res) => {
      const chunks = [];
      let firstAt;
      res.on('data', (c) => {
        firstAt ??= Date.now();
        chunks.push(c);
      });
      res.on('end', () => {
        const endedAt = Date.now();
        const bytes = Buffer.concat(chunks);
        const text = bytes.toString('utf8');
        let json;
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }

        resolve({
          status: res.statusCode,
          headers: res.headers,
          raw: res.rawHeaders,
          bytes,
          text,
          json,
          firstAt,
          endedAt,
        });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const tag = () => `t${++seq}${Date.now()}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The decisions and reports for one tagged request. */
async function seen(id, wait = 300) {
  await sleep(wait);
  const { decisions, reports } = await (await fetch(`${MOCK}/__log`)).json();
  const mine = decisions.filter((d) => d.payload.url.includes(`t=${id}`));
  const ids = new Set(mine.map((d) => d.payload.requestId));
  return {
    decisions: mine,
    reports: reports.filter((r) => ids.has(r.report.requestId)).map((r) => r.report),
  };
}

function headerValues(res, name) {
  const out = [];
  for (let i = 0; i < res.raw.length; i += 2) if (res.raw[i].toLowerCase() === name) out.push(res.raw[i + 1]);
  return out;
}

const phpLog = () =>
  execFileSync('docker', ['compose', '-f', 'compose.yml', 'logs', '--no-log-prefix', 'fpm'], {
    encoding: 'utf8',
  });

const session = 's'.repeat(43);
const digestOf = (body) => `sha-256=:${createHash('sha256').update(body).digest('base64')}:`;
const JSON_TYPE = { 'content-type': 'application/json' };
const rpc = (method, params, id = 7) => JSON.stringify({ jsonrpc: '2.0', id, method, params });

/** Everything every server does, whatever runs PHP. */
async function core(label, { port, reports }) {
  // ── A pass, and what crossed to DNA ────────────────────────────────────────
  let id = tag();
  let res = await send(port, `/page?t=${id}`, {
    headers: {
      'user-agent': 'agent/1',
      'x-custom': 'c',
      'x-internal-token': 'keep-home',
      authorization: 'Bearer site-token',
      cookie: `sid=private; theme=dark; __Host-d3pay=${session}; __Host-d3person=pass1`,
      'dna-adapter': 'caddy:9.9.9',
    },
  });
  let s = await seen(id);
  const p = s.decisions[0]?.payload ?? {};
  check(
    `${label}: pass: the page, tagged pass`,
    res.status === 200 && res.json?.origin && res.headers['x-d3-edge'] === 'pass',
    res.headers
  );
  check(`${label}: pass: run from wp-config.php`, res.json?.entry === 'wp-config', res.json?.entry);
  check(
    `${label}: pass: one decision, revision 3`,
    s.decisions.length === 1 && p.adapterSet === 3 && p.headerSet === 2,
    s.decisions.length
  );
  check(`${label}: pass: the key as a bearer`, s.decisions[0]?.auth === 'Bearer test-key');
  check(
    `${label}: pass: names this plugin, never the visitor's dna-adapter`,
    s.decisions[0]?.adapter === 'wordpress:1.8.0',
    s.decisions[0]?.adapter
  );
  check(
    `${label}: pass: every header but authorization and the excluded`,
    p.headers?.['x-custom'] === 'c' &&
      p.headers?.['user-agent'] === 'agent/1' &&
      !p.headers?.authorization &&
      !p.headers?.['x-internal-token'],
    p.headers
  );
  check(
    `${label}: pass: the site cookies but sid and ours`,
    JSON.stringify(p.held?.cookies) === '["theme"]' && JSON.stringify(p.cookies) === '{}',
    { held: p.held, cookies: p.cookies }
  );
  // One cookie a request: nginx and Apache refuse a header line past 8k, and both at the cap make one.
  const forwardedAt = async (length) => {
    const forwarded = {};
    for (const [cookie, header] of [
      ['__Host-d3pay', 'd3pay-session'],
      ['__Host-d3person', 'd3pay-person'],
    ]) {
      const sent = tag();
      await send(port, `/page?t=${sent}`, { headers: { cookie: `${cookie}=${'c'.repeat(length)}` } });
      const payload = (await seen(sent)).decisions[0]?.payload;
      forwarded[header] = payload === undefined ? 'no decision' : payload.headers[header];
    }

    return forwarded;
  };

  const atCap = await forwardedAt(4096);
  check(
    `${label}: pass: our cookies up to 4096 characters each`,
    atCap['d3pay-session']?.length === 4096 && atCap['d3pay-person']?.length === 4096,
    atCap
  );
  const pastCap = await forwardedAt(4097);
  check(
    `${label}: pass: neither of our cookies past 4096`,
    pastCap['d3pay-session'] === undefined && pastCap['d3pay-person'] === undefined,
    pastCap
  );
  check(
    `${label}: pass: our cookies on their own headers`,
    p.headers?.['d3pay-session'] === session && p.headers?.['d3pay-person'] === 'pass1',
    p.headers
  );
  check(
    `${label}: pass: the exclusions echoed`,
    JSON.stringify(p.excluded?.headers) === '["x-internal-token"]' &&
      JSON.stringify(p.excluded?.cookies) === '["sid"]',
    p.excluded
  );
  check(
    `${label}: pass: the request named as the agent sent it`,
    p.url === `/page?t=${id}` &&
      p.host === `127.0.0.1:${port}` &&
      p.method === 'GET' &&
      typeof p.ip === 'string',
    p
  );
  check(
    `${label}: pass: WordPress gets the verdict, not the credentials`,
    res.json?.headers['x-d3-tier'] === 'claimed' &&
      !/__Host-d3/.test(res.json?.headers.cookie ?? '') &&
      !res.json?.cookies['__Host-d3pay'],
    res.json?.headers
  );
  check(
    `${label}: pass: WordPress keeps the site cookies`,
    res.json?.cookies.sid === 'private' &&
      res.json?.cookies.theme === 'dark' &&
      /sid=private/.test(res.json?.headers.cookie ?? ''),
    res.json?.cookies
  );
  if (reports) {
    check(
      `${label}: pass: one report, after`,
      s.reports.length === 1 &&
        s.reports[0].mode === 'pass' &&
        s.reports[0].status === 200 &&
        typeof s.reports[0].originLatencyMs === 'number',
      s.reports
    );
    check(
      `${label}: pass: the report names the request`,
      s.reports[0]?.path === '/page' &&
        s.reports[0]?.method === 'GET' &&
        s.reports[0]?.host === `127.0.0.1:${port}` &&
        /json/.test(s.reports[0]?.contentType),
      s.reports[0]
    );
  } else {
    check(
      `${label}: pass: nothing reported where PHP cannot end the response first`,
      s.reports.length === 0,
      s.reports
    );
  }

  // ── The verdict to WordPress, only DNA's ───────────────────────────────────
  res = await send(port, `/page?t=${tag()}&scenario=early`, {
    headers: { 'x-d3-tier': 'proven', 'x-d3-identity': 'forged' },
  });
  check(
    `${label}: early pass: no verdict, so no verdict headers, and never the visitor's`,
    res.status === 200 &&
      res.headers['x-d3-edge'] === 'pass' &&
      res.json?.headers['x-d3-tier'] === undefined &&
      res.json?.headers['x-d3-identity'] === undefined,
    { edge: res.headers['x-d3-edge'], origin: res.json?.headers }
  );
  res = await send(port, `/page?t=${tag()}&scenario=error500`, { headers: { 'x-d3-tier': 'proven' } });
  check(
    `${label}: fail-open: a visitor's verdict header never reaches WordPress`,
    res.json?.headers['x-d3-tier'] === undefined,
    res.json?.headers
  );
  res = await send(port, `/page?t=${tag()}`, { headers: { 'x-d3-tier': 'proven' } });
  check(
    `${label}: pass with a verdict: DNA's replaces the visitor's`,
    res.json?.headers['x-d3-tier'] === 'claimed',
    res.json?.headers
  );

  // ── Ours beyond the credentials: to DNA in the cookie map, never to WordPress ─
  for (const name of ['__Host-d3visitor', '__Secure-d3visitor']) {
    for (const scenario of ['pass', 'error500']) {
      id = tag();
      res = await send(port, `/page?t=${id}&scenario=${scenario}`, {
        headers: { cookie: `${name}=V1; site=1` },
      });
      s = await seen(id);
      check(
        `${label}: ours: ${name} alone reaches DNA on ${scenario}, and never WordPress`,
        s.decisions[0]?.payload.cookies?.[name] === 'V1' &&
          res.json?.origin &&
          res.json.headers.cookie === 'site=1' &&
          Object.keys(res.json?.cookies ?? {}).join() === 'site',
        { dna: s.decisions[0]?.payload.cookies, origin: res.json?.cookies }
      );
    }
  }

  // ── Credentials never reach WordPress ──────────────────────────────────────
  id = tag();
  res = await send(port, `/page?t=${id}&d3pay_browser=abc&keep=1&d3pay_check=1&d3pay.handoff=x`, {
    headers: {
      'payment-authorization': 'Payment k',
      'payment-signature': 'sig',
      'mcp-param-dna-key': 'dna_k',
      'x-payment': 'p',
      'd3pay-session': 'forged-session',
      'd3pay-person': 'forged-person',
      cookie: '__Host-d3person =x',
    },
  });
  const oh = res.json?.headers ?? {};
  check(
    `${label}: strip: no payment header, mirrored key or cookie of ours at WordPress`,
    res.json?.origin &&
      [
        'payment-authorization',
        'payment-signature',
        'mcp-param-dna-key',
        'x-payment',
        'd3pay-session',
        'd3pay-person',
        'cookie',
      ].every((name) => oh[name] === undefined) &&
      Object.keys(res.json.cookies).length === 0,
    { oh, cookies: res.json?.cookies }
  );
  check(
    `${label}: strip: our params gone from the URI, the rest in order`,
    res.json?.url === `/page?t=${id}&keep=1&d3pay.handoff=x` &&
      res.json?.query === `t=${id}&keep=1&d3pay.handoff=x`,
    res.json?.url
  );
  check(
    `${label}: strip: nor in the copies PHP keeps beside them`,
    !JSON.stringify([res.json?.argv, res.json?.redirectQuery, res.json?.env]).match(/d3pay_|__Host-d3|"p"/),
    { argv: res.json?.argv, redirect: res.json?.redirectQuery, env: res.json?.env }
  );
  check(
    `${label}: strip: and from $_GET and $_REQUEST, whatever PHP named them`,
    Object.keys(res.json?.get ?? {}).join() === 't,keep' &&
      Object.keys(res.json?.request ?? {}).join() === 't,keep',
    { get: res.json?.get, request: res.json?.request }
  );

  // ── Block and every gate, each our own answer ──────────────────────────────
  id = tag();
  res = await send(port, `/page?t=${id}&scenario=block`);
  s = await seen(id);
  check(
    `${label}: block: a 403 with its rule`,
    res.status === 403 &&
      res.json?.ruleId === 'rule-1' &&
      res.json?.blocked === true &&
      res.headers['x-d3-edge'] === 'block',
    res.text
  );
  check(
    `${label}: block: WordPress never ran`,
    headerValues(res, 'set-cookie').length === 0 && !res.json?.origin,
    res.headers
  );
  if (reports) {
    check(
      `${label}: block: reported with the answer`,
      s.reports[0]?.mode === 'block' &&
        s.reports[0]?.status === 403 &&
        s.reports[0]?.answer?.body?.includes('rule-1'),
      s.reports
    );
  }

  res = await send(port, `/page?t=${tag()}&scenario=gate402`);
  check(
    `${label}: 402: the gate as DNA sent it`,
    res.status === 402 &&
      res.headers['payment-required'] &&
      res.headers.link &&
      res.json?.error === 'payment_required',
    res.headers
  );
  check(
    `${label}: 402: never cached, JSON, tagged`,
    res.headers['cache-control'] === 'no-store' &&
      /json/.test(res.headers['content-type']) &&
      res.headers['x-d3-edge'] === 'payment-required',
    res.headers
  );
  check(
    `${label}: 402: an unsafe header dropped`,
    res.headers['x-bad'] === undefined && !headerValues(res, 'set-cookie').some((v) => v.includes('evil')),
    res.headers
  );

  res = await send(port, `/page?t=${tag()}&scenario=gate402html`);
  check(
    `${label}: 402: a paywall page keeps its own type`,
    res.status === 402 && /text\/html/.test(res.headers['content-type']) && res.text === '<p>Pay to read</p>',
    res.headers
  );

  res = await send(port, `/page?t=${tag()}&scenario=redirect`);
  check(
    `${label}: 302: a redirect with no type and no body`,
    res.status === 302 &&
      res.headers.location?.includes('handoff=h1') &&
      res.headers['content-type'] === undefined &&
      res.text === '',
    { h: res.headers, t: res.text }
  );

  res = await send(port, `/page?t=${tag()}&scenario=redirectcookies`);
  check(
    `${label}: 302: each cookie DNA hands, a Set-Cookie of its own`,
    res.status === 302 &&
      JSON.stringify(headerValues(res, 'set-cookie')) ===
        JSON.stringify([
          '__Host-d3person=PENDING; Path=/; Secure',
          '__Host-d3visitor=VISITOR; Path=/; Secure',
        ]),
    headerValues(res, 'set-cookie')
  );

  res = await send(port, `/page?t=${tag()}&scenario=stub`);
  check(
    `${label}: pay copy: a 200 in place of the page`,
    res.status === 200 && res.text === '<p>copy</p>' && res.headers['x-d3-edge'] === 'payment-stub',
    res.text
  );

  // ── A paid page ────────────────────────────────────────────────────────────
  res = await send(port, `/page?t=${tag()}&scenario=cookieonly`);
  check(
    `${label}: paid: a cookie alone still keeps the page out of shared caches`,
    res.status === 200 &&
      headerValues(res, 'set-cookie').includes('__Host-d3visitor=VISITOR; Path=/; Secure') &&
      /private/.test(res.headers['cache-control'] ?? ''),
    res.headers
  );

  res = await send(port, `/page?t=${tag()}&scenario=paidcookies`);
  const both = headerValues(res, 'set-cookie');
  check(
    `${label}: paid: every cookie DNA hands beside the site's`,
    res.status === 200 &&
      both.some((c) => c.startsWith('site_session=')) &&
      both.some((c) => c.startsWith('__Host-d3pay=NEWSESSION')) &&
      both.includes('__Host-d3visitor=VISITOR; Path=/; Secure'),
    both
  );

  res = await send(port, `/page?t=${tag()}&scenario=paid`);
  const cookies = headerValues(res, 'set-cookie');
  check(
    `${label}: paid: the page with our receipt`,
    res.status === 200 && res.json?.origin && res.headers['payment-receipt'] === 'receipt-1',
    res.headers
  );
  check(
    `${label}: paid: our Set-Cookie beside the site's`,
    cookies.some((c) => c.startsWith('site_session=')) &&
      cookies.some((c) => c.startsWith('__Host-d3pay=NEWSESSION')),
    cookies
  );
  const exposed = headerValues(res, 'access-control-expose-headers').join(',');
  check(
    `${label}: paid: the CORS list keeps the site's and adds ours`,
    exposed.includes('x-site-thing') && exposed.includes('payment-receipt'),
    exposed
  );
  check(
    `${label}: paid: narrowed to private, freshness kept`,
    res.headers['cache-control'] === 'private, max-age=60',
    res.headers['cache-control']
  );

  res = await send(port, `/page?t=${tag()}&scenario=paid`, {
    headers: { 'x-test-origin-receipt': 'origin-own' },
  });
  check(
    `${label}: paid: our receipt replaces one WordPress sent`,
    JSON.stringify(headerValues(res, 'payment-receipt')) === '["receipt-1"]',
    headerValues(res, 'payment-receipt')
  );
  res = await send(port, `/page?t=${tag()}&scenario=paid`, { headers: { 'x-test-origin-cc': 'no-store' } });
  check(
    `${label}: paid: no-store stays no-store`,
    res.headers['cache-control'] === 'no-store',
    res.headers['cache-control']
  );
  res = await send(port, `/page?t=${tag()}&scenario=paid`, { headers: { 'x-test-origin-cc': '(absent)' } });
  check(
    `${label}: paid: no caching from WordPress is private`,
    /^private/.test(res.headers['cache-control'] ?? ''),
    res.headers['cache-control']
  );
  res = await send(port, `/page?t=${tag()}&scenario=pass`, {
    headers: { 'x-test-origin-cc': 'public, max-age=60' },
  });
  check(
    `${label}: unpaid: WordPress's caching untouched`,
    res.headers['cache-control'] === 'public, max-age=60',
    res.headers['cache-control']
  );

  // ── Failing open, and closed for a payment ─────────────────────────────────
  for (const scenario of ['error500', 'badjson', 'slow', 'trickle', 'unauthorized']) {
    id = tag();
    const started = Date.now();
    res = await send(port, `/page?t=${id}&scenario=${scenario}`, {
      headers: { cookie: '__Host-d3person=pass1' },
    });
    const took = Date.now() - started;
    s = await seen(id);
    check(
      `${label}: ${scenario}: the page, tagged fail-open`,
      res.status === 200 && res.json?.origin && res.headers['x-d3-edge'] === 'fail-open',
      res.headers
    );
    check(`${label}: ${scenario}: within the budget`, took < 2000, took);
    const keyAnswer = scenario === 'unauthorized' ? 'unknown' : null;
    check(
      `${label}: ${scenario}: what the answer said of the key`,
      res.json?.keyAnswer === keyAnswer,
      res.json?.keyAnswer
    );
    check(
      `${label}: ${scenario}: still no credential at WordPress`,
      !/__Host-d3person/.test(res.json?.headers.cookie ?? ''),
      res.json?.headers
    );
    if (reports && ['slow', 'trickle'].includes(scenario)) {
      // An endpoint that did not answer in time is not kept waiting on for a report too.
      check(`${label}: ${scenario}: not reported`, s.reports.length === 0, s.reports);
    } else if (reports) {
      check(`${label}: ${scenario}: reported as fail-open`, s.reports[0]?.mode === 'fail-open', s.reports);
    }
  }

  res = await send(port, `/page?t=${tag()}&scenario=pass`);
  check(
    `${label}: a decision says that DNA knows the key`,
    res.json?.keyAnswer === 'accepted',
    res.json?.keyAnswer
  );

  res = await send(port, `/page?t=${tag()}&scenario=slow`, {
    headers: { cookie: `__Host-d3pay=${session}` },
  });
  check(
    `${label}: a paying request waits past the unpaid budget`,
    res.status === 200 && res.headers['x-d3-edge'] === 'pass',
    res.headers
  );
  res = await send(port, `/page?t=${tag()}&scenario=slowpay`, { headers: { 'payment-signature': 'sig' } });
  check(
    `${label}: a paying request never falls open`,
    res.status === 502 &&
      res.json?.error === 'payment_unavailable' &&
      res.headers['cache-control'] === 'no-store' &&
      res.headers['x-d3-edge'] === 'fail-closed',
    res.text
  );

  // ── MCP over the REST API ──────────────────────────────────────────────────
  id = tag();
  res = await send(port, `${MCP}?t=${id}&scenario=jsonrpc402`, {
    method: 'POST',
    headers: JSON_TYPE,
    body: rpc('tools/call', { name: 'search', arguments: { q: 'a' } }),
  });
  s = await seen(id);
  check(
    `${label}: mcp: an unpaid call is answered in band with its id`,
    res.status === 200 &&
      res.json?.jsonrpc === '2.0' &&
      res.json?.id === 7 &&
      res.json?.result?.isError === true,
    res.text
  );
  check(
    `${label}: mcp: tagged payment-required, never cached`,
    res.headers['x-d3-edge'] === 'payment-required' && res.headers['cache-control'] === 'no-store',
    res.headers
  );
  check(
    `${label}: mcp: the call named on the payload`,
    JSON.stringify(s.decisions[0]?.payload.mcp) ===
      JSON.stringify({ method: 'tools/call', tool: 'search', source: 'body' }),
    s.decisions[0]?.payload.mcp
  );
  check(
    `${label}: mcp: the body digested`,
    s.decisions[0]?.payload.headers['content-digest'] ===
      digestOf(rpc('tools/call', { name: 'search', arguments: { q: 'a' } })),
    s.decisions[0]?.payload.headers
  );

  id = tag();
  const keyed = rpc('tools/call', {
    name: 'search',
    arguments: { q: 'a', n: 0.30000000000000004 },
    _meta: { 'dna.d3.com/key': 'dna_k_meta', progressToken: 3 },
  });
  res = await send(port, `${MCP}?t=${id}`, {
    method: 'POST',
    headers: { ...JSON_TYPE, 'content-digest': digestOf(keyed) },
    body: keyed,
  });
  s = await seen(id);
  check(
    `${label}: mcp: the key in _meta lifted onto the payload`,
    s.decisions[0]?.payload.headers['payment-authorization'] === 'Payment dna_k_meta',
    s.decisions[0]?.payload.headers
  );
  check(
    `${label}: mcp: WordPress gets the call without it`,
    res.json?.result?.echo &&
      !JSON.stringify(res.json.result.echo).includes('dna.d3.com') &&
      res.json.result.echo._meta?.progressToken === 3,
    res.text
  );
  check(
    `${label}: mcp: numbers reach WordPress exactly`,
    res.json?.result?.echo?.arguments?.n === 0.30000000000000004,
    res.json?.result?.echo
  );

  res = await send(port, `/mcp-raw?t=${tag()}`, { method: 'POST', headers: JSON_TYPE, body: keyed });
  check(
    `${label}: mcp: a plugin reading php://input gets the call without it too`,
    res.json?.result?.echo?.arguments?.q === 'a' &&
      !JSON.stringify(res.json?.result?.echo).includes('dna.d3.com'),
    res.text
  );

  id = tag();
  res = await send(port, `${MCP}?t=${id}`, {
    method: 'POST',
    headers: { ...JSON_TYPE, 'mcp-param-dna-key': 'dna_k_header' },
    body: rpc('tools/call', { name: 'search' }),
  });
  s = await seen(id);
  check(
    `${label}: mcp: the mirrored key goes to DNA as a payment, and the call is served`,
    s.decisions[0]?.payload.headers['payment-authorization'] === 'Payment dna_k_header' && res.json?.result,
    { dna: s.decisions[0]?.payload.headers, text: res.text }
  );

  id = tag();
  res = await send(port, `${MCP}?t=${id}`, {
    method: 'POST',
    headers: { ...JSON_TYPE, 'payment-authorization': 'Payment from-header' },
    body: rpc('tools/call', { name: 'search', _meta: { 'dna.d3.com/key': 'from-body' } }),
  });
  s = await seen(id);
  check(
    `${label}: mcp: a payment header the client sent wins over the one in the call`,
    s.decisions[0]?.payload.headers['payment-authorization'] === 'Payment from-header' &&
      !JSON.stringify(res.json?.result?.echo ?? {}).includes('from-body'),
    s.decisions[0]?.payload.headers
  );

  res = await send(port, `${MCP}?t=${tag()}&scenario=slowpay`, {
    method: 'POST',
    headers: JSON_TYPE,
    body: rpc('tools/call', { name: 'search', _meta: { 'dna.d3.com/key': 'k' } }),
  });
  check(
    `${label}: mcp: a payment lifted from the call never falls open`,
    res.status === 502 && res.json?.error === 'payment_unavailable',
    res.text
  );

  id = tag();
  await send(port, `${MCP}?t=${id}&_method=POST`, {
    method: 'PUT',
    headers: JSON_TYPE,
    body: rpc('tools/call', { name: 'search' }),
  });
  s = await seen(id);
  check(
    `${label}: mcp: a call WordPress serves as POST under _method is read as one`,
    s.decisions[0]?.payload.mcp?.tool === 'search' && s.decisions[0]?.payload.method === 'POST',
    s.decisions[0]?.payload
  );

  id = tag();
  res = await send(port, `${MCP}?t=${id}`, {
    method: 'POST',
    headers: JSON_TYPE,
    body: '{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"arguments":{"q":1e999,"dna_account_key":"SECRET"}}}',
  });
  s = await seen(id);
  check(
    `${label}: mcp: a call that cannot be written back without its key is refused`,
    res.status === 400 && res.json?.error === 'mcp_call_unreadable' && s.decisions.length === 0,
    res.text
  );

  res = await send(port, `/mcp-raw?t=${tag()}`, {
    method: 'POST',
    headers: { 'content-type': 'multipart/form-data' },
    body: rpc('tools/call', { name: 'a', arguments: { dna_account_key: 'SECRET' } }),
  });
  check(
    `${label}: mcp: a call under a multipart type PHP could not parse is refused`,
    res.status === 400 && !res.text.includes('SECRET'),
    res.text
  );

  res = await send(port, `${MCP}?t=${tag()}&scenario=jsonrpc402`, {
    method: 'POST',
    headers: JSON_TYPE,
    body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'search' } }),
  });
  check(
    `${label}: mcp: a priced notification gets the plain 402, with no id to answer`,
    res.status === 402 && res.json?.jsonrpc === undefined,
    res.text
  );

  res = await send(port, `${MCP}?t=${tag()}&scenario=paidmeta`, {
    method: 'POST',
    headers: JSON_TYPE,
    body: rpc('tools/call', { name: 'search' }),
  });
  check(
    `${label}: mcp: the receipt added to the result's _meta`,
    res.json?.result?._meta?.['x402/payment-response']?.success === true && res.json?.result?.content,
    res.text
  );
  check(
    `${label}: mcp: the rewritten result loses WordPress's etag and length, and is private`,
    res.headers.etag === undefined &&
      [undefined, String(Buffer.byteLength(res.text))].includes(res.headers['content-length']) &&
      /^private/.test(res.headers['cache-control'] ?? ''),
    {
      etag: res.headers.etag,
      length: res.headers['content-length'],
      bytes: Buffer.byteLength(res.text),
      cc: res.headers['cache-control'],
    }
  );
  check(
    `${label}: mcp: the REST API's CORS list kept beside ours`,
    headerValues(res, 'access-control-expose-headers').join(',').includes('X-WP-Total') &&
      headerValues(res, 'access-control-expose-headers').join(',').includes('payment-receipt'),
    headerValues(res, 'access-control-expose-headers')
  );

  res = await send(port, `${MCP}?t=${tag()}&scenario=meta`, {
    method: 'POST',
    headers: JSON_TYPE,
    body: rpc('tools/call', { name: 'search' }),
  });
  check(
    `${label}: mcp: a receipt only in _meta still makes the result private`,
    res.json?.result?._meta?.['x402/payment-response']?.success === true &&
      /^private/.test(res.headers['cache-control'] ?? '') &&
      res.headers['payment-receipt'] === undefined,
    { cc: res.headers['cache-control'], text: res.text }
  );

  res = await send(port, `/mcp-raw?t=${tag()}&scenario=paidmeta`, {
    method: 'POST',
    headers: { ...JSON_TYPE, 'x-test-ob-clean': '1' },
    body: rpc('tools/call', { name: 'search' }),
  });
  check(
    `${label}: mcp: a server that empties its buffer first still gets the receipt`,
    res.json?.result?._meta?.['x402/payment-response']?.success === true,
    res.text
  );

  res = await send(port, `/mcp-raw?t=${tag()}&scenario=meta`, {
    method: 'POST',
    headers: { ...JSON_TYPE, 'x-test-end-clean': '1' },
    body: rpc('tools/call', { name: 'search' }),
  });
  check(
    `${label}: mcp: a server that closes every buffer is still served, without the receipt`,
    res.json?.result?.content && res.json.result._meta === undefined,
    res.text
  );

  if (label === 'apache') {
    res = await send(port, `${MCP}?t=${tag()}&scenario=paidmeta`, {
      method: 'POST',
      headers: { ...JSON_TYPE, 'x-test-stray-newline': '1' },
      body: rpc('tools/call', { name: 'search' }),
    });
    check(
      `${label}: mcp: a stray newline before the result still gets the receipt`,
      res.json?.result?._meta?.['x402/payment-response']?.success === true,
      res.text
    );
    check(
      `${label}: mcp: and DNA's CORS entry survives the REST API replacing the list after it`,
      headerValues(res, 'access-control-expose-headers').join(',').includes('payment-receipt'),
      headerValues(res, 'access-control-expose-headers')
    );
  }

  res = await send(port, `/mcp-raw?t=${tag()}&scenario=paidmeta`, {
    method: 'POST',
    headers: { ...JSON_TYPE, 'x-test-keepalive': '1' },
    body: rpc('tools/call', { name: 'search' }),
  });
  check(
    `${label}: mcp: a keepalive flushed before the answer passes, not held`,
    res.status === 200 && res.text.startsWith(' ') && !res.text.includes('payment-response'),
    res.text
  );

  res = await send(port, `/mcp-sse?t=${tag()}&scenario=paidmeta`, {
    method: 'POST',
    headers: JSON_TYPE,
    body: rpc('tools/call', { name: 'search' }),
  });
  check(
    `${label}: mcp: an event stream passes untouched`,
    res.text.startsWith('event: message') && !res.text.includes('payment-response'),
    res.text
  );

  res = await send(port, `${MCP}?t=${tag()}&scenario=keyarg`, {
    method: 'POST',
    headers: JSON_TYPE,
    body: rpc('tools/list', {}),
  });
  check(
    `${label}: mcp: tools/list offers the key argument when the site turns it on`,
    res.json?.result?.tools?.[0]?.inputSchema?.properties?.dna_account_key?.['x-mcp-header'] === 'Dna-Key' &&
      res.json.result.tools[0].inputSchema.properties.q,
    res.text
  );
  res = await send(port, `${MCP}?t=${tag()}&scenario=keyargoff`, {
    method: 'POST',
    headers: JSON_TYPE,
    body: rpc('tools/list', {}),
  });
  check(
    `${label}: mcp: and not when it turns it off`,
    res.json?.result?.tools?.[0] && !res.json.result.tools[0].inputSchema.properties.dna_account_key,
    res.text
  );

  // A pass before identity carries no flag: the last decision that did is remembered.
  await send(port, `/page?t=${tag()}&scenario=keyarg`);
  res = await send(port, `${MCP}?t=${tag()}&scenario=early`, {
    method: 'POST',
    headers: JSON_TYPE,
    body: rpc('tools/list', {}),
  });
  check(
    `${label}: mcp: an early pass offers the key argument the last decision turned on`,
    res.json?.result?.tools?.[0]?.inputSchema?.properties?.dna_account_key !== undefined,
    res.text
  );
  await send(port, `/page?t=${tag()}&scenario=keyargoff`);
  res = await send(port, `${MCP}?t=${tag()}&scenario=early`, {
    method: 'POST',
    headers: JSON_TYPE,
    body: rpc('tools/list', {}),
  });
  check(
    `${label}: mcp: and forgets it once a decision turns it off`,
    res.json?.result?.tools?.[0] &&
      res.json.result.tools[0].inputSchema.properties.dna_account_key === undefined,
    res.text
  );

  id = tag();
  res = await send(port, `${MCP}?t=${id}`, {
    method: 'POST',
    headers: JSON_TYPE,
    body: rpc('tools/call', {
      name: 'a',
      arguments: { blob: 'x'.repeat(1_048_576) },
      _meta: { 'dna.d3.com/key': 'k' },
    }),
  });
  s = await seen(id);
  check(
    `${label}: mcp: a call too large to strip that names a credential is refused`,
    res.status === 413 && res.headers['x-d3-edge'] === 'fail-closed' && s.decisions.length === 0,
    { status: res.status, n: s.decisions.length }
  );

  id = tag();
  res = await send(port, `${MCP}?t=${id}`, {
    method: 'POST',
    headers: JSON_TYPE,
    body: `[${rpc('tools/call', { name: 'a', arguments: { dna_account_key: 'k' } })}]`,
  });
  s = await seen(id);
  check(
    `${label}: mcp: a batch carrying a credential is refused, not passed on`,
    res.status === 400 && res.json?.error === 'mcp_call_unreadable' && s.decisions.length === 0,
    res.text
  );

  // ── The body ───────────────────────────────────────────────────────────────
  id = tag();
  const big = 'b'.repeat(2 * 1024 * 1024);
  res = await send(port, `/upload?t=${id}`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: big,
  });
  s = await seen(id);
  check(
    `${label}: a body past the read cap is still digested`,
    s.decisions[0]?.payload.headers['content-digest'] === digestOf(big),
    s.decisions[0]?.payload.headers['content-digest']
  );
  check(`${label}: and reaches WordPress whole`, res.json?.bodyBytes === big.length, res.json?.bodyBytes);

  id = tag();
  res = await send(port, `/upload?t=${id}`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: ' '.repeat(1_200_000) + rpc('tools/call', { name: 'a', arguments: { dna_account_key: 'k' } }),
  });
  s = await seen(id);
  check(
    `${label}: a call behind a megabyte of whitespace naming a credential is refused`,
    res.status === 400 && s.decisions.length === 0,
    { status: res.status, n: s.decisions.length }
  );

  id = tag();
  const form = '--b\r\nContent-Disposition: form-data; name="f"; filename="a.txt"\r\n\r\nhello\r\n--b--\r\n';
  res = await send(port, `/upload?t=${id}`, {
    method: 'POST',
    headers: { 'content-type': 'multipart/form-data; boundary=b', 'content-digest': 'sha-256=:forged=:' },
    body: form,
  });
  s = await seen(id);
  check(
    `${label}: an upload PHP read for WordPress: the claimed digest dropped and named, never relayed`,
    s.decisions[0]?.payload.headers['content-digest'] === undefined &&
      s.decisions[0]?.payload.droppedHeaders?.includes('content-digest') &&
      res.json?.files?.[0] === 'f',
    { dna: s.decisions[0]?.payload, files: res.json?.files }
  );

  id = tag();
  await send(port, `/page?t=${id}`, { headers: { 'content-digest': 'sha-256=:forged=:' } });
  s = await seen(id);
  check(
    `${label}: an empty body's claimed digest is replaced by the empty one`,
    s.decisions[0]?.payload.headers['content-digest'] === digestOf(''),
    s.decisions[0]?.payload.headers
  );

  // WordPress serves any route from any path by ?rest_route=, so no path is let through undecided.
  res = await send(
    port,
    `/.well-known/acme-challenge/x?rest_route=/dna-test/v1/mcp&t=${tag()}&scenario=block`
  );
  check(`${label}: an ACME-shaped path is decided like any other`, res.status === 403, res.status);

  // ── WordPress's own headers, and DNA's beside them ────────────────────────
  res = await send(port, `/download?t=${tag()}&scenario=paid`);
  check(
    `${label}: a download that closes every buffer and sets its own caching is still private`,
    res.text === 'file bytes' &&
      res.headers['payment-receipt'] === 'receipt-1' &&
      /^private/.test(res.headers['cache-control'] ?? ''),
    res.headers
  );

  res = await send(port, `/page?t=${tag()}&scenario=paid`);
  check(
    `${label}: a paid page is kept out of page-cache plugins`,
    res.json?.pageCacheSkipped === true,
    res.json?.pageCacheSkipped
  );
  res = await send(port, `/page?t=${tag()}`);
  check(`${label}: an unpaid one is not`, res.json?.pageCacheSkipped === false, res.json?.pageCacheSkipped);

  id = tag();
  await send(port, `/page?t=${id}&scenario=block`, { headers: { host: 'evil.example' } });
  s = await seen(id);
  check(
    `${label}: a Host the site doesn't list is decided as the site's own`,
    s.decisions[0]?.payload.host === '127.0.0.1:8130',
    s.decisions[0]?.payload.host
  );
  id = tag();
  await send(port, `/wp-json/dna-test/v1/mcp?t=${id}&_method=POST`, {
    headers: JSON_TYPE,
    body: rpc('tools/call', { name: 'search' }),
  });
  s = await seen(id);
  check(
    `${label}: a GET the REST API runs as POST is decided as one`,
    s.decisions[0]?.payload.method === 'POST' && s.decisions[0]?.payload.mcp?.tool === 'search',
    s.decisions[0]?.payload
  );
  res = await send(port, `${MCP}?t=${tag()}&_method=PUT`, {
    method: 'POST',
    headers: { ...JSON_TYPE, 'x-test-internal-get': '1' },
    body: rpc('tools/call', { name: 'search' }),
  });
  check(
    `${label}: a route's own GET through the REST API, inside a request overridden to PUT, still runs`,
    res.json?.result?.internalGet === 200,
    res.text
  );

  id = tag();
  await send(port, `/blog//%77p-json/dna-test/v1/mcp?t=${id}`, {
    headers: { ...JSON_TYPE, 'x-http-method-override': 'POST' },
    body: rpc('tools/call', { name: 'search' }),
  });
  s = await seen(id);
  check(
    `${label}: and so is one under a subdirectory, written however WordPress still reads it`,
    s.decisions[0]?.payload.method === 'POST' && s.decisions[0]?.payload.mcp?.tool === 'search',
    s.decisions[0]?.payload
  );

  res = await send(port, `/page?t=${tag()}&scenario=paid`, { headers: { 'x-test-own-callback': '1' } });
  check(
    `${label}: a paid page is decorated beside the site's own header callback, which still runs`,
    res.headers['x-site-callback'] === 'ran' &&
      res.headers['payment-receipt'] === 'receipt-1' &&
      res.headers['cache-control'] === 'private, max-age=60',
    res.headers
  );

  res = await send(port, `/page?t=${tag()}&scenario=gate402mpp`);
  check(
    `${label}: a 402 with a WWW-Authenticate challenge stays a 402`,
    res.status === 402 && res.headers['www-authenticate']?.startsWith('Payment'),
    { status: res.status, headers: res.headers }
  );

  id = tag();
  const hash = 'a'.repeat(32);
  res = await send(port, `/page?t=${id}`, {
    headers: { cookie: `wordpress_logged_in_${hash}=admin%7Csecret; theme=dark` },
  });
  s = await seen(id);
  check(
    `${label}: a WordPress login cookie stays on the server, named as kept back`,
    s.decisions[0]?.payload.cookies?.[`wordpress_logged_in_${hash}`] === undefined &&
      JSON.stringify(s.decisions[0]?.payload.held?.cookies) === '["theme"]' &&
      s.decisions[0]?.payload.excluded?.cookies.includes(`wordpress_logged_in_${hash}`) &&
      res.json?.cookies[`wordpress_logged_in_${hash}`] !== undefined,
    s.decisions[0]?.payload
  );

  res = await send(port, `/page?t=${tag()}`, { method: 'HEAD' });
  check(
    `${label}: HEAD: tagged, no body`,
    res.headers['x-d3-edge'] === 'pass' && res.text === '',
    res.headers
  );
}

async function live() {
  for (const [label, site] of Object.entries(SITES)) await core(label, site);

  // ── Before the page cache, which only the wp-config.php line reaches ──────
  let res = await send(SITES.fpm.port, `/cached?t=${tag()}&scenario=block`);
  check(
    'cache: a blocked request never reaches the page cache',
    res.status === 403 && res.headers['x-d3-edge'] === 'block',
    res.text
  );
  res = await send(SITES.fpm.port, `/cached?t=${tag()}`, {
    headers: { cookie: `__Host-d3pay=${session}; a=1` },
  });
  check(
    'cache: a hit is tagged and holds none of ours',
    res.json?.cached && res.headers['x-d3-edge'] === 'pass' && res.json?.cookie === 'a=1',
    res.json
  );

  const log = phpLog();
  check('unauthorized: the error log says to check the key', /check DNA_API_KEY/.test(log));

  const timeouts = () => (phpLog().match(/decision call failed \(Operation timed out/g) ?? []).length;
  const before = timeouts();
  for (let i = 0; i < 5; i++) await send(SITES.fpm.port, `/page?t=${tag()}&scenario=slow`);
  check(
    'slow: timeouts are logged, once per interval however long each took',
    timeouts() >= 1 && timeouts() - before <= 1,
    {
      before,
      after: timeouts(),
    }
  );

  // The loop above timed out five times in ten seconds: unpaid requests now skip DNA for a while.
  let id = tag();
  const started = Date.now();
  res = await send(SITES.fpm.port, `/page?t=${id}&scenario=slow`);
  let s = await seen(id);
  check(
    'brownout: past five timeouts, a request that does not pay skips DNA and is served at once',
    res.headers['x-d3-edge'] === 'fail-open' &&
      res.json?.origin &&
      Date.now() - started < 400 &&
      s.decisions.length === 0,
    { edge: res.headers['x-d3-edge'], took: Date.now() - started, asked: s.decisions.length }
  );
  id = tag();
  res = await send(SITES.fpm.port, `/page?t=${id}`, { headers: { cookie: `__Host-d3pay=${session}` } });
  s = await seen(id);
  check(
    'brownout: a paying request still asks DNA',
    s.decisions.length === 1 && res.headers['x-d3-edge'] === 'pass',
    { edge: res.headers['x-d3-edge'], asked: s.decisions.length }
  );
}

async function dead() {
  const before = (phpLog().match(/decision call failed/g) ?? []).length;
  for (let i = 0; i < 20; i++) await send(SITES.fpm.port, `/page?t=${tag()}`);
  await sleep(200);
  const after = (phpLog().match(/decision call failed/g) ?? []).length;
  check('dead: twenty failed calls log one line, not twenty', after - before === 1, {
    before,
    after,
  });

  const res = await send(SITES.fpm.port, `/page?t=${tag()}`, {
    headers: { cookie: '__Host-d3visitor=v; a=1' },
  });
  check(
    'dead: the page, tagged fail-open, without ours',
    res.status === 200 && res.headers['x-d3-edge'] === 'fail-open' && res.json?.headers.cookie === 'a=1',
    res.headers
  );
  const paying = await send(SITES.fpm.port, `/page?t=${tag()}`, { headers: { 'x-payment': 'p' } });
  check(
    'dead: a paying one is a 502',
    paying.status === 502 && paying.json?.error === 'payment_unavailable',
    paying.text
  );
  const call = await send(SITES.fpm.port, `${MCP}?t=${tag()}`, {
    method: 'POST',
    headers: JSON_TYPE,
    body: rpc('tools/call', { name: 'search', arguments: { dna_account_key: 'k' } }),
  });
  check('dead: a call carrying a key is a 502', call.status === 502, call.text);
}

async function closed() {
  let res = await send(SITES.fpm.port, `/page?t=${tag()}&scenario=error500`);
  check(
    'closed: DNA failing is a 403, and WordPress never runs',
    res.status === 403 && res.headers['x-d3-edge'] === 'fail-closed' && !res.json?.origin,
    res.text
  );
  res = await send(SITES.fpm.port, `/page?t=${tag()}`);
  check('closed: a pass is still the page', res.status === 200 && res.json?.origin, res.status);
}

async function disabled() {
  const id = tag();
  const res = await send(SITES.fpm.port, `/page?t=${id}&d3pay_handoff=x&keep=1`, {
    headers: { cookie: '__Host-d3pay=s; a=1', 'payment-signature': 'p', 'x-d3-tier': 'proven' },
  });
  const s = await seen(id);
  check(
    'disabled: no call, tagged disabled',
    s.decisions.length === 0 && res.headers['x-d3-edge'] === 'disabled',
    res.headers
  );
  check(
    'disabled: still none of ours, nor a forged verdict, at WordPress',
    res.json?.headers.cookie === 'a=1' &&
      !res.json?.headers['payment-signature'] &&
      !res.json?.headers['x-d3-tier'] &&
      res.json?.url === `/page?t=${id}&keep=1`,
    res.json
  );
}

async function fromPlugin(entry) {
  const id = tag();
  let res = await send(SITES.fpm.port, `/page?t=${id}`, {
    headers: { cookie: `__Host-d3pay=${session}; a=1` },
  });
  const s = await seen(id);
  check(
    `${entry}: runs, and says from where`,
    res.headers['x-d3-edge'] === 'pass' && res.json?.entry === entry && s.decisions.length === 1,
    res.json?.entry
  );
  check(`${entry}: none of ours at WordPress`, res.json?.headers.cookie === 'a=1', res.json?.headers);
  res = await send(SITES.fpm.port, `/page?t=${tag()}&scenario=block`);
  check(`${entry}: a block is a 403`, res.status === 403 && res.json?.ruleId === 'rule-1', res.text);
  res = await send(SITES.fpm.port, `/page?t=${tag()}&scenario=paid`);
  check(
    `${entry}: a paid page is decorated`,
    res.headers['payment-receipt'] === 'receipt-1' && res.headers['cache-control'] === 'private, max-age=60',
    res.headers
  );
  // The documented cost of no wp-config.php line: a page cache answers before any plugin loads.
  res = await send(SITES.fpm.port, `/cached?t=${tag()}&scenario=block`);
  check(
    `${entry}: a page cache hit is served before DNA runs`,
    res.status === 200 && res.json?.cached && res.json?.entry === null,
    res.json
  );
}

async function prefix() {
  const call = rpc('tools/call', { name: 'search' });
  let res = await send(SITES.fpm.port, `/wp-api/dna-test/v1/mcp?t=${tag()}`, {
    method: 'POST',
    headers: JSON_TYPE,
    body: call,
  });
  check(
    'prefix: a call under the renamed prefix is served',
    res.json?.result?.content !== undefined,
    res.text
  );

  const id = tag();
  res = await send(SITES.fpm.port, `/wp-api/dna-test/v1/mcp?t=${id}&_method=POST`, {
    headers: JSON_TYPE,
    body: call,
  });
  const s = await seen(id);
  check(
    'prefix: a GET the REST API would run as POST is refused, not run as the free handshake',
    s.decisions[0]?.payload.method === 'GET' &&
      res.status === 400 &&
      res.json?.code === 'dna_method_override_refused' &&
      !res.json?.result,
    { status: res.status, text: res.text }
  );

  for (const [method, override] of [
    ['GET', 'PUT'],
    ['DELETE', 'PATCH'],
  ]) {
    res = await send(SITES.fpm.port, `/wp-api/dna-test/v1/mcp?t=${tag()}`, {
      method,
      headers: { ...JSON_TYPE, 'x-http-method-override': override },
      body: call,
    });
    check(
      `prefix: a ${method} run as ${override} is refused too`,
      res.status === 400 && !res.json?.result,
      res.status
    );
  }

  res = await send(SITES.fpm.port, `/wp-api/dna-test/v1/mcp?t=${tag()}`, {
    method: 'POST',
    headers: { ...JSON_TYPE, 'x-http-method-override': 'PUT' },
    body: call,
  });
  check(
    'prefix: a POST the editor overrides to PUT still runs',
    res.json?.result?.content !== undefined,
    res.text
  );

  res = await send(SITES.fpm.port, `/page?t=${tag()}`, { headers: { 'x-test-internal-post': '1' } });
  check(
    "prefix: a plugin's own POST through the REST API during a page view still runs",
    res.json?.internalPost === 200,
    res.json?.internalPost
  );
}

/** A shop whose payment links agents pay: DNA_PAY_LINK_PATH is set. */
async function payLink() {
  const { port } = SITES.fpm;
  const ask = (path, scenario, headers = {}) =>
    send(port, `${path}?t=${tag()}&scenario=${scenario}`, { headers });
  const isSite = (res) => res.status === 200 && res.json?.origin && res.headers['x-d3-edge'] === 'pass';

  for (const path of ['/.well-known/ucp', '/llms.txt', '/.well-known/x402']) {
    let res = await ask(path, 'discovery');
    check(`pay link: ${path} is the site's own`, isSite(res), res.text);
    res = await ask(path, 'unproved');
    check(`pay link: ${path} is the site's own on a host not proved yet`, isSite(res), res.text);
    res = await ask(path, 'gate402');
    check(`pay link: ${path} keeps the 402 of a site that charges for it`, res.status === 402, res.status);
    res = await ask(path, 'block');
    check(`pay link: ${path} keeps a rule's block`, res.status === 403 && res.json?.blocked, res.text);
  }

  const link = '/checkout/order-pay/12/';
  let res = await ask(link, 'gate402');
  check('pay link: an agent gets the 402', res.status === 402 && res.headers['payment-required'], res.status);
  for (const scenario of ['unproved', 'noprice']) {
    res = await ask(link, scenario);
    check(`pay link: ${scenario}: the normal page`, isSite(res), res.text);
    res = await ask(link, scenario, { 'payment-signature': 'x' });
    check(`pay link: ${scenario}: a paying request gets DNA's answer`, !res.json?.origin, res.text);
  }

  res = await ask(link, 'slowpay', { 'payment-signature': 'sig' });
  check(
    'pay link: no answer from DNA in time: send the same payment again, later',
    res.status === 502 &&
      res.json?.error === 'payment_unavailable' &&
      res.json.money_moved === 'unknown' &&
      res.json.retry === 'same_payment' &&
      res.json.detail.includes('same signed payment') &&
      Number(res.headers['retry-after']) > 0 &&
      res.headers['x-d3-edge'] === 'fail-closed',
    { status: res.status, headers: res.headers, text: res.text }
  );
  res = await ask(link, 'paymentunavailable', { 'payment-signature': 'sig' });
  check(
    "pay link: DNA's own answer to a payment it could not make passes as it is",
    res.status === 502 &&
      res.text ===
        '{"error":"payment_unavailable","money_moved":"no","retry":"same_payment","detail":"Wait."}' &&
      res.headers['retry-after'] === '7',
    { status: res.status, headers: res.headers, text: res.text }
  );

  res = await ask(link, 'lateprice', { 'user-agent': 'agent/1.0', accept: '*/*' });
  check(
    'pay link: a late price tells an agent when to try again',
    res.status === 503 && res.headers['retry-after'] === '2' && res.json?.error === 'price_unavailable',
    { status: res.status, headers: res.headers }
  );
  res = await ask(link, 'lateprice', { 'user-agent': 'Mozilla/5.0', accept: 'text/html,*/*;q=0.8' });
  check('pay link: a late price: a person gets the normal page', isSite(res), res.text);
  check('pay link: and is not told to try again', res.headers['retry-after'] === undefined, res.headers);
  res = await ask(link, 'alreadypaid');
  check("pay link: an order already paid for is DNA's answer", res.status === 409, res.status);
  res = await ask(link, 'block');
  check("pay link: a rule's block stands", res.status === 403 && res.json?.blocked, res.text);
  const real = { 'x-test-real-page': '1', 'user-agent': 'Mozilla/5.0' };
  for (const [path, scenario] of [
    [link, 'noprice'],
    [link, 'unproved'],
    ['/llms.txt', 'unproved'],
  ]) {
    const status = scenario === 'noprice' ? 503 : 403;
    res = await send(port, `${path}?t=${tag()}&scenario=${scenario}&rest_route=/`, { headers: real });
    check(
      `pay link: ${path} ${scenario}: no way to the REST API`,
      res.status === status && !res.json?.routes,
      res.status
    );
    res = await send(port, `${path}?t=${tag()}&scenario=${scenario}`, {
      method: 'POST',
      headers: { ...real, 'content-type': 'application/x-www-form-urlencoded' },
      body: 'rest_route=/',
    });
    check(
      `pay link: ${path} ${scenario}: nor by a form`,
      res.status === status && !res.json?.routes,
      res.status
    );
    res = await send(port, `${path}?t=${tag()}&scenario=${scenario}&key=k`, { headers: real });
    check(
      `pay link: ${path} ${scenario}: a plain one is WordPress's`,
      res.status === 404 && !res.json,
      res.status
    );
  }

  res = await ask('/shop', 'noprice');
  check("pay link: DNA's answer stands on every other page", res.status === 503, res.status);

  res = await ask('/page', 'discoverylinks');
  check(
    "pay link: DNA's own checkout is not named on the site's pages",
    isSite(res) && !res.headers.link?.includes('dna.d3.com') && !res.headers['x-agent-checkout'],
    res.headers
  );
  res = await ask('/page', 'paid');
  check('pay link: a receipt still is', res.headers['payment-receipt'] === 'receipt-1', res.headers);
  res = await send(SITES.apache.port, `/llms.txt?t=${tag()}&scenario=discovery`);
  check("pay link: off, DNA's discovery files are its own", res.json?.dna === 'discovery', res.text);
  res = await send(SITES.apache.port, `/page?t=${tag()}&scenario=discoverylinks`);
  check('pay link: off, its headers too', res.headers['x-agent-checkout'] !== undefined, res.headers);
}

async function sendMany(path, times, options) {
  const id = tag();
  const marked = path.includes('TAG') ? path.replace('TAG', id) : `${path}?t=${id}`;
  const edges = {};
  for (let sent = 0; sent < times; sent += 20) {
    const batch = Array.from({ length: Math.min(20, times - sent) }, () =>
      send(SITES.fpm.port, marked, options)
    );
    for (const res of await Promise.all(batch)) {
      const edge = res.headers['x-d3-edge'];
      edges[edge] = (edges[edge] ?? 0) + 1;
    }
  }

  return { calls: (await profileCalls(id)).length, edges };
}

async function linksAlwaysAsk(by) {
  await sendMany('/page', 2);
  const page = await sendMany('/page', 40);
  check(`sampled ${by}: other pages are left out`, (page.edges.unsampled ?? 0) >= 30, page);
  const link = await sendMany('/checkout/order-pay/12/', 200);
  check(`sampled ${by}: 200 of 200 payment link requests reach DNA`, link.calls === 200, link);
  const respelled = await sendMany('/checkout//order-pay/12/', 20);
  check(`sampled ${by}: and one spelled another way`, respelled.calls === 20, respelled);
  const near = await sendMany('/checkout/order-payments/12/', 40);
  check(`sampled ${by}: a path that only starts like one is left out`, near.calls < 10, near);
  const paying = await sendMany('/page', 40, { headers: { 'payment-signature': 'x' } });
  check(`sampled ${by}: a request that pays is never left out`, paying.calls === 40, paying);
  const seller = await sendMany('/wp-json/d3-dna/v1/ucp/checkout-sessions/TAG', 40);
  check(
    `sampled ${by}: DNA's own calls to the shop are answered, and DNA hears of each`,
    seller.edges.pass === 40 && seller.calls === 40,
    seller
  );
}

/** The site sends DNA the smallest share it can. */
const payLinkSampled = () => linksAlwaysAsk('by the site');

/** DNA itself asks for the smallest share, and blocks some paths ahead. */
async function payLinkProfile() {
  await sendSeen('/page?scenario=shopprofile');
  await linksAlwaysAsk('by DNA');

  let { res, calls } = await sendSeen('/checkout/order-pay/66/');
  check(
    'local block: one on a payment link stands',
    res.status === 403 && res.headers['x-d3-edge'] === 'local-block' && calls.length === 0,
    { status: res.status, edge: res.headers['x-d3-edge'] }
  );
  ({ res, calls } = await sendSeen('/checkout/order-pay/12/'));
  check('local block: one on another path leaves the link alone', calls.length === 1, res.status);
  ({ res } = await sendSeen('/wp-json/wp/v2/posts'));
  check('local block: the REST API is blocked', res.headers['x-d3-edge'] === 'local-block', res.status);
  for (const query of ['rest_route=/wp/v2/posts', 'wc-api=x', 'wc-ajax=x', 'add-to-cart=1']) {
    ({ res } = await sendSeen(`/wp-json/d3-dna/v1/ucp/checkout-sessions?${query}`));
    check(
      `local block: nor a way round it by ?${query}`,
      res.headers['x-d3-edge'] === 'local-block',
      res.status
    );
  }

  ({ res } = await sendSeen('/wp-json/d3-dna/v1/ucp/checkout-sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'rest_route=/wp/v2/posts',
  }));
  check('local block: nor in a form', res.headers['x-d3-edge'] === 'local-block', res.status);
  res = await send(SITES.fpm.port, '/wp-json/d3-dna/v1/ucp/checkout-sessions');
  check(
    "local block: but not DNA's own calls to the shop",
    res.headers['x-d3-edge'] !== 'local-block' && res.status !== 403,
    { status: res.status, edge: res.headers['x-d3-edge'] }
  );
}

/** The key each install decides with, and where DNA ran from. */
async function savedKey(name, entry, key) {
  const id = tag();
  const res = await send(SITES.fpm.port, `/page?t=${id}`);
  const s = await seen(id);
  check(`${name}: the page is served`, res.status === 200 && res.json?.origin, res.status);
  check(`${name}: DNA runs from ${entry}`, res.json?.entry === entry, res.json?.entry);
  check(
    `${name}: ${key ? `decided with ${key}` : 'no key is sent'}`,
    s.decisions.length === 1 && (key ? s.decisions[0].auth === `Bearer ${key}` : !s.decisions[0].auth),
    { edge: res.headers['x-d3-edge'], auth: s.decisions.map((d) => d.auth) }
  );
}

async function unloadedPolicy() {
  let res = await send(SITES.fpm.port, `/page?t=${tag()}`);
  check(
    'no ShopPolicy.php: the page, tagged fail-open',
    res.status === 200 && res.headers['x-d3-edge'] === 'fail-open',
    res.headers
  );
  res = await send(SITES.fpm.port, `/page?t=${tag()}`, { headers: { 'payment-signature': 'x' } });
  check(
    'no ShopPolicy.php: a paying request is refused, never handed to WordPress',
    res.status === 502 && res.headers['x-d3-edge'] === 'fail-closed',
    res.status
  );
}

async function unloaded() {
  let res = await send(SITES.fpm.port, `/page?t=${tag()}`, {
    headers: { cookie: 'a=1', 'x-d3-tier': 'proven' },
  });
  check(
    'no Runtime.php: the page, tagged fail-open',
    res.status === 200 && res.headers['x-d3-edge'] === 'fail-open' && !res.json?.headers['x-d3-tier'],
    res.headers
  );
  res = await send(SITES.fpm.port, `/page?t=${tag()}`, { headers: { cookie: '__Host-d3pay=s; a=1' } });
  check(
    'no Runtime.php: a cookie of ours is refused, never handed to WordPress',
    res.status === 502 && res.headers['x-d3-edge'] === 'fail-closed',
    res.status
  );
  res = await send(SITES.fpm.port, `/page?t=${tag()}`, { headers: { cookie: '__Secure-d3visitor=v; a=1' } });
  check(
    'no Runtime.php: a returning visitor is served, with no cookie of ours',
    res.status === 200 && res.json?.headers.cookie === 'a=1',
    { status: res.status, cookie: res.json?.headers.cookie }
  );
  res = await send(SITES.fpm.port, `/page?t=${tag()}&d3pay%5Fhandoff=x`);
  check('no Runtime.php: an escaped param of ours is refused', res.status === 502, res.status);
  res = await send(SITES.fpm.port, `/cached?t=${tag()}`, {
    headers: { cookie: '__Secure-d3visitor=v; a=1' },
  });
  check(
    'no Runtime.php: a page cache finds no cookie of ours in $_REQUEST either',
    res.json?.request.includes('a') && !res.json.request.some((name) => name.includes('d3')),
    res.json
  );
  res = await send(SITES.fpm.port, `/mcp-raw?t=${tag()}`, {
    method: 'POST',
    headers: JSON_TYPE,
    body: rpc('tools/call', { name: 'a', _meta: { 'dna.d3.com/key': 'k' } }),
  });
  check('no Runtime.php: a key in a call is refused', res.status === 502, res.status);
  check(
    'no Runtime.php: named in the error log once, not per request',
    (phpLog().match(/src is missing/g) ?? []).length === 1
  );
  // Padding first, so neither `jsonrpc` nor the key sits in the first megabyte.
  const padded = `{"params":{"arguments":{"pad":"${'x'.repeat(1_100_000)}","dna_account_key":"k"}},"jsonrpc":"2.0","id":1,"method":"tools/call"}`;
  res = await send(SITES.fpm.port, `/mcp-raw?t=${tag()}`, {
    method: 'POST',
    headers: JSON_TYPE,
    body: padded,
  });
  check(
    'no Runtime.php: a key past the first megabyte of a call is still refused',
    res.status === 502,
    res.status
  );
}

// ── The profile, from profile-mock.mjs ───────────────────────────────────────

const PROFILE_MOCK = 'http://127.0.0.1:9021';

async function profileCalls(id) {
  await sleep(300);
  const { decisions } = await (await fetch(`${PROFILE_MOCK}/__log`)).json();
  return decisions.filter((d) => d.payload.url.includes(id));
}

/** A request and the decision calls it made. */
async function sendSeen(path, options) {
  const id = tag();
  const at = path.includes('?') ? '&' : '?';
  const res = await send(SITES.fpm.port, `${path}${at}t=${id}`, options);
  return { res, calls: await profileCalls(id) };
}

/** The body a call carried, as text; undefined when it carried none. */
const sentBody = (call) => {
  const base64 = call?.payload.body?.base64;
  return base64 === undefined ? undefined : Buffer.from(base64, 'base64').toString('utf8');
};

/** Ages every flag and value the plugin keeps in its directory in FPM's temp directory, as time passing would. */
function ageMemory(seconds, service = 'fpm') {
  execFileSync('docker', [
    'compose',
    '-f',
    'compose.yml',
    'exec',
    '-T',
    service,
    'sh',
    '-c',
    `touch -d "@$(( $(date +%s) - ${seconds} ))" /tmp/d3-dna-*/*`,
  ]);
}

async function profile() {
  let { res, calls } = await sendSeen('/page?scenario=profile');
  check(
    'profile: the first request takes the call, with no profile to name',
    res.headers['x-d3-edge'] === 'pass' && calls.length === 1 && calls[0].payload.profileId === undefined,
    calls
  );
  check(
    'profile: names the build that holds one',
    calls[0]?.adapter === 'wordpress:1.8.0',
    calls[0]?.adapter
  );

  ({ res, calls } = await sendSeen('/premium/a'));
  check(
    'profile: sends the id of the profile it holds on the next call',
    calls.length === 1 && calls[0].payload.profileId === 'p1',
    calls
  );
  check(
    'profile: a rate-1 rule keeps a priced path out of the draw, and states no rate',
    res.headers['x-d3-edge'] === 'pass' && calls[0]?.sampleRate === undefined,
    { edge: res.headers['x-d3-edge'], rate: calls[0]?.sampleRate }
  );

  ({ res, calls } = await sendSeen('/blocked'));
  check(
    'profile: blocks a request a block rule matches, with no decision call',
    res.status === 403 &&
      res.headers['x-d3-edge'] === 'local-block' &&
      res.json?.blocked === true &&
      res.json?.ruleId === 'blocked-rule' &&
      calls.length === 0,
    { status: res.status, edge: res.headers['x-d3-edge'], body: res.text, calls: calls.length }
  );

  ({ res, calls } = await sendSeen('/.well-known/d3/x'));
  check(
    'profile: never answers a well-known path locally',
    res.headers['x-d3-edge'] === 'pass' && calls.length === 1,
    { edge: res.headers['x-d3-edge'], calls: calls.length }
  );

  const draws = [];
  for (let i = 0; i < 5; i++) {
    draws.push(await sendSeen('/page', { headers: { cookie: '__Host-d3person=pass1; a=1' } }));
  }

  const drawnOut = draws.filter(
    ({ res: r, calls: c }) => r.headers['x-d3-edge'] === 'unsampled' && c.length === 0
  );
  check(
    "profile: draws at a sample rule's rate and states it on the call",
    drawnOut.length >= 1 &&
      draws.every((d) => drawnOut.includes(d) || (d.calls.length === 1 && d.calls[0].sampleRate === '0.001')),
    draws.map((d) => [d.res.headers['x-d3-edge'], d.calls.map((c) => c.sampleRate)])
  );
  check(
    'profile: a request drawn out is served without ours',
    drawnOut.every(({ res: r }) => r.json?.origin && r.json?.headers.cookie === 'a=1'),
    drawnOut.map(({ res: r }) => r.json?.headers.cookie)
  );

  ({ res, calls } = await sendSeen('/page?scenario=slowish', { headers: { 'x-site-pay': '1' } }));
  check(
    'profile: a profile credential pays: never drawn out, and given the paying budget',
    res.headers['x-d3-edge'] === 'pass' && res.json?.origin && calls.length === 1,
    { edge: res.headers['x-d3-edge'], calls: calls.length }
  );
  ({ res } = await sendSeen('/page?scenario=error500', { headers: { 'x-site-pay': '1' } }));
  check(
    'profile: a profile credential never falls open',
    res.status === 502 && res.json?.error === 'payment_unavailable',
    res.text
  );

  await bodies();
  await heldValues();
  await sendSeen('/page?scenario=profile');

  ageMemory(120);
  ({ res, calls } = await sendSeen('/blocked'));
  check(
    'profile: gives one blocked request a minute the call, so a corrected profile can arrive',
    res.headers['x-d3-edge'] === 'pass' && calls.length === 1 && calls[0].payload.profileId === 'p1',
    { edge: res.headers['x-d3-edge'], calls }
  );
  ({ res, calls } = await sendSeen('/blocked'));
  check(
    'profile: and blocks locally again once that turn is taken',
    res.headers['x-d3-edge'] === 'local-block' && calls.length === 0,
    { edge: res.headers['x-d3-edge'], calls: calls.length }
  );

  ageMemory(120);
  ({ res, calls } = await sendSeen('/blocked?scenario=error500'));
  check(
    'profile: a refresh turn whose call fails answers the local block, never WordPress',
    res.status === 403 &&
      res.headers['x-d3-edge'] === 'local-block' &&
      res.json?.ruleId === 'blocked-rule' &&
      calls.length === 1,
    { status: res.status, edge: res.headers['x-d3-edge'], body: res.text, calls: calls.length }
  );

  ageMemory(120);
  const turn = await sendSeen('/page');
  const rest = [];
  for (let i = 0; i < 4; i++) rest.push(await sendSeen('/page'));
  check(
    'profile: gives one request a minute the call at rate 1, whatever the draw says',
    turn.res.headers['x-d3-edge'] === 'pass' && turn.calls.length === 1,
    { edge: turn.res.headers['x-d3-edge'], calls: turn.calls.length }
  );
  check(
    'profile: and draws the rest of that minute as before',
    rest.some(({ res: r, calls: c }) => r.headers['x-d3-edge'] === 'unsampled' && c.length === 0),
    rest.map(({ res: r }) => r.headers['x-d3-edge'])
  );

  const text = JSON.stringify({ params: { name: 'search' } });
  ({ res, calls } = await sendSeen('/premium/again?scenario=again', {
    method: 'POST',
    headers: JSON_TYPE,
    body: text,
  }));
  check(
    'again: calls once more, with the same requestId, under the profile the answer carried, whose paths want the body',
    calls.length === 2 &&
      calls[0].payload.requestId === calls[1].payload.requestId &&
      calls[0].payload.body === undefined &&
      calls[0].payload.again === undefined &&
      calls[1].payload.again === true &&
      calls[1].payload.profileId === 'p-again' &&
      sentBody(calls[1]) === text,
    calls.map((c) => c.payload)
  );
  check(
    'again: acts on the second answer',
    res.headers['x-d3-edge'] === 'pass' && res.json?.origin,
    res.headers
  );

  ({ res, calls } = await sendSeen('/premium/a?scenario=againbody', {
    method: 'POST',
    headers: JSON_TYPE,
    body: text,
  }));
  check(
    'again: carries the body when the answer asks for it, on a path the profile does not name',
    calls.length === 2 && calls[0].payload.body === undefined && sentBody(calls[1]) === text,
    calls.map((c) => c.payload)
  );
  check('again: WordPress still reads the body', res.json?.body === text, res.json);

  ({ res, calls } = await sendSeen('/premium/a?scenario=againtwice'));
  check(
    'again: a second again in a row is a failed call',
    calls.length === 2 && res.headers['x-d3-edge'] === 'fail-open',
    { edge: res.headers['x-d3-edge'], calls: calls.length }
  );

  await sendSeen('/premium/a?scenario=drop');
  ({ res, calls } = await sendSeen('/premium/a?scenario=againpaying', { headers: { 'x-site-pay': '1' } }));
  check(
    'again: a credential the new profile names makes the request paying, so it never falls open',
    calls.length === 2 && res.status === 502 && res.json?.error === 'payment_unavailable',
    { status: res.status, edge: res.headers['x-d3-edge'], calls: calls.length }
  );

  await sendSeen('/premium/a?scenario=unreadable');
  ({ res, calls } = await sendSeen('/blocked'));
  check(
    'profile: drops the profile it holds when a decision carries one it cannot read',
    res.headers['x-d3-edge'] === 'pass' && calls.length === 1 && calls[0].payload.profileId === undefined,
    { edge: res.headers['x-d3-edge'], calls }
  );
  check('profile: says so in the error log', /a profile this build cannot read/.test(phpLog()));

  await sendSeen('/page?scenario=profile');
  await sendSeen('/premium/a?scenario=drop');
  ({ res, calls } = await sendSeen('/blocked'));
  check(
    'profile: a null profile drops the one held',
    res.headers['x-d3-edge'] === 'pass' && calls.length === 1 && calls[0].payload.profileId === undefined,
    { edge: res.headers['x-d3-edge'], calls }
  );
}

/** Request bodies, on a path the held profile asks for them on. */
async function bodies() {
  const post = (body, headers = JSON_TYPE) => sendSeen('/premium/body', { method: 'POST', headers, body });
  const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

  const text = rpc('tools/call', { name: 'search', arguments: { q: 'x' } });
  let { res, calls } = await post(text);
  check('body: one the profile asks for travels whole', sentBody(calls[0]) === text, calls[0]?.payload.body);
  check('body: WordPress reads it unchanged', res.json?.body === text, res.json?.body);

  ({ calls } = await sendSeen('/premium/a', { method: 'POST', headers: JSON_TYPE, body: text }));
  check(
    'body: not sent on a path the profile does not name',
    calls.length === 1 && calls[0].payload.body === undefined,
    calls[0]?.payload.body
  );

  const binary = Buffer.from(Array.from({ length: 512 }, (_, i) => i % 256));
  ({ res, calls } = await post(binary, { 'content-type': 'application/octet-stream' }));
  check(
    'body: bytes that are no text arrive as they were sent, at DNA and at WordPress',
    calls[0]?.payload.body?.base64 === binary.toString('base64') && res.json?.bodySha256 === sha256(binary),
    { dna: calls[0]?.payload.body, wordpress: res.json }
  );

  const fields = 'log=admin&note=a%20b';
  ({ res, calls } = await post(fields, { 'content-type': 'application/x-www-form-urlencoded' }));
  check(
    'body: a form travels, and WordPress still has its fields',
    sentBody(calls[0]) === fields && res.json?.post.log === 'admin',
    { dna: calls[0]?.payload.body, post: res.json?.post }
  );

  ({ calls } = await post(''));
  check('body: an empty one is sent as empty', calls[0]?.payload.body?.base64 === '', calls[0]?.payload.body);

  const large = Buffer.alloc(1_048_577, 'x');
  ({ res, calls } = await post(large, { 'content-type': 'text/plain' }));
  check(
    'body: one past 1 MB is named too large, and WordPress reads all of it',
    calls[0]?.payload.body?.omitted === 'too-large' && res.json?.bodySha256 === sha256(large),
    { dna: calls[0]?.payload.body, bytes: res.json?.bodyBytes }
  );

  const upload = (content) =>
    `--b\r\nContent-Disposition: form-data; name="f"; filename="a.txt"\r\n\r\n${content}\r\n--b--\r\n`;
  const form = { 'content-type': 'multipart/form-data; boundary=b' };
  ({ res, calls } = await post(upload('hello'), form));
  check(
    'body: an upload PHP parsed is named unreadable, never empty, and WordPress has its file',
    calls[0]?.payload.body?.omitted === 'unreadable' && res.json?.files[0] === 'f',
    { dna: calls[0]?.payload.body, files: res.json?.files }
  );
  ({ res, calls } = await post(upload(large), form));
  check(
    'body: an upload past 1 MB is too large, and WordPress has its file',
    calls[0]?.payload.body?.omitted === 'too-large' && res.json?.files[0] === 'f',
    { dna: calls[0]?.payload.body, files: res.json?.files }
  );
}

const CREDENTIALS = {
  headers: { 'x-api-key': 'key-value', 'x-partner': 'p', cookie: 'tier=tier-value; session=session-value' },
};
/** Whether a call's payload holds a value anywhere in it. */
const carries = (call, value) => JSON.stringify(call?.payload ?? '').includes(value);
/** The api key and the tier cookie travelled, and the session went by name. */
const sentWhatWasAsked = ({ payload }) =>
  payload.headers['x-api-key'] === 'key-value' &&
  JSON.stringify(payload.cookies) === '{"tier":"tier-value"}' &&
  JSON.stringify(payload.held) === '{"headers":[],"cookies":["session"]}';
const keptAtSite = (call) =>
  !['key-value', 'tier-value', 'session-value'].some((value) => carries(call, value)) &&
  JSON.stringify(call?.payload.held) === '{"headers":["x-api-key"],"cookies":["tier","session"]}';
const reachedWordPress = (res) =>
  res.json?.headers['x-api-key'] === 'key-value' &&
  res.json?.headers.cookie === CREDENTIALS.headers.cookie &&
  res.json?.cookies.tier === 'tier-value' &&
  res.json?.cookies.session === 'session-value';

/** Cookie and credential values, which stay at the site until the profile or an again asks for one. */
async function heldValues() {
  let { res, calls } = await sendSeen('/premium/a', CREDENTIALS);
  check(
    'held: a cookie value and an x-api-key value never reach DNA by default, only their names',
    calls.length === 1 && keptAtSite(calls[0]) && calls[0].payload.headers['x-partner'] === 'p',
    calls
  );
  check('held: WordPress gets every header and cookie unchanged', reachedWordPress(res), res.json);

  ({ res, calls } = await sendSeen('/premium/a?scenario=againvalues', {
    headers: {
      ...CREDENTIALS.headers,
      authorization: 'Bearer site-token',
      cookie: `sid=private; ${CREDENTIALS.headers.cookie}`,
    },
  }));
  check(
    'held: an again gets the values it names on the second call alone, never an excluded or never-sent one',
    calls.length === 2 &&
      keptAtSite(calls[0]) &&
      sentWhatWasAsked(calls[1]) &&
      calls.every((call) => !carries(call, 'private') && !carries(call, 'site-token')),
    calls
  );
  ({ calls } = await sendSeen('/premium/a', CREDENTIALS));
  check('held: the next request sends none of them', calls.length === 1 && keptAtSite(calls[0]), calls);

  await sendSeen('/premium/a?scenario=valuesprofile');
  for (let i = 0; i < 2; i++) {
    ({ res, calls } = await sendSeen('/premium/a', CREDENTIALS));
    check(
      'held: a profile gets the values it names on every call while it is held',
      calls.length === 1 && calls[0].payload.profileId === 'p-values' && sentWhatWasAsked(calls[0]),
      calls
    );
  }

  check('held: WordPress still gets them all', reachedWordPress(res), res.json);
}

/**
 * Run with DNA_LOCAL_RULES=false, DNA_SAMPLE_RATE=1, DNA_SEND_BODY=false and one name in each of DNA_SEND_HEADERS
 * and DNA_SEND_COOKIES: what the site set wins over the profile.
 */
async function profileSite() {
  await sendSeen('/page?scenario=profile');
  let { res, calls } = await sendSeen('/blocked');
  check(
    'site: ignores block rules under DNA_LOCAL_RULES=false, so the request takes the call',
    res.headers['x-d3-edge'] === 'pass' && calls.length === 1 && calls[0].payload.profileId === 'p1',
    { edge: res.headers['x-d3-edge'], calls }
  );
  ({ res, calls } = await sendSeen('/page'));
  check(
    'site: its own DNA_SAMPLE_RATE wins over every sample rule that would lower it',
    res.headers['x-d3-edge'] === 'pass' && calls.length === 1 && calls[0].sampleRate === undefined,
    { edge: res.headers['x-d3-edge'], calls }
  );
  ({ calls } = await sendSeen('/page', CREDENTIALS));
  check(
    'site: DNA_SEND_HEADERS and DNA_SEND_COOKIES send their values though nobody asked',
    calls.length === 1 && sentWhatWasAsked(calls[0]),
    calls
  );
  const keptBack = ({ payload }) => JSON.stringify(payload.body) === '{"omitted":"site"}';
  check('site: under DNA_SEND_BODY=false a call nobody asked a body of says so', keptBack(calls[0]), calls);

  const secret = JSON.stringify({ secret: 'keep-home' });
  for (const path of ['/premium/body', '/premium/a?scenario=againbody']) {
    ({ res, calls } = await sendSeen(path, { method: 'POST', headers: JSON_TYPE, body: secret }));
    check(
      `site: nor does ${path} get the body it asks for, on any call`,
      calls.length === (path.includes('again') ? 2 : 1) && calls.every(keptBack) && res.json?.body === secret,
      { calls, body: res.json?.body }
    );
  }
}

// ── The plan a decision carries ──────────────────────────────────────────────

/** A request DNA answers with a pass and `decision` over it, and the report that followed. */
async function planned(port, path, decision, { headers = {}, ...options } = {}) {
  const id = tag();
  const at = path.includes('?') ? '&' : '?';
  const res = await send(port, `${path}${at}t=${id}`, {
    ...options,
    headers: decision === null ? headers : { ...headers, 'x-test-decision': JSON.stringify(decision) },
  });
  await sleep(300);
  const { decisions, reports, relays: sentRelays } = await (await fetch(`${PROFILE_MOCK}/__log`)).json();
  const mine = decisions.filter((d) => d.payload.url.includes(id));
  const relays = sentRelays.filter((r) => r.headers['x-d3-uri'].includes(id));
  return {
    res,
    relays,
    calls: mine,
    report: reports.find((r) => r.requestId === mine[0]?.payload.requestId),
  };
}

const outcomes = (report) => report?.steps?.map((s) => `${s.phase} ${s.index} ${s.outcome}`).join();
const step = (action, name, value, more = {}) => ({ do: `header.${action}`, name, value, ...more });
const RECEIPT = {
  headers: { 'payment-receipt': 'receipt-1' },
  setCookies: ['__Host-d3pay=S; Path=/; Secure'],
};

async function plan() {
  for (const [label, { port, reports }] of Object.entries(SITES)) {
    await planHeaders(label, port, reports);
    await planRequest(label, port, reports);
    await planPage(label, port, reports);
  }
}

const insert = (at, name, rest, more = {}) => ({ do: 'html.insert', at, tag: name, ...rest, ...more });
const PAGE_PLAN = {
  response: [
    insert('head-end', 'script', { attrs: { src: '/.well-known/d3/tag.js', async: '' } }, { must: true }),
    insert('body-end', 'json', { json: { a: '</script>' } }),
  ],
  report: true,
};

/** The body's text, whatever compressed it: Apache's mod_deflate does, after PHP. */
const unpacked = (res) =>
  res.headers['content-encoding'] === 'gzip' ? gunzipSync(res.bytes).toString('utf8') : res.text;

async function planPage(label, port, reports) {
  const script = `<script src="http://127.0.0.1:${port}/.well-known/d3/tag.js" async></script>`;
  const json = '<script type="application/ld+json">{"a":"\\u003c/script\\u003e"}</script>';
  let { res, report } = await planned(port, '/theme', { plan: PAGE_PLAN });
  check(
    `${label}: page: gets DNA's tags at the end of its head and body`,
    res.text ===
      `<!doctype html><html><head><title>t</title>${script}</head><body><p>page</p>${json}</body></html>`,
    res.text
  );
  check(
    `${label}: page: and loses the headers that described its old bytes`,
    res.headers.etag === undefined && res.headers['x-powered-by'] === 'site',
    res.headers
  );
  if (reports) {
    check(
      `${label}: page: the report says the tags went in`,
      outcomes(report) === 'response 0 applied,response 1 applied',
      report
    );
  }

  // WordPress sends the other sites' home page to this one's address.
  if (label === 'fpm') {
    ({ res } = await planned(port, '/', { plan: PAGE_PLAN }, { headers: { 'x-test-real-page': '1' } }));
    check(
      `${label}: page: so does a real WordPress page`,
      res.status === 200 && res.text.includes(`${script}</head>`) && res.text.includes(`${json}</body>`),
      { status: res.status, end: res.text.slice(-300) }
    );
  }

  ({ res, report } = await planned(port, '/page', { plan: PAGE_PLAN }));
  check(`${label}: page: an answer that is no page is left alone`, res.json?.origin, res.text);
  if (reports) {
    check(
      `${label}: page: and reported as skipped`,
      outcomes(report) === 'response 0 skipped,response 1 skipped',
      report
    );
  }

  const gzip = { headers: { 'accept-encoding': 'gzip' } };
  ({ res } = await planned(port, '/packs-if-asked', { plan: PAGE_PLAN }, gzip));
  check(
    `${label}: page: one a plugin would compress comes to PHP's output plain, and gets the tags`,
    unpacked(res).includes(`${script}</head>`),
    { headers: res.headers, text: unpacked(res) }
  );
  const packed = await send(port, `/packed?t=${tag()}`);
  ({ res } = await planned(port, '/packed', { plan: PAGE_PLAN }, gzip));
  check(
    `${label}: page: one already compressed is left alone`,
    res.headers['content-encoding'] === 'gzip' && res.bytes.equals(packed.bytes),
    res.headers
  );

  ({ res } = await planned(port, '/late-header', { plan: PAGE_PLAN }));
  check(
    `${label}: page: one that says no-transform once its first tag began is left alone`,
    res.text === '<html><head></head><body></body></html>',
    res.text
  );

  ({ res } = await planned(port, '/download', { plan: PAGE_PLAN }));
  check(
    `${label}: page: a download that closes every buffer is left alone`,
    res.text === 'file bytes' && res.headers['cache-control'] === 'public, max-age=3600',
    res.headers
  );

  ({ res } = await planned(port, '/slow', { plan: PAGE_PLAN }));
  check(`${label}: page: a slow one gets its tags too`, res.text.includes(`${json}</body>`), res.text);
  // Apache here runs with php.ini's output buffering, which holds a small page whole, DNA or not.
  if (label !== 'apache') {
    check(`${label}: page: and still streams`, res.endedAt - res.firstAt > 1000, {
      apart: res.endedAt - res.firstAt,
    });
  }
}

const REQUEST_STEPS = [
  step('set', 'x-dna-agent', 'GPTBot'),
  step('append', 'x-custom', 'd'),
  step('remove', 'x-debug', undefined, { must: true }),
  { do: 'cookie.remove', name: 'track' },
  { do: 'query.remove', name: 'utm[src]' },
  step('set', 'x-forwarded-for', '127.0.0.1'),
];
const STEPPED = {
  headers: {
    'x-dna-agent': 'forged',
    'x-custom': 'c',
    'x-debug': '1',
    cookie: `track=1; theme=dark; __Host-d3pay=${session}`,
  },
};

async function planRequest(label, port, reports) {
  let { res, report } = await planned(
    port,
    '/page?utm[src]=1&d3pay_handoff=x&keep=a%2Fb',
    { plan: { request: REQUEST_STEPS, report: true } },
    STEPPED
  );
  const origin = res.json ?? {};
  check(
    `${label}: plan: WordPress gets the headers DNA set, added to and removed`,
    origin.headers?.['x-dna-agent'] === 'GPTBot' &&
      origin.headers['x-custom'] === 'c, d' &&
      origin.headers['x-debug'] === undefined,
    origin.headers
  );
  check(
    `${label}: plan: and never the cookie or parameter DNA removed, in any copy, nor ours`,
    origin.headers?.cookie === 'theme=dark' &&
      Object.keys(origin.cookies).join() === 'theme' &&
      /^\/page\?keep=a%2Fb&t=\w+$/.test(origin.url) &&
      origin.url.endsWith(origin.query) &&
      Object.keys(origin.get).join() === 'keep,t' &&
      Object.keys(origin.request).join() === 'keep,t',
    origin
  );
  check(
    `${label}: plan: a step on who the visitor is changes nothing`,
    origin.headers?.['x-forwarded-for'] === undefined,
    origin.headers
  );
  if (reports) {
    check(
      `${label}: plan: the report says what became of each request step`,
      outcomes(report) ===
        'request 0 applied,request 1 applied,request 2 applied,request 3 applied,request 4 applied,request 5 unsupported',
      report
    );
  }

  ({ res } = await planned(
    port,
    '/page',
    { plan: { request: [step('set', 'host', 'evil.example', { must: true })] } },
    STEPPED
  ));
  check(
    `${label}: plan: a required request step on a protected header is a 502, and WordPress never runs`,
    res.status === 502 && res.json?.error === 'step_unavailable',
    res.text
  );
}

async function planHeaders(label, port, reports) {
  const onPage = { status: [200], type: ['text/html'] };
  const headerPlan = {
    response: [
      step('append', 'link', '</.well-known/poppy.json>; rel="alternate"', { when: onPage }),
      step('set', 'x-robots-tag', 'noai', { must: true }),
      step('remove', 'x-powered-by'),
      step('set', 'x-never', '1', { when: { status: [404] } }),
      { do: 'later' },
    ],
    report: true,
  };
  let { res, report } = await planned(port, '/theme', { plan: headerPlan });
  const links = headerValues(res, 'link').join(', ');
  check(
    `${label}: plan: header steps run on the page WordPress sends, its default type included`,
    res.headers['x-d3-edge'] === 'pass' &&
      res.text.includes('<p>page</p>') &&
      res.headers['x-robots-tag'] === 'noai' &&
      res.headers['x-powered-by'] === undefined &&
      links.startsWith('</wp-json/>; rel="https://api.w.org/"'),
    res.headers
  );
  check(
    `${label}: plan: an append goes out once, after what WordPress set, however often PHP asks`,
    links.endsWith('</.well-known/poppy.json>; rel="alternate"') && links.split('poppy.json').length === 2,
    links
  );
  check(
    `${label}: plan: a step whose condition fails changes nothing`,
    res.headers['x-never'] === undefined,
    res.headers
  );
  if (label === 'apache') {
    check(`${label}: plan: a header WordPress adds late is kept`, links.includes('</late>'), links);
  }

  if (reports) {
    check(
      `${label}: plan: the report says what became of each step`,
      outcomes(report) ===
        'response 0 applied,response 1 applied,response 2 applied,response 3 skipped,response 4 unsupported',
      report
    );
  }

  ({ res } = await planned(port, '/theme', { plan: headerPlan }, { headers: { 'x-test-status': '404' } }));
  check(
    `${label}: plan: a step for another status is skipped on a 404`,
    res.status === 404 &&
      !headerValues(res, 'link').join().includes('poppy') &&
      res.headers['x-never'] === '1',
    res.headers
  );

  ({ res } = await planned(port, '/download', {
    plan: { response: [step('append', 'x-tag', 'a'), step('set', 'cache-control', 'max-age=5')] },
  }));
  check(
    `${label}: plan: header steps run on a download that closes every buffer first`,
    res.text === 'file bytes' &&
      headerValues(res, 'x-tag').join() === 'a' &&
      res.headers['cache-control'] === 'max-age=5',
    res.headers
  );

  ({ res } = await planned(port, '/theme', {
    payment: RECEIPT,
    plan: {
      response: [
        step('set', 'cache-control', 'public, max-age=60'),
        step('set', 'payment-receipt', 'forged'),
      ],
    },
  }));
  check(
    `${label}: plan: the receipt and its caching go on after the steps`,
    res.headers['payment-receipt'] === 'receipt-1' && res.headers['cache-control'] === 'private, max-age=60',
    res.headers
  );

  ({ res, report } = await planned(port, '/theme', {
    payment: RECEIPT,
    plan: { response: [step('set', 'x-a', '1'), { do: 'later', must: true }], report: true },
  }));
  check(
    `${label}: plan: a required step this build cannot run is a 502 with the receipt, and WordPress never runs`,
    res.status === 502 &&
      res.text === '{"error":"step_unavailable"}' &&
      res.headers['x-d3-edge'] === 'fail-closed' &&
      res.headers['cache-control'] === 'no-store' &&
      res.headers['payment-receipt'] === 'receipt-1' &&
      headerValues(res, 'set-cookie').join() === RECEIPT.setCookies[0],
    { status: res.status, headers: res.headers, text: res.text }
  );
  if (reports) {
    check(
      `${label}: plan: that 502 reports every step too`,
      report?.mode === 'fail-closed' && outcomes(report) === 'response 0 skipped,response 1 unsupported',
      report
    );
  }

  const unreadable = { payment: RECEIPT, plan: { response: 'later' } };
  ({ res } = await planned(port, '/theme', unreadable));
  check(
    `${label}: plan: one it cannot read is handled as a failed call, with the receipt`,
    res.status === 200 &&
      res.headers['x-d3-edge'] === 'fail-open' &&
      res.headers['payment-receipt'] === 'receipt-1',
    res.headers
  );
  ({ res } = await planned(port, '/theme', unreadable, { headers: { 'x-payment': 'p' } }));
  check(
    `${label}: plan: and never falls open for a paying request`,
    res.status === 502 &&
      res.json?.error === 'payment_unavailable' &&
      res.headers['payment-receipt'] === 'receipt-1',
    { status: res.status, headers: res.headers }
  );
}

// ── A request DNA answers in place of WordPress ──────────────────────────────

const SERVICES = { fpm: 'fpm', apache: 'apache83', php74: 'apache74' };
const relayTo = (to, more = {}) => ({ do: 'relay', to, ...more });
const relayPlan = (to, more, rest = {}) => ({
  payment: RECEIPT,
  plan: { request: [relayTo(to, more)], report: true, ...rest },
});
const sha256Of = (bytes) => createHash('sha256').update(bytes).digest('hex');
const UPLOAD = '--b\r\nContent-Disposition: form-data; name="f"; filename="a.txt"\r\n\r\nhello\r\n--b--\r\n';
const FORM = {
  method: 'POST',
  headers: { 'content-type': 'multipart/form-data; boundary=b' },
  body: UPLOAD,
};
const isUnavailable = (res) =>
  res.status === 502 &&
  res.json?.error === 'relay_unavailable' &&
  res.headers['x-d3-edge'] === 'fail-closed' &&
  !res.json?.origin;

async function relay() {
  for (const [label, { port, reports }] of Object.entries(SITES)) {
    await relayByPlan(label, port, reports);
    await relayByRule(label, port, () => ageMemory(120, SERVICES[label]));
  }
}

async function relayByPlan(label, port, reports) {
  let { res, relays, report } = await planned(port, '/page', relayPlan('page'), {
    headers: {
      authorization: 'Bearer site-token',
      cookie: `sid=private; theme=dark; __Host-d3pay=${session}`,
      'x-d3-relay-service': 'admin',
      'x-api-key': 'k',
      'x-custom': 'c',
    },
  });
  const sent = relays[0]?.headers ?? {};
  check(
    `${label}: relay: DNA's answer in place of WordPress, as DNA sent it`,
    res.status === 200 &&
      res.text === '# from DNA' &&
      res.headers['content-type'] === 'text/markdown' &&
      res.headers['x-d3-edge'] === 'relay' &&
      res.headers['x-d3-relay'] === undefined,
    { headers: res.headers, text: res.text }
  );
  check(
    `${label}: relay: with the receipt and cookies of the plan, private to the payer`,
    res.headers['payment-receipt'] === 'receipt-1' &&
      res.headers['cache-control'] === 'private, max-age=60' &&
      headerValues(res, 'set-cookie').join() ===
        ['dna=1; Path=/', 'dna2=2; Path=/', ...RECEIPT.setCookies].join(),
    res.raw
  );
  check(
    `${label}: relay: DNA gets the request, our session and never the site's credentials`,
    relays.length === 1 &&
      relays[0].method === 'GET' &&
      sent.authorization === 'Bearer test-key' &&
      sent['x-d3-relay-service'] === 'page' &&
      sent['x-d3-host'] === `127.0.0.1:${port}` &&
      sent['d3pay-session'] === session &&
      sent['x-custom'] === 'c' &&
      sent.cookie === undefined &&
      sent['x-api-key'] === undefined &&
      !JSON.stringify(sent).includes('site-token'),
    relays
  );
  if (reports) {
    check(
      `${label}: relay: reported as one, with no time for WordPress`,
      report?.mode === 'relay' &&
        report.status === 200 &&
        report.originLatencyMs === undefined &&
        outcomes(report) === 'request 0 applied',
      report
    );
  }

  const big = Buffer.alloc(2 * 1024 * 1024, 'b');
  for (const [name, body] of [
    ['small', 'a=1&b=%20'],
    ['empty', ''],
    ['past what is held in memory', big],
  ]) {
    ({ res, relays } = await planned(port, '/page', relayPlan('page'), {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body,
    }));
    check(
      `${label}: relay: a body travels whole and once: ${name}`,
      res.text === '# from DNA' &&
        relays.length === 1 &&
        relays[0].method === 'POST' &&
        relays[0].sha256 === sha256Of(body),
      { text: res.text, relays }
    );
  }

  ({ res } = await planned(port, '/page', relayPlan('missing')));
  check(
    `${label}: relay: an error DNA marks as served is the answer`,
    res.status === 404 && res.text === '# not here' && res.headers['x-d3-edge'] === 'relay',
    { status: res.status, text: res.text }
  );
  ({ res, relays } = await planned(port, '/page', relayPlan('page'), { method: 'HEAD' }));
  check(
    `${label}: relay: a HEAD gets the headers alone`,
    res.status === 200 &&
      res.headers['x-d3-edge'] === 'relay' &&
      res.text === '' &&
      relays[0]?.method === 'HEAD',
    { headers: res.headers, relays }
  );

  ({ res } = await planned(port, '/page', relayPlan('parts')));
  check(
    `${label}: relay: the answer streams, its first part long before its last`,
    res.text === 'one\ntwo\n' && res.endedAt - res.firstAt > 1000,
    { text: res.text, apart: res.endedAt - res.firstAt }
  );

  ({ relays } = await planned(
    port,
    '/page?utm[src]=1&d3pay_handoff=x&keep=1',
    { plan: { request: [...REQUEST_STEPS, relayTo('page')] } },
    STEPPED
  ));
  check(
    `${label}: relay: gets the request after the plan's other steps, still with our own on it`,
    relays[0]?.headers['x-dna-agent'] === 'GPTBot' &&
      relays[0].headers['x-custom'] === 'c, d' &&
      relays[0].headers['x-debug'] === undefined &&
      relays[0].headers['d3pay-session'] === session &&
      relays[0].headers['x-d3-uri'].startsWith('/page?d3pay_handoff=x&keep=1&t='),
    relays[0]?.headers
  );

  const steps = { response: [step('set', 'x-late', '1')] };
  ({ res, report } = await planned(port, '/page', relayPlan('refused', {}, steps)));
  check(
    `${label}: relay: one DNA did not mark as served is WordPress's page, with the receipt and the other steps`,
    res.json?.origin &&
      res.headers['x-d3-edge'] === 'fail-open' &&
      res.headers['payment-receipt'] === 'receipt-1' &&
      res.headers['x-late'] === '1' &&
      res.json.headers['x-d3-tier'] === 'claimed',
    { headers: res.headers, text: res.text.slice(0, 200) }
  );
  if (reports) {
    check(
      `${label}: relay: and reports the relay as failed`,
      report?.mode === 'fail-open' && outcomes(report) === 'request 0 failed,response 0 applied',
      report
    );
  }

  ({ res, relays } = await planned(port, '/page', relayPlan('refused'), { method: 'POST', body: 'a=1' }));
  check(
    `${label}: relay: a failed one that already sent a body is a 502, never sent to WordPress too`,
    isUnavailable(res) && res.headers['payment-receipt'] === 'receipt-1' && relays.length === 1,
    { status: res.status, text: res.text }
  );
  ({ res } = await planned(port, '/page', relayPlan('refused', { onFail: 'error' })));
  check(`${label}: relay: so is any failed one DNA says to`, isUnavailable(res), res.text);

  const started = Date.now();
  ({ res } = await planned(port, '/page', relayPlan('silent', { budgetMs: 1000 })));
  check(
    `${label}: relay: one that never answers is given up when its budget ends`,
    res.json?.origin && res.headers['x-d3-edge'] === 'fail-open' && Date.now() - started < 5000,
    { took: Date.now() - started, headers: res.headers }
  );

  ({ res, relays, report } = await planned(port, '/page', relayPlan('page'), FORM));
  check(
    `${label}: relay: an upload PHP keeps no copy of goes to WordPress, and never to DNA`,
    relays.length === 0 && res.json?.files?.[0] === 'f' && res.headers['x-d3-edge'] === 'pass',
    { relays, headers: res.headers }
  );
  if (reports) {
    check(
      `${label}: relay: and reports the relay as unsupported`,
      outcomes(report) === 'request 0 unsupported',
      report
    );
  }

  ({ res, relays } = await planned(port, '/page', relayPlan('page', { onFail: 'error' }), FORM));
  check(
    `${label}: relay: unless DNA says nothing else may answer`,
    isUnavailable(res) && relays.length === 0,
    { status: res.status, text: res.text }
  );
}

const relayRule = (id, value, to, more = {}) => ({
  id,
  then: 'relay',
  to,
  match: { path: { op: 'exact', value } },
  ...more,
});
const RELAY_PROFILE = {
  id: 'p-relay',
  rules: [
    relayRule('page', '/relayed', 'page'),
    relayRule('strict', '/strict', 'page', { onFail: 'error' }),
    relayRule('refused', '/refused', 'refused'),
    { id: 'own', then: 'relay', to: 'page', match: { path: { op: 'prefix', value: '/.well-known' } } },
  ],
};

async function relayByRule(label, port, minutesPass) {
  // Past the pause the failures above left; the first request then takes the host's call and brings the profile.
  minutesPass();
  await planned(port, '/page', { profile: RELAY_PROFILE });
  let { res, relays, calls } = await planned(port, '/relayed', null);
  check(
    `${label}: relay rule: DNA answers with no decision call`,
    res.text === '# from DNA' &&
      res.headers['x-d3-edge'] === 'relay' &&
      relays.length === 1 &&
      calls.length === 0,
    { headers: res.headers, calls: calls.length }
  );
  ({ res, relays, calls } = await planned(port, '/.well-known/robots', null));
  check(
    `${label}: relay rule: never answers for a well-known page`,
    relays.length === 0 && calls.length === 1 && res.headers['x-d3-edge'] === 'pass',
    { headers: res.headers, calls: calls.length }
  );
  ({ res, relays, calls } = await planned(port, '/relayed', null, FORM));
  check(
    `${label}: relay rule: an upload it cannot send whole takes the decision call instead`,
    relays.length === 0 && calls.length === 1 && res.json?.files?.[0] === 'f',
    { relays, calls: calls.length }
  );
  ({ res, relays, calls } = await planned(port, '/strict', null, FORM));
  check(
    `${label}: relay rule: or a 502 where nothing else may answer`,
    isUnavailable(res) && relays.length === 0 && calls.length === 0,
    { text: res.text, calls: calls.length }
  );

  ({ res, relays, calls } = await planned(port, '/refused?d3pay_handoff=x', null));
  check(
    `${label}: relay rule: a failed one is WordPress's page, without ours`,
    relays.length === 1 &&
      calls.length === 0 &&
      res.json?.origin &&
      res.headers['x-d3-edge'] === 'fail-open' &&
      !res.json.url.includes('d3pay_'),
    { headers: res.headers, url: res.json?.url }
  );
  ({ res, relays, calls } = await planned(port, '/relayed', null));
  check(
    `${label}: relay rule: and pauses the host's relays, so the next request takes the call`,
    relays.length === 0 && calls.length === 1 && res.json?.origin,
    { relays: relays.length, calls: calls.length }
  );
  minutesPass();
  ({ relays, calls } = await planned(port, '/relayed', null));
  check(
    `${label}: relay rule: one request a minute takes the call, so a corrected profile can arrive`,
    relays.length === 0 && calls.length === 1,
    { relays: relays.length, calls: calls.length }
  );
  ({ res, relays } = await planned(port, '/relayed', null));
  check(
    `${label}: relay rule: and relays again after the pause`,
    res.text === '# from DNA' && relays.length === 1,
    res.text
  );
  minutesPass();
  ({ res, relays, calls } = await planned(port, '/relayed?scenario=error500', null));
  check(
    `${label}: relay rule: and that turn relays after all when its call fails`,
    res.text === '# from DNA' && relays.length === 1 && calls.length === 1,
    { text: res.text, calls: calls.length }
  );
}

/** Run with DNA_RELAY=false. */
async function relayOff() {
  const { port } = SITES.fpm;
  await planned(port, '/page', { profile: RELAY_PROFILE });
  let { res, relays, calls } = await planned(port, '/relayed', null);
  check(
    'relay off: a rule is skipped, so the request takes the call',
    relays.length === 0 && calls.length === 1 && res.headers['x-d3-edge'] === 'pass',
    { headers: res.headers, calls: calls.length }
  );
  let report;
  ({ res, relays, report } = await planned(port, '/page', relayPlan('page'), {
    method: 'POST',
    body: 'a=1',
  }));
  check(
    "relay off: a plan's request goes to WordPress, with any method",
    relays.length === 0 &&
      res.json?.body === 'a=1' &&
      res.headers['x-d3-edge'] === 'pass' &&
      outcomes(report) === 'request 0 unsupported',
    { headers: res.headers, report }
  );
  ({ res, relays } = await planned(port, '/page', relayPlan('page', { onFail: 'error' })));
  check(
    'relay off: or is a 502 where nothing else may answer',
    isUnavailable(res) && relays.length === 0,
    res.text
  );
}

/** Run with DNA_RELAY_CARRY=true. */
async function relayCarry() {
  const headers = {
    authorization: 'Basic c2l0ZQ==',
    'x-internal-token': 'keep-home',
    cookie: `sid=private; theme=dark; wordpress_logged_in_${'a'.repeat(32)}=admin; __Host-d3pay=${session}`,
  };
  const { port } = SITES.fpm;
  let { relays } = await planned(port, '/page', relayPlan('page', { carry: 'all' }), { headers });
  const sent = relays[0]?.headers ?? {};
  check(
    "carry: both locks open, the visitor's login goes under its own name, and the cookies but ours and those kept back",
    sent['x-d3-carry-authorization'] === headers.authorization &&
      sent.authorization === 'Bearer test-key' &&
      sent.cookie === 'theme=dark' &&
      sent['x-internal-token'] === undefined,
    sent
  );
  let res;
  ({ res, relays } = await planned(port, '/page', relayPlan('page'), { headers }));
  check(
    'carry: nothing more goes where DNA did not ask',
    res.headers['x-d3-edge'] === 'relay' &&
      relays.length === 1 &&
      relays[0]?.headers.cookie === undefined &&
      relays[0]?.headers['x-d3-carry-authorization'] === undefined,
    relays
  );
}

const PHASES = {
  live,
  dead,
  closed,
  disabled,
  'pay-link': payLink,
  'pay-link-sampled': payLinkSampled,
  'pay-link-profile': payLinkProfile,
  'saved-line': () => savedKey('saved-line', 'mu-plugin', 'saved-key'),
  'saved-old-loader': () => savedKey('saved-old-loader', 'plugin', 'saved-key'),
  'saved-no-line': () => savedKey('saved-no-line', 'mu-plugin', 'saved-key'),
  'saved-constant': () => savedKey('saved-constant', 'wp-config', 'constant-key'),
  'saved-unreadable': () => savedKey('saved-unreadable', 'mu-plugin', null),
  'mu-plugin': () => fromPlugin('mu-plugin'),
  plugin: () => fromPlugin('plugin'),
  unloaded,
  'unloaded-policy': unloadedPolicy,
  prefix,
  profile,
  'profile-site': profileSite,
  plan,
  relay,
  'relay-off': relayOff,
  'relay-carry': relayCarry,
};
await PHASES[phase]();
console.log(`${phase}: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
