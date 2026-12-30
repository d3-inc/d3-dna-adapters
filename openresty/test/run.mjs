// Drives real OpenResty (run.sh starts it) and checks what the visitor, the
// origin and DNA each saw. `node run.mjs <phase>`, one per install run.sh starts.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Agent, request } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { gunzipSync } from 'node:zlib';

const SITES = { include: 8120, tryFiles: 8121, legacy: 8122, tls: 8123 };
const MOCK = 'https://127.0.0.1:9010';
const mode = process.argv[2] ?? 'live';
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
    // Framed explicitly: node sends a GET's body without a length, which nginx then never reads.
    const framed =
      body === undefined || headers['transfer-encoding']
        ? headers
        : { 'content-length': Buffer.byteLength(body), ...headers };
    const transport = port === SITES.tls ? httpsRequest : request;
    const req = transport({ host: '127.0.0.1', port, path, method, headers: framed }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json;
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }

        resolve({ status: res.statusCode, headers: res.headers, raw: res.rawHeaders, text, json });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const tag = () => `t${++seq}${Date.now()}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function log() {
  return (await fetch(`${MOCK}/__log`)).json();
}

/** The decisions and reports for one tagged request. */
async function seen(id) {
  await sleep(150);
  const { decisions, reports } = await log();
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

const session = 's'.repeat(43);
const handoff = `${'A'.repeat(22)}.${'b'.repeat(43)}`;
const digestOf = (body) => `sha-256=:${createHash('sha256').update(body).digest('base64')}:`;
const JSON_TYPE = { 'content-type': 'application/json' };
const rpc = (method, params, id = 7) => JSON.stringify({ jsonrpc: '2.0', id, method, params });

async function siteMcp() {
  const headers = { ...JSON_TYPE, host: 'news.example:443', origin: 'https://news.example' };
  const call = (sessionId, body = '{}', method = 'POST') =>
    send(SITES.tls, '/.well-known/d3/mcp?private', {
      method,
      headers: { ...headers, 'mcp-session-id': sessionId, authorization: 'spoof', cookie: 'private' },
      body,
    });
  const id = tag();
  await send(SITES.tls, `/page?t=${id}`, { headers });
  check(
    'site MCP: the HTTPS install declares the relay',
    (await seen(id)).decisions[0]?.payload.supportsSiteMcp === true
  );

  const body = rpc('initialize', {}).padEnd(65536);
  const reply = await call('charset', body);
  const { relays } = await log();
  const first = relays[0];
  check(
    'site MCP: one authenticated call at the size limit',
    relays.length === 1 &&
      first.text === body &&
      first.headers.authorization === 'Bearer test-key' &&
      first.headers['x-d3-site-host'] === 'news.example' &&
      !first.headers.cookie
  );
  check(
    'site MCP: JSON and session, no private headers',
    reply.status === 200 &&
      reply.json?.result &&
      reply.headers['mcp-session-id'] === 'session' &&
      reply.headers['cache-control'] === 'no-store' &&
      !reply.headers['set-cookie'] &&
      !reply.headers['x-secret']
  );
  const rewritten = '/.well-known/d3/sub/../%6dcp?rewrite=1';
  for (const path of ['/.well-known/d3/mcp', rewritten]) {
    for (const framing of [{}, { 'transfer-encoding': 'chunked' }]) {
      const large = await send(SITES.tls, path, {
        method: 'POST',
        headers: { ...headers, ...framing },
        body: body + ' ',
      });
      check(
        `site MCP: refuse over 64 KiB on ${path} with ${framing['transfer-encoding'] ?? 'content-length'}`,
        large.status === 413 &&
          large.headers['cache-control'] === 'no-store' &&
          large.headers['content-type'] === 'application/json' &&
          large.json?.error?.code === -32000,
        large
      );
    }
  }

  check('site MCP: oversized requests stay local', (await log()).relays.length === 1);
  const closed = await call('session', 'private', 'DELETE');
  check(
    'site MCP: empty session close',
    closed.status === 204 && !closed.text && (await log()).relays[1]?.text === ''
  );
  const chunked = await send(SITES.tls, rewritten, {
    method: 'POST',
    headers: { ...headers, 'transfer-encoding': 'chunked' },
    body,
  });
  check(
    'site MCP: an at-limit chunked call survives a rewrite and reaches the relay intact',
    chunked.status === 200 && (await log()).relays[2]?.text === body,
    chunked.status
  );
  for (const scenario of ['redirect', 'html', 'hang']) {
    const refusal = await call(scenario);
    check(
      `site MCP: ${scenario} stays closed`,
      refusal.status === 503 && !refusal.text && refusal.headers['cache-control'] === 'no-store'
    );
  }
}

/** Requests to one host, which holds its own profile. */
const onHost =
  (host, port = SITES.include) =>
  (path, init = {}) =>
    send(port, path, { ...init, headers: { host, ...(init.headers ?? {}) } });

/** Sends each tagged path, then reads DNA's log once. */
async function sendAll(at, paths, init) {
  const sent = [];
  for (const path of paths) {
    const id = tag();
    sent.push({ id, res: await at(`${path}${path.includes('?') ? '&' : '?'}t=${id}`, init) });
  }

  await sleep(150);
  const { decisions } = await log();
  return sent.map(({ id, res }) => ({
    res,
    decisions: decisions.filter((d) => d.payload.url.includes(`t=${id}`)),
  }));
}

const reportsFor = async (host, path) =>
  (await log()).reports.filter((r) => r.report.host === host && r.report.path === path);

const CREDENTIALS = { 'x-api-key': 'k3y-value', cookie: 'session=s3cret-value; theme=dark' };
const HELD = { headers: ['x-api-key'], cookies: ['session', 'theme'] };
const sameNames = (held, want) =>
  JSON.stringify([held?.headers, held?.cookies]) === JSON.stringify([want.headers, want.cookies]);
const keptHome = (payload) =>
  payload !== undefined &&
  sameNames(payload.held, HELD) &&
  !/k3y-value|s3cret-value/.test(JSON.stringify(payload));
const sentAsAsked = (payload) =>
  payload?.headers['x-api-key'] === 'k3y-value' &&
  JSON.stringify(payload.cookies) === '{"session":"s3cret-value"}' &&
  sameNames(payload.held, { headers: [], cookies: ['theme'] });
const originGotAll = (res) =>
  res.json?.headers['x-api-key'] === CREDENTIALS['x-api-key'] &&
  res.json?.headers.cookie === CREDENTIALS.cookie;

async function heldValues() {
  const ask = async (host, scenario) => {
    const id = tag();
    const res = await onHost(host)(`/page?t=${id}&scenario=${scenario}`, { headers: CREDENTIALS });
    const payloads = (await seen(id)).decisions.map((d) => d.payload);
    check(
      `held values: the origin gets every one, on ${host} ${scenario}`,
      originGotAll(res),
      res.json?.headers
    );
    return payloads;
  };

  const plain = await ask('held.example', 'pass');
  check('held values: named, never sent by default', plain.length === 1 && keptHome(plain[0]), plain);

  const before = await ask('held-profile.example', 'profilevalues');
  const under = await ask('held-profile.example', 'pass');
  check(
    'held values: sent on every call once the profile names them, and not before',
    keptHome(before[0]) && under[0]?.profileId === 'p4' && sentAsAsked(under[0]),
    [before, under]
  );

  const asked = await ask('held-again.example', 'againvalues');
  check(
    'held values: sent on the one more call an again asks for them on',
    asked.length === 2 && keptHome(asked[0]) && sentAsAsked(asked[1]),
    asked
  );
  const after = await ask('held-again.example', 'pass');
  check('held values: and on no later one', after.length === 1 && keptHome(after[0]), after);
}

async function profiles() {
  // ── A profile, held per host ───────────────────────────────────────────────
  const host = 'profiled.example';
  const at = onHost(host);
  let id = tag();
  await at(`/premium/a?t=${id}&scenario=profile`);
  check(
    'profile: the first call holds no profile, so names none',
    (await seen(id)).decisions[0]?.payload.profileId === undefined
  );

  id = tag();
  let res = await at(`/premium/a?t=${id}`);
  let s = await seen(id);
  check(
    'profile: sends the id of the profile it holds on the next call',
    s.decisions[0]?.payload.profileId === 'p1' && res.headers['x-d3-edge'] === 'pass',
    s.decisions[0]?.payload.profileId
  );
  check(
    'profile: a rule drawing at 1 states no rate when the site samples nothing',
    s.decisions[0]?.sampleRate === undefined,
    s.decisions[0]?.sampleRate
  );

  id = tag();
  await send(SITES.include, `/premium/a?t=${id}`);
  check(
    'profile: held per host, so another host names none',
    (await seen(id)).decisions[0]?.payload.profileId === undefined
  );

  for (const spelled of ['Profiled.Example', 'profiled.example:8443', 'profiled.example.:8443']) {
    id = tag();
    res = await onHost(spelled)(`/.env?t=${id}`);
    s = await seen(id);
    check(
      `profile: ${spelled} is the host DNA read, so it holds that host's profile and evicts none`,
      res.status === 403 && res.headers['x-d3-edge'] === 'local-block' && s.decisions.length === 0,
      { status: res.status, n: s.decisions.length }
    );
  }

  // ── Block rules, answered here ────────────────────────────────────────────
  for (const [path, rule] of [
    ['/.env', 'env'],
    ['/notes.txt', 'txt'],
  ]) {
    id = tag();
    res = await at(`${path}?t=${id}`);
    s = await seen(id);
    check(
      `profile: blocks ${path} itself, a 403 naming the rule, with no call`,
      res.status === 403 &&
        res.json?.blocked === true &&
        res.json?.ruleId === rule &&
        res.headers['x-d3-edge'] === 'local-block' &&
        s.decisions.length === 0,
      { status: res.status, body: res.text, n: s.decisions.length }
    );
  }

  check('profile: a local block is never reported', (await reportsFor(host, '/.env')).length === 0);

  id = tag();
  res = await at(`/robots.txt?t=${id}`);
  s = await seen(id);
  check(
    'profile: never answers a well-known path locally',
    res.status === 200 && res.headers['x-d3-edge'] === 'pass' && s.decisions.length === 1,
    { status: res.status, n: s.decisions.length }
  );

  id = tag();
  res = await at(`/a/../.env?t=${id}`);
  check(
    'profile: reads the path the way DNA does, dot segments resolved',
    res.headers['x-d3-edge'] === 'local-block'
  );
  id = tag();
  res = await at(`/%2Eenv?t=${id}`);
  check('profile: an encoded path is left to DNA', res.headers['x-d3-edge'] !== 'local-block', res.headers);
  id = tag();
  res = await at(`/.env?t=${id}#x`);
  s = await seen(id);
  check(
    'profile: a raw # in the target reads no path, so no block applies and the call is made',
    res.headers['x-d3-edge'] !== 'local-block' && s.decisions.length === 1,
    { edge: res.headers['x-d3-edge'], n: s.decisions.length }
  );

  // ── Sample rules ──────────────────────────────────────────────────────────
  const coins = await sendAll(at, Array(12).fill('/coin'), {
    headers: { cookie: '__Host-d3person=p; site=1' },
  });
  const sent = coins.filter((c) => c.decisions.length === 1);
  const skipped = coins.filter((c) => c.decisions.length === 0);
  check(
    "profile: draws at a sample rule's rate and states it on the call",
    sent.length > 0 && skipped.length > 0 && sent.every((c) => c.decisions[0].sampleRate === '0.5'),
    { sent: sent.length, rates: sent.map((c) => c.decisions[0].sampleRate) }
  );
  check(
    'profile: a request left out reaches the origin with nothing of ours, tagged unsampled',
    skipped.every(
      (c) =>
        c.res.status === 200 &&
        c.res.json?.origin &&
        c.res.json.headers.cookie === 'site=1' &&
        c.res.headers['x-d3-edge'] === 'unsampled'
    ),
    skipped.map((c) => [c.res.status, c.res.headers['x-d3-edge'], c.res.json?.headers?.cookie])
  );
  check(
    'profile: a request left out is never reported',
    (await reportsFor(host, '/coin')).length === sent.length
  );

  const blog = await sendAll(at, ['/blog', '/blog', '/blog']);
  check(
    'profile: the empty match sets the rate for every other request',
    blog.filter((c) => c.decisions.length > 0).length <= 1,
    blog.map((c) => c.res.headers['x-d3-edge'])
  );

  // ── Credentials ───────────────────────────────────────────────────────────
  const paying = await sendAll(at, ['/blog', '/blog', '/blog'], { headers: { 'x-site-pay': '1' } });
  check(
    'profile: a request carrying a credential it names is never drawn out',
    paying.every((c) => c.decisions.length === 1 && c.res.headers['x-d3-edge'] === 'pass'),
    paying.map((c) => c.res.headers['x-d3-edge'])
  );
  res = await at(`/blog?t=${tag()}&scenario=error500`, { headers: { 'x-site-pay': '1' } });
  check(
    'profile: a request carrying a credential it names never fails open',
    res.status === 502 && res.headers['x-d3-edge'] === 'fail-closed',
    res.status
  );
  res = await at(`/contained/x?t=${tag()}`, { headers: { 'x-site-pay': '1' } });
  check(
    'profile: a request carrying a credential it names pays once M.access has raised',
    res.headers['x-test-paying'] === 'true',
    res.headers
  );
  res = await at(`/contained/x?t=${tag()}`);
  check('profile: one without it does not', res.headers['x-test-paying'] === 'false', res.headers);

  // ── The request body ──────────────────────────────────────────────────────
  const binary = Buffer.from(Array.from({ length: 96 * 1024 }, (_, i) => (i * 7) % 256));
  for (const [label, sentBody, type] of [
    ['a JSON body', Buffer.from('{"q":"x"}'), 'application/json'],
    ['a binary body nginx spooled to disk', binary, 'application/octet-stream'],
    [
      'a JSON body nginx spooled to disk',
      Buffer.from(JSON.stringify({ q: 'x'.repeat(40_000) })),
      'application/json',
    ],
    ['an empty body', Buffer.alloc(0), 'application/json'],
  ]) {
    id = tag();
    res = await at(`/premium/body?t=${id}`, {
      method: 'POST',
      headers: { 'content-type': type },
      body: sentBody,
    });
    s = await seen(id);
    const sentToDna = s.decisions[0]?.payload.body;
    check(
      `body: ${label} the profile asks for goes with the call, byte for byte`,
      sentToDna?.base64 === sentBody.toString('base64'),
      sentToDna
    );
    check(
      `body: the origin still gets ${label}`,
      res.status === 200 && res.json?.bodyBytes === sentBody.length,
      res.json?.bodyBytes
    );
  }

  id = tag();
  await at(`/premium/body?t=${id}`);
  s = await seen(id);
  check(
    'body: a request without one says so when asked',
    s.decisions[0]?.payload.body?.base64 === '',
    s.decisions[0]?.payload.body
  );

  id = tag();
  res = await at(`/premium/body?t=${id}`, { method: 'POST', body: Buffer.alloc(1_048_577, 1) });
  s = await seen(id);
  check(
    'body: one past 1 MiB is named as kept back, and the origin gets it whole',
    s.decisions[0]?.payload.body?.omitted === 'too-large' &&
      s.decisions[0].payload.body.base64 === undefined &&
      res.json?.bodyBytes === 1_048_577,
    { omitted: s.decisions[0]?.payload.body?.omitted, bytes: res.json?.bodyBytes }
  );

  id = tag();
  await at(`/premium/other?t=${id}`, { method: 'POST', headers: JSON_TYPE, body: '{"q":"x"}' });
  s = await seen(id);
  check(
    'body: none goes off the paths the profile names',
    s.decisions.length === 1 && !('body' in s.decisions[0].payload),
    s.decisions[0]?.payload.body
  );

  // ── The install from before the include never holds one ───────────────────
  id = tag();
  res = await onHost(host, SITES.legacy)(`/.env?t=${id}`);
  s = await seen(id);
  check(
    'profile: revision 1 never applies the host profile, nor names it',
    res.headers['x-d3-edge'] === 'pass' && s.decisions[0]?.payload.profileId === undefined,
    { edge: res.headers['x-d3-edge'], n: s.decisions.length }
  );

  // ── Dropped: on null, and on one this build cannot read ───────────────────
  for (const [scenario, label] of [
    ['profilenull', 'on profile: null'],
    ['profilebad', 'on a profile it cannot read'],
  ]) {
    const dropping = onHost(`${scenario}.example`);
    await dropping(`/premium/a?t=${tag()}&scenario=profile`);
    await dropping(`/premium/a?t=${tag()}&scenario=${scenario}`);
    id = tag();
    res = await dropping(`/.env?t=${id}`);
    s = await seen(id);
    check(
      `profile: drops the profile it holds ${label}`,
      res.headers['x-d3-edge'] === 'pass' && s.decisions[0]?.payload.profileId === undefined,
      { edge: res.headers['x-d3-edge'], profileId: s.decisions[0]?.payload.profileId }
    );
  }

  // ── Again ─────────────────────────────────────────────────────────────────
  id = tag();
  res = await onHost('again.example')(`/again?t=${id}&scenario=again`, {
    method: 'POST',
    headers: JSON_TYPE,
    body: '{"q":"x"}',
  });
  s = await seen(id);
  const [first, second] = s.decisions.map((d) => d.payload);
  check(
    'again: calls once more under the profile the answer carried, as the same request',
    s.decisions.length === 2 &&
      first.requestId === second.requestId &&
      first.profileId === undefined &&
      first.body === undefined &&
      first.again === undefined &&
      second.again === true &&
      second.profileId === 'p2' &&
      second.body?.base64 === btoa('{"q":"x"}'),
    s.decisions.map((d) => [d.payload.profileId, d.payload.body])
  );
  check(
    'again: the second answer decides',
    res.status === 200 && res.headers['x-d3-edge'] === 'pass',
    res.headers
  );

  id = tag();
  res = await onHost('again-body.example')(`/page?t=${id}&scenario=againbody`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: binary,
  });
  s = await seen(id);
  check(
    'again: sends a body only once the answer asks for it, from disk too',
    s.decisions.length === 2 &&
      !('body' in s.decisions[0].payload) &&
      s.decisions[1].payload.body?.base64 === binary.toString('base64'),
    s.decisions.map((d) => String(d.payload.body?.base64).slice(0, 40))
  );
  check('again: the origin still gets that body', res.json?.bodyBytes === binary.length, res.json?.bodyBytes);

  id = tag();
  res = await onHost('again-twice.example')(`/page?t=${id}&scenario=againtwice`);
  s = await seen(id);
  check(
    'again: a second again in a row is a failed call',
    s.decisions.length === 2 && res.headers['x-d3-edge'] === 'fail-open',
    { n: s.decisions.length, edge: res.headers['x-d3-edge'] }
  );
  check('again: that failed call is reported as fail-open', s.reports[0]?.mode === 'fail-open', s.reports);

  id = tag();
  res = await onHost('again-paying.example')(`/page?t=${id}&scenario=againpaying`, {
    headers: { 'x-site-pay': '1' },
  });
  s = await seen(id);
  check(
    'again: a credential the new profile names makes the request paying, so it never falls open',
    s.decisions.length === 2 && res.status === 502 && res.json?.error === 'payment_unavailable',
    { n: s.decisions.length, status: res.status, edge: res.headers['x-d3-edge'] }
  );
}

const outcomesOf = (report, phase) =>
  report?.steps?.filter((step) => step.phase === phase).map((step) => step.outcome);

async function plans() {
  for (const [label, port] of [
    ['', SITES.include],
    [', after an internal redirect', SITES.tryFiles],
  ]) {
    const id = tag();
    const res = await send(port, `/pages/plain?t=${id}&scenario=steps`);
    const { reports } = await seen(id);
    check(
      `steps: set, append and remove run on the origin's answer${label}`,
      res.status === 200 &&
        res.headers['x-robots-tag'] === 'noai' &&
        res.headers.link === '</style.css>; rel=preload, </.well-known/poppy.json>; rel="alternate"' &&
        res.headers['x-powered-by'] === undefined &&
        res.headers['x-d3-edge'] === 'pass',
      res.headers
    );
    check(
      `steps: a condition that fails skips its step alone${label}`,
      res.headers['x-on-404'] === undefined && res.headers['cache-control'] === 'public, max-age=5',
      res.headers
    );
    check(
      `steps: the site's security headers stay its own${label}`,
      res.headers['content-security-policy'] === "default-src 'self'",
      res.headers
    );
    check(
      `steps: the report names each step's outcome${label}`,
      JSON.stringify(outcomesOf(reports[0], 'response')) ===
        '["applied","applied","applied","skipped","applied","unsupported"]' &&
        reports[0].steps[1].index === 1,
      reports
    );
  }

  let res = await send(SITES.include, `/pages/missing?t=${tag()}&scenario=steps`);
  check(
    'steps: a condition reads the status the origin answered',
    res.status === 404 && res.headers['x-on-404'] === '1',
    res.headers
  );

  res = await send(SITES.include, `/pages/plain?t=${tag()}&scenario=stepspaid`);
  check(
    'steps: ours come after them, so a paid page stays private whatever caching a step set',
    res.headers['cache-control'] === 'private, max-age=5' && res.headers['payment-receipt'] === 'receipt-1',
    res.headers
  );

  let id = tag();
  await send(SITES.include, `/pages/plain?t=${id}&scenario=stepsquiet`);
  let s = await seen(id);
  check(
    'steps: no outcome is reported unless the plan asks',
    s.reports.length === 1 && !('steps' in s.reports[0]),
    s.reports
  );

  id = tag();
  res = await send(SITES.include, `/pages/plain?t=${id}&scenario=stepsmust`);
  s = await seen(id);
  check(
    'must: a required step this build cannot run is a 502 with the receipt, and the origin is not called',
    res.status === 502 &&
      res.json?.error === 'step_unavailable' &&
      res.headers['x-d3-edge'] === 'fail-closed' &&
      res.headers['payment-receipt'] === 'receipt-1' &&
      headerValues(res, 'set-cookie').some((c) => c.startsWith('__Host-d3pay=')) &&
      res.headers['cache-control'] === 'no-store' &&
      s.reports[0]?.originLatencyMs === undefined,
    { status: res.status, h: res.headers, reports: s.reports }
  );
  check(
    'must: that 502 reports every step',
    s.reports[0]?.mode === 'fail-closed' &&
      s.reports[0].steps?.length === 7 &&
      s.reports[0].steps[0].outcome === 'unsupported' &&
      s.reports[0].steps[1].outcome === 'skipped',
    s.reports
  );

  id = tag();
  res = await send(SITES.include, `/page?t=${id}&scenario=planrefused`, {
    headers: { cookie: '__Host-d3person=p; site=1' },
  });
  s = await seen(id);
  check(
    'plan: one it cannot read is a failed call, so the page falls open with the receipt',
    res.status === 200 &&
      res.json?.origin &&
      res.headers['x-d3-edge'] === 'fail-open' &&
      res.headers['payment-receipt'] === 'receipt-1' &&
      /^private/.test(res.headers['cache-control']) &&
      res.json.headers.cookie === 'site=1' &&
      s.reports[0]?.mode === 'fail-open',
    { h: res.headers, origin: res.json?.headers, reports: s.reports }
  );
  res = await send(SITES.include, `/page?t=${tag()}&scenario=planrefused`, {
    headers: { cookie: `__Host-d3pay=${session}` },
  });
  check(
    'plan: one it cannot read never serves a paying request the page, and keeps its receipt',
    res.status === 502 &&
      res.json?.error === 'payment_unavailable' &&
      res.headers['payment-receipt'] === 'receipt-1',
    { status: res.status, h: res.headers }
  );

  id = tag();
  res = await send(SITES.legacy, `/page?t=${id}&scenario=stepsmust`);
  check(
    'plan: revision 1, which has no response half, never reads one',
    res.status === 200 && res.json?.origin && res.headers['x-d3-edge'] === 'pass',
    res.headers
  );
}

/** When the first bytes and the end of an answer arrived, and whether it ended whole. */
function arrival(port, path, options = {}) {
  return new Promise((resolve, reject) => {
    const began = Date.now();
    const req = request({ host: '127.0.0.1', port, path, ...options }, (res) => {
      let firstAt;
      const chunks = [];
      res.on('data', (chunk) => {
        firstAt ??= Date.now() - began;
        chunks.push(chunk);
      });
      res.on('error', () => undefined);
      res.on('close', () => {
        const bytes = Buffer.concat(chunks);
        const endAt = Date.now() - began;
        const { headers, complete: whole } = res;
        resolve({ firstAt, endAt, whole, headers, bytes, text: bytes.toString(), reused: req.reusedSocket });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

const relayedFor = async (id) =>
  (await log()).relayed.filter((r) => r.headers['x-d3-uri'].includes(`t=${id}`));

async function requestSteps() {
  const visit = {
    headers: {
      'x-dna-agent': 'forged',
      X_Dna_Agent: 'forged',
      'x-tag': 'a',
      'x-debug': '1',
      cookie: '__Host-d3person=pass1; tracking=1; site=%20x',
      'payment-authorization': 'Payment k',
      'x-forwarded-for': '198.51.100.1',
    },
  };
  const path = (id, scenario) => `/a%20b?x=%2F&utm%5Fsource=ad&t=${id}&scenario=${scenario}&utm_source=2`;
  const hasEdits = (headers) =>
    headers['x-dna-agent'] === 'GPTBot' && headers['x-tag'] === 'a, b' && headers['x-debug'] === undefined;

  for (const [label, port] of [
    ['', SITES.include],
    [', after an internal redirect', SITES.tryFiles],
  ]) {
    const id = tag();
    const res = await send(port, path(id, 'request'), visit);
    const { reports } = await seen(id);
    const got = res.json?.headers ?? {};
    check(
      `request steps: the origin gets each header, cookie and query edit${label}`,
      hasEdits(got) &&
        got.x_dna_agent === undefined &&
        got.cookie === 'site=%20x' &&
        res.json.url === `/a%20b?x=%2F&t=${id}&scenario=request`,
      res.json
    );
    check(
      `request steps: still no credential of ours at the origin${label}`,
      got['payment-authorization'] === undefined && !/__Host-d3/.test(got.cookie),
      got
    );
    check(
      `request steps: a protected header stays the visitor's, and is reported unsupported${label}`,
      got['x-forwarded-for'] === '198.51.100.1' &&
        JSON.stringify(outcomesOf(reports[0], 'request')) ===
          '["applied","applied","applied","applied","applied","unsupported"]',
      { got, reports }
    );
  }

  let res = await send(SITES.include, `/a?utm_source=1&t=${tag()}&scenario=request`);
  check(
    'request steps: a request with nothing to remove still passes',
    res.json?.headers.cookie === undefined
  );

  let id = tag();
  res = await send(SITES.include, path(id, 'requestrelay'), visit);
  const [relayed] = await relayedFor(id);
  check(
    'request steps: a relay in the same plan gets the edited request, our credentials kept',
    res.headers['x-d3-edge'] === 'relay' &&
      hasEdits(relayed.headers) &&
      relayed.headers['x-d3-uri'] === `/a%20b?x=%2F&t=${id}&scenario=requestrelay` &&
      relayed.headers['payment-authorization'] === 'Payment k' &&
      relayed.headers['d3pay-person'] === 'pass1',
    relayed
  );

  id = tag();
  res = await send(SITES.include, path(id, 'requestfailed'), visit);
  check(
    'request steps: the origin after a failed relay gets the edits once',
    res.headers['x-d3-edge'] === 'fail-open' &&
      hasEdits(res.json?.headers ?? {}) &&
      res.json.headers['payment-authorization'] === undefined,
    res.json
  );
}

async function pageEdits() {
  const tags = (port) => ({
    headEnd: `<script src="http://127.0.0.1:${port}/.well-known/d3/tag.js" async></script>`,
    bodyStart: '<script type="application/ld+json">{"a":"\\u003c/script\\u003e"}</script>',
    bodyEnd: '<meta name="dna" content="1">',
  });
  const page = (port, head = '<title>t</title>') => {
    const { headEnd, bodyStart, bodyEnd } = tags(port);
    return `<html><head>${head}${headEnd}</head><body>${bodyStart}<p>hi</p>${bodyEnd}</body></html>`;
  };

  for (const [label, port] of [
    ['', SITES.include],
    [', after an internal redirect', SITES.tryFiles],
  ]) {
    const id = tag();
    const res = await send(port, `/pages/described?t=${id}&scenario=insert`);
    const { reports } = await seen(id);
    check(`insert: each tag at its place on the page${label}`, res.text === page(port), res.text);
    check(
      `insert: the headers that described the old bytes go, one a step set too${label}`,
      ['content-length', 'etag', 'content-digest'].every((name) => res.headers[name] === undefined) &&
        res.headers['x-d3-edge'] === 'pass',
      res.headers
    );
    check(
      `insert: every tag is reported applied${label}`,
      JSON.stringify(outcomesOf(reports[0], 'response')) === '["applied","applied","applied","applied"]',
      reports
    );
  }

  const zipped = await arrival(SITES.include, `/pages/described?t=${tag()}&scenario=insert`, {
    headers: { 'accept-encoding': 'gzip' },
  });
  check(
    'insert: the origin is asked for an uncompressed page, and nginx still compresses it for the visitor',
    zipped.headers['x-seen-accept-encoding'] === 'none' &&
      zipped.headers['content-encoding'] === 'gzip' &&
      gunzipSync(zipped.bytes).toString() === page(SITES.include),
    zipped.headers
  );
  let res = await send(SITES.include, `/pages/described?t=${tag()}&scenario=steps`, {
    headers: { 'accept-encoding': 'gzip' },
  });
  check(
    'insert: a plan with no tag to add leaves the encoding asked for as it was',
    res.headers['x-seen-accept-encoding'] === 'gzip',
    res.headers
  );

  const slow = await arrival(SITES.include, `/pages/slow?t=${tag()}&scenario=insert`);
  check(
    'insert: a slow page still streams, its closing tag split between chunks',
    slow.firstAt < 400 && slow.endAt >= 950 && slow.whole && slow.text === page(SITES.include),
    { firstAt: slow.firstAt, endAt: slow.endAt, text: slow.text }
  );

  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  const path = () => `/pages/described?t=${tag()}&scenario=insert`;
  await arrival(SITES.include, path(), { agent });
  const again = await arrival(SITES.include, path(), { agent });
  agent.destroy();
  check(
    'insert: the connection is kept for the next page',
    again.reused && again.text === page(SITES.include),
    again.text
  );

  res = await send(SITES.include, `/pages/large?t=${tag()}&scenario=insert`);
  const { headEnd, bodyStart, bodyEnd } = tags(SITES.include);
  const paragraphs = "<p class='a>b'>text</p>".repeat(150_000);
  check(
    'insert: a page of 3 MB arrives whole, with its tags',
    res.text === `<html><head>${headEnd}</head><body>${bodyStart}${paragraphs}${bodyEnd}</body></html>`,
    res.text.length
  );

  res = await send(SITES.tryFiles, `/static.html?t=${tag()}&scenario=insert`);
  check(
    'insert: a file nginx serves itself is edited too',
    res.status === 200 && res.headers['content-length'] === undefined && res.text.includes('static'),
    res.text
  );

  for (const [what, url, init] of [
    ['a HEAD', '/pages/described', { method: 'HEAD' }],
    ['a compressed page', '/pages/encoded', {}],
    ['another type', '/page', {}],
  ]) {
    const id = tag();
    res = await send(SITES.include, `${url}?t=${id}&scenario=insert`, init);
    const { reports } = await seen(id);
    check(
      `insert: ${what} is left alone, required or not`,
      res.status === 200 &&
        !res.text.includes('d3/tag.js') &&
        JSON.stringify(outcomesOf(reports[0], 'response')) === '["applied","skipped","skipped","skipped"]',
      { text: res.text, reports }
    );
  }

  res = await send(SITES.include, `/pages/plain?t=${tag()}&scenario=insertpaid`);
  check(
    'insert: a paid page gets the tags and its receipt, kept from shared caches',
    res.text === page(SITES.include) &&
      res.headers['payment-receipt'] === 'receipt-1' &&
      res.headers['cache-control'] === 'private, max-age=60',
    res.headers
  );

  res = await send(SITES.include, `/pages/own-body?t=${tag()}&scenario=insert`);
  await sleep(150);
  check(
    'insert: a location with its own body filter serves its page as it was, and is named in the error log',
    res.text === '<head></head>' &&
      /\/pages\/own-body runs its own body_filter_by_lua/.test(readFileSync(process.env.ERROR_LOG, 'utf8')),
    res.text
  );
}

async function planRelays() {
  // ── A plan's relay, in place of the origin ────────────────────────────────
  let id = tag();
  let res = await send(SITES.include, `/page?t=${id}&scenario=relay`, {
    headers: {
      cookie: `sid=private; __Host-d3person=pass1`,
      authorization: 'Bearer site-token',
      'x-api-key': 'k3y',
      'x-internal-token': 'keep-home',
      'x-d3-host': 'evil.example',
      'x-custom': 'c',
    },
  });
  let s = await seen(id);
  let [relayed] = await relayedFor(id);
  check(
    "relay: DNA's answer is served whole, tagged relay, without the marker",
    res.status === 200 &&
      res.text === '# From DNA\n' &&
      res.headers['content-type'] === 'text/markdown' &&
      res.headers['x-d3-edge'] === 'relay' &&
      res.headers['x-d3-relay'] === undefined &&
      res.headers['x-d3-ref'] === undefined &&
      headerValues(res, 'set-cookie').length === 2,
    { h: res.headers, t: res.text }
  );
  check(
    'relay: no response step runs on it, and the report says so',
    res.headers['x-robots-tag'] === undefined &&
      s.reports[0]?.mode === 'relay' &&
      s.reports[0].originLatencyMs === undefined &&
      JSON.stringify(outcomesOf(s.reports[0], 'request')) === '["applied"]' &&
      outcomesOf(s.reports[0], 'response')[0] === 'skipped',
    s.reports
  );
  check(
    "relay: DNA gets the visitor's request under our key, and none of the site's credentials",
    relayed?.method === 'GET' &&
      relayed.headers.authorization === 'Bearer test-key' &&
      relayed.headers['x-d3-relay-service'] === 'markdown' &&
      relayed.headers['x-d3-host'] === '127.0.0.1:8120' &&
      relayed.headers['x-d3-uri'] === `/page?t=${id}&scenario=relay` &&
      typeof relayed.headers['x-d3-real-ip'] === 'string' &&
      relayed.headers['d3pay-person'] === 'pass1' &&
      relayed.headers['x-custom'] === 'c' &&
      relayed.headers.cookie === undefined &&
      relayed.headers['x-api-key'] === undefined &&
      relayed.headers['x-internal-token'] === undefined &&
      relayed.headers['user-agent'] === '',
    relayed
  );

  res = await send(SITES.include, `/page?t=${tag()}&scenario=relaypaid`);
  check(
    "relay: the receipt and our cookie go beside DNA's own, kept from shared caches",
    res.headers['payment-receipt'] === 'receipt-1' &&
      headerValues(res, 'set-cookie').length === 3 &&
      res.headers['cache-control'] === 'private, max-age=60' &&
      res.headers['x-d3-edge'] === 'relay',
    res.headers
  );

  res = await send(SITES.include, `/page?t=${tag()}&scenario=relaynotype`);
  check(
    'relay: an error DNA marks as served is its answer, with no type of our own',
    res.status === 404 &&
      res.text === '' &&
      res.headers['content-type'] === undefined &&
      res.headers['x-d3-edge'] === 'relay',
    res.headers
  );

  for (const size of [9, 5_000_000]) {
    const body = Buffer.alloc(size, 'upload ');
    id = tag();
    res = await send(SITES.include, `/page?t=${id}&scenario=relay`, { method: 'POST', body });
    const sent = await relayedFor(id);
    check(
      `relay: a ${size} byte body goes to DNA once, byte for byte`,
      res.headers['x-d3-edge'] === 'relay' &&
        sent.length === 1 &&
        sent[0].method === 'POST' &&
        sent[0].bytes === size &&
        sent[0].sha256 === createHash('sha256').update(body).digest('hex'),
      sent
    );
  }

  res = await send(SITES.include, `/page?t=${tag()}&scenario=relay`, { method: 'HEAD' });
  check('relay: a HEAD gets the headers alone', res.status === 200 && res.headers['x-d3-edge'] === 'relay');

  const slow = await arrival(SITES.include, `/page?t=${tag()}&scenario=relayslow`);
  check(
    'relay: the answer streams as DNA sends it',
    slow.firstAt < 800 && slow.endAt >= 950 && slow.whole && slow.text === 'first\nlast\n',
    slow
  );
  const cut = await arrival(SITES.include, `/page?t=${tag()}&scenario=relaycut`);
  check(
    'relay: an answer that breaks off never looks whole, and the origin adds nothing to it',
    !cut.whole && cut.text === 'first\n',
    cut
  );

  // ── A relay that is not served ────────────────────────────────────────────
  for (const scenario of ['relayrefuse', 'relayunmarked', 'relayhang']) {
    id = tag();
    res = await send(SITES.include, `/page?t=${id}&scenario=${scenario}`, {
      headers: { cookie: '__Host-d3person=p; site=1' },
    });
    s = await seen(id);
    check(
      `relay: ${scenario} falls back to the origin on a GET, tagged fail-open, no credential at the origin`,
      res.status === 200 &&
        res.json?.origin &&
        res.json.headers.cookie === 'site=1' &&
        res.headers['x-d3-edge'] === 'fail-open' &&
        s.reports[0]?.mode === 'fail-open' &&
        JSON.stringify(outcomesOf(s.reports[0], 'request')) === '["failed"]',
      { h: res.headers, reports: s.reports }
    );
    id = tag();
    res = await send(SITES.include, `/page?t=${id}&scenario=${scenario}`, { method: 'POST', body: 'once' });
    s = await seen(id);
    check(
      `relay: ${scenario} on a POST is a 502, since its body is already sent`,
      res.status === 502 &&
        res.json?.error === 'relay_unavailable' &&
        res.headers['x-d3-edge'] === 'fail-closed' &&
        s.reports[0]?.originLatencyMs === undefined,
      { status: res.status, reports: s.reports }
    );
  }

  res = await send(SITES.include, `/page?t=${tag()}&scenario=relayrefuse`);
  check(
    "relay: the origin's answer after a failed one gets the plan's steps and the receipt",
    res.headers['x-robots-tag'] === 'noai' && res.headers['payment-receipt'] === 'receipt-1',
    res.headers
  );
  res = await send(SITES.include, `/page?t=${tag()}&scenario=relaystrict`);
  check(
    'relay: a failed one under onFail error is a 502 with the receipt',
    res.status === 502 &&
      res.json?.error === 'relay_unavailable' &&
      res.headers['payment-receipt'] === 'receipt-1' &&
      res.headers['cache-control'] === 'no-store',
    res.headers
  );
}

async function ruleRelays() {
  // ── A profile rule's relay, with no call ──────────────────────────────────
  const at = onHost('relay-rule.example');
  await at(`/x?t=${tag()}&scenario=relayprofile`);
  let id = tag();
  let res = await at(`/docs/a?t=${id}`);
  let s = await seen(id);
  check(
    'relay rule: answers from DNA with no decision call and no report',
    res.text === '# From DNA\n' && res.headers['x-d3-edge'] === 'relay' && s.decisions.length === 0,
    { h: res.headers, n: s.decisions.length }
  );
  id = tag();
  res = await at(`/robots.txt?t=${id}`);
  s = await seen(id);
  check(
    'relay rule: never answers for a well-known page',
    res.json?.origin && s.decisions.length === 1 && (await relayedFor(id)).length === 0,
    res.headers
  );

  id = tag();
  res = await at(`/due/a?t=${id}`);
  s = await seen(id);
  check(
    'relay rule: gives way to the call once a minute',
    s.decisions.length === 1 && res.headers['x-d3-edge'] === 'pass',
    { n: s.decisions.length, edge: res.headers['x-d3-edge'] }
  );
  id = tag();
  res = await at(`/due/a?t=${id}&scenario=error500`);
  s = await seen(id);
  check(
    'relay rule: answers itself when that call fails, unreported',
    s.decisions.length === 1 && res.headers['x-d3-edge'] === 'relay' && s.reports.length === 0,
    { n: s.decisions.length, h: res.headers, reports: s.reports }
  );

  // ── One that fails, and the pause it starts ───────────────────────────────
  id = tag();
  res = await at(`/gone/a?t=${id}`, { headers: { cookie: '__Host-d3person=p; site=1' } });
  s = await seen(id);
  check(
    'relay rule: a failed one falls back to the origin, with nothing of ours on the request',
    res.json?.headers.cookie === 'site=1' &&
      res.headers['x-d3-edge'] === 'fail-open' &&
      s.decisions.length === 0,
    { h: res.headers, origin: res.json?.headers }
  );
  id = tag();
  res = await at(`/docs/a?t=${id}`);
  s = await seen(id);
  check(
    "relay rule: a failed one pauses the host's relay rules, so the next request takes the call",
    res.headers['x-d3-edge'] === 'pass' && s.decisions.length === 1 && (await relayedFor(id)).length === 0,
    { n: s.decisions.length, edge: res.headers['x-d3-edge'] }
  );

  for (const [label, headers, status] of [
    ['serves the origin when that call fails too', {}, 200],
    ['never serves a paying request the page then', { cookie: `__Host-d3pay=${session}` }, 502],
  ]) {
    const due = onHost(`relay-due-${status}.example`);
    await due(`/x?t=${tag()}&scenario=relayprofile`);
    id = tag();
    res = await due(`/due/gone?t=${id}&scenario=error500`, { headers });
    check(
      `relay rule: a failed one ${label}`,
      res.status === status &&
        res.headers['x-d3-edge'] === (status === 200 ? 'fail-open' : 'fail-closed') &&
        (await relayedFor(id)).length === 1,
      { status: res.status, h: res.headers }
    );
  }

  const strict = onHost('relay-strict.example');
  await strict(`/x?t=${tag()}&scenario=relayprofile`);
  res = await strict(`/strict?t=${tag()}`);
  check(
    'relay rule: a failed one under onFail error is a 502',
    res.status === 502 &&
      res.json?.error === 'relay_unavailable' &&
      res.headers['x-d3-edge'] === 'fail-closed',
    { status: res.status, h: res.headers }
  );

  const posted = onHost('relay-post.example');
  await posted(`/x?t=${tag()}&scenario=relayprofile`);
  id = tag();
  res = await posted(`/gone/a?t=${id}`, { method: 'POST', body: 'once' });
  check(
    'relay rule: a failed POST is a 502, never sent on to the origin',
    res.status === 502 && (await relayedFor(id)).length === 1,
    res.status
  );

  const smuggled = onHost('relay-smuggled.example');
  await smuggled(`/x?t=${tag()}&scenario=relayprofile`);
  res = await smuggled(`/gone/a?t=${tag()}`, {
    headers: JSON_TYPE,
    body: rpc('tools/call', { name: 'a', arguments: { dna_account_key: 'k' } }),
  });
  check(
    'relay rule: a failed one never hands the origin a call holding our key',
    res.status === 400 && res.json?.error === 'mcp_call_unreadable',
    { status: res.status, t: res.text }
  );
}

// DNA_SAMPLE_RATE=0.001, DNA_LOCAL_RULES=false, DNA_SEND_BODY off, and an x-api-key and a session always sent:
// what the site set itself, over the profile.
async function site() {
  const relayedBefore = (await log()).relayed.length;
  const host = 'site-keeps.example';
  const at = onHost(host);
  let id = tag();
  await at(`/premium/a?t=${id}&scenario=profile`, { headers: { 'signature-input': 'sig=()' } });
  let s = await seen(id);
  check(
    'site: a signed request is never drawn out, and states rate 1',
    s.decisions.length === 1 && s.decisions[0].sampleRate === '1',
    s.decisions.map((d) => d.sampleRate)
  );

  const fresh = await sendAll(onHost('site-fresh.example'), ['/blog', '/blog', '/blog', '/blog']);
  check(
    'site: the first request on a host it holds nothing for takes the call at rate 1, whatever the draw says',
    fresh[0].decisions.length === 1 && fresh[0].decisions[0].sampleRate === '1',
    fresh.map((c) => c.decisions.map((d) => d.sampleRate))
  );
  check(
    'site: and the rest of that minute is drawn as before',
    fresh.slice(1).some((c) => c.decisions.length === 0 && c.res.headers['x-d3-edge'] === 'unsampled'),
    fresh.map((c) => c.res.headers['x-d3-edge'])
  );

  const priced = await sendAll(at, ['/premium/a', '/premium/b', '/premium/c']);
  check(
    "site: keeps a priced path out of the site's own draw",
    priced.every(
      (c) =>
        c.decisions.length === 1 &&
        c.decisions[0].sampleRate === '1' &&
        c.decisions[0].payload.profileId === 'p1'
    ),
    priced.map((c) => c.decisions.map((d) => d.sampleRate))
  );

  const encoded = await sendAll(at, ['/premium/%61', '/premium;x=1', '/premium/%61']);
  check(
    "site: an unreadable path is drawn at the profile's highest rate, not the site's own",
    encoded.every((c) => c.decisions.length === 1 && c.decisions[0].sampleRate === '1'),
    encoded.map((c) => c.decisions.map((d) => d.sampleRate))
  );

  const blocked = await sendAll(at, ['/.env', '/.env', '/.env']);
  check(
    'site: ignores block rules under DNA_LOCAL_RULES=false',
    blocked.every((c) => c.res.status === 200 && c.res.headers['x-d3-edge'] !== 'local-block'),
    blocked.map((c) => c.res.headers['x-d3-edge'])
  );

  // ── DNA_RELAY=false ───────────────────────────────────────────────────────
  const paying = { cookie: `__Host-d3pay=${session}` };
  id = tag();
  let off = await send(SITES.include, `/page?t=${id}&scenario=relay`, {
    method: 'POST',
    headers: paying,
    body: 'kept',
  });
  s = await seen(id);
  check(
    "site: DNA_RELAY=false sends a plan's relay to the origin, whatever the method",
    off.json?.body === 'kept' &&
      off.headers['x-d3-edge'] === 'pass' &&
      off.headers['x-robots-tag'] === 'noai' &&
      JSON.stringify(outcomesOf(s.reports[0], 'request')) === '["unsupported"]' &&
      (await log()).relayed.length === relayedBefore,
    { h: off.headers, reports: s.reports }
  );
  off = await send(SITES.include, `/page?t=${tag()}&scenario=relaystrict`, { headers: paying });
  check(
    'site: and answers 502 where the plan allows no origin',
    off.status === 502 && off.json?.error === 'relay_unavailable',
    off.status
  );
  const ruled = onHost('site-relay.example');
  await ruled(`/x?t=${tag()}&scenario=relayprofile`, { headers: paying });
  off = await ruled(`/docs/a?t=${tag()}`, { headers: paying });
  check(
    'site: and ignores relay rules',
    off.headers['x-d3-edge'] === 'pass' && (await log()).relayed.length === relayedBefore,
    off.headers
  );

  const blog = await sendAll(at, ['/blog', '/blog', '/blog']);
  check(
    'site: its own rate wins over a sample rule that would not raise it',
    blog.filter((c) => c.decisions.length > 0).length <= 1,
    blog.map((c) => c.res.headers['x-d3-edge'])
  );

  for (const [label, ask] of [
    ['the profile asks', (path) => at(`/premium/body?${path}`, { method: 'POST', body: 'private' })],
    [
      'an again asks',
      (path) => at(`/premium/a?${path}&scenario=againbody`, { method: 'POST', body: 'private' }),
    ],
    ['nothing asks', (path) => at(`/premium/a?${path}`)],
  ]) {
    id = tag();
    const kept = await ask(`t=${id}`);
    s = await seen(id);
    check(
      `site: DNA_SEND_BODY off keeps the body back and says so when ${label}`,
      s.decisions.length === (label === 'an again asks' ? 2 : 1) &&
        s.decisions.every((d) => JSON.stringify(d.payload.body) === '{"omitted":"site"}') &&
        kept.json?.body === (label === 'nothing asks' ? '' : 'private'),
      { bodies: s.decisions.map((d) => d.payload.body), origin: kept.json?.body }
    );
  }

  id = tag();
  const res = await send(SITES.include, `/.well-known/d3/pay?t=${id}`, {
    headers: { ...CREDENTIALS, cookie: `${CREDENTIALS.cookie}; sid=private` },
  });
  s = await seen(id);
  check(
    "site: DNA's own paths are never drawn out",
    s.decisions.length === 1 && res.headers['x-d3-edge'] !== 'unsampled',
    { n: s.decisions.length, edge: res.headers['x-d3-edge'] }
  );
  check(
    'site: the values it chose to send go on every call, but one it also excludes',
    sentAsAsked(s.decisions[0]?.payload),
    s.decisions[0]?.payload
  );
}

async function live() {
  // ── A pass, and what crossed to DNA ────────────────────────────────────────
  let id = tag();
  let res = await send(SITES.include, `/page?t=${id}`, {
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
    'pass: the page, tagged pass',
    res.status === 200 && res.json?.origin && res.headers['x-d3-edge'] === 'pass',
    res.headers
  );
  check('pass: the marker never reaches the visitor', res.headers['x-d3-ref'] === undefined, res.headers);
  check(
    'pass: one decision, revision 3',
    s.decisions.length === 1 && p.adapterSet === 3 && p.headerSet === 2,
    s.decisions.length
  );
  check('pass: no relay on HTTP', p.supportsSiteMcp === undefined);
  check('pass: the key as a bearer', s.decisions[0]?.auth === 'Bearer test-key');
  check(
    "pass: names this install, never the visitor's dna-adapter",
    s.decisions[0]?.adapter === 'openresty:1.8.0',
    s.decisions[0]?.adapter
  );
  check(
    'pass: every header but authorization and the excluded',
    p.headers?.['x-custom'] === 'c' && !p.headers?.authorization && !p.headers?.['x-internal-token'],
    p.headers
  );
  check(
    'pass: the site cookies but sid and ours',
    JSON.stringify(p.cookies) === '{}' && sameNames(p.held, { headers: [], cookies: ['theme'] }),
    { cookies: p.cookies, held: p.held }
  );
  check(
    'pass: our cookies on their own headers',
    p.headers?.['d3pay-session'] === session && p.headers?.['d3pay-person'] === 'pass1',
    p.headers
  );
  // One cookie a request: nginx refuses a header line past 8k, and both at the cap make one.
  const forwardedAt = async (length) => {
    const forwarded = {};
    for (const [cookie, header] of [
      ['__Host-d3pay', 'd3pay-session'],
      ['__Host-d3person', 'd3pay-person'],
    ]) {
      const sent = tag();
      await send(SITES.include, `/page?t=${sent}`, {
        headers: { cookie: `${cookie}=${'c'.repeat(length)}` },
      });
      const payload = (await seen(sent)).decisions[0]?.payload;
      forwarded[header] = payload === undefined ? 'no decision' : payload.headers[header];
    }

    return forwarded;
  };

  const atCap = await forwardedAt(4096);
  check(
    'pass: our cookies up to 4096 characters each',
    atCap['d3pay-session']?.length === 4096 && atCap['d3pay-person']?.length === 4096,
    atCap
  );
  const pastCap = await forwardedAt(4097);
  check(
    'pass: neither of our cookies past 4096',
    pastCap['d3pay-session'] === undefined && pastCap['d3pay-person'] === undefined,
    pastCap
  );
  check(
    'pass: the exclusions echoed',
    JSON.stringify(p.excluded?.headers) === '["x-internal-token"]' &&
      JSON.stringify(p.excluded?.cookies) === '["sid"]',
    p.excluded
  );
  check(
    'pass: the origin gets the verdict, not the credentials',
    res.json?.headers['x-d3-tier'] === 'claimed' && !/__Host-d3/.test(res.json?.headers.cookie ?? ''),
    res.json?.headers
  );
  check(
    'pass: the origin keeps the site cookies and its own bearer',
    /sid=private/.test(res.json?.headers.cookie ?? '') &&
      res.json?.headers.authorization === 'Bearer site-token'
  );
  check(
    'pass: one report, after',
    s.reports.length === 1 &&
      s.reports[0].mode === 'pass' &&
      s.reports[0].status === 200 &&
      typeof s.reports[0].originLatencyMs === 'number',
    s.reports
  );
  check(
    'pass: the report names the request',
    s.reports[0]?.path === '/page' &&
      s.reports[0]?.method === 'GET' &&
      s.reports[0]?.host === '127.0.0.1:8120',
    s.reports[0]
  );

  // ── The verdict to the upstream, only DNA's ────────────────────────────────
  id = tag();
  res = await send(SITES.include, `/page?t=${id}&scenario=early`, {
    headers: { 'x-d3-tier': 'proven', 'x-d3-identity': 'forged' },
  });
  s = await seen(id);
  // A pass, not a crash that fails open: both reach the origin without a verdict.
  check(
    "early pass: no verdict, so no verdict headers, and never the visitor's",
    res.status === 200 &&
      res.headers['x-d3-edge'] === 'pass' &&
      s.reports[0]?.mode === 'pass' &&
      res.json?.headers['x-d3-tier'] === undefined &&
      res.json?.headers['x-d3-identity'] === undefined,
    { edge: res.headers['x-d3-edge'], reports: s.reports, origin: res.json?.headers }
  );
  res = await send(SITES.include, `/page?t=${tag()}&scenario=error500`, {
    headers: { 'x-d3-tier': 'proven' },
  });
  check(
    "fail-open: a visitor's verdict header never reaches the upstream",
    res.json?.headers['x-d3-tier'] === undefined,
    res.json?.headers
  );
  res = await send(SITES.include, `/page?t=${tag()}`, { headers: { 'x-d3-tier': 'proven' } });
  check(
    "pass with a verdict: DNA's replaces the visitor's",
    res.json?.headers['x-d3-tier'] === 'claimed' && res.json?.headers['x-d3-identity'] === 'test-bot',
    res.json?.headers
  );

  // ── Ours beyond the credentials: to DNA in the cookie map, never to the origin ─
  // The visitor id is often the only cookie of ours a request holds, which is when stripping once went missing.
  for (const name of ['__Host-d3visitor', '__Secure-d3visitor']) {
    for (const scenario of ['pass', 'error500']) {
      id = tag();
      res = await send(SITES.include, `/page?t=${id}&scenario=${scenario}`, {
        headers: { cookie: `${name}=V1; site=1` },
      });
      s = await seen(id);
      check(
        `ours: ${name} alone reaches DNA on ${scenario}, and never the origin`,
        s.decisions[0]?.payload.cookies?.[name] === 'V1' && res.json?.headers.cookie === 'site=1',
        { dna: s.decisions[0]?.payload.cookies, origin: res.json?.headers.cookie }
      );
    }
  }

  // ── Credentials never reach the origin ─────────────────────────────────────
  id = tag();
  res = await send(SITES.include, `/page?t=${id}&d3pay_browser=abc&keep=1&d3pay_check=1`, {
    headers: {
      'payment-authorization': 'Payment k',
      'mcp-param-dna-key': 'dna_k',
      'x-payment': 'p',
      cookie: '__Host-d3person =x',
    },
  });
  const oh = res.json?.headers ?? {};
  check(
    'strip: no payment header, mirrored key or cookie of ours at the origin',
    !oh['payment-authorization'] && !oh['mcp-param-dna-key'] && !oh['x-payment'] && !oh.cookie,
    oh
  );
  check('strip: our params gone, the rest in order', res.json?.url === `/page?t=${id}&keep=1`, res.json?.url);

  // ── Block and every gate, each our own answer ──────────────────────────────
  id = tag();
  res = await send(SITES.include, `/page?t=${id}&scenario=block`);
  s = await seen(id);
  check(
    'block: a 403 with its rule',
    res.status === 403 && res.json?.ruleId === 'rule-1' && res.headers['x-d3-edge'] === 'block',
    res.text
  );
  check(
    'block: reported with the answer',
    s.reports[0]?.mode === 'block' && s.reports[0]?.answer?.body?.includes('rule-1'),
    s.reports
  );

  id = tag();
  res = await send(SITES.include, `/page?t=${id}&scenario=gate402`);
  check(
    '402: the gate as DNA sent it',
    res.status === 402 &&
      res.headers['payment-required'] &&
      res.headers.link &&
      res.json?.error === 'payment_required',
    res.headers
  );
  check(
    '402: never cached, JSON, tagged',
    res.headers['cache-control'] === 'no-store' &&
      /json/.test(res.headers['content-type']) &&
      res.headers['x-d3-edge'] === 'payment-required',
    res.headers
  );
  check(
    '402: an unsafe header dropped',
    res.headers['x-bad'] === undefined && !headerValues(res, 'set-cookie').some((v) => v.includes('evil')),
    res.headers
  );

  res = await send(SITES.include, `/page?t=${tag()}&scenario=gate402html`);
  check(
    '402: a paywall page keeps its own type',
    res.status === 402 && /text\/html/.test(res.headers['content-type']) && res.text === '<p>Pay to read</p>',
    res.headers
  );

  res = await send(SITES.include, `/page?t=${tag()}&scenario=redirect`);
  check(
    '302: a redirect with no type and no body',
    res.status === 302 &&
      res.headers.location?.includes('handoff=h1') &&
      res.headers['content-type'] === undefined &&
      res.text === '',
    { h: res.headers, t: res.text }
  );

  res = await send(SITES.include, `/page?t=${tag()}&scenario=redirectcookies`);
  check(
    '302: each cookie DNA hands, a Set-Cookie of its own',
    res.status === 302 &&
      JSON.stringify(headerValues(res, 'set-cookie')) ===
        JSON.stringify([
          '__Host-d3person=PENDING; Path=/; Secure',
          '__Host-d3visitor=VISITOR; Path=/; Secure',
        ]),
    headerValues(res, 'set-cookie')
  );

  res = await send(SITES.include, `/page?t=${tag()}&scenario=stub`);
  check(
    'pay copy: a 200 in place of the page',
    res.status === 200 && res.text === '<p>copy</p>' && res.headers['x-d3-edge'] === 'payment-stub',
    res.text
  );

  // ── A paid page ────────────────────────────────────────────────────────────
  res = await send(SITES.include, `/page?t=${tag()}&scenario=cookieonly`);
  check(
    'paid: a cookie alone still keeps the page out of shared caches',
    res.status === 200 &&
      headerValues(res, 'set-cookie').includes('__Host-d3visitor=VISITOR; Path=/; Secure') &&
      /private/.test(res.headers['cache-control'] ?? ''),
    res.headers
  );

  res = await send(SITES.include, `/page?t=${tag()}&scenario=paidcookies`);
  const both = headerValues(res, 'set-cookie');
  check(
    "paid: every cookie DNA hands beside the site's",
    res.status === 200 &&
      both.some((c) => c.startsWith('site_session=')) &&
      both.some((c) => c.startsWith('__Host-d3pay=')) &&
      both.includes('__Host-d3visitor=VISITOR; Path=/; Secure'),
    both
  );

  res = await send(SITES.include, `/page?t=${tag()}&scenario=paid`);
  const cookies = headerValues(res, 'set-cookie');
  check(
    'paid: the page with our receipt',
    res.status === 200 && res.json?.origin && res.headers['payment-receipt'] === 'receipt-1',
    res.headers
  );
  check(
    "paid: our Set-Cookie beside the site's",
    cookies.some((c) => c.startsWith('site_session=')) && cookies.some((c) => c.startsWith('__Host-d3pay=')),
    cookies
  );
  check(
    "paid: the CORS list keeps the site's and adds ours",
    headerValues(res, 'access-control-expose-headers').join(',').includes('x-site-thing') &&
      headerValues(res, 'access-control-expose-headers').join(',').includes('payment-receipt'),
    res.headers
  );
  check(
    'paid: narrowed to private, freshness kept',
    res.headers['cache-control'] === 'private, max-age=60',
    res.headers['cache-control']
  );

  res = await send(SITES.include, `/page?t=${tag()}&scenario=paid`, {
    headers: { 'x-test-origin-receipt': 'origin-own' },
  });
  check(
    'paid: our receipt replaces one the origin sent',
    JSON.stringify(headerValues(res, 'payment-receipt')) === '["receipt-1"]',
    headerValues(res, 'payment-receipt')
  );

  res = await send(SITES.include, `/page?t=${tag()}&scenario=paid`, {
    headers: { 'x-test-origin-cc': 'no-store' },
  });
  check(
    'paid: no-store stays no-store',
    res.headers['cache-control'] === 'no-store',
    res.headers['cache-control']
  );

  res = await send(SITES.include, `/page?t=${tag()}&scenario=paid`, {
    headers: { 'x-test-origin-cc': '(absent)' },
  });
  check(
    'paid: no caching from the origin is private',
    res.headers['cache-control'] === 'private',
    res.headers['cache-control']
  );

  // ── try_files to @app: one decision, and the paid page still narrowed ─────
  id = tag();
  res = await send(SITES.tryFiles, `/missing?t=${id}&scenario=paid`, {
    headers: { cookie: `__Host-d3pay=${session}` },
  });
  s = await seen(id);
  check('@app: one decision across the internal redirect', s.decisions.length === 1, s.decisions.length);
  check(
    '@app: the paid page narrowed after the redirect',
    res.status === 200 &&
      res.headers['cache-control'] === 'private, max-age=60' &&
      res.headers['payment-receipt'] === 'receipt-1',
    res.headers
  );
  check('@app: no marker leaks', res.headers['x-d3-ref'] === undefined);
  check(
    '@app: the origin sees no session',
    !/__Host-d3pay/.test(res.json?.headers.cookie ?? ''),
    res.json?.headers
  );
  check('@app: reported once', s.reports.length === 1 && s.reports[0].mode === 'pass', s.reports);

  res = await send(SITES.tryFiles, `/static.html?t=${tag()}`);
  check(
    '@app: a file nginx serves itself is still decided',
    res.status === 200 && res.text.includes('static') && res.headers['x-d3-edge'] === 'pass',
    res.headers
  );

  // ── Failing open, and closed for a payment ─────────────────────────────────
  for (const scenario of ['error500', 'badjson', 'slow', 'unauthorized']) {
    id = tag();
    res = await send(SITES.include, `/page?t=${id}&scenario=${scenario}`, {
      headers: { cookie: '__Host-d3person=pass1' },
    });
    s = await seen(id);
    check(
      `${scenario}: the page, tagged fail-open`,
      res.status === 200 && res.json?.origin && res.headers['x-d3-edge'] === 'fail-open',
      res.headers
    );
    check(
      `${scenario}: still no credential at the origin`,
      !/__Host-d3person/.test(res.json?.headers.cookie ?? ''),
      res.json?.headers
    );
    check(`${scenario}: reported as fail-open`, s.reports[0]?.mode === 'fail-open', s.reports);
  }

  const errorLog = readFileSync(process.env.ERROR_LOG, 'utf8');
  check('unauthorized: the error log says to check the key', /check DNA_API_KEY/.test(errorLog));

  res = await send(SITES.include, `/page?t=${tag()}&scenario=slow`, {
    headers: { cookie: `__Host-d3pay=${session}` },
  });
  check(
    'a paying request waits past the unpaid budget',
    res.status === 200 && res.headers['x-d3-edge'] === 'pass',
    res.headers
  );

  res = await send(SITES.include, `/page?t=${tag()}&scenario=slowpay`, {
    headers: { 'payment-signature': 'sig' },
  });
  check(
    'a paying request never falls open',
    res.status === 502 &&
      res.json?.error === 'payment_unavailable' &&
      res.headers['cache-control'] === 'no-store',
    res.text
  );

  // ── MCP ───────────────────────────────────────────────────────────────────
  id = tag();
  res = await send(SITES.include, `/mcp?t=${id}&scenario=jsonrpc402`, {
    method: 'POST',
    headers: JSON_TYPE,
    body: rpc('tools/call', { name: 'search', arguments: { q: 'a' } }),
  });
  s = await seen(id);
  check(
    'mcp: an unpaid call is answered in band with its id',
    res.status === 200 &&
      res.json?.jsonrpc === '2.0' &&
      res.json?.id === 7 &&
      res.json?.result?.isError === true,
    res.text
  );
  check(
    'mcp: tagged payment-required, never cached',
    res.headers['x-d3-edge'] === 'payment-required' && res.headers['cache-control'] === 'no-store',
    res.headers
  );
  check(
    'mcp: the call named on the payload',
    JSON.stringify(s.decisions[0]?.payload.mcp) ===
      JSON.stringify({ method: 'tools/call', source: 'body', tool: 'search' }),
    s.decisions[0]?.payload.mcp
  );

  id = tag();
  res = await send(SITES.include, `/mcp?t=${id}`, {
    method: 'POST',
    headers: JSON_TYPE,
    body: rpc('tools/call', {
      name: 'search',
      arguments: { q: 'a', n: 0.30000000000000004 },
      _meta: { 'dna.d3.com/key': 'dna_k_meta', progressToken: 3 },
    }),
  });
  s = await seen(id);
  check(
    'mcp: the key in _meta lifted onto the payload',
    s.decisions[0]?.payload.headers['payment-authorization'] === 'Payment dna_k_meta',
    s.decisions[0]?.payload.headers
  );
  check(
    'mcp: the origin gets the call without it',
    res.json?.result?.echo &&
      !JSON.stringify(res.json.result.echo).includes('dna.d3.com/key') &&
      res.json.result.echo._meta?.progressToken === 3,
    res.text
  );
  check(
    'mcp: numbers reach the origin exactly',
    res.json?.result?.echo?.arguments?.n === 0.30000000000000004,
    res.json?.result?.echo
  );

  res = await send(SITES.include, `/mcp?t=${tag()}`, {
    method: 'POST',
    headers: { ...JSON_TYPE, 'mcp-param-dna-key': 'dna_k_header' },
    body: rpc('tools/call', { name: 'search' }),
  });
  check('mcp: the mirrored key never reaches the origin', res.status === 200 && res.json?.result, res.text);

  id = tag();
  res = await send(SITES.include, `/mcp?t=${id}&scenario=paidmeta`, {
    method: 'POST',
    headers: JSON_TYPE,
    body: rpc('tools/call', { name: 'search' }),
  });
  check(
    "mcp: the receipt added to the result's _meta",
    res.json?.result?._meta?.['x402/payment-response']?.success === true && res.json?.result?.content,
    res.text
  );
  check(
    'mcp: the rewritten result loses its etag and length, and is private',
    res.headers.etag === undefined &&
      res.headers['content-length'] === undefined &&
      /^private/.test(res.headers['cache-control'] ?? ''),
    res.headers
  );

  res = await send(SITES.include, `/mcp-gzip?t=${tag()}&scenario=paidmeta`, {
    method: 'POST',
    headers: { ...JSON_TYPE, 'accept-encoding': 'gzip' },
    body: rpc('tools/call', { name: 'search' }),
  });
  check(
    'mcp: a result DNA adds to is asked for uncompressed',
    res.headers['content-encoding'] === undefined && res.json?.result?._meta?.['x402/payment-response'],
    res.headers
  );

  res = await send(SITES.include, `/mcp-gzip?t=${tag()}`, {
    method: 'POST',
    headers: { ...JSON_TYPE, 'accept-encoding': 'gzip' },
    body: rpc('tools/call', { name: 'search' }),
  });
  check(
    'mcp: a result with nothing to add keeps its compression',
    res.headers['content-encoding'] === 'gzip',
    res.headers
  );

  res = await send(SITES.include, `/mcp-sse?t=${tag()}&scenario=paidmeta`, {
    method: 'POST',
    headers: JSON_TYPE,
    body: rpc('tools/call', { name: 'search' }),
  });
  check(
    'mcp: an event stream passes untouched',
    res.text.startsWith('event: message') && !res.text.includes('payment-response'),
    res.text
  );

  await send(SITES.include, `/page?t=${tag()}&scenario=keyarg`);
  res = await send(SITES.include, `/mcp?t=${tag()}`, {
    method: 'POST',
    headers: JSON_TYPE,
    body: rpc('tools/list', {}),
  });
  check(
    'mcp: tools/list offers the key argument once the site turns it on',
    res.json?.result?.tools?.[0]?.inputSchema?.properties?.dna_account_key?.['x-mcp-header'] === 'Dna-Key',
    res.text
  );
  await send(SITES.include, `/page?t=${tag()}&scenario=keyargoff`);
  res = await send(SITES.include, `/mcp?t=${tag()}`, {
    method: 'POST',
    headers: JSON_TYPE,
    body: rpc('tools/list', {}),
  });
  check(
    'mcp: and stops when it turns it off',
    res.json?.result?.tools?.[0] && !res.json.result.tools[0].inputSchema.properties.dna_account_key,
    res.text
  );

  id = tag();
  const blob = 'x'.repeat(1_048_576);
  res = await send(SITES.include, `/mcp?t=${id}`, {
    method: 'POST',
    headers: JSON_TYPE,
    body: rpc('tools/call', { name: 'a', arguments: { blob }, _meta: { 'dna.d3.com/key': 'k' } }),
  });
  s = await seen(id);
  check(
    'mcp: a call too large to strip that names a credential is refused',
    res.status === 413 && res.headers['x-d3-edge'] === 'fail-closed' && s.decisions.length === 0,
    { status: res.status, n: s.decisions.length }
  );

  // ── The body ───────────────────────────────────────────────────────────────
  id = tag();
  const big = 'b'.repeat(64 * 1024);
  res = await send(SITES.include, `/upload?t=${id}`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: big,
  });
  s = await seen(id);
  const want = `sha-256=:${createHash('sha256').update(big).digest('base64')}:`;
  check(
    'a body spilled to disk is still digested',
    s.decisions[0]?.payload.headers['content-digest'] === want,
    s.decisions[0]?.payload.headers['content-digest']
  );
  check('and reaches the origin whole', res.json?.bodyBytes === big.length, res.json?.bodyBytes);

  // ── A location with its own header filter, and the ACME path ──────────────
  await send(SITES.include, `/own-filter/x?t=${tag()}&scenario=paid`);
  await sleep(150);
  const logged = () => readFileSync(process.env.ERROR_LOG, 'utf8');
  check(
    'a location replacing the header filter is named in the error log',
    /\/own-filter\/x runs its own header_filter_by_lua/.test(logged())
  );
  await send(SITES.include, `/own-access/x?t=${tag()}`);
  res = await send(SITES.include, `/own-access/y?t=${tag()}`);
  await sleep(150);
  check(
    'a location replacing the access phase is named in the error log',
    /\/own-access\/x runs its own access_by_lua/.test(logged()),
    res.headers
  );
  await send(SITES.include, `/mcp-own-body?t=${tag()}&scenario=paidmeta`, {
    method: 'POST',
    headers: JSON_TYPE,
    body: rpc('tools/call', { name: 'search' }),
  });
  await sleep(150);
  check(
    'a location replacing the body filter is named in the error log',
    /\/mcp-own-body runs its own body_filter_by_lua/.test(logged())
  );
  await send(SITES.include, `/own-filter/x?t=${tag()}&scenario=paid`);
  await sleep(150);
  check(
    'each is named once per path, not per request',
    (logged().match(/\/own-filter\/x runs its own/g) ?? []).length === 1
  );

  id = tag();
  res = await send(SITES.include, `/.well-known/acme-challenge/tok?t=${id}`);
  s = await seen(id);
  check(
    'an ACME challenge is never decided',
    res.status === 200 && s.decisions.length === 0 && res.headers['x-d3-edge'] === 'pass',
    {
      status: res.status,
      edge: res.headers['x-d3-edge'],
      n: s.decisions.length,
      text: res.text.slice(0, 200),
    }
  );

  // ── Found in review: each pinned here ─────────────────────────────────────
  id = tag();
  res = await send(SITES.include, `/half/x?t=${id}`, { headers: { cookie: `__Host-d3pay=${session}` } });
  s = await seen(id);
  check(
    'upgraded halfway: one decision across the old line and the include',
    s.decisions.length === 1 && res.status === 200,
    s.decisions.length
  );

  for (const path of [
    '/.well-known/acme-challenge/../../page',
    '/.well-known/acme-challenge/%2e%2e/%2E%2E/page',
  ]) {
    id = tag();
    res = await send(SITES.include, `${path}?t=${id}&scenario=block`);
    s = await seen(id);
    check(
      `ACME: ${path} is decided as the page it resolves to`,
      res.status === 403 && s.decisions.length === 1,
      { status: res.status, n: s.decisions.length }
    );
  }

  res = await send(SITES.include, `/.well-known/acme-challenge/tok?t=${tag()}`, {
    headers: { 'x-d3-tier': 'proven', 'payment-authorization': 'Payment k' },
  });
  check(
    'ACME: a real challenge passes undecided, and still without a forged verdict or a credential',
    res.json?.headers['x-d3-tier'] === undefined && res.json?.headers['payment-authorization'] === undefined,
    res.json?.headers
  );

  res = await send(SITES.include, `/page?t=${tag()}&scenario=early`, {
    headers: { X_D3_Tier: 'proven', X_D3_Identity: 'googlebot' },
  });
  check(
    'a verdict header spelled with underscores never reaches the upstream',
    res.json?.headers.x_d3_tier === undefined && res.json?.headers.x_d3_identity === undefined,
    res.json?.headers
  );

  res = await send(SITES.include, `/mcp?t=${tag()}`, {
    method: 'POST',
    headers: JSON_TYPE,
    body: '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"a","arguments":{"t":"cut \\ud83d here","dna_account_key":"k"}}}',
  });
  check(
    'a call cjson cannot read that names a credential is refused as unreadable, not passed on',
    res.status === 400 &&
      res.json?.error === 'mcp_call_unreadable' &&
      res.headers['x-d3-edge'] === 'fail-closed',
    res.status
  );

  for (const [label, type, body] of [
    [
      'a batch',
      'application/json',
      JSON.stringify([
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'a', _meta: { 'dna.d3.com/key': 'k' } },
        },
      ]),
    ],
    [
      'a call sent as text/plain',
      'text/plain',
      rpc('tools/call', { name: 'a', arguments: { dna_account_key: 'k' } }),
    ],
  ]) {
    id = tag();
    res = await send(SITES.include, `/mcp?t=${id}`, {
      method: 'POST',
      headers: { 'content-type': type },
      body,
    });
    s = await seen(id);
    check(
      `${label} naming a credential is refused, before deciding or reaching the origin`,
      res.status === 400 && res.json?.error === 'mcp_call_unreadable' && s.decisions.length === 0,
      { status: res.status, n: s.decisions.length }
    );
  }

  id = tag();
  res = await send(SITES.include, `/mcp?t=${id}`, {
    method: 'GET',
    headers: JSON_TYPE,
    body: rpc('tools/call', { name: 'a', arguments: { dna_account_key: 'k' } }),
  });
  const getSeen = await seen(id);
  check(
    'a GET carrying a call that names a credential is refused too, since nginx passes its body on',
    res.status === 400 && getSeen.decisions.length === 0,
    { status: res.status, text: res.text, n: getSeen.decisions.length }
  );

  const example = rpc('tools/call', { name: 'a', _meta: { 'dna.d3.com/key': 'k' } });
  for (const [label, type, body] of [
    [
      'a multipart upload holding an example call',
      'multipart/form-data; boundary=b',
      `--b\r\ncontent-disposition: form-data; name="f"; filename="call.json"\r\ncontent-type: application/json\r\n\r\n${example}\r\n--b--\r\n`,
    ],
    [
      'a markdown page holding an example call',
      'text/markdown',
      `# Paying over MCP\n\n\`\`\`json\n${example}\n\`\`\`\n`,
    ],
    [
      'a 2 MB upload holding an example call, from disk',
      'multipart/form-data; boundary=b',
      `--b\r\n\r\n${'x'.repeat(2_000_000)}${example}\r\n--b--\r\n`,
    ],
  ]) {
    res = await send(SITES.include, `/upload?t=${tag()}`, {
      method: 'POST',
      headers: { 'content-type': type },
      body,
    });
    check(`${label} reaches the origin`, res.status === 200 && res.json?.origin, res.status);
  }

  const quotes = '['.concat('"'.repeat(20_000_000));
  const began = Date.now();
  res = await send(SITES.include, `/upload?t=${tag()}`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: quotes,
  });
  const searched = Date.now() - began;
  check(
    'a 20 MB body of quotes is searched and passed on in well under a second',
    res.status === 200 && searched < 1500,
    {
      status: res.status,
      searched,
    }
  );

  for (const [label, method, type, padding] of [
    ['as text/plain', 'POST', 'text/plain', 70_000],
    ['in a GET', 'GET', 'application/json', 70_000],
    ['past the 1 MiB read cap', 'POST', 'text/plain', 1_200_000],
  ]) {
    id = tag();
    res = await send(SITES.include, `/mcp?t=${id}`, {
      method,
      headers: { 'content-type': type },
      body: ' '.repeat(padding) + rpc('tools/call', { name: 'a', arguments: { dna_account_key: 'k' } }),
    });
    s = await seen(id);
    check(
      `a call behind ${padding} spaces of padding, ${label}, is still refused`,
      res.status === 400 && res.json?.error === 'mcp_call_unreadable' && s.decisions.length === 0,
      { status: res.status, n: s.decisions.length }
    );
  }

  const smuggled = 'bytes no signature covers';
  id = tag();
  await send(SITES.include, `/page?t=${id}`, {
    headers: { 'content-digest': digestOf('') },
    body: smuggled,
  });
  s = await seen(id);
  check(
    "a GET's digest is its real body's, not the empty one it claims",
    s.decisions[0]?.payload.headers['content-digest'] === digestOf(smuggled),
    s.decisions[0]?.payload.headers
  );

  // ── M.access raising midway: dna_access.lua's way out ──────────────────────
  res = await send(SITES.include, `/throws/x?t=${tag()}&d3pay_check=1&keep=1`, {
    headers: { 'x-d3-tier': 'proven', cookie: '__Host-d3person=p; site=1' },
  });
  check(
    'access raising: the page, tagged fail-open',
    res.status === 200 && res.json?.origin && res.headers['x-d3-edge'] === 'fail-open',
    res.headers
  );
  check(
    'access raising: our cookie, our param and a forged verdict still never reach the origin',
    res.json?.headers.cookie === 'site=1' &&
      !res.json?.headers['x-d3-tier'] &&
      !res.json?.url.includes('d3pay_check') &&
      res.json?.url.includes('keep=1'),
    res.json
  );
  for (const [label, init, query] of [
    ['the mirrored key', { headers: { 'mcp-param-dna-key': 'k' } }, ''],
    ['a session cookie with a space before its =', { headers: { cookie: `__Host-d3pay =${session}` } }, ''],
    ['an escaped handoff', {}, `&d3pay%5Fhandoff=${handoff}`],
    [
      'a key in a JSON body',
      {
        method: 'POST',
        headers: JSON_TYPE,
        body: rpc('tools/call', { name: 'a', arguments: { dna_account_key: 'k' } }),
      },
      '',
    ],
  ]) {
    res = await send(SITES.include, `/throws/x?t=${tag()}${query}`, init);
    check(
      `access raising: ${label} is a 502, never served free`,
      res.status === 502 && res.json?.error === 'payment_unavailable',
      { status: res.status, text: res.text }
    );
  }

  res = await send(SITES.include, `/throws/x?t=${tag()}`, {
    method: 'POST',
    headers: { 'content-type': 'text/markdown' },
    body: `# Paying over MCP\n\n${example}\n`,
  });
  check(
    'access raising: a document holding an example call is served',
    res.status === 200 && res.json?.origin,
    res.status
  );

  res = await send(SITES.include, `/page?t=${tag()}`, {
    method: 'POST',
    headers: JSON_TYPE,
    body: JSON.stringify({ title: 'Paying over MCP', sample: { _meta: { 'x402/payment': {} } } }),
  });
  check(
    'a post that names a key but is no JSON-RPC call reaches the origin',
    res.status === 200 && res.json?.origin,
    res.status
  );

  const started = Date.now();
  res = await send(SITES.include, `/page?t=${tag()}&scenario=trickle`);
  const took = Date.now() - started;
  check(
    'a decision trickled a byte at a time is cut off at the budget',
    res.headers['x-d3-edge'] === 'fail-open' && took < 1500,
    { took, edge: res.headers['x-d3-edge'] }
  );

  // ── The install from before the include ───────────────────────────────────
  id = tag();
  res = await send(SITES.legacy, `/page?t=${id}`, { headers: { 'x-custom': 'c', cookie: 'theme=dark' } });
  s = await seen(id);
  const lp = s.decisions[0]?.payload ?? {};
  check(
    'legacy: revision 1, the fixed list, no cookies',
    lp.adapterSet === 1 &&
      lp.headers &&
      !lp.headers['x-custom'] &&
      lp.cookies === undefined &&
      lp.held === undefined,
    lp
  );
  check(
    'legacy: names no build, so DNA reads its revision alone',
    s.decisions[0]?.adapter === undefined,
    s.decisions[0]?.adapter
  );
  check(
    'legacy: the page, no marker, no report',
    res.status === 200 && res.headers['x-d3-ref'] === undefined && s.reports.length === 0,
    res.headers
  );
  res = await send(SITES.legacy, `/mcp?t=${tag()}`, {
    method: 'POST',
    headers: JSON_TYPE,
    body: rpc('tools/call', { name: 'a', _meta: { 'dna.d3.com/key': 'k' } }),
  });
  check(
    'legacy: an MCP call is not read',
    res.json?.result?.echo?._meta?.['dna.d3.com/key'] === 'k',
    res.text
  );

  await heldValues();
  await plans();
  await requestSteps();
  await pageEdits();
  await planRelays();
  await ruleRelays();
  await profiles();
}

async function disabled() {
  const upload = await send(SITES.tls, '/upload?rewrite=1&next=/.well-known/d3/mcp', {
    method: 'POST',
    body: 'x'.repeat(96 * 1024),
  });
  check('disabled: a site upload keeps its own limit after a rewrite', upload.json?.origin, upload.status);

  for (const path of [
    '/.well-known/d3/%6dcp',
    '/.well-known/d3/mcp?rewrite=1',
    '/.well-known/d3/%6dcp?rewrite=1',
    '/.well-known/d3/sub/../%6dcp?rewrite=1',
    '/other/%2e%2e//.well-known/./d3%2Fmcp?rewrite=1',
  ]) {
    const denied = await send(SITES.tls, path, {
      method: 'POST',
      headers: { ...JSON_TYPE, host: 'news.example' },
      body: rpc('tools/call', { handoff: 'private' }),
    });
    check(
      `disabled: ${path} keeps the handoff off the origin`,
      denied.status === 404 && denied.headers['cache-control'] === 'no-store' && !denied.text,
      denied.status
    );
  }

  for (const path of ['/.well-known/d3/mcp/', '/.well-known/d3/%256dcp', '/other/d3/mcp']) {
    const page = await send(SITES.tls, `${path}?rewrite=1`);
    check(`disabled: ${path} stays with the site`, page.json?.origin, page.status);
  }

  const res = await send(SITES.include, `/page?t=${tag()}&d3pay_handoff=${handoff}&keep=1`, {
    headers: {
      'x-d3-tier': 'proven',
      X_D3_Identity: 'googlebot',
      'payment-authorization': 'Payment k',
      cookie: `__Host-d3pay=${session}; site=1`,
    },
  });
  const h = res.json?.headers ?? {};
  check(
    'disabled: the page, tagged disabled',
    res.status === 200 && res.headers['x-d3-edge'] === 'disabled',
    res.headers
  );
  check(
    'disabled: still no forged verdict or credential at the origin',
    !h['x-d3-tier'] && !h.x_d3_identity && !h['payment-authorization'] && h.cookie === 'site=1',
    h
  );
  check(
    'disabled: our params gone',
    !res.json?.url.includes('d3pay_handoff') && res.json?.url.includes('keep=1'),
    res.json?.url
  );
  await send(SITES.include, `/page?t=${tag()}`);
  const warned =
    readFileSync(process.env.ERROR_LOG, 'utf8').match(/DNA_EXCLUDE_HEADERS lists 130 names/g) ?? [];
  check(
    'an exclusion list past 128 is warned about once per worker, not per request',
    warned.length === 1,
    warned.length
  );
}

async function dead() {
  const before = (readFileSync(process.env.ERROR_LOG, 'utf8').match(/decision call failed/g) ?? []).length;
  for (let i = 0; i < 20; i++) await send(SITES.include, `/page?t=${tag()}`);
  await sleep(200);
  const after = (readFileSync(process.env.ERROR_LOG, 'utf8').match(/decision call failed/g) ?? []).length;
  check('dead: twenty failed calls log one line, not twenty', after - before <= 1, after - before);

  let res = await send(SITES.include, `/page?t=${tag()}`, { headers: { cookie: '__Host-d3person=p' } });
  check(
    'dead: an unpaid request is served',
    res.status === 200 && res.json?.origin && res.headers['x-d3-edge'] === 'fail-open',
    res.headers
  );
  res = await send(SITES.include, `/page?t=${tag()}`, { headers: { cookie: `__Host-d3pay=${session}` } });
  check(
    'dead: a paying one is a 502',
    res.status === 502 && res.json?.error === 'payment_unavailable',
    res.text
  );
  res = await send(SITES.tryFiles, `/missing?t=${tag()}`);
  check('dead: @app is served too', res.status === 200 && res.json?.origin, res.headers);
}

const logCount = (re) => (readFileSync(process.env.ERROR_LOG, 'utf8').match(re) ?? []).length;

async function nolib() {
  // run.sh's readiness request already loaded the module, so lines from load are counted whole.
  const calls = logCount(/decision call failed \(lua-resty-http did not load\)/g);
  const aborted = logCount(/thread aborted/g);
  for (let i = 0; i < 20; i++) await send(SITES.include, `/page?t=${tag()}`);
  await sleep(200);
  check('no lua-resty-http: named once, at load', logCount(/lua-resty-http cannot load/g) === 1);
  check(
    'no lua-resty-http: twenty requests log at most one failed call, and no aborted thread',
    calls >= 1 &&
      logCount(/decision call failed \(lua-resty-http did not load\)/g) - calls <= 1 &&
      logCount(/thread aborted/g) === aborted
  );

  let res = await send(SITES.include, `/page?t=${tag()}&d3pay_check=1`, {
    headers: { cookie: '__Host-d3person=p; site=1' },
  });
  check(
    'no lua-resty-http: the page, fail-open, our cookie and param stripped as when DNA is down',
    res.status === 200 &&
      res.headers['x-d3-edge'] === 'fail-open' &&
      res.json?.headers.cookie === 'site=1' &&
      !res.json?.url.includes('d3pay_check'),
    res.json ?? res.status
  );
  res = await send(SITES.include, `/mcp?t=${tag()}`, {
    method: 'POST',
    headers: JSON_TYPE,
    body: rpc('tools/call', { name: 'a', _meta: { 'dna.d3.com/key': 'k' } }),
  });
  check(
    'no lua-resty-http: a call paying with its key is a 502, as when DNA is down',
    res.status === 502 && res.json?.error === 'payment_unavailable',
    res.text
  );
  // Refused before deciding, so the one answer here that would otherwise be reported.
  res = await send(SITES.include, `/mcp?t=${tag()}`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: rpc('tools/call', { name: 'a', arguments: { dna_account_key: 'k' } }),
  });
  await sleep(200);
  check(
    'no lua-resty-http: an answer of our own is not reported, and nothing aborts',
    res.status === 400 && logCount(/thread aborted/g) === aborted,
    { status: res.status }
  );
}

async function unloaded() {
  const rewritten = await send(SITES.tls, '/.well-known/d3/sub/../%6dcp?rewrite=1', {
    method: 'POST',
    headers: { ...JSON_TYPE, host: 'news.example' },
    body: rpc('tools/call', { handoff: 'private' }),
  });
  check(
    'no dna.lua: the access file alone protects the original MCP path',
    rewritten.status === 503 && rewritten.headers['cache-control'] === 'no-store' && !rewritten.text,
    rewritten.status
  );

  let res = await send(SITES.include, `/page?t=${tag()}`, {
    headers: { X_D3_Tier: 'proven', 'x-d3-identity': 'googlebot', cookie: 'site=1' },
  });
  check(
    'no dna.lua: the page, tagged fail-open',
    res.status === 200 && res.json?.origin && res.headers['x-d3-edge'] === 'fail-open',
    res.headers
  );
  check(
    'no dna.lua: a forged verdict never reaches the origin',
    !res.json?.headers.x_d3_tier &&
      !res.json?.headers['x-d3-identity'] &&
      res.json?.headers.cookie === 'site=1',
    res.json?.headers
  );

  const call = rpc('tools/call', { name: 'a', arguments: { dna_account_key: 'k' } });
  // The key straddles the first 64 KiB chunk read from disk.
  const split = `${'x'.repeat(65_536 - 7)}"dna_account_key":"k"`;
  for (const [label, init, query] of [
    ['our person pass', { headers: { cookie: '__Host-d3person=p; site=1' } }, ''],
    ['a session cookie with a space before its =', { headers: { cookie: `__Host-d3pay =${session}` } }, ''],
    ['an escaped check param', {}, '&d3pay%5Fcheck=1'],
    ['the mirrored key', { headers: { 'mcp-param-dna-key': 'k' } }, ''],
    ['a key in a JSON body', { method: 'POST', headers: JSON_TYPE, body: call }, ''],
    ['a key in a body on disk', { method: 'POST', headers: JSON_TYPE, body: ' '.repeat(40_000) + call }, ''],
    [
      'a key split across two chunks on disk',
      { method: 'POST', headers: { 'content-type': 'text/plain' }, body: split },
      '',
    ],
  ]) {
    res = await send(SITES.include, `/page?t=${tag()}${query}`, init);
    check(
      `no dna.lua: ${label} is refused, not passed on`,
      res.status === 502 && res.headers['x-d3-edge'] === 'fail-closed',
      { status: res.status, text: res.text.slice(0, 200) }
    );
  }

  res = await send(SITES.include, `/page?t=${tag()}`, {
    method: 'POST',
    headers: JSON_TYPE,
    body: JSON.stringify({ q: 'x'.repeat(40_000) }),
  });
  check(
    'no dna.lua: a body with nothing of ours is served',
    res.status === 200 && res.json?.origin,
    res.status
  );
  check('no dna.lua: named once, at load', logCount(/cannot load dna\.lua/g) === 1);
}

const PHASES = { live, site, dead, disabled, nolib, unloaded };
const denied = await send(SITES.include, '/.well-known/d3/mcp?private', {
  method: 'POST',
  headers: JSON_TYPE,
  body: rpc('tools/call', { handoff: 'private' }),
});
check(
  `${mode}: the site MCP path stays closed even without Lua or a decision`,
  denied.status === (mode === 'unloaded' ? 503 : 403) &&
    denied.headers['cache-control'] === 'no-store' &&
    !denied.text,
  denied
);
await Promise.all([PHASES[mode](), mode === 'live' ? siteMcp() : undefined]);
console.log(`${mode}: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
