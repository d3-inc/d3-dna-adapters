import { createTestIssuer, type DnaTokenType, type TestIssuer } from './issuer';
import { QUOTE_AUTH_HEADER, STAMP_HEADER, STATUS_AUTH_HEADER } from './verify';

export interface SellerCheckOptions {
  seller: string;
  host: string;
  issuer: TestIssuer;
  issuerName: string;
  pricePath: string;
  statusPath: string;
  paidPath: string;
  query?: string;
  method?: string;
  unsoldPath?: string;
  priceTimeLimitMs?: number;
  outcomeWaitMs?: number;
  requestTimeoutMs?: number;
  fetch?: typeof fetch;
}

export interface CheckResult {
  name: string;
  pass: boolean;
  detail: string;
}

interface Answer {
  status: number;
  body: Record<string, unknown> | null;
  bytes: number;
  ms: number;
  unreachable?: string;
}

const BODY_MAX_BYTES = 4096;
const STATUS_TIME_LIMIT_MS = 5000;
// Twice DNA's longest wait, so a slow answer is still judged by the case that reads it.
const REQUEST_TIMEOUT_MS = 2 * STATUS_TIME_LIMIT_MS;
const TIGHT_DEADLINE_SECONDS = 2;
const REASON_MAX = 200;
const USD = /^(\d+)(?:\.(\d{1,6}))?$/;
const PAYMENT_STATUSES = new Set([402, 407]);
const STATES = new Set(['pending', 'fulfilled', 'failed']);
const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

const microsOf = (usd: string): bigint | null => {
  const match = USD.exec(usd);
  return match ? BigInt(match[1]!) * 1_000_000n + BigInt((match[2] ?? '').padEnd(6, '0')) : null;
};

const usdOf = (micros: bigint) =>
  `${micros / 1_000_000n}.${(micros % 1_000_000n).toString().padStart(6, '0')}`;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const newOrder = () =>
  `ord_${Array.from(crypto.getRandomValues(new Uint8Array(26)), (byte) => BASE32[byte % 32]).join('')}`;

const isText = (value: unknown, max = REASON_MAX): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max;

const show = (answer: Answer) =>
  answer.unreachable === undefined
    ? `${answer.status} ${JSON.stringify(answer.body)}`
    : `no answer (${answer.unreachable})`;

const causeOf = (error: unknown) => {
  const { message, cause } = error as { message?: string; cause?: { message?: string } };
  return cause?.message ?? message ?? String(error);
};

export function priceProblem(answer: Answer, timeLimitMs: number): string | null {
  const body = answer.body;
  if (answer.status !== 200) return `answered ${show(answer)}, DNA needs 200`;

  if (answer.bytes > BODY_MAX_BYTES) {
    return `answered ${answer.bytes} bytes, DNA reads at most ${BODY_MAX_BYTES}`;
  }

  if (answer.ms > timeLimitMs) return `answered in ${answer.ms} ms, the limit is ${timeLimitMs} ms`;

  if (!body || body.refuse !== undefined) return `answered ${JSON.stringify(body)} with no price`;

  const micros = typeof body.price_usd === 'string' ? microsOf(body.price_usd) : null;
  if (micros === null || micros <= 0n) {
    return `price_usd ${JSON.stringify(body.price_usd)} is not a positive decimal string`;
  }

  if (body.expires_at !== undefined && !(Date.parse(String(body.expires_at)) > Date.now())) {
    return `expires_at ${JSON.stringify(body.expires_at)} is not a future ISO time`;
  }

  if (body.ref !== undefined && !isText(body.ref)) return 'ref must be 1 to 200 characters';

  if (body.title !== undefined && !isText(body.title)) return 'title must be 1 to 200 characters';

  return null;
}

export function refusalProblem(answer: Answer): string | null {
  const body = answer.body;
  const refuse = body?.refuse as { status?: unknown; reason?: unknown } | undefined;
  if (answer.status !== 200) return `answered ${show(answer)}, a refusal is a 200 with a refuse object`;

  if (typeof refuse !== 'object' || refuse === null) {
    return `answered ${JSON.stringify(body)} with no refuse object`;
  }

  if (body!.price_usd !== undefined || body!.expires_at !== undefined || body!.ref !== undefined) {
    return 'a refusal must not also carry price_usd, expires_at or ref';
  }

  const status = refuse.status;
  if (
    typeof status !== 'number' ||
    !Number.isInteger(status) ||
    status < 400 ||
    status > 499 ||
    PAYMENT_STATUSES.has(status)
  ) {
    return `refuse.status ${JSON.stringify(status)} must be 400 to 499 other than 402 and 407`;
  }

  return isText(refuse.reason) ? null : 'refuse.reason must be 1 to 200 characters';
}

export function statusProblem(answer: Answer): string | null {
  if (answer.status !== 200) return `answered ${show(answer)}`;

  if (answer.bytes > BODY_MAX_BYTES) {
    return `answered ${answer.bytes} bytes, DNA reads at most ${BODY_MAX_BYTES}`;
  }

  if (answer.ms > STATUS_TIME_LIMIT_MS) {
    return `answered in ${answer.ms} ms, DNA waits ${STATUS_TIME_LIMIT_MS} ms`;
  }

  const state = answer.body?.state;
  if (typeof state !== 'string' || !STATES.has(state)) {
    return `state ${JSON.stringify(state)} is not pending, fulfilled or failed`;
  }

  if (state === 'failed' && !isText(answer.body?.reason)) {
    return 'a failed state needs a reason of 1 to 200 characters';
  }

  return null;
}

export function respellings(path: string): Array<[string, string]> {
  const slash: [string, string] = ['a trailing slash', path.endsWith('/') ? path.slice(0, -1) : `${path}/`];
  const letter = /[a-z](?=[^/]*$)/.exec(path);
  if (!letter) return [slash];

  const escaped = `%${letter[0].charCodeAt(0).toString(16)}`;
  const respelled = path.slice(0, letter.index) + escaped + path.slice(letter.index + 1);
  return [[`${escaped} in place of "${letter[0]}"`, respelled], slash];
}

export async function runSellerCheck(options: SellerCheckOptions): Promise<CheckResult[]> {
  const doFetch = options.fetch ?? fetch;
  const method = options.method ?? 'POST';
  const query = options.query ?? '';
  const purchase = { method, path: options.paidPath, query };
  const unsoldPath = options.unsoldPath ?? `${options.paidPath.replace(/\/+$/, '')}/not-for-sale`;
  const waitMs = options.outcomeWaitMs ?? 15_000;
  const requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  const seller = options.seller.replace(/\/+$/, '');
  const iss = options.issuerName;
  const host = options.host;
  const now = () => Math.floor(Date.now() / 1000);
  const results: CheckResult[] = [];
  const record = (name: string, pass: boolean, detail: string) => results.push({ name, pass, detail });

  const send = async (
    verb: string,
    path: string,
    headers: Record<string, string>,
    body?: string
  ): Promise<Answer> => {
    const started = Date.now();
    let response: Response;
    let text: string;
    try {
      response = await doFetch(`${seller}${path}`, {
        method: verb,
        redirect: 'manual',
        headers,
        body,
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
      text = await response.text();
    } catch (error) {
      return { status: 0, body: null, bytes: 0, ms: Date.now() - started, unreachable: causeOf(error) };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }

    const isObject = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed);

    return {
      status: response.status,
      body: isObject ? (parsed as Record<string, unknown>) : null,
      bytes: new TextEncoder().encode(text).length,
      ms: Date.now() - started,
    };
  };

  const askPrice = async (target: typeof purchase) => {
    const iat = now();
    const token = await options.issuer.sign('dna-quote+jwt', {
      iss,
      aud: host,
      ...target,
      iat,
      exp: iat + 30,
    });
    return send(
      'POST',
      options.pricePath,
      { 'content-type': 'application/json', [QUOTE_AUTH_HEADER]: token },
      JSON.stringify(target)
    );
  };

  const statusUrl = (order: string) => options.statusPath.replace('{order}', encodeURIComponent(order));
  const readStatus = async (order: string, signed = true) => {
    const iat = now();
    const headers: Record<string, string> = signed
      ? {
          [STATUS_AUTH_HEADER]: await options.issuer.sign('dna-status+jwt', {
            iss,
            aud: host,
            order,
            iat,
            exp: iat + 30,
          }),
        }
      : {};
    return send('GET', statusUrl(order), headers);
  };

  const stateOf = (answer: Answer) =>
    answer.status === 200 && typeof answer.body?.state === 'string'
      ? answer.body.state
      : `http ${answer.status}`;
  const settle = async (order: string, finals: string[]) => {
    const deadline = Date.now() + waitMs;
    let answer = await readStatus(order);
    while (!finals.includes(stateOf(answer)) && Date.now() < deadline) {
      await sleep(250);
      answer = await readStatus(order);
    }

    return answer;
  };

  const priced = await askPrice(purchase);
  if (priced.unreachable !== undefined) {
    record(`seller: ${seller} answers`, false, `${options.pricePath} gave ${show(priced)}`);
    return results;
  }

  const priceIssue = priceProblem(priced, options.priceTimeLimitMs ?? 2500);
  record(
    'price: a purchase gets a price',
    priceIssue === null,
    priceIssue ?? `${show(priced)} in ${priced.ms} ms`
  );

  const unsold = await askPrice({ ...purchase, path: unsoldPath });
  const refusalIssue = refusalProblem(unsold);
  record(`price: ${unsoldPath} gets a refusal`, refusalIssue === null, refusalIssue ?? show(unsold));

  if (priceIssue !== null) {
    record('paid and status: skipped', false, 'every paid case needs a price for the purchase');
    return results;
  }

  const priceMicros = microsOf(priced.body!.price_usd as string)!;
  const quoteRef =
    typeof priced.body!.ref === 'string'
      ? priced.body!.ref
      : `dna_${crypto.randomUUID().replaceAll('-', '')}`;
  const kid = options.issuer.kid;
  const stampFor = (order: string, over: Record<string, unknown> = {}, signer = options.issuer) => {
    const iat = now() - Number(over.age ?? 0);
    const { age: _age, typ = 'dna-stamp+jwt', ...claims } = over;
    const stamp = {
      iss,
      kid,
      aud: host,
      host,
      ...purchase,
      order,
      amount_usd: usdOf(priceMicros),
      rail: 'x402',
      funds: 'taken',
      payer: `0x${'ab'.repeat(20)}`,
      ref: `req_${crypto.randomUUID().slice(0, 8)}`,
      quote_ref: quoteRef,
      iat,
      exp: iat + 300,
      fulfil_by: iat + 900,
      ...claims,
    };
    return signer.sign(typ as DnaTokenType, stamp, { kid });
  };

  const requestLine = (path: string) => `${path}${query ? `?${query}` : ''}`;
  const pay = (stamp: string | null, path = options.paidPath) =>
    send(method, requestLine(path), stamp === null ? {} : { [STAMP_HEADER]: stamp });
  const accepted = (answer: Answer, order: string) =>
    ((answer.status === 200 && answer.body?.state === 'fulfilled') ||
      (answer.status === 202 && answer.body?.state === 'pending')) &&
    answer.body?.order === order;

  const noStamp = await pay(null);
  record('paid: no stamp is refused with 401', noStamp.status === 401, `answered ${show(noStamp)}`);

  const stranger = await createTestIssuer();
  for (const [name, over, signer] of [
    ['signed by a key DNA does not publish', {}, stranger],
    ['made for another host', { aud: 'another-site.invalid', host: 'another-site.invalid' }, options.issuer],
    ['past its expiry', { age: 1000 }, options.issuer],
    ['from another issuer', { iss: 'https://not-dna.invalid' }, options.issuer],
    ['typed dna-quote+jwt', { typ: 'dna-quote+jwt' }, options.issuer],
  ] as const) {
    const order = newOrder();
    const answer = await pay(await stampFor(order, over, signer));
    const after = await readStatus(order);
    record(
      `paid: a stamp ${name} is refused with 401 and nothing is recorded`,
      answer.status === 401 && after.status === 404,
      `answered ${show(answer)}, status route then ${stateOf(after)}`
    );
  }

  const good = newOrder();
  const first = await pay(await stampFor(good));
  record('paid: a good stamp is accepted', accepted(first, good), show(first));

  const early = await readStatus(good);
  const earlyState = stateOf(early);
  const earlyIssue = statusProblem(early);
  record(
    'status: an accepted order reads pending or fulfilled',
    earlyIssue === null && (earlyState === 'pending' || earlyState === 'fulfilled'),
    earlyIssue ?? `read ${earlyState} right after the paid call answered ${first.status}`
  );

  const done = await settle(good, ['fulfilled', 'failed']);
  record(
    'status: the accepted order reaches fulfilled',
    stateOf(done) === 'fulfilled',
    `read ${stateOf(done)} within ${waitMs} ms`
  );

  const storedState = stateOf(done);
  const again = await pay(await stampFor(good, { age: 3 }));
  const afterAgain = stateOf(await readStatus(good));
  record(
    'paid: the same order again answers with what was stored',
    accepted(again, good) && again.body?.state === storedState && afterAgain === storedState,
    `${storedState === 'fulfilled' && again.body?.state === 'pending' ? 'the repeat opened the order again, so one payment is delivered twice; ' : ''}stored ${storedState}; the repeat answered ${show(again)} and the status route then read ${afterAgain}`
  );

  const twin = newOrder();
  // A seller that delivers at once may answer one copy pending and the other fulfilled; that is still one order.
  const twinStamp = await stampFor(twin);
  const [left, right] = await Promise.all([pay(twinStamp), pay(twinStamp)]);
  const twinDone = stateOf(await settle(twin, ['fulfilled', 'failed']));
  record(
    'paid: two copies of one order at once answer alike and the order is fulfilled',
    [left, right].every(
      (a) => accepted(a, twin) && (a.body?.state === 'pending' || a.body?.state === twinDone)
    ) && twinDone === 'fulfilled',
    `answered ${show(left)} and ${show(right)}, then read ${twinDone} within ${waitMs} ms`
  );

  let failedOrder: string | null = null;
  const refusals: Array<[string, () => Record<string, unknown>]> = [
    ['an amount 0.000001 below the price', () => ({ amount_usd: usdOf(priceMicros - 1n) })],
    [
      `a fulfil_by ${TIGHT_DEADLINE_SECONDS} seconds away`,
      () => ({ fulfil_by: now() + TIGHT_DEADLINE_SECONDS }),
    ],
    [`a stamp for ${unsoldPath}, which is not for sale`, () => ({ path: unsoldPath })],
  ];
  for (const [name, over] of refusals) {
    const order = newOrder();
    const answer = await pay(await stampFor(order, over()));
    const after = await settle(order, ['fulfilled', 'failed']);
    const ended = stateOf(after) === 'failed' && statusProblem(after) === null;
    if (ended) failedOrder ??= order;
    record(
      `paid: ${name} ends failed`,
      ended &&
        answer.body?.state !== 'fulfilled' &&
        (answer.status !== 409 || answer.body?.state === 'failed'),
      `answered ${show(answer)}, status route reads ${JSON.stringify(after.body ?? after.status)}`
    );
  }

  for (const [name, path] of respellings(options.paidPath)) {
    const order = newOrder();
    const answer = await pay(await stampFor(order), path);
    const after = accepted(answer, order) ? await settle(order, ['fulfilled', 'failed']) : null;
    record(
      `paid: a request line with ${name} (${path}) is accepted and delivered`,
      accepted(answer, order) && after !== null && stateOf(after) === 'fulfilled',
      `answered ${show(answer)}${after ? `, status route reads ${stateOf(after)}` : ''}`
    );
  }

  if (failedOrder === null) {
    record('status: a failed order reads failed with a reason', false, 'no refused order to read');
  } else {
    const failed = await readStatus(failedOrder);
    const issue = statusProblem(failed);
    record(
      'status: a failed order reads failed with a reason',
      issue === null && stateOf(failed) === 'failed',
      issue ?? show(failed)
    );
  }

  const unsigned = await readStatus(good, false);
  record(
    'status: a known order reads the same without X-D3-Status-Auth',
    statusProblem(unsigned) === null && stateOf(unsigned) === stateOf(done),
    `read ${stateOf(unsigned)} unsigned and ${stateOf(done)} signed`
  );

  const unseen = newOrder();
  const [unseenSigned, unseenUnsigned] = [await readStatus(unseen), await readStatus(unseen, false)];
  record(
    'status: an order never seen is 404 with X-D3-Status-Auth',
    unseenSigned.status === 404,
    `answered ${show(unseenSigned)}`
  );
  record(
    'status: an order never seen is 404 without X-D3-Status-Auth',
    unseenUnsigned.status === 404,
    `answered ${show(unseenUnsigned)}`
  );

  return results;
}
