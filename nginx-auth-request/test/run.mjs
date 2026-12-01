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

  await visit('/article?a=1', {
    scenario: 'pass',
    headers: {
      cookie: '__Host-d3pay=SESS42; site=1',
      authorization: 'Bearer site-token',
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
      sub.headers['x-d3-real-ip'] !== '66.249.66.1' &&
      /^[\d.:a-f]+$/i.test(sub.headers['x-d3-real-ip'] ?? '') &&
      sub.headers['dna-adapter'] === 'nginx:1.2.0' &&
      sub.headers['x-d3-adapter-key'] === 'test-key',
    JSON.stringify(sub.headers)
  );
  ok(
    "to DNA: never the visitor's cookie, Authorization or x-d3-* copies",
    !('cookie' in sub.headers) &&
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
  const cf = await lastSubrequest();
  ok(
    'to DNA: CF-Connecting-IP and CF-Worker under our own names',
    cf.headers['x-d3-cf-connecting-ip'] === '66.249.66.1' &&
      cf.headers['x-d3-cf-worker'] === 'attacker.example',
    `ip=${cf.headers['x-d3-cf-connecting-ip']} worker=${cf.headers['x-d3-cf-worker']}`
  );
  await visit('/a', {
    scenario: 'pass',
    headers: { 'x-d3-cf-connecting-ip': '66.249.66.1', 'x-d3-cf-worker': 'forged' },
  });
  const forged = await lastSubrequest();
  ok(
    "to DNA: never a visitor's x-d3-cf-connecting-ip or x-d3-cf-worker",
    !('x-d3-cf-connecting-ip' in forged.headers) && !('x-d3-cf-worker' in forged.headers),
    JSON.stringify(forged.headers)
  );
  await visit('/a', { scenario: 'pass', headers: { cf_connecting_ip: '66.249.66.1' } });
  ok(
    "to DNA: never a visitor's cf_connecting_ip as CF-Connecting-IP",
    !('x-d3-cf-connecting-ip' in (await lastSubrequest()).headers)
  );
  await withRepeatedHeaders('/a', ['CF-Connecting-IP: 66.249.66.1', 'CF-Connecting-IP: 203.0.113.9']);
  const twoIps = (await lastSubrequest()).headers['x-d3-cf-connecting-ip'] ?? '';
  ok(
    'to DNA: two CF-Connecting-IP headers arrive joined, never as one address',
    twoIps.includes('66.249.66.1') && twoIps.includes('203.0.113.9'),
    `ip=${JSON.stringify(twoIps)}`
  );
  await withRepeatedHeaders('/a', ['CF-Worker:', 'CF-Worker: attacker.example']);
  const twoWorkers = (await lastSubrequest()).headers['x-d3-cf-worker'] ?? '';
  ok(
    'to DNA: an empty CF-Worker never hides a second one',
    twoWorkers.includes('attacker.example'),
    `worker=${JSON.stringify(twoWorkers)}`
  );
  await visit('/a', {
    scenario: 'pass',
    headers: { 'cf-connecting-ip': '66.249.66.1', 'x-d3-cf-connecting-ip': '203.0.113.9' },
  });
  ok(
    "to DNA: CF-Connecting-IP replaces a visitor's x-d3-cf-connecting-ip",
    (await lastSubrequest()).headers['x-d3-cf-connecting-ip'] === '66.249.66.1'
  );

  const slow = await visit('/article', { scenario: 'block', headers: { 'x-test-delay-ms': '1500' } });
  ok(
    'slow DNA: origin served within the budget',
    served(slow) && slow.ms < 1400,
    `status=${slow.res.status} ${slow.ms}ms`
  );
}

if (process.argv[2] === 'dead') {
  console.log('nginx auth_request, DNA down');
  ok('DNA down: origin served', served(await visit('/article')));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
