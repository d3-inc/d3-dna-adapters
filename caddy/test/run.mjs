// Revision-2 checks against real Caddy. `node run.mjs live` with the mock worker
// up, `node run.mjs relay-off` under DNA_RELAY=false, `node run.mjs dead` with it stopped,
// `node run.mjs relay-insecure` with DNA on plain HTTP.
import { createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect } from 'node:net';

const BARE = 'http://127.0.0.1:8080';
const FLEET = 'http://127.0.0.1:8085';
const HALF = 'http://127.0.0.1:8086';
const RARE = 'http://127.0.0.1:8087';
const UNLISTED = 'http://127.0.0.1:8088';
const WORKER = process.env.DNA_ENDPOINT;
let pass = 0,
  fail = 0;
const ok = (name, cond, detail = '') => {
  if (cond) {
    pass++;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } else {
    fail++;
    console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? `\n      ${detail}` : ''}`);
  }
};

const visit = async (path, { site = BARE, scenario, headers = {}, method = 'GET', body } = {}) => {
  const t0 = Date.now();
  const res = await fetch(site + path, {
    method,
    body,
    redirect: 'manual',
    headers: { ...(scenario ? { 'x-test-scenario': scenario } : {}), ...headers },
  });
  const text = await res.text();
  return {
    res,
    text,
    ms: Date.now() - t0,
    json: (() => {
      try {
        return JSON.parse(text);
      } catch {
        return null;
      }
    })(),
  };
};

const subrequests = async () => (await fetch(`${WORKER}/__log`)).json();
const lastSubrequest = async () => (await subrequests()).at(-1);
const reset = () => fetch(`${WORKER}/__reset`);
const h = (r, n) => r.res.headers.get(n);
const served = (r) => r.res.status === 200 && r.json?.origin === true;
const unavailable = (r) => r.res.status === 502 && r.json?.error === 'payment_unavailable' && !r.json?.origin;
const PAYING = { cookie: '__Host-d3pay=SESS42' };

// fetch always sends Accept-Encoding; node:http sends only what it is given.
const rawGet = (path, headers) =>
  new Promise((resolve, reject) => {
    const req = httpRequest(BARE + path, { headers }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end();
  });

// HTTP/1.0 may omit Host, which no client library will.
const hostless = (path) =>
  new Promise((resolve, reject) => {
    const socket = connect(8080, '127.0.0.1', () => socket.write(`GET ${path} HTTP/1.0\r\n\r\n`));
    let reply = '';
    socket.on('data', (chunk) => (reply += chunk));
    socket.on('end', () => resolve(Number(reply.split(' ')[1])));
    socket.on('error', reject);
  });

// fetch merges repeated headers before sending; a socket sends each line as written.
const withRepeatedHeaders = (path, lines) =>
  new Promise((resolve, reject) => {
    const socket = connect(8080, '127.0.0.1', () =>
      socket.write(
        `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:8080\r\nConnection: close\r\n${lines.join('\r\n')}\r\n\r\n`
      )
    );
    socket.on('data', () => {});
    socket.on('end', resolve);
    socket.on('error', reject);
  });

// The pinned x-d3-real-ip as the recipe writes it: `<address>; site-mcp=<bit>; cf-connecting-ip=<v>; cf-worker=<v>`.
const pinnedOf = (sub) => {
  const [address, ...fields] = (sub.headers['x-d3-real-ip'] ?? '').split(';');
  return {
    address: address.trim(),
    fields: Object.fromEntries(
      fields.map((f) => [f.slice(0, f.indexOf('=')).trim(), f.slice(f.indexOf('=') + 1).trim()])
    ),
  };
};

const firstByte = async (path, scenario) => {
  const t0 = Date.now();
  const res = await fetch(BARE + path, { headers: { 'x-test-scenario': scenario } });
  const reader = res.body.getReader();
  await reader.read();
  const ms = Date.now() - t0;
  await reader.cancel();
  return { res, ms };
};

const mcpPath = '/.well-known/d3/mcp';
function secureVisit(path, method, headers = {}, body) {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      'https://127.0.0.1:8089' + path,
      {
        method,
        headers: { host: 'news.example', ...headers },
      },
      async (res) => {
        let text = '';
        for await (const chunk of res) text += chunk;
        resolve({ status: res.statusCode, headers: res.headers, text });
      }
    );
    req.on('error', reject);
    req.end(body);
  });
}

const insecure = await visit(mcpPath, { site: RARE, method: 'POST', body: 'secret' });
ok('MCP: reserved before sampling on HTTP', insecure.res.status === 403 && !insecure.text);
if (process.argv[2] === 'live') {
  await secureVisit('/premium', 'GET', { 'x-d3-real-ip': 'spoof; site-mcp=0' });
  ok(
    'MCP: pins support before visitor fields',
    (await lastSubrequest()).headers['x-d3-real-ip'].split(';')[1] === ' site-mcp=1'
  );
  await secureVisit('/premium', 'GET', { host: 'news.example:8443' });
  ok('MCP: no relay advertised on port 8443', pinnedOf(await lastSubrequest()).fields['site-mcp'] === '0');
  await rawGet('/premium', { host: 'news.example' });
  ok('MCP: no relay advertised over HTTP', pinnedOf(await lastSubrequest()).fields['site-mcp'] === '0');
  await reset();
  const reply = await secureVisit(
    mcpPath + '?private',
    'POST',
    {
      origin: 'https://news.example',
      authorization: 'spoof',
      cookie: 'private',
      'x-secret': 'secret',
      'x-d3-site-host': 'spoof',
      'x-d3-real-ip': 'spoof',
      'content-type': 'application/json',
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': 'tools/call',
      'mcp-name': 'get_fetch_url',
    },
    '{}'
  );
  const calls = await subrequests();
  const call = calls[0];
  ok(
    'MCP: one authenticated call despite try_files',
    calls.length === 1 &&
      call.url === '/v1/site-mcp' &&
      call.method === 'POST' &&
      call.headers.authorization === 'Bearer test-key' &&
      call.bodyBytes === 2 &&
      call.headers['x-d3-site-host'] === 'news.example' &&
      call.headers['x-d3-real-ip'] === '127.0.0.1' &&
      call.headers['mcp-protocol-version'] === '2026-07-28' &&
      call.headers['mcp-method'] === 'tools/call' &&
      call.headers['mcp-name'] === 'get_fetch_url' &&
      !call.headers.cookie &&
      !call.headers['x-secret']
  );
  ok(
    'MCP: JSON, session and no upstream cookies or private headers',
    reply.status === 200 &&
      reply.text === '{"result":true}' &&
      reply.headers['mcp-session-id'] === 'session' &&
      reply.headers['cache-control'] === 'no-store' &&
      !reply.headers['set-cookie'] &&
      !reply.headers['x-secret'] &&
      !reply.headers['retry-after']
  );
  const explicitPort = await secureVisit(mcpPath, 'POST', { host: 'news.example:443' }, '{}');
  ok('MCP: explicit HTTPS port', explicitPort.status === 200);
  const charset = await secureVisit(mcpPath, 'POST', { 'mcp-session-id': 'charset' }, '{}');
  ok(
    'MCP: accepts JSON with a charset',
    charset.status === 200 && charset.headers['content-type'] === 'application/json'
  );
  for (const [method, headers, expected] of [
    ['GET', {}, 405],
    ['POST', { origin: 'https://other.example' }, 403],
    ['POST', { host: 'news.example:8443' }, 403],
    ['POST', { 'mcp-session-id': 'redirect' }, 503],
    ['POST', { 'mcp-session-id': 'html' }, 503],
    ['DELETE', { 'mcp-session-id': 'session' }, 204],
  ]) {
    const r = await secureVisit(mcpPath, method, headers, method === 'GET' ? undefined : 'private');
    ok(
      `MCP: ${method} ${JSON.stringify(headers)} returns ${expected}`,
      r.status === expected && !r.text && r.headers['cache-control'] === 'no-store'
    );
  }

  ok('MCP: DELETE drops the body', (await lastSubrequest()).bodyBytes === 0);
  await reset();
  console.log('\n=== Answers the visitor sees');
  let r = await visit('/a', { scenario: 'pass' });
  ok('pass: origin served, x-d3-edge: pass', served(r) && h(r, 'x-d3-edge') === 'pass');
  ok(
    'pass: no empty payment headers added',
    !['payment-receipt', 'payment-response', 'x-payment-response'].some((n) => r.res.headers.has(n))
  );
  ok(
    'pass: origin caching and cookies untouched',
    h(r, 'cache-control') === 'public, max-age=60' &&
      r.res.headers.getSetCookie().join('|') === 'site_session=KEEP; Path=/'
  );
  r = await visit('/a', { scenario: 'block' });
  ok(
    'block: 403 with its body, origin not reached',
    r.res.status === 403 && r.text.includes('blocked') && !r.json?.origin
  );
  r = await visit('/a', { scenario: 'gate402' });
  ok('charge: 402 with the challenge body', r.res.status === 402 && r.json?.error === 'payment_required');
  ok(
    'charge: every challenge header arrives once',
    ['payment-required', 'link', 'retry-after', 'access-control-expose-headers'].every((n) =>
      r.res.headers.has(n)
    ) &&
      h(r, 'cache-control') === 'no-store' &&
      h(r, 'x-d3-edge') === 'payment-required'
  );
  r = await visit('/a', { scenario: 'gate402html' });
  ok(
    'charge (browser): 402 paywall page',
    r.res.status === 402 && h(r, 'content-type')?.startsWith('text/html') && r.text.includes('Pay to read')
  );
  r = await visit('/a', { scenario: 'stub' });
  ok(
    'pay copy: a 200 served in place of the page',
    r.res.status === 200 &&
      r.text.includes('This page costs') &&
      !r.json?.origin &&
      h(r, 'x-d3-edge') === 'payment-stub',
    `x-d3-edge=${h(r, 'x-d3-edge')}`
  );
  ok(
    'pay copy: no header doubled',
    h(r, 'content-type') === 'text/html; charset=utf-8' && h(r, 'cache-control') === 'no-store'
  );
  r = await visit('/a', { scenario: 'redirect' });
  ok(
    'navigating browser: 302 to the pay app with its Link',
    r.res.status === 302 && h(r, 'location')?.includes('dna.d3.com') && r.res.headers.has('link')
  );
  r = await visit('/a', { scenario: 'redeem' });
  ok(
    'redemption: 302 back with the new session cookie',
    r.res.status === 302 && r.res.headers.getSetCookie().some((c) => c.startsWith('__Host-d3pay=NEWSESSION'))
  );
  r = await visit('/a', { scenario: 'check_offer' });
  ok(
    'check: the 302 carries each cookie DNA hands, a Set-Cookie of its own',
    r.res.status === 302 &&
      JSON.stringify(r.res.headers.getSetCookie()) ===
        JSON.stringify([
          '__Host-d3person=PENDING; Path=/; Secure; HttpOnly',
          '__Host-d3visitor=VISITOR; Path=/; Secure',
        ]),
    r.res.headers.getSetCookie().join(' | ')
  );
  r = await visit('/a', { scenario: 'unavailable' });
  ok('payment unavailable: 502, never the page', unavailable(r));

  console.log('\n=== A paid request gets the page, plus what the answer added');
  r = await visit('/a', { scenario: 'paid_dna' });
  const cookies = r.res.headers.getSetCookie();
  ok('DNA charge: page served with Payment-Receipt', served(r) && r.res.headers.has('payment-receipt'));
  ok(
    "DNA charge: our Set-Cookie appended, the site's kept",
    cookies.includes('site_session=KEEP; Path=/') &&
      cookies.some((c) => c.startsWith('__Host-d3pay=ROTATED')),
    cookies.join(' | ')
  );
  r = await visit('/a', { scenario: 'paid_dna_visitor' });
  const both = r.res.headers.getSetCookie();
  ok(
    "DNA charge: each cookie DNA hands appended, the site's kept",
    served(r) &&
      both.includes('site_session=KEEP; Path=/') &&
      both.some((c) => c.startsWith('__Host-d3pay=ROTATED')) &&
      both.includes('__Host-d3visitor=VISITOR; Path=/; Secure') &&
      !r.res.headers.has('x-d3-set-cookie-1'),
    both.join(' | ')
  );
  ok(
    'DNA charge: the origin never saw the numbered cookie header',
    !JSON.stringify(r.json?.headers ?? {}).includes('VISITOR')
  );
  r = await visit('/a', { scenario: 'visitor_only' });
  ok(
    'a numbered cookie alone: appended, and the page kept out of shared caches',
    served(r) &&
      r.res.headers.getSetCookie().includes('__Host-d3visitor=VISITOR; Path=/; Secure') &&
      /private/.test(h(r, 'cache-control') ?? ''),
    `${r.res.headers.getSetCookie().join(' | ')} cc=${h(r, 'cache-control')}`
  );
  r = await visit('/a', {
    scenario: 'pass',
    headers: { 'x-d3-set-cookie-1': 'planted=1; Path=/', 'x-d3-set-cookie-2': 'planted=2; Path=/' },
  });
  ok(
    "a numbered cookie header the visitor sent: no cookie planted, the origin's caching kept",
    served(r) &&
      r.res.headers.getSetCookie().join('|') === 'site_session=KEEP; Path=/' &&
      h(r, 'cache-control') === 'public, max-age=60',
    `${r.res.headers.getSetCookie().join(' | ')} cc=${h(r, 'cache-control')}`
  );
  r = await visit('/a', { scenario: 'paid_dna' });
  ok(
    "DNA charge: CORS list appended, the site's kept",
    /x-site-thing/.test(h(r, 'access-control-expose-headers')) &&
      /payment-receipt/.test(h(r, 'access-control-expose-headers'))
  );
  ok(
    'DNA charge: the origin never saw the receipt or our cookie',
    !JSON.stringify(r.json?.headers ?? {}).includes('ROTATED') &&
      !JSON.stringify(r.json?.headers ?? {}).includes('eyJzdGF0dXMi')
  );
  for (const [scenario, header] of [
    ['paid_x402', 'payment-response'],
    ['paid_x402_v1', 'x-payment-response'],
  ]) {
    r = await visit('/a', { scenario });
    ok(
      `${scenario}: ${header} relayed, CORS appended, narrowed`,
      r.res.headers.has(header) &&
        new RegExp(header).test(h(r, 'access-control-expose-headers')) &&
        /x-site-thing/.test(h(r, 'access-control-expose-headers')) &&
        h(r, 'cache-control') === 'private, max-age=60'
    );
  }

  console.log('\n=== Cache-Control on a paid page, against privateCacheControl in the DNA core');
  const NARROWED = [
    ['public, s-maxage=60, stale-while-revalidate=300', 'private, s-maxage=60, stale-while-revalidate=300'],
    ['max-age=60', 'private, max-age=60'],
    ['private, max-age=60', 'private, max-age=60'],
    ['no-store', 'no-store'],
    ['(absent)', 'private'],
    ['max-age=0, must-revalidate, public', 'max-age=0, must-revalidate, private'],
    ['private="set-cookie", max-age=5', 'private, private="set-cookie", max-age=5'],
    ['no-cache', 'private, no-cache'],
    ['public, max-age=60, public', 'private, max-age=60, public'],
  ];
  for (const [origin, core] of NARROWED) {
    r = await visit('/a', { scenario: 'paid_dna', headers: { 'x-test-origin-cc': origin } });
    ok(`${origin.padEnd(48)} -> ${core}`, h(r, 'cache-control') === core, `got ${h(r, 'cache-control')}`);
  }

  console.log('\n=== What leaves Caddy, in each direction');
  await reset();
  r = await visit(
    '/article?a=1&d3pay_handoff=H123&d3pay_check=C1&d3pay_browser=B1&d3pay_answer=private&b=2',
    {
      scenario: 'pass',
      headers: {
        cookie:
          '__Host-d3pay=SESS42; site=s3cret; __Host-d3person=PASS7; theme=da=rk; __Secure-d3visitor=V1; bare1; bare2; =nameless; last=z9; bare3',
        'x-api-key': 'k3y',
        'payment-signature': 'sig',
        'x-payment': 'xp',
        'payment-authorization': 'Payment abc',
        'd3pay-session': 'SPOOF',
        'd3pay-person': 'SPOOF',
        'x-d3-adapter-set': '99',
        'dna-adapter': 'cloudflare:99.0.0',
        'x-d3-adapter-key': 'forged',
        'x-forwarded-host': 'other.example',
        authorization: 'Bearer site-token',
        'x-partner-id': 'acme',
        'x-d3-excluded-headers': 'x-bot-token',
        'x-d3-excluded-cookies': 'gate',
        'x-original-url': 'http://127.0.0.1:8080/free',
        'x-original-method': 'GET',
        'mcp-param-dna-key': 'dna_k_1',
      },
    }
  );
  let sub = await lastSubrequest();
  ok(
    "to DNA: our two cookies out of the jar, the site's by name alone, and the visitor id whole",
    sub.headers.cookie.split(/;\s*/).join('|') === 'site=|theme=|__Secure-d3visitor=V1|=|last=|',
    `cookie=${sub.headers.cookie}`
  );
  ok(
    'to DNA: never an X-Original-* the visitor set',
    !('x-original-url' in sub.headers) && !('x-original-method' in sub.headers)
  );
  await visit('/a', {
    scenario: 'pass',
    headers: { cookie: `__Host-d3pay=${'s'.repeat(4096)}; __Host-d3person=${'p'.repeat(4096)}` },
  });
  const long = await lastSubrequest();
  ok(
    'to DNA: our cookies up to 4096 characters each',
    long.headers['d3pay-session']?.length === 4096 && long.headers['d3pay-person']?.length === 4096
  );
  ok(
    "to DNA: our two cookies by name, never the visitor's spoofed headers",
    sub.headers['d3pay-session'] === 'SESS42' && sub.headers['d3pay-person'] === 'PASS7'
  );
  ok(
    "to DNA: the cookie jar and every header, revision 2 over the visitor's 99",
    sub.headers['x-partner-id'] === 'acme' && sub.headers['x-d3-adapter-set'] === '2',
    `partner=${sub.headers['x-partner-id']} set=${sub.headers['x-d3-adapter-set']}`
  );
  ok(
    "to DNA: no value of the site's credentials",
    !/k3y|s3cret|rk|bare|nameless|z9/.test(JSON.stringify([sub.headers.cookie, sub.headers['x-api-key']])) &&
      sub.headers['x-api-key'] === ''
  );
  ok(
    "to DNA: names this file's build, never the visitor's dna-adapter",
    sub.headers['dna-adapter'] === 'caddy:1.7.0',
    `dna-adapter=${sub.headers['dna-adapter']}`
  );
  await visit('/a', {
    scenario: 'pass',
    headers: { 'cf-connecting-ip': '66.249.66.1', 'cf-worker': 'attacker.example' },
  });
  const cf = pinnedOf(await lastSubrequest());
  ok(
    'to DNA: CF-Connecting-IP and CF-Worker as fields of the pinned x-d3-real-ip',
    cf.address !== '' &&
      cf.fields['cf-connecting-ip'] === '66.249.66.1' &&
      cf.fields['cf-worker'] === 'attacker.example',
    JSON.stringify(cf)
  );
  await visit('/a', { scenario: 'pass' });
  const none = pinnedOf(await lastSubrequest());
  ok(
    'to DNA: empty fields when Cloudflare sent neither header',
    none.fields['cf-connecting-ip'] === '' && none.fields['cf-worker'] === '',
    JSON.stringify(none)
  );
  await visit('/a', {
    scenario: 'pass',
    headers: { 'x-d3-real-ip': '172.64.200.208; cf-connecting-ip=66.249.66.1; cf-worker=' },
  });
  const forged = pinnedOf(await lastSubrequest());
  ok(
    "to DNA: never a visitor's x-d3-real-ip",
    forged.address !== '172.64.200.208' && forged.fields['cf-connecting-ip'] === '',
    JSON.stringify(forged)
  );
  await visit('/a', { scenario: 'pass', headers: { cf_connecting_ip: '66.249.66.1' } });
  ok(
    "to DNA: never a visitor's cf_connecting_ip as CF-Connecting-IP",
    pinnedOf(await lastSubrequest()).fields['cf-connecting-ip'] === ''
  );
  await withRepeatedHeaders('/a', ['CF-Connecting-IP: 66.249.66.1', 'CF-Connecting-IP: 203.0.113.9']);
  const twoIps = pinnedOf(await lastSubrequest()).fields['cf-connecting-ip'] ?? '';
  ok(
    'to DNA: two CF-Connecting-IP headers arrive joined, never as one address',
    twoIps.includes('66.249.66.1') && twoIps.includes('203.0.113.9'),
    `ip=${JSON.stringify(twoIps)}`
  );
  await withRepeatedHeaders('/a', ['CF-Worker:', 'CF-Worker: attacker.example']);
  const twoWorkers = pinnedOf(await lastSubrequest()).fields['cf-worker'] ?? '';
  ok(
    'to DNA: an empty CF-Worker never hides a second one',
    twoWorkers.includes('attacker.example'),
    `worker=${JSON.stringify(twoWorkers)}`
  );
  ok(
    "to DNA: the key from DNA_API_KEY, never the visitor's",
    sub.headers['x-d3-adapter-key'] === 'test-key',
    `key=${sub.headers['x-d3-adapter-key']}`
  );
  ok('to DNA: never Authorization', !('authorization' in sub.headers));
  ok(
    "to DNA: the site's exclusions, never the visitor's",
    sub.headers['x-d3-excluded-headers'] === 'x-internal-token' &&
      sub.headers['x-d3-excluded-cookies'] === 'sid',
    `headers=${sub.headers['x-d3-excluded-headers']} cookies=${sub.headers['x-d3-excluded-cookies']}`
  );
  ok(
    'to DNA: every payment header arrives',
    sub.headers['payment-signature'] === 'sig' &&
      sub.headers['x-payment'] === 'xp' &&
      sub.headers['payment-authorization'] === 'Payment abc'
  );
  ok(
    'to DNA: the full URL, our params included',
    sub.headers['x-forwarded-uri'].includes('d3pay_handoff=H123')
  );
  ok(
    'to DNA: the real Host, not a spoofed X-Forwarded-Host',
    sub.headers['x-forwarded-host'] === '127.0.0.1:8080',
    `got ${sub.headers['x-forwarded-host']}`
  );
  ok('to DNA: a body-less GET', sub.method === 'GET' && sub.bodyBytes === 0);
  let o = r.json?.headers ?? {};
  ok(
    "to origin: only the site's own cookies",
    o.cookie === 'site=s3cret; theme=da=rk; bare1; bare2; =nameless; last=z9; bare3',
    `cookie=${o.cookie}`
  );
  ok(
    'to origin: no payment header, no d3pay header, no DNA key',
    ![
      'payment-signature',
      'x-payment',
      'payment-authorization',
      'd3pay-session',
      'd3pay-person',
      'mcp-param-dna-key',
    ].some((n) => n in o)
  );
  ok(
    "to origin: our params gone, the site's kept",
    !/d3pay/.test(r.json?.url) && /a=1/.test(r.json?.url) && /b=2/.test(r.json?.url),
    r.json?.url
  );

  r = await visit('/a', {
    scenario: 'pass',
    headers: { cookie: 'a=1; __Host-d3pay =SESS42; __Host-d3person\t= PASS7; b=2' },
  });
  ok(
    'to origin: our cookies gone under any spacing',
    !/d3pay|d3person/.test(r.json?.headers?.cookie ?? ''),
    `cookie=${r.json?.headers?.cookie}`
  );

  // The visitor id is often the only cookie of ours a request holds.
  for (const name of ['__Host-d3visitor', '__Secure-d3visitor']) {
    for (const scenario of ['pass', 'infra500']) {
      r = await visit('/a', { scenario, headers: { cookie: `site=1; ${name}=V1` } });
      sub = await lastSubrequest();
      ok(
        `ours: ${name} alone reaches DNA on ${scenario}, and never the origin`,
        (sub.headers.cookie ?? '').includes(`${name}=V1`) && r.json?.headers?.cookie === 'site=1',
        `dna=${sub.headers.cookie} origin=${r.json?.headers?.cookie}`
      );
    }
  }

  const raw = '/q?b=2&a=1&s=%20x&plus=a+b&flag&enc=%2F';
  r = await visit(raw, { scenario: 'pass' });
  ok('to origin: a query with none of ours, byte for byte', r.json?.url === raw, r.json?.url);

  await reset();
  await rawGet('/a', { 'x-test-scenario': 'pass' });
  sub = await lastSubrequest();
  ok(
    'to DNA: no Accept-Encoding the visitor never sent',
    !('accept-encoding' in sub.headers),
    `accept-encoding=${sub.headers['accept-encoding']}`
  );

  await reset();
  const upgraded = await rawGet('/a', { 'x-test-scenario': 'block', connection: 'Upgrade', upgrade: 'foo' });
  sub = await lastSubrequest();
  ok(
    'to DNA: never an Upgrade, which HTTP/2 to DNA would refuse',
    upgraded === 403 && !('upgrade' in sub.headers),
    `status=${upgraded} upgrade=${sub.headers.upgrade}`
  );

  const noHost = await hostless('/a');
  ok('a request with no Host is refused, never failed open', noHost === 400, `status=${noHost}`);
  const dotHost = await rawGet('/a', { host: '..', 'x-test-scenario': 'pass' });
  ok('a Host of only dots is refused too', dotHost === 400, `status=${dotHost}`);

  r = await visit('/a', { scenario: 'pass_cached' });
  ok(
    "any caching but no-store on DNA's answer never replaces the origin's",
    served(r) && h(r, 'cache-control') === 'public, max-age=60',
    `cache-control=${h(r, 'cache-control')}`
  );

  for (const scenario of ['check_passed', 'day_pass']) {
    r = await visit('/a', { scenario });
    ok(
      `${scenario}: the page, with DNA's no-store over the origin's caching`,
      served(r) && h(r, 'cache-control') === 'no-store',
      `status=${r.res.status} cache-control=${h(r, 'cache-control')}`
    );
  }

  const stream = await firstByte('/stream', 'paid_dna');
  ok(
    'a paid page streams, narrowed, never buffered whole',
    stream.ms < 1000 && stream.res.headers.get('cache-control') === 'private, max-age=60',
    `first byte after ${stream.ms}ms, cache-control=${stream.res.headers.get('cache-control')}`
  );

  await reset();
  await visit('/a', { scenario: 'pass', headers: { 'd3pay-session': 'SPOOF' } });
  sub = await lastSubrequest();
  ok('to DNA: a spoofed d3pay-session with no cookie is dropped', !sub.headers['d3pay-session']);
  await reset();
  r = await visit('/form', {
    scenario: 'pass',
    method: 'POST',
    body: 'x'.repeat(5000),
    headers: { 'content-type': 'text/plain' },
  });
  sub = await lastSubrequest();
  ok('POST: DNA gets no body, the origin gets all of it', sub.bodyBytes === 0 && r.json?.bodyBytes === 5000);

  console.log("\n=== A site built of handle blocks and try_files (the fleet's shape)");
  await reset();
  r = await visit('/premium/article?x=1', { site: FLEET, scenario: 'block' });
  ok('block still blocks beside handle', r.res.status === 403 && !r.json?.origin, `status=${r.res.status}`);
  sub = await lastSubrequest();
  ok(
    "DNA judges the URL the visitor sent, not try_files' rewrite",
    sub?.headers['x-forwarded-uri'] === '/premium/article?x=1',
    `got ${sub?.headers['x-forwarded-uri']}`
  );
  r = await visit('/premium/article?x=1', {
    site: FLEET,
    scenario: 'paid_dna',
    headers: { cookie: '__Host-d3pay=SESS42; site=1' },
  });
  ok(
    'a paid page there gets its receipt, narrowed',
    served(r) && r.res.headers.has('payment-receipt') && h(r, 'cache-control') === 'private, max-age=60'
  );
  ok(
    'and the origin there sees no credential',
    r.json?.headers?.cookie === 'site=1',
    `cookie=${r.json?.headers?.cookie}`
  );
  r = await visit('/api/x', { site: FLEET, scenario: 'gate402' });
  ok('a gate reaches the visitor from inside a handle block', r.res.status === 402);

  console.log('\n=== DNA down, or answering because it failed');
  for (const [scenario, status] of [
    ['infra414', 414],
    ['infra431', 431],
  ]) {
    r = await visit('/a', { scenario });
    ok(
      `${scenario}: returned as it came, never the page`,
      r.res.status === status && !served(r),
      `status=${r.res.status}`
    );
  }

  r = await visit('/a', {
    scenario: 'block',
    headers: { cookie: `__Host-d3person=${'a'.repeat(12 * 1024)}` },
  });
  ok(
    'an oversized person cookie still reaches DNA',
    r.res.status === 403 && !served(r),
    `status=${r.res.status}`
  );

  for (const scenario of ['infra522', 'infra500', 'infra429', 'worker_fail_open']) {
    r = await visit('/a', { scenario });
    ok(
      `${scenario}, unpaid: the page, tagged fail-open`,
      served(r) && h(r, 'x-d3-edge') === 'fail-open',
      `status=${r.res.status} edge=${h(r, 'x-d3-edge')}`
    );
    r = await visit('/a', { scenario, headers: PAYING });
    ok(`${scenario}, paying: 502, never the page`, unavailable(r), `status=${r.res.status}`);
  }

  console.log('\n=== Sampling');
  for (const [path, headers, support] of [
    ['/.well-known/d3/check/script.js', {}, '1'],
    ['/.well-known/d3/pay?d3pay_handoff=h1', {}, '1'],
    ['/.well-known/poppy.json', {}, '1'],
    ['/article', { 'signature-input': 'sig1=()' }, '0'],
  ]) {
    await reset();
    await secureVisit(path, 'GET', headers);
    sub = await lastSubrequest();
    ok(
      `scoped sampling: ${path} sends site-mcp=${support} at rate 1`,
      sub?.url === '/v1/forward-auth?sample_rate=1' && pinnedOf(sub).fields['site-mcp'] === support
    );
  }

  const urls = (subs) => [...new Set(subs.map((s) => s.url))].join(', ');
  await reset();
  await visit('/a', { scenario: 'pass' });
  let subs = await subrequests();
  ok(
    'no rate set: the call carries no sample_rate',
    subs.length === 1 && subs[0].url === '/v1/forward-auth',
    urls(subs)
  );

  await reset();
  const half = [];
  for (let i = 0; i < 200; i++) half.push(await visit('/a', { site: HALF, scenario: 'pass' }));
  subs = await subrequests();
  ok(
    `rate 0.5: about half the requests ask DNA (${subs.length}/200)`,
    subs.length >= 60 && subs.length <= 140
  );
  ok(
    'rate 0.5: each call states the rate',
    subs.every((s) => s.url === '/v1/forward-auth?sample_rate=0.5'),
    urls(subs)
  );
  ok('rate 0.5: every request is served', half.every(served));
  ok(
    'rate 0.5: only a request DNA answered carries x-d3-edge',
    half.filter((x) => h(x, 'x-d3-edge') === 'pass').length === subs.length
  );
  ok(
    'rate 0.5: a request is drawn exactly when its UUIDv4 sorts below 80000000-',
    half.every((x) => {
      const uuid = h(x, 'x-test-uuid') ?? '';
      return uuid[14] === '4' && uuid < '80000000-' === (h(x, 'x-d3-edge') === 'pass');
    })
  );

  await reset();
  const rare = [];
  for (let i = 0; i < 50; i++) {
    rare.push(
      await visit('/a', {
        site: RARE,
        scenario: 'block',
        headers: { cookie: '__Host-d3visitor=VISITOR; site=1' },
      })
    );
  }

  subs = await subrequests();
  const skipped = rare.filter((x) => !x.res.headers.has('x-d3-edge'));
  ok(`rate 0.001: almost no request asks DNA (${subs.length}/50)`, subs.length <= 3);
  ok('rate 0.001: a request not drawn reaches the origin', skipped.length >= 47 && skipped.every(served));
  ok(
    "rate 0.001: a request not drawn still loses our cookies, never the site's",
    skipped.every(
      (x) => !/d3visitor/.test(x.json?.headers?.cookie ?? '') && /site=1/.test(x.json?.headers?.cookie ?? '')
    )
  );

  const outsideDraw = [
    ['a payment', PAYING, '/a'],
    ['a signed agent', { 'signature-input': 'sig1=()', signature: 'sig1=:AA==:' }, '/a'],
    ['the browser check coming back', {}, '/a?d3pay_check=c1'],
  ];
  for (const [name, headers, path] of outsideDraw) {
    await reset();
    for (let i = 0; i < 5; i++) await visit(path, { site: RARE, scenario: 'pass', headers });
    subs = await subrequests();
    ok(
      `rate 0.001: ${name} always asks DNA, at rate 1`,
      subs.length === 5 && subs.every((s) => s.url === '/v1/forward-auth?sample_rate=1'),
      `${subs.length} calls: ${urls(subs)}`
    );
  }

  await reset();
  for (let i = 0; i < 10; i++) await visit('/a', { site: UNLISTED, scenario: 'pass' });
  subs = await subrequests();
  ok(
    'an unlisted rate (0.3): every request asks DNA, with no sample_rate',
    subs.length === 10 && subs.every((s) => s.url === '/v1/forward-auth'),
    `${subs.length} calls: ${urls(subs)}`
  );

  const forgedRate = '/a?sample_rate=0.001&x=1';
  for (const [name, site] of [
    ['no rate set', BARE],
    ['an unlisted rate', UNLISTED],
  ]) {
    await reset();
    await visit(forgedRate, { site, scenario: 'pass' });
    subs = await subrequests();
    ok(
      `${name}: the visitor's query never reaches the call, only X-Forwarded-Uri`,
      subs.length === 1 &&
        subs[0].url === '/v1/forward-auth' &&
        subs[0].headers['x-forwarded-uri'] === forgedRate,
      `${urls(subs)} uri=${subs[0]?.headers['x-forwarded-uri']}`
    );
  }

  await reset();
  await visit(forgedRate, { site: RARE, scenario: 'pass', headers: { 'signature-input': 'sig1=()' } });
  subs = await subrequests();
  ok(
    "rate 0.001: a visitor's sample_rate never replaces the recipe's",
    subs.length === 1 && subs[0].url === '/v1/forward-auth?sample_rate=1',
    urls(subs)
  );

  console.log('\n=== Budgets (test values: 500ms unpaid, 3s paying)');
  r = await visit('/a', { scenario: 'pass', headers: { 'x-test-delay-ms': '1000' } });
  ok(
    `unpaid + slow DNA: fail-open to the page in ${r.ms}ms`,
    served(r) && h(r, 'x-d3-edge') === 'fail-open' && r.ms < 900
  );
  const triggers = {
    'Payment-Signature': { 'payment-signature': 'sig' },
    'X-Payment': { 'x-payment': 'xp' },
    'Payment-Authorization': { 'payment-authorization': 'Payment abc' },
    '__Host-d3pay cookie': PAYING,
  };
  for (const [name, headers] of Object.entries(triggers)) {
    r = await visit('/a', { scenario: 'pass', headers: { ...headers, 'x-test-delay-ms': '1000' } });
    ok(
      `paying by ${name}: waits for DNA (${r.ms}ms)`,
      served(r) && h(r, 'x-d3-edge') === 'pass' && r.ms >= 950
    );
  }

  r = await visit('/a?d3pay_handoff=H1', { scenario: 'pass', headers: { 'x-test-delay-ms': '1000' } });
  ok(
    `paying by ?d3pay_handoff: waits for DNA (${r.ms}ms)`,
    served(r) && h(r, 'x-d3-edge') === 'pass' && r.ms >= 950
  );
  r = await visit('/a', {
    scenario: 'pass',
    headers: { 'x-test-delay-ms': '1000', cookie: '__Host-d3person=PASS7' },
  });
  ok(
    `the person pass alone does not buy the paying budget (${r.ms}ms)`,
    r.ms < 900 && h(r, 'x-d3-edge') === 'fail-open'
  );
  r = await visit('/a', { scenario: 'paid_dna', headers: { ...PAYING, 'x-test-delay-ms': '4000' } });
  ok(`paying past its ceiling: 502 (${r.ms}ms)`, unavailable(r) && r.ms < 3800, `status=${r.res.status}`);

  console.log('\n=== Relay by decision');
  const HTML_200 = 'html-200';
  const stepped = (answer, origin = {}, more = {}) =>
    visit('/steps', {
      ...more,
      headers: {
        'x-test-answer-headers': JSON.stringify(answer),
        'x-test-origin-headers': JSON.stringify(origin),
        ...more.headers,
      },
    });
  const LINK = '</.well-known/poppy.json>; rel="alternate"';
  let steps = await stepped(
    {
      'x-d3-append-1-name': 'link',
      'x-d3-append-1-value': LINK,
      'x-d3-append-2-name': 'x-tag',
      'x-d3-append-2-value': 'b',
      'x-d3-set-1-name': 'x-robots-tag',
      'x-d3-set-1-value': 'noai',
      'x-d3-set-2-name': 'x-new',
      'x-d3-set-2-value': 'n',
      'x-d3-remove-1-name': 'x-powered-by',
      'x-d3-remove-2-name': 'x-debug',
    },
    {
      link: '</a.css>; rel="preload"',
      'x-tag': 'a',
      'x-robots-tag': 'all',
      'x-powered-by': 'php',
      'x-debug': '1',
    }
  );
  ok(
    'steps: append keeps what the site sent, set replaces it, remove drops it, two of each',
    served(steps) &&
      h(steps, 'link') === `</a.css>; rel="preload", ${LINK}` &&
      h(steps, 'x-tag') === 'a, b' &&
      h(steps, 'x-robots-tag') === 'noai' &&
      h(steps, 'x-new') === 'n' &&
      !steps.res.headers.has('x-powered-by') &&
      !steps.res.headers.has('x-debug') &&
      h(steps, 'x-d3-edge') === 'pass',
    JSON.stringify([...steps.res.headers])
  );
  ok(
    'steps: no slot reaches the visitor or the origin',
    ![...steps.res.headers.keys()].some((n) => /^x-d3-(append|set|remove)-/.test(n)) &&
      !Object.keys(steps.json.headers).some((n) => /^x-d3-(append|set|remove)-/.test(n))
  );
  steps = await stepped({
    'x-d3-remove-1-name': 'x-a',
    'x-d3-set-1-name': 'x-a',
    'x-d3-set-1-value': '1',
    'x-d3-append-1-name': 'x-a',
    'x-d3-append-1-value': '2',
    'x-d3-append-2-name': 'x-a',
    'x-d3-append-2-value': '3',
  });
  ok('steps: removes run first, then sets, then appends', h(steps, 'x-a') === '1, 2, 3', h(steps, 'x-a'));

  const conditional = {
    'x-d3-append-1-name': 'link',
    'x-d3-append-1-value': LINK,
    'x-d3-append-1-when': HTML_200,
    'x-d3-set-1-name': 'x-robots-tag',
    'x-d3-set-1-value': 'noai',
    'x-d3-set-1-when': HTML_200,
    'x-d3-remove-1-name': 'x-debug',
    'x-d3-remove-1-when': HTML_200,
  };
  for (const type of ['text/html', 'text/html; charset=utf-8']) {
    steps = await stepped(conditional, { 'content-type': type, 'x-debug': '1' });
    ok(
      `steps: html-200 holds on a 200 ${type}`,
      h(steps, 'link') === LINK && h(steps, 'x-robots-tag') === 'noai' && !steps.res.headers.has('x-debug'),
      JSON.stringify([...steps.res.headers])
    );
  }

  for (const [name, origin, headers] of [
    ['a 404 page', { 'content-type': 'text/html' }, { 'x-test-origin-status': '404' }],
    ['another type', {}, {}],
    ['a type that only starts the same', { 'content-type': 'text/html-sandboxed' }, {}],
  ]) {
    steps = await stepped(conditional, { ...origin, 'x-debug': '1' }, { headers });
    ok(
      `steps: html-200 skips ${name}`,
      !steps.res.headers.has('link') && !steps.res.headers.has('x-robots-tag') && h(steps, 'x-debug') === '1',
      JSON.stringify([...steps.res.headers])
    );
  }

  steps = await stepped({
    'x-d3-set-1-name': 'x-a',
    'x-d3-set-1-value': '1',
    'x-d3-set-1-when': 'html-404',
  });
  ok('steps: a condition this file does not know never holds', !steps.res.headers.has('x-a'));

  for (const name of [
    'Content-Security-Policy',
    'set-cookie',
    'location',
    'access-control-allow-origin',
    'x-d3-edge',
    'bad name',
    '*',
    'content-*',
  ]) {
    steps = await stepped(
      {
        'x-d3-set-1-name': name,
        'x-d3-set-1-value': 'x',
        'x-d3-append-1-name': name,
        'x-d3-append-1-value': 'x',
        'x-d3-remove-1-name': name,
      },
      { 'content-security-policy': "default-src 'self'" }
    );
    ok(
      `steps: never touches ${name}`,
      served(steps) &&
        h(steps, 'content-security-policy') === "default-src 'self'" &&
        steps.res.headers.has('content-type') &&
        steps.res.headers.getSetCookie().join() === 'site_session=KEEP; Path=/' &&
        !steps.res.headers.has('location') &&
        !steps.res.headers.has('access-control-allow-origin') &&
        h(steps, 'x-d3-edge') === 'pass',
      JSON.stringify([...steps.res.headers])
    );
  }

  steps = await stepped({
    'x-d3-set-1-name': 'x-a',
    'x-d3-set-1-value': '{env.DNA_API_KEY}{http.request.uri}',
  });
  ok(
    'steps: a value is never read as a Caddy placeholder',
    h(steps, 'x-a') === '{env.DNA_API_KEY}{http.request.uri}',
    h(steps, 'x-a')
  );
  steps = await visit('/steps', { headers: { 'x-d3-set-1-name': 'x-a', 'x-d3-set-1-value': 'forged' } });
  ok("steps: never a visitor's own slot", !steps.res.headers.has('x-a'));
  steps = await stepped(
    {
      'x-d3-remove-1-name': 'payment-receipt',
      'x-d3-set-1-name': 'cache-control',
      'x-d3-set-1-value': 'public, max-age=9',
    },
    {},
    { scenario: 'paid_dna' }
  );
  ok(
    'steps: run before the receipt and the caching of a paid page, so neither is lost',
    h(steps, 'payment-receipt') === 'eyJzdGF0dXMiOiJzdWNjZXNzIn0=' &&
      h(steps, 'cache-control') === 'private, max-age=9',
    `${h(steps, 'payment-receipt')} cc=${h(steps, 'cache-control')}`
  );
  const oneStep = { 'x-d3-set-1-name': 'x-a', 'x-d3-set-1-value': '1' };
  for (const scenario of ['block', 'gate402', 'stub', 'redirect', 'worker_fail_open']) {
    steps = await stepped(oneStep, {}, { scenario });
    ok(`steps: none on ${scenario}`, !steps.res.headers.has('x-a'));
  }

  steps = await stepped(oneStep, {}, { scenario: 'relay' });
  ok('steps: none on a relayed answer', steps.json?.relay === true && !steps.res.headers.has('x-a'));
  steps = await stepped(oneStep, {}, { scenario: 'relay_or_origin', headers: { 'x-test-relay': 'drop' } });
  ok("steps: run on the site's answer after a failed relay", served(steps) && h(steps, 'x-a') === '1');

  const edited = await stepped(
    {
      'x-d3-request-set-1-name': 'x-dna-agent',
      'x-d3-request-set-1-value': 'GPTBot',
      'x-d3-request-set-2-name': 'x-b',
      'x-d3-request-set-2-value': '{env.DNA_API_KEY}',
      'x-d3-request-remove-1-name': 'x-debug',
      'x-d3-request-remove-2-name': 'x-trace',
    },
    {},
    { headers: { 'x-dna-agent': 'forged', 'x-debug': '1', 'x-trace': '1', 'x-keep': '1' } }
  );
  ok(
    'request steps: the site gets each header set and none removed, two of each',
    served(edited) &&
      edited.json.headers['x-dna-agent'] === 'GPTBot' &&
      edited.json.headers['x-b'] === '{env.DNA_API_KEY}' &&
      !('x-debug' in edited.json.headers) &&
      !('x-trace' in edited.json.headers) &&
      edited.json.headers['x-keep'] === '1',
    JSON.stringify(edited.json?.headers)
  );
  const untouchable = {
    authorization: 'Bearer site',
    cookie: 'site=1',
    'sec-fetch-site': 'same-origin',
    'x-forwarded-for': undefined,
    host: undefined,
    'payment-signature': undefined,
    'x-real-ip': undefined,
    'x-d3-tier': undefined,
  };
  const mine = Object.fromEntries(Object.entries(untouchable).filter(([, value]) => value !== undefined));
  const plain = (await stepped({}, {}, { headers: mine })).json.headers;
  for (const name of [...Object.keys(untouchable), 'x_real_ip', 'Sec_Fetch_Site', '*', 'sec-*']) {
    for (const slots of [
      { 'x-d3-request-set-1-name': name, 'x-d3-request-set-1-value': 'forged' },
      { 'x-d3-request-remove-1-name': name },
    ]) {
      r = await stepped(slots, {}, { headers: mine });
      const got = r.json?.headers ?? {};
      ok(
        `request steps: never ${'x-d3-request-set-1-name' in slots ? 'sets' : 'removes'} ${name}`,
        served(r) &&
          Object.keys(untouchable).every((each) => got[each] === plain[each]) &&
          !Object.values(got).includes('forged'),
        JSON.stringify(got)
      );
    }
  }

  r = await visit('/steps', {
    headers: { 'x-d3-request-set-1-name': 'x-a', 'x-d3-request-set-1-value': 'v' },
  });
  ok("request steps: never a visitor's own slot", !('x-a' in r.json.headers));

  const relayCall = async () => (await subrequests()).find((s) => s.url === '/v1/relay');
  const relayUnavailable = (x) =>
    x.res.status === 502 &&
    x.json?.error === 'relay_unavailable' &&
    h(x, 'x-d3-edge') === 'fail-closed' &&
    !x.json?.relay &&
    !x.json?.origin;
  const big = `${'x'.repeat(200_000)}end`;
  await reset();
  r = await visit('/docs/page?plan=pro', {
    scenario: 'relay',
    method: 'POST',
    body: big,
    headers: {
      authorization: 'Bearer site-login',
      'proxy-authorization': 'Basic c2l0ZQ==',
      cookie: 'site=1; __Host-d3pay=SESS42',
      'd3pay-person': 'spoofed',
      'x-d3-method': 'DELETE',
      'x-d3-relay-service': 'spoofed',
      'x-d3-anything': 'spoofed',
      'dna-relay-uri': '/spoofed',
      'dna-relay-extra': 'spoofed',
      'dna-adapter': 'caddy:9.9.9',
      'mcp-param-dna-key': 'd3_k_visitor',
      'x-vercel-oidc-token': 'oidc',
      'cf-access-jwt-assertion': 'jwt',
      'cf-access-client-id': 'id',
      'cf-access-client-secret': 'secret',
      'payment-signature': 'SIG',
      accept: 'text/markdown',
      'x-partner-id': 'acme',
    },
  });
  let relayed = await relayCall();
  ok(
    "relay: the relay's answer is served, its status and body as sent",
    r.res.status === 201 && r.json?.relay === true,
    `status=${r.res.status}`
  );
  ok(
    'relay: x-d3-edge: relay, the marker gone, its own headers kept',
    h(r, 'x-d3-edge') === 'relay' && !r.res.headers.has('x-d3-relay') && h(r, 'x-relay-own') === 'kept'
  );
  ok(
    "relay: the visitor's method and body reach it whole",
    relayed?.method === 'POST' &&
      relayed.bodyBytes === big.length &&
      relayed.sha256 === createHash('sha256').update(big).digest('hex'),
    `bodyBytes=${relayed?.bodyBytes}`
  );
  ok(
    'relay: names the service and the request the visitor made',
    relayed?.headers['x-d3-relay-service'] === 'markdown' &&
      relayed.headers['x-d3-method'] === 'POST' &&
      relayed.headers['x-d3-host'] === '127.0.0.1:8080' &&
      relayed.headers['x-d3-uri'] === '/docs/page?plan=pro' &&
      relayed.headers['x-d3-real-ip'] === '127.0.0.1',
    JSON.stringify(relayed?.headers)
  );
  ok(
    "relay: the key as bearer, never the visitor's Authorization or Cookie",
    relayed?.headers.authorization === 'Bearer test-key' &&
      !('cookie' in relayed.headers) &&
      !('proxy-authorization' in relayed.headers)
  );
  ok(
    'relay: our cookie as its header, never a spoofed one',
    relayed?.headers['d3pay-session'] === 'SESS42' && !relayed.headers['d3pay-person']
  );
  ok(
    'relay: no x-d3-*, dna-relay-* or forwarding name the visitor sent',
    relayed !== undefined &&
      !Object.keys(relayed.headers).some(
        (n) =>
          n === 'x-d3-anything' ||
          n.startsWith('dna-relay-') ||
          n === 'dna-adapter' ||
          n.startsWith('x-forwarded-')
      )
  );
  ok(
    'relay: no header the protocol never forwards',
    relayed !== undefined &&
      ![
        'mcp-param-dna-key',
        'x-vercel-oidc-token',
        'cf-access-jwt-assertion',
        'cf-access-client-id',
        'cf-access-client-secret',
      ].some((n) => n in relayed.headers),
    JSON.stringify(relayed?.headers)
  );
  ok(
    'relay: the payment header and the handoff on the URL travel, as on a decision call',
    relayed?.headers['payment-signature'] === 'SIG',
    JSON.stringify(relayed?.headers)
  );
  ok(
    "relay: the visitor's other headers, and the site's exclusions for DNA to drop",
    relayed?.headers.accept === 'text/markdown' &&
      relayed.headers['x-partner-id'] === 'acme' &&
      relayed.headers['x-d3-excluded-headers'] === 'x-internal-token'
  );
  await reset();
  await visit('/docs?d3pay_handoff=H1', { scenario: 'relay' });
  relayed = await relayCall();
  ok(
    'relay: a handoff on the URL reaches the relay',
    relayed?.headers['x-d3-uri'] === '/docs?d3pay_handoff=H1'
  );
  for (const kind of ['unmarked', 'other', 'drop']) {
    r = await visit('/docs', {
      scenario: 'relay',
      method: 'POST',
      body: 'secret',
      headers: { 'x-test-relay': kind },
    });
    ok(
      `relay ${kind}: 502 relay_unavailable, never the relay's answer`,
      relayUnavailable(r),
      `status=${r.res.status}`
    );
  }

  r = await visit('/a', { scenario: 'relay', headers: { 'x-test-relay': 'unmarked' } });
  ok(
    'relay failed, GET without a fallback: 502, never the origin',
    relayUnavailable(r),
    `status=${r.res.status}`
  );
  for (const kind of ['unmarked', 'other', 'drop']) {
    r = await visit('/a', { scenario: 'relay_or_502', headers: { 'x-test-relay': kind } });
    ok(
      `relay under onFail error ${kind}: 502 relay_unavailable, never the origin`,
      relayUnavailable(r),
      `status=${r.res.status}`
    );
  }

  r = await visit('/a', { scenario: 'relay_or_502' });
  ok(
    'relay under onFail error served: the relay answers',
    r.json?.relay === true && h(r, 'x-d3-edge') === 'relay'
  );
  r = await visit('/a', { scenario: 'relay_paid' });
  ok(
    "relay served after a paid pass: the pass's receipt and cookies on it, kept private",
    r.json?.relay === true &&
      h(r, 'payment-receipt') === 'eyJzdGF0dXMiOiJzdWNjZXNzIn0=' &&
      r.res.headers.getSetCookie().some((c) => c.startsWith('__Host-d3pay=ROTATED')) &&
      r.res.headers.getSetCookie().includes('__Host-d3visitor=VISITOR; Path=/; Secure') &&
      h(r, 'cache-control')?.startsWith('private') &&
      !r.res.headers.has('x-d3-set-cookie-1') &&
      !r.res.headers.has('x-d3-set-cookie-2'),
    `${r.res.headers.getSetCookie().join(' | ')} cc=${h(r, 'cache-control')}`
  );
  r = await visit('/a', { scenario: 'relay_paid', headers: { 'x-test-relay': 'unmarked' } });
  ok(
    "relay failed after a paid pass: the origin, fail-open, with the pass's receipt and cookies",
    served(r) &&
      h(r, 'x-d3-edge') === 'fail-open' &&
      h(r, 'payment-receipt') === 'eyJzdGF0dXMiOiJzdWNjZXNzIn0=' &&
      r.res.headers.getSetCookie().some((c) => c.startsWith('__Host-d3pay=ROTATED')),
    `${r.res.headers.getSetCookie().join(' | ')}`
  );
  const paidFailClosed = (x) =>
    h(x, 'payment-receipt') === 'eyJzdGF0dXMiOiJzdWNjZXNzIn0=' &&
    x.res.headers.getSetCookie().some((c) => c.startsWith('__Host-d3pay=ROTATED')) &&
    x.res.headers.getSetCookie().includes('__Host-d3visitor=VISITOR; Path=/; Secure') &&
    !x.res.headers.has('x-d3-set-cookie-1') &&
    !x.res.headers.has('x-d3-set-cookie-2');
  r = await visit('/a', { scenario: 'relay_or_502_paid', headers: { 'x-test-relay': 'unmarked' } });
  ok(
    "relay under onFail error failed after a paid pass: 502 relay_unavailable with the pass's receipt and cookies",
    relayUnavailable(r) && paidFailClosed(r),
    `${r.res.status} ${r.res.headers.getSetCookie().join(' | ')}`
  );
  r = await visit('/a', {
    scenario: 'relay_paid',
    method: 'POST',
    body: 'secret',
    headers: { 'x-test-relay': 'unmarked' },
  });
  ok(
    "relay failed after a paid pass, no fallback: 502 relay_unavailable with the pass's receipt and cookies",
    relayUnavailable(r) && paidFailClosed(r),
    `${r.res.status} ${r.res.headers.getSetCookie().join(' | ')}`
  );
  r = await visit('/a', {
    scenario: 'relay_or_origin',
    headers: { 'x-test-relay': 'unmarked', cookie: 'site=1', authorization: 'Bearer site-login' },
  });
  ok(
    "relay failed, GET answered 200: the origin, fail-open, with the site's own credentials",
    served(r) &&
      h(r, 'x-d3-edge') === 'fail-open' &&
      r.json.headers.cookie === 'site=1' &&
      r.json.headers.authorization === 'Bearer site-login',
    `status=${r.res.status} edge=${h(r, 'x-d3-edge')}`
  );
  r = await visit('/a', { scenario: 'relay_or_origin', method: 'HEAD', headers: { 'x-test-relay': 'drop' } });
  ok(
    'relay failed, HEAD answered 200: the origin',
    r.res.status === 200 && h(r, 'x-d3-edge') === 'fail-open'
  );
  r = await visit('/a', {
    scenario: 'relay_or_origin',
    method: 'POST',
    body: 'secret',
    headers: { 'x-test-relay': 'unmarked' },
  });
  ok(
    'relay failed, POST answered 200: 502, the body never offered twice',
    relayUnavailable(r),
    `status=${r.res.status}`
  );
  r = await visit('/a', { scenario: 'relay_or_origin' });
  ok(
    'relay answered 200: the relay serves, not the origin',
    r.json?.relay === true && h(r, 'x-d3-edge') === 'relay'
  );
  r = await visit('/a', { site: FLEET, scenario: 'relay' });
  ok('relay beside handle blocks', r.json?.relay === true && h(r, 'x-d3-edge') === 'relay');
  await reset();
  r = await visit('/a', { scenario: 'pass', headers: { 'x-d3-relay-to': 'markdown' } });
  ok(
    'a pass without X-D3-Relay-To: the origin, and no relay call',
    served(r) && h(r, 'x-d3-edge') === 'pass' && (await relayCall()) === undefined
  );
  r = await visit('/a', { scenario: 'block' });
  ok('a block never relays', r.res.status === 403 && (await relayCall()) === undefined);
}

if (process.argv[2] === 'relay-off') {
  console.log('\n=== DNA_RELAY=false');
  await reset();
  await secureVisit(
    mcpPath,
    'POST',
    { 'mcp-method': 'tools/call', 'mcp-name': 'get_fetch_url', 'mcp-session-id': 'session' },
    '{}'
  );
  const { headers } = await lastSubrequest();
  ok(
    'MCP: excluded routing headers stay private while sessions still work',
    headers['mcp-session-id'] === 'session' && !('mcp-method' in headers) && !('mcp-name' in headers)
  );
  await reset();
  let r = await visit('/a', { scenario: 'relay_or_origin' });
  ok(
    'relay off, answered 200: the origin, x-d3-edge: pass',
    served(r) && h(r, 'x-d3-edge') === 'pass',
    `status=${r.res.status}`
  );
  r = await visit('/a', { scenario: 'relay', method: 'POST', body: 'secret' });
  ok(
    'relay off, a POST with no fallback: the origin as a pass, the relay skipped',
    served(r) && h(r, 'x-d3-edge') === 'pass',
    `status=${r.res.status} edge=${h(r, 'x-d3-edge')}`
  );
  r = await visit('/a', { scenario: 'relay_paid' });
  ok(
    "relay off after a paid pass: the origin with the pass's receipt",
    served(r) && h(r, 'x-d3-edge') === 'pass' && h(r, 'payment-receipt') === 'eyJzdGF0dXMiOiJzdWNjZXNzIn0=',
    `status=${r.res.status}`
  );
  r = await visit('/a', { scenario: 'relay_or_502', method: 'POST', body: 'secret' });
  ok(
    'relay off, onFail error: 502 relay_unavailable as DNA sent it',
    r.res.status === 502 && r.json?.error === 'relay_unavailable' && h(r, 'x-d3-edge') === 'fail-closed',
    `status=${r.res.status}`
  );
  r = await visit('/a', { scenario: 'relay_or_502_paid' });
  ok(
    "relay off, onFail error after a paid pass: 502 relay_unavailable with the pass's receipt and cookies",
    r.res.status === 502 &&
      r.json?.error === 'relay_unavailable' &&
      h(r, 'x-d3-edge') === 'fail-closed' &&
      h(r, 'payment-receipt') === 'eyJzdGF0dXMiOiJzdWNjZXNzIn0=' &&
      r.res.headers.getSetCookie().includes('__Host-d3visitor=VISITOR; Path=/; Secure') &&
      !r.res.headers.has('x-d3-set-cookie-1') &&
      !r.res.headers.has('x-d3-set-cookie-2'),
    `${r.res.status} ${r.res.headers.getSetCookie().join(' | ')}`
  );
  ok('relay off: DNA relay never called', !(await subrequests()).some((s) => s.url === '/v1/relay'));
}

if (process.argv[2] === 'dead') {
  console.log('\n=== DNA unreachable');
  let r = await visit('/a');
  ok('unpaid: fail-open, the page is served', served(r) && h(r, 'x-d3-edge') === 'fail-open');
  r = await visit('/a', { headers: PAYING });
  ok('paying: 502 payment_unavailable, never the page', unavailable(r));
  r = await visit('/a', { site: FLEET });
  ok('unpaid, handle-shaped site: fail-open', served(r));
  const sampled = [];
  for (let i = 0; i < 20; i++) sampled.push(await visit('/a', { site: HALF }));
  ok(
    'rate 0.5: every request is served, a drawn one fail-open, the rest unasked',
    sampled.every(
      (x) =>
        served(x) &&
        (h(x, 'x-test-uuid') < '80000000-'
          ? h(x, 'x-d3-edge') === 'fail-open'
          : !x.res.headers.has('x-d3-edge'))
    )
  );
  r = await visit('/a', { site: RARE, headers: PAYING });
  ok('rate 0.001, paying: 502, never the page', unavailable(r));

  const dead = await secureVisit(mcpPath, 'POST', {}, 'private');
  ok(
    'MCP: dead endpoint stays closed',
    dead.status === 503 && !dead.text && dead.headers['cache-control'] === 'no-store'
  );
}

if (process.argv[2] === 'relay-insecure') {
  console.log('\n=== DNA on plain HTTP');
  await reset();
  let r = await visit('/a', { scenario: 'relay_or_origin' });
  ok(
    'relay over plain HTTP, answered 200: the origin, fail-open',
    served(r) && h(r, 'x-d3-edge') === 'fail-open',
    `status=${r.res.status} edge=${h(r, 'x-d3-edge')}`
  );
  r = await visit('/a', { scenario: 'relay', method: 'POST', body: 'secret' });
  ok(
    'relay over plain HTTP, no fallback: 502 relay_unavailable',
    r.res.status === 502 && r.json?.error === 'relay_unavailable' && h(r, 'x-d3-edge') === 'fail-closed',
    `status=${r.res.status}`
  );
  r = await visit('/a', { scenario: 'relay_or_502' });
  ok(
    'relay over plain HTTP, onFail error: 502 relay_unavailable',
    r.res.status === 502 && r.json?.error === 'relay_unavailable' && h(r, 'x-d3-edge') === 'fail-closed',
    `status=${r.res.status}`
  );
  ok(
    'relay over plain HTTP: DNA relay never called',
    !(await subrequests()).some((s) => s.url === '/v1/relay')
  );
}

console.log(`\n  ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
