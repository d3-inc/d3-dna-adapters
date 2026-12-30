// d3-edge.conf in real nginx. `node run.mjs live` with the mock DNA up,
// `node run.mjs dead` with it stopped.
import { connect } from 'node:net';

const SITE = 'http://127.0.0.1:8130';
const WORKER = 'http://127.0.0.1:9020';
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

// nginx's own error pages are HTML, not the origin's JSON.
const parseJson = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

const visit = async (path, { scenario, headers = {} } = {}) => {
  const t0 = Date.now();
  const res = await fetch(SITE + path, {
    redirect: 'manual',
    headers: { ...(scenario ? { 'x-test-scenario': scenario } : {}), ...headers },
  });
  const text = await res.text();
  return { res, json: parseJson(text), ms: Date.now() - t0 };
};

// fetch merges repeated headers before sending; a socket sends each line as written.
const withRepeatedHeaders = (path, lines) =>
  new Promise((resolve, reject) => {
    const socket = connect(8130, '127.0.0.1', () =>
      socket.write(
        `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n${lines.join('\r\n')}\r\n\r\n`
      )
    );
    socket.on('data', () => {});
    socket.on('end', resolve);
    socket.on('error', reject);
  });

// The pinned x-d3-real-ip as the recipe writes it: `<address>; cf-connecting-ip=<v>; cf-worker=<v>`.
const pinnedOf = (sub) => {
  const [address, ...fields] = (sub.headers['x-d3-real-ip'] ?? '').split(';');
  return {
    address: address.trim(),
    fields: Object.fromEntries(
      fields.map((f) => [f.slice(0, f.indexOf('=')).trim(), f.slice(f.indexOf('=') + 1).trim()])
    ),
  };
};

const lastSubrequest = async () => (await (await fetch(`${WORKER}/__log`)).json()).at(-1);
const served = (r) => r.res.status === 200 && r.json?.origin === true;

if (process.argv[2] === 'live') {
  console.log('nginx auth_request, DNA up');

  ok('pass: origin served', served(await visit('/article', { scenario: 'pass' })));
  const blocked = await visit('/article', { scenario: 'block' });
  ok(
    'block: 403, origin not reached',
    blocked.res.status === 403 && !blocked.json?.origin,
    `status=${blocked.res.status}`
  );

  const LINK = '</.well-known/poppy.json>; rel="alternate"';
  const answer = (headers) => ({ 'x-test-answer-headers': JSON.stringify(headers) });
  const linked = await visit('/article', {
    headers: {
      ...answer({ 'x-d3-append-link': LINK }),
      'x-test-origin-headers': JSON.stringify({ link: '</a.css>; rel="preload"' }),
    },
  });
  ok(
    "link: DNA's beside the one the site sends",
    served(linked) && linked.res.headers.get('link') === `</a.css>; rel="preload", ${LINK}`,
    linked.res.headers.get('link')
  );
  const missing = await visit('/article', {
    headers: { ...answer({ 'x-d3-append-link': LINK }), 'x-test-origin-status': '404' },
  });
  ok('link: on every status', missing.res.status === 404 && missing.res.headers.get('link') === LINK);
  const unlinked = await visit('/article', { headers: { 'x-d3-append-link': '</forged>; rel="alternate"' } });
  ok(
    "link: none without DNA's, and never a visitor's",
    served(unlinked) && !unlinked.res.headers.has('link')
  );
  const own = await visit('/own/article', { headers: answer({ 'x-d3-append-link': LINK }) });
  ok(
    "link: never hides the site's own add_header",
    served(own) && own.res.headers.get('x-own') === '1' && !own.res.headers.has('link'),
    JSON.stringify([...own.res.headers])
  );
  const refused = await visit('/article', {
    scenario: 'block',
    headers: answer({ 'x-d3-append-link': LINK }),
  });
  ok(
    "link: DNA's own name for it never reaches the visitor",
    !refused.json?.origin && !refused.res.headers.has('x-d3-append-link')
  );

  await visit('/article?a=1', {
    scenario: 'pass',
    headers: {
      cookie: '__Host-d3pay=SESS42; site=1',
      authorization: 'Bearer site-token',
      'x-api-key': 'k3y',
      'x-d3-method': 'POST',
      'x-d3-adapter-set': '99',
      'x-d3-adapter-key': 'forged',
      'x-d3-real-ip': '66.249.66.1',
      'dna-adapter': 'cloudflare:99.0.0',
      'd3pay-session': 'SPOOF',
    },
  });
  const sub = await lastSubrequest();
  ok(
    "to DNA: the tuple, the connection's address and this file's build",
    sub.url === '/v1/forward-auth' &&
      sub.headers['x-forwarded-method'] === 'GET' &&
      sub.headers['x-forwarded-uri'] === '/article?a=1' &&
      sub.headers['x-forwarded-host'] === '127.0.0.1' &&
      pinnedOf(sub).address !== '66.249.66.1' &&
      /^[\d.:a-f]+$/i.test(pinnedOf(sub).address) &&
      sub.headers['dna-adapter'] === 'nginx:1.4.0' &&
      sub.headers['x-d3-adapter-key'] === 'test-key',
    JSON.stringify(sub.headers)
  );
  ok(
    "to DNA: never the visitor's cookie, Authorization, API key or x-d3-* copies",
    !('cookie' in sub.headers) &&
      !('x-api-key' in sub.headers) &&
      !('authorization' in sub.headers) &&
      !('x-d3-method' in sub.headers) &&
      !('x-d3-adapter-set' in sub.headers) &&
      !('d3pay-session' in sub.headers),
    JSON.stringify(sub.headers)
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

  const slow = await visit('/article', { scenario: 'block', headers: { 'x-test-delay-ms': '7000' } });
  ok(
    'slow DNA: origin served once the 5 s budget runs out',
    served(slow) && slow.ms >= 4900 && slow.ms < 6500,
    `status=${slow.res.status} ${slow.ms}ms`
  );
}

if (process.argv[2] === 'dead') {
  console.log('nginx auth_request, DNA down');
  ok('DNA down: origin served', served(await visit('/article')));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
