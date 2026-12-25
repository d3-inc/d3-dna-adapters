// What the protocol package answers for each input, written to parity.json so
// the OpenResty port (openresty/dna.lua) is checked against it under real OpenResty.
import { againAsksForBody, asksAgain } from '../../packages/protocol/src/adapter/again.ts';
import { liftedPaymentToForward, mcpCarriageOf } from '../../packages/protocol/src/adapter/mcp.ts';
import {
  MCP_KEY_ARGUMENT_SCHEMA,
  unreadableCallResponse,
  withMcpResult,
} from '../../packages/protocol/src/adapter/mcp-response.ts';
import { privateCacheControl } from '../../packages/protocol/src/adapter/payment-response.ts';
import { againAsksForValues } from '../../packages/protocol/src/adapter/send-values.ts';
import {
  ADAPTER_SET,
  againBudgetMs,
  buildPaymentResponse,
  cookiesOf,
  debugHeadersOf,
  decisionBudgets,
  exclusionOverflowWarning,
  extractPayload,
  forwardAll,
  FORWARDED_HEADER_SET,
  FORWARDED_HEADERS,
  HEADER_LENGTH_CAPS,
  NEVER_FORWARDED_HEADERS,
  parseExclusionList,
  parseProfile,
  paymentEdgeMode,
  profileAsksForBody,
  readAdapterSettings,
  readCookie,
  recordableName,
  requestFacts,
  sampleRateOf,
  SEND_BODY_MAX_BYTES,
  stripOwnCookies,
  stripPayParams,
  withheldOf,
  type ClientDecision,
  type DecisionBudgets,
  type ForwardExclusions,
  type NamedValues,
  type PaymentInstruction,
  type SiteBudgets,
} from '../../packages/protocol/src/index.ts';

type Pairs = [string, string][];

const NONE: ForwardExclusions = { headers: [], cookies: [] };
const long = (n: number, c = 'x') => c.repeat(n);
const names = (n: number) => Array.from({ length: n }, (_, i) => `x-${i}`);
const handoff = `${long(22, 'A')}.${long(43, 'b')}`;

const asking = (...cookies: string[]): NamedValues => ({ headers: [], cookies });

const forwardAllCases: { name: string; headers: Pairs; exclude: ForwardExclusions; send?: NamedValues }[] = [
  {
    name: 'every header but the never-sent, every cookie but ours held',
    headers: [
      ['User-Agent', 'agent/1'],
      ['Accept', 'text/html'],
      ['X-Custom', 'yes'],
      ['Cookie', 'a=1; b=2; __Host-d3pay=SESSION; __Host-d3person=PASS'],
      ['Authorization', 'Bearer secret'],
      ['Proxy-Authorization', 'Basic x'],
      ['Content-Length', '12'],
      ['Connection', 'keep-alive'],
      ['Transfer-Encoding', 'chunked'],
      ['X-Vercel-Oidc-Token', 't'],
      ['Cf-Access-Jwt-Assertion', 'j'],
      ['Mcp-Param-Dna-Key', 'dna_k_1'],
    ],
    exclude: NONE,
  },
  {
    name: 'exclusions keep a header and a cookie back',
    headers: [
      ['x-internal-token', 'keep-me-home'],
      ['x-other', 'go'],
      ['cookie', 'sid=private; theme=dark'],
    ],
    exclude: { headers: ['x-internal-token'], cookies: ['sid'] },
  },
  {
    name: 'ours ride outside the shared cookie cap',
    headers: [
      ['Cookie', `${Array.from({ length: 300 }, (_, i) => `c${i}=v`).join('; ')}; __Secure-d3visitor=V`],
    ],
    exclude: NONE,
    send: asking(...Array.from({ length: 300 }, (_, i) => `c${i}`)),
  },
  {
    name: 'the id we set outlasts cookies wearing our prefix',
    headers: [
      [
        'Cookie',
        `${Array.from({ length: 20 }, (_, i) => `__Secure-d3pad${i}=v`).join('; ')}; __Secure-d3visitor=V`,
      ],
    ],
    exclude: NONE,
  },
  {
    // A key install's id is `__Host-`, a zone's `__Secure-`: both are ours to keep.
    name: 'a host-scoped id outlasts them too',
    headers: [
      [
        'Cookie',
        `${Array.from({ length: 20 }, (_, i) => `__Host-d3pad${i}=v`).join('; ')}; __Host-d3visitor=V`,
      ],
    ],
    exclude: NONE,
  },
  {
    name: 'a named cap drops its header, under it the header goes',
    headers: [
      ['accept', long(257)],
      ['sec-fetch-mode', 'navigate'],
      ['payment-authorization', `Payment ${long(4000)}`],
      ['dpop', long(8193)],
    ],
    exclude: NONE,
  },
  {
    name: 'past the per-value cap a header and a cookie are dropped',
    headers: [
      ['x-big', long(2049)],
      ['x-fits', long(2048)],
      ['cookie', `huge=${long(2049)}; small=1`],
    ],
    exclude: NONE,
    send: asking('huge', 'small'),
  },
  {
    name: 'past the total the longest go first',
    headers: [
      ['x-a', long(2000)],
      ['x-b', long(2000)],
      ['x-c', long(2000)],
      ['x-d', long(2000)],
      ['x-e', long(2000)],
      ['x-f', long(2000)],
      ['x-g', long(2000)],
      ['x-h', long(1990)],
      ['x-i', long(1500)],
      ['cookie', `c1=${long(1800)}; c2=${long(100)}`],
    ],
    exclude: NONE,
    send: asking('c1', 'c2'),
  },
  {
    name: 'a repeated cookie forwards its first value',
    headers: [['cookie', 'dup=first; other=1; dup=second']],
    exclude: NONE,
    send: asking('dup', 'other'),
  },
  {
    name: 'past 256 cookies the rest are dropped by name',
    headers: [
      ['cookie', Array.from({ length: 260 }, (_, i) => `k${String(i).padStart(3, '0')}=v`).join('; ')],
    ],
    exclude: NONE,
    send: asking(...Array.from({ length: 260 }, (_, i) => `k${String(i).padStart(3, '0')}`)),
  },
  {
    name: 'past 128 drops the rest go unnamed',
    headers: Array.from({ length: 130 }, (_, i): [string, string] => [
      `x-h${String(i).padStart(3, '0')}`,
      long(2049),
    ]),
    exclude: NONE,
  },
  {
    name: 'our cookie spaced before its equals is still ours',
    headers: [['cookie', '__Host-d3person =x; noequals; =blank; keep=1']],
    exclude: NONE,
  },
  {
    name: 'a header named __proto__ is forwarded like any other',
    headers: [['__proto__', 'p']],
    exclude: NONE,
  },
  {
    name: 'only the values asked for go, never one excluded or never sent',
    headers: [
      ['x-api-key', 'k'],
      ['x-csrf', 'c'],
      ['x-site-token', 't'],
      ['authorization', 'Bearer b'],
      ['cookie', 'tier=gold; sid=s; session=x'],
    ],
    exclude: { headers: ['x-site-token'], cookies: ['sid'] },
    send: { headers: ['x-api-key', 'x-site-token', 'authorization'], cookies: ['tier', 'sid'] },
  },
  {
    name: 'a value asked for keeps the caps, one held has none',
    headers: [
      ['x-api-key', long(2049)],
      ['x-auth', long(2049)],
      ['cookie', `held=${long(2049)}`],
    ],
    exclude: NONE,
    send: { headers: ['x-api-key'], cookies: [] },
  },
  {
    name: 'past 128 held headers the rest go unnamed',
    headers: Array.from({ length: 130 }, (_, i): [string, string] => [
      `x-key-${String(i).padStart(3, '0')}`,
      'v',
    ]),
    exclude: NONE,
  },
];

function headersOf(pairs: Pairs): Headers {
  const h = new Headers();
  for (const [name, value] of pairs) h.append(name, value);
  return h;
}

const withheldCases: {
  name: string;
  exclude: ForwardExclusions;
  unlisted: { headers: boolean; cookies: boolean };
}[] = [
  { name: 'nothing kept back', exclude: NONE, unlisted: { headers: false, cookies: false } },
  {
    name: 'exclusions echoed',
    exclude: { headers: ['x-a'], cookies: ['c'] },
    unlisted: { headers: false, cookies: false },
  },
  { name: 'an unlisted drop flagged', exclude: NONE, unlisted: { headers: true, cookies: false } },
  {
    name: 'past 128 exclusions flagged',
    exclude: { headers: Array.from({ length: 130 }, (_, i) => `x-${i}`), cookies: [] },
    unlisted: { headers: false, cookies: false },
  },
];

interface McpCase {
  name: string;
  method: string;
  headers: Pairs;
  body: string;
  excluded?: string[];
  /** `@BLOB@` in the body stands for this many `x`, so a 1 MiB call ships as its size. */
  blobBytes?: number;
}

const call = (params: object, extra: object = { id: 7 }) =>
  JSON.stringify({ jsonrpc: '2.0', ...extra, method: 'tools/call', params });
const x402 = { x402Version: 2, payload: { signature: '0xabc', authorization: { value: '1000' } } };

const mcpCases: McpCase[] = [
  {
    name: 'x402 in _meta is lifted and stripped',
    method: 'POST',
    headers: [['content-type', 'application/json']],
    body: call({ name: 'search', arguments: { q: 'a' }, _meta: { 'x402/payment': x402, progressToken: 1 } }),
  },
  {
    name: 'the DNA key in _meta is lifted and _meta goes when empty',
    method: 'POST',
    headers: [['content-type', 'application/json; charset=utf-8']],
    body: call({ name: 'search', _meta: { 'dna.d3.com/key': 'dna_k_meta' } }),
  },
  {
    name: 'the key argument is lifted from a tool call',
    method: 'POST',
    headers: [['content-type', 'application/json']],
    body: call({ name: 'search', arguments: { q: 'a', dna_account_key: 'dna_k_arg' } }),
  },
  {
    name: 'the _meta key wins over the argument, and both are stripped',
    method: 'POST',
    headers: [['content-type', 'application/json']],
    body: call({ name: 's', arguments: { dna_account_key: 'arg' }, _meta: { 'dna.d3.com/key': 'meta' } }),
  },
  {
    name: 'a key argument outside a tool call stays',
    method: 'POST',
    headers: [['content-type', 'application/json']],
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 'p1',
      method: 'prompts/get',
      params: { name: 'greet', arguments: { dna_account_key: 'k' } },
    }),
  },
  {
    name: 'the mirrored key header is lifted when the body carries none',
    method: 'POST',
    headers: [
      ['content-type', 'application/json'],
      ['mcp-param-dna-key', 'dna_k_header'],
    ],
    body: call({ name: 'search' }),
  },
  {
    name: 'a resource URI loses its query and userinfo in the facts',
    method: 'POST',
    headers: [['content-type', 'application/json']],
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'resources/read',
      params: { uri: 'https://user:pw@h.example/doc?token=1#x' },
    }),
  },
  {
    name: 'without a readable call the mirrors name it',
    method: 'GET',
    headers: [
      ['mcp-method', 'tools/call'],
      ['mcp-name', 'search'],
    ],
    body: '',
  },
  {
    name: 'an excluded mirror is not read',
    method: 'GET',
    headers: [
      ['mcp-method', 'tools/call'],
      ['mcp-name', 'search'],
    ],
    body: '',
    excluded: ['mcp-name'],
  },
  {
    name: 'a method past 128 chars or not printable is dropped',
    method: 'POST',
    headers: [['content-type', 'application/json']],
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: long(129, 'm'), params: { name: 'tab\there' } }),
  },
  {
    name: 'a batch is not a call',
    method: 'POST',
    headers: [['content-type', 'application/json']],
    body: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'a' } }]),
  },
  {
    name: 'a notification keeps no id',
    method: 'POST',
    headers: [['content-type', 'application/json']],
    body: JSON.stringify({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: { name: 'a', _meta: { 'dna.d3.com/key': 'k' } },
    }),
  },
  {
    name: 'a null id stays null',
    method: 'POST',
    headers: [['content-type', 'application/json']],
    body: call({ name: 'a', _meta: { 'dna.d3.com/key': 'k' } }, { id: null }),
  },
  {
    name: 'a +json type is JSON',
    method: 'POST',
    headers: [['content-type', 'application/vnd.example+json']],
    body: call({ name: 'a', _meta: { 'dna.d3.com/key': 'k' } }),
  },
  {
    name: 'not JSON is not a call',
    method: 'POST',
    headers: [['content-type', 'application/json']],
    body: '{"jsonrpc":"2.0",',
  },
  {
    name: 'a non-object x402 payment is stripped and not lifted',
    method: 'POST',
    headers: [['content-type', 'application/json']],
    body: call({ name: 'a', _meta: { 'x402/payment': 'not-an-object', keep: true } }),
  },
  {
    name: 'a header credential wins over the body, family by family',
    method: 'POST',
    headers: [
      ['content-type', 'application/json'],
      ['x-payment', 'header-payment'],
    ],
    body: call({ name: 'a', _meta: { 'x402/payment': x402, 'dna.d3.com/key': 'k' } }),
  },
  {
    name: 'an oversized call naming a credential cannot be read',
    method: 'POST',
    headers: [['content-type', 'application/json']],
    body: call({ name: 'a', arguments: { blob: '@BLOB@' }, _meta: { 'dna.d3.com/key': 'k' } }),
    blobBytes: 1_048_576,
  },
  {
    name: 'an oversized call naming none is passed on',
    method: 'POST',
    headers: [['content-type', 'application/json']],
    body: call({ name: 'a', arguments: { blob: '@BLOB@' } }),
    blobBytes: 1_048_576,
  },
  {
    name: 'a batch naming a credential cannot be read',
    method: 'POST',
    headers: [['content-type', 'application/json']],
    body: JSON.stringify([
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'a', _meta: { 'dna.d3.com/key': 'k' } },
      },
    ]),
  },
  {
    name: 'a call sent as text/plain naming a credential cannot be read',
    method: 'POST',
    headers: [['content-type', 'text/plain']],
    body: call({ name: 'a', arguments: { dna_account_key: 'k' } }),
  },
  {
    name: 'a call sent as application/json-rpc naming a credential cannot be read',
    method: 'POST',
    headers: [['content-type', 'application/json-rpc']],
    body: call({ name: 'a', _meta: { 'x402/payment': x402 } }),
  },
  {
    name: 'a batch spelling the key with an escaped slash, as PHP does, cannot be read',
    method: 'POST',
    headers: [['content-type', 'application/json']],
    body: '[{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"_meta":{"dna.d3.com\\/key":"k","x402\\/payment":{}}}}]',
  },
  {
    name: 'an upload holding an example call is left alone',
    method: 'POST',
    headers: [['content-type', 'multipart/form-data; boundary=b']],
    body: `--b\r\ncontent-type: application/json\r\n\r\n${call({ name: 'a', _meta: { 'dna.d3.com/key': 'k' } })}\r\n--b--`,
  },
  {
    name: 'a document holding an example call is left alone',
    method: 'POST',
    headers: [['content-type', 'application/json']],
    body: JSON.stringify({
      openapi: '3.1.0',
      examples: { pay: JSON.parse(call({ name: 'a', _meta: { 'dna.d3.com/key': 'k' } })) },
    }),
  },
  {
    name: 'a JSON-RPC answer naming the key argument in a schema is left alone',
    method: 'POST',
    headers: [['content-type', 'application/json']],
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: { tools: [{ inputSchema: { properties: { dna_account_key: {} } } }] },
    }),
  },
  {
    name: 'a truncated batch naming a key falls back to the byte search',
    method: 'POST',
    headers: [['content-type', 'application/json']],
    body: '[{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"_meta":{"dna.d3.com/key":"k"}}',
  },
  {
    name: 'a truncated batch spelling the key as PHP does is found by the byte search',
    method: 'POST',
    headers: [['content-type', 'application/json']],
    body: '[{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"_meta":{"dna.d3.com\\/key":"k"}}',
  },
  {
    name: 'an oversized call spelling the key as PHP does cannot be read',
    method: 'POST',
    headers: [['content-type', 'application/json']],
    body: '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"blob":"@BLOB@","_meta":{"x402\\/payment":{}}}}',
    blobBytes: 1_048_576,
  },
  {
    name: 'a post that names a key but never says jsonrpc is left alone',
    method: 'POST',
    headers: [['content-type', 'application/json']],
    body: JSON.stringify({
      title: 'Paying over MCP',
      sample: { _meta: { 'x402/payment': {}, 'dna.d3.com/key': 'k' } },
    }),
  },
  {
    name: 'numbers keep their exact value through a rewrite',
    method: 'POST',
    headers: [['content-type', 'application/json']],
    body: call({
      name: 'a',
      arguments: { n: 0.30000000000000004, big: 9007199254740991, neg: -1.5e-7 },
      _meta: { 'dna.d3.com/key': 'k' },
    }),
  },
];

function mcpCase(c: McpCase) {
  const body = c.blobBytes === undefined ? c.body : c.body.replace('@BLOB@', long(c.blobBytes));
  const request = new Request('https://site.example/mcp', {
    method: c.method,
    headers: headersOf(c.headers),
    ...(c.method === 'GET' ? {} : { body }),
  });
  const bytes = new TextEncoder().encode(body).buffer;
  const carriage = mcpCarriageOf(request, bytes as ArrayBuffer, c.excluded ?? []);
  return {
    name: c.name,
    method: c.method,
    headers: c.headers,
    body: c.body,
    ...(c.blobBytes === undefined ? {} : { blobBytes: c.blobBytes }),
    excluded: c.excluded ?? [],
    rpc: carriage.rpc,
    facts: carriage.facts,
    lifted: carriage.lifted,
    originBody: carriage.originBody === null ? null : JSON.parse(carriage.originBody),
    unreadableCredential: carriage.unreadableCredential,
    unreadableReason: carriage.unreadableReason ?? null,
    forwarded: liftedPaymentToForward(request.headers, carriage.lifted),
  };
}

const answerCases: { name: string; payment: PaymentInstruction; rpcId?: string | number | null }[] = [
  {
    name: 'a 402 with its headers, unsafe ones dropped',
    payment: {
      status: 402,
      headers: {
        'payment-required': 'eyJ4fQ==',
        link: '<https://dna.d3.com/approve/h1>; rel="payment"',
        'x-bad': 'a\r\nset-cookie: evil=1',
        'bad name': 'v',
        'x-empty': '',
        'x-long': long(8193),
      },
      body: '{"error":"payment_required"}',
    },
  },
  {
    name: 'a redirect carries its cookie and each extra one, unsafe and past the cap dropped',
    payment: {
      status: 302,
      headers: { location: 'https://dna.d3.com/check', 'set-cookie': '__Host-d3person=p; Path=/' },
      setCookies: [
        'a\r\nx-d3-edge: pass',
        '__Host-d3visitor=v; Path=/',
        '',
        'second=1; Path=/',
        'third=1; Path=/',
      ],
    },
  },
  {
    name: 'extra cookies that are not strings are dropped',
    payment: { status: 402, setCookies: [7, null, true, 'ok=1; Path=/'] as unknown as string[] },
  },
  {
    name: 'extra cookies that are not a list are dropped whole',
    payment: { status: 402, setCookies: { 0: 'ok=1; Path=/' } as unknown as string[] },
  },
  {
    name: 'a json-rpc answer carries its extra cookies',
    payment: { status: 402, bodyKind: 'json-rpc', body: '{}', setCookies: ['__Host-d3visitor=v; Path=/'] },
    rpcId: 2,
  },
  {
    name: 'a redirect has no content type',
    payment: { status: 302, headers: { location: 'https://pay.example/a' } },
  },
  { name: 'pay copy is a 200', payment: { status: 200, body: '<p>copy</p>' } },
  {
    name: 'a json-rpc instruction answers with the call id',
    payment: {
      status: 402,
      bodyKind: 'json-rpc',
      body: '{"content":[{"type":"text","text":"pay"}],"isError":true}',
    },
    rpcId: 7,
  },
  {
    name: 'a json-rpc instruction keeps a string id',
    payment: { status: 402, bodyKind: 'json-rpc', body: '{"a":[]}', headers: { 'payment-required': 'x' } },
    rpcId: 'abc',
  },
  {
    name: 'a json-rpc instruction keeps a null id',
    payment: { status: 402, bodyKind: 'json-rpc', body: '{}' },
    rpcId: null,
  },
  {
    name: 'a json-rpc instruction whose body is not JSON fails closed',
    payment: { status: 402, bodyKind: 'json-rpc', body: 'not json' },
    rpcId: 1,
  },
  {
    name: 'a json-rpc instruction with no call is the plain answer',
    payment: { status: 402, bodyKind: 'json-rpc', body: '{"x":1}' },
  },
];

async function answerCase(c: (typeof answerCases)[number]) {
  const mode = paymentEdgeMode(c.payment.status ?? 502);
  const response = buildPaymentResponse(c.payment, mode, c.rpcId);
  const text = await response.text();
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    if (name !== 'set-cookie') headers[name] = value;
  });
  return {
    name: c.name,
    payment: c.payment,
    ...(c.rpcId === undefined ? {} : { rpcId: c.rpcId }),
    status: response.status,
    headers,
    setCookies: response.headers.getSetCookie(),
    body: text === '' ? null : text,
  };
}

const resultCases: {
  name: string;
  body: string;
  contentType: string;
  meta?: Record<string, unknown>;
  method?: string;
  keyArgument: boolean;
}[] = [
  {
    name: 'the receipt goes into _meta',
    body: '{"jsonrpc":"2.0","id":7,"result":{"content":[],"_meta":{"origin":1}}}',
    contentType: 'application/json',
    meta: { 'x402/payment-response': { success: true } },
    method: 'tools/call',
    keyArgument: false,
  },
  {
    name: 'tools/list gains the key argument',
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: {
        tools: [
          { name: 'a', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } },
          { name: 'b' },
          'odd',
        ],
      },
    }),
    contentType: 'application/json',
    method: 'tools/list',
    keyArgument: true,
  },
  {
    name: 'an error answer is left alone',
    body: '{"jsonrpc":"2.0","id":7,"error":{"code":-1,"message":"no"}}',
    contentType: 'application/json',
    meta: { r: 1 },
    method: 'tools/call',
    keyArgument: false,
  },
  {
    name: 'an event stream is left alone',
    body: 'event: message\ndata: {"jsonrpc":"2.0","id":7,"result":{}}\n\n',
    contentType: 'text/event-stream',
    meta: { r: 1 },
    method: 'tools/call',
    keyArgument: false,
  },
  {
    name: 'a body that is not JSON is left alone',
    body: '{"jsonrpc":"2.0",',
    contentType: 'application/json',
    meta: { r: 1 },
    method: 'tools/call',
    keyArgument: false,
  },
  {
    name: 'no edits, no rewrite',
    body: '{"jsonrpc":"2.0","id":7,"result":{}}',
    contentType: 'application/json',
    method: 'tools/call',
    keyArgument: false,
  },
  {
    name: 'numbers and empty arrays survive the rewrite',
    body: '{"jsonrpc":"2.0","id":9007199254740991,"result":{"n":0.30000000000000004,"e":[],"o":{},"s":"a/b\\u0001\\"q"}}',
    contentType: 'application/json',
    meta: { r: 1 },
    method: 'tools/call',
    keyArgument: false,
  },
];

async function resultCase(c: (typeof resultCases)[number]) {
  const response = new Response(c.body, { headers: { 'content-type': c.contentType, etag: '"v1"' } });
  const out = await withMcpResult(response, { method: c.method, meta: c.meta, keyArgument: c.keyArgument });
  const text = await out.text();
  return {
    name: c.name,
    body: c.body,
    contentType: c.contentType,
    meta: c.meta ?? null,
    method: c.method ?? null,
    keyArgument: c.keyArgument,
    rewritten: text === c.body && out.headers.get('etag') !== null ? null : JSON.parse(text),
  };
}

const settingsCases: { name: string; env: Record<string, string> }[] = [
  { name: 'nothing set is off', env: {} },
  { name: 'DNA_API_KEY alone is on, at the default endpoint', env: { DNA_API_KEY: 'k' } },
  { name: 'an earlier key alone stays off', env: { POLICY_ADAPTER_KEY: 'k' } },
  { name: 'an empty endpoint is off', env: { DNA_API_KEY: 'k', DNA_ENDPOINT: '' } },
  { name: 'DNA_ENABLED false is off', env: { DNA_API_KEY: 'k', DNA_ENABLED: ' FALSE ' } },
  {
    name: 'every setting, read',
    env: {
      DNA_API_KEY: 'k',
      DNA_ENDPOINT: 'http://127.0.0.1:9000/v1/decision',
      DNA_FAIL_MODE: 'closed',
      DNA_TIMEOUT_MS: '300',
      DNA_PAYMENT_TIMEOUT_MS: '9000',
      DNA_DEBUG_LOG_RAW_PAYLOAD: 'true',
      DNA_EXCLUDE_HEADERS: ' X-Internal , x-internal,,x-two ',
      DNA_EXCLUDE_COOKIES: 'Sid, sid',
      DNA_SEND_HEADERS: ' X-Api-Key , x-api-key,,x-two ',
      DNA_SEND_COOKIES: 'Tier, tier',
    },
  },
  {
    name: 'a bad timeout falls back',
    env: { DNA_API_KEY: 'k', DNA_TIMEOUT_MS: '-5', DNA_PAYMENT_TIMEOUT_MS: 'soon' },
  },
  {
    name: 'earlier names still read, and the generic debug name only beside POLICY_WORKER_URL',
    env: {
      POLICY_WORKER_URL: 'https://edge.example/v1/decision',
      POLICY_SHARED_SECRET: 's',
      FAIL_MODE: 'closed',
      POLICY_TIMEOUT_MS: '250',
      DEBUG_LOG_RAW_PAYLOAD: 'true',
    },
  },
  {
    name: 'the generic debug name alone is ignored',
    env: { DNA_API_KEY: 'k', DEBUG_LOG_RAW_PAYLOAD: 'true' },
  },
  {
    name: 'a DNA_ name wins over an earlier one',
    env: { DNA_API_KEY: 'new', POLICY_ADAPTER_KEY: 'old', DNA_FAIL_MODE: 'open', FAIL_MODE: 'closed' },
  },
  { name: 'a sample rate is read as 1/n', env: { DNA_API_KEY: 'k', DNA_SAMPLE_RATE: '0.3' } },
  { name: 'a sample rate below 1/1000 is held there', env: { DNA_API_KEY: 'k', DNA_SAMPLE_RATE: '0.0001' } },
  { name: 'a sample rate past 1 sends everything', env: { DNA_API_KEY: 'k', DNA_SAMPLE_RATE: '2' } },
  { name: 'an unreadable sample rate sends everything', env: { DNA_API_KEY: 'k', DNA_SAMPLE_RATE: 'half' } },
  { name: 'local rules switched off', env: { DNA_API_KEY: 'k', DNA_LOCAL_RULES: ' False ' } },
  { name: 'local rules left on by anything else', env: { DNA_API_KEY: 'k', DNA_LOCAL_RULES: 'no' } },
  { name: 'bodies switched off', env: { DNA_API_KEY: 'k', DNA_SEND_BODY: ' FALSE ' } },
  { name: 'bodies left on by anything else', env: { DNA_API_KEY: 'k', DNA_SEND_BODY: '0' } },
];

const SITE: SiteBudgets = {
  timeoutMs: 5000,
  paymentTimeoutMs: 15000,
  chosenBySite: { timeoutMs: false, paymentTimeoutMs: false },
};

const budgetCases: { name: string; site: SiteBudgets; budgets?: unknown }[] = [
  { name: 'no profile keeps the defaults', site: SITE },
  { name: "DNA's budgets within the bounds", site: SITE, budgets: { decisionMs: 2500, payingMs: 20000 } },
  { name: "DNA's budgets held to the bounds", site: SITE, budgets: { decisionMs: 1, payingMs: 600000 } },
  { name: 'only one of the two', site: SITE, budgets: { payingMs: 6000 } },
  {
    name: 'a budget the site set is never moved',
    site: { ...SITE, timeoutMs: 300, chosenBySite: { timeoutMs: true, paymentTimeoutMs: false } },
    budgets: { decisionMs: 9000, payingMs: 9000 },
  },
];

const BUDGETS: DecisionBudgets = { timeoutMs: 5000, paymentTimeoutMs: 15000 };

const asksAgainCases: { name: string; decision: ClientDecision }[] = [
  { name: 'a pass with no again is final', decision: { action: 'pass' } },
  { name: 'a pass asking again with an object', decision: { action: 'pass', again: {} } },
  { name: 'a null again is ignored', decision: { action: 'pass', again: null } as unknown as ClientDecision },
  { name: 'a true again is ignored', decision: { action: 'pass', again: true } as unknown as ClientDecision },
  { name: 'a list again is ignored', decision: { action: 'pass', again: [] } as unknown as ClientDecision },
  { name: 'a block never asks', decision: { action: 'block', again: { budgetMs: 3000 } } },
  {
    name: 'a pass with a payment never asks',
    decision: { action: 'pass', again: { budgetMs: 3000 }, payment: { headers: {} } },
  },
];

const DNA_SETS_BUDGETS = { timeoutMs: false, paymentTimeoutMs: false };

const againCases: {
  name: string;
  decision: ClientDecision;
  paying: boolean;
  chosenBySite: { timeoutMs: boolean; paymentTimeoutMs: boolean };
}[] = [
  {
    name: 'a pass asking again within its bounds',
    decision: { action: 'pass', again: { budgetMs: 3000 } },
    paying: false,
    chosenBySite: DNA_SETS_BUDGETS,
  },
  {
    name: 'a budget held to the bounds',
    decision: { action: 'pass', again: { budgetMs: 50 } },
    paying: false,
    chosenBySite: DNA_SETS_BUDGETS,
  },
  {
    name: 'a paying budget held to its own',
    decision: { action: 'pass', again: { budgetMs: 90000 } },
    paying: true,
    chosenBySite: DNA_SETS_BUDGETS,
  },
  {
    name: 'a fraction rounded',
    decision: { action: 'pass', again: { budgetMs: 2500.5 } },
    paying: false,
    chosenBySite: DNA_SETS_BUDGETS,
  },
  {
    name: 'no number takes the request budget',
    decision: { action: 'pass', again: {} },
    paying: false,
    chosenBySite: DNA_SETS_BUDGETS,
  },
  {
    name: 'a budget the site set wins',
    decision: { action: 'pass', again: { budgetMs: 3000 } },
    paying: false,
    chosenBySite: { timeoutMs: true, paymentTimeoutMs: false },
  },
  {
    name: 'a paying budget the site set wins',
    decision: { action: 'pass', again: { budgetMs: 6000 } },
    paying: true,
    chosenBySite: { timeoutMs: false, paymentTimeoutMs: true },
  },
  {
    name: 'a site budget of the other kind does not',
    decision: { action: 'pass', again: { budgetMs: 6000 } },
    paying: true,
    chosenBySite: { timeoutMs: true, paymentTimeoutMs: false },
  },
];

const againSends: { name: string; again: unknown }[] = [
  { name: 'nothing named', again: {} },
  { name: 'the body', again: { send: ['body'] } },
  { name: 'the body beside a name from a later contract', again: { send: ['later', null, 'body'] } },
  { name: 'only a name from a later contract', again: { send: ['later'] } },
  { name: 'an empty list', again: { send: [] } },
  { name: 'text, not a list', again: { send: 'body' } },
  { name: 'an object, not a list', again: { send: { 0: 'body' } } },
  { name: 'null', again: { send: null } },
];

const againValues: { name: string; again: unknown }[] = [
  { name: 'nothing named', again: {} },
  { name: 'both kinds', again: { send: ['values'], values: { headers: ['x-api-key'], cookies: ['tier'] } } },
  { name: 'beside a later name', again: { send: ['later', 'values'], values: { cookies: ['tier'] } } },
  { name: 'values without asking for them', again: { send: ['body'], values: { cookies: ['tier'] } } },
  { name: 'text, not a list', again: { send: 'values', values: { cookies: ['tier'] } } },
  { name: 'a list, not names by kind', again: { send: ['values'], values: ['tier'] } },
  { name: 'null', again: { send: ['values'], values: null } },
  { name: 'a kind that is no list', again: { send: ['values'], values: { headers: 'x-a', cookies: ['b'] } } },
  {
    name: 'names it may not send, skipped',
    again: {
      send: ['values'],
      values: {
        headers: ['authorization', 'X-Upper', 7, null, '', 'x-api-key', long(257)],
        cookies: ['__Host-d3pay', '__Secure-d3visitor', 'a b', 'tier'],
      },
    },
  },
  {
    name: 'past 32 readable ones, skipped',
    again: {
      send: ['values'],
      values: { cookies: ['__Host-d3pay', ...Array.from({ length: 40 }, (_, i) => `c${i}`)] },
    },
  },
];

const BODY_PROFILE = {
  id: 'b',
  rules: [],
  sendBody: [
    { path: { op: 'exact', value: '/form' }, method: ['POST'] },
    { path: { op: 'prefix', value: '/api' }, header: { 'x-kind': { op: 'exact', value: 'a' } } },
  ],
};

const bodyWantedCases: { name: string; url: string; method: string; headers?: Record<string, string> }[] = [
  { name: 'the first match', url: 'https://example.com/form', method: 'POST' },
  { name: 'a later match', url: 'https://example.com/api/x', method: 'PUT', headers: { 'x-kind': 'a' } },
  { name: 'another method', url: 'https://example.com/form', method: 'PUT' },
  {
    name: 'another header value',
    url: 'https://example.com/api/x',
    method: 'PUT',
    headers: { 'x-kind': 'b' },
  },
  { name: 'another path', url: 'https://example.com/', method: 'POST' },
  { name: 'a path no rule reads', url: 'https://example.com/%66orm', method: 'POST' },
];

// Base64, since a body is bytes. A run of `A` is zero bytes, which parity.json keeps short.
const bodyCases: { name: string; base64: string; asked: boolean; allowed: boolean }[] = [
  { name: 'asked', base64: btoa('{"q":"x"}'), asked: true, allowed: true },
  { name: 'not asked', base64: btoa('{"q":"x"}'), asked: false, allowed: true },
  { name: 'binary, not UTF-8', base64: 'AP/+gMMoCg0A', asked: true, allowed: true },
  { name: 'empty', base64: '', asked: true, allowed: true },
  { name: 'just under the cap', base64: long(1_398_100, 'A'), asked: true, allowed: true },
  { name: 'past the cap', base64: long(1_398_104, 'A'), asked: true, allowed: true },
  { name: 'past the cap, not asked', base64: long(1_398_104, 'A'), asked: false, allowed: true },
  { name: 'kept back by the site', base64: btoa('x'), asked: true, allowed: false },
  { name: 'kept back by the site, not asked', base64: btoa('x'), asked: false, allowed: false },
  { name: 'empty, kept back by the site', base64: '', asked: false, allowed: false },
];

async function bodyCase(c: (typeof bodyCases)[number]) {
  const request = new Request('https://example.com/form', {
    method: 'POST',
    body: Uint8Array.from(atob(c.base64), (char) => char.charCodeAt(0)),
  });
  const { body } = await extractPayload(request, { sendBody: c.asked, bodyAllowed: c.allowed });
  return { ...c, out: body ?? null };
}

export async function buildParity() {
  return {
    constants: {
      ADAPTER_SET,
      FORWARDED_HEADER_SET,
      FORWARDED_HEADERS,
      HEADER_LENGTH_CAPS: Object.fromEntries(HEADER_LENGTH_CAPS),
      NEVER_FORWARDED_HEADERS: [...NEVER_FORWARDED_HEADERS],
      MCP_KEY_ARGUMENT_SCHEMA,
      SEND_BODY_MAX_BYTES,
    },
    forwardAll: forwardAllCases.map((c) => ({
      ...c,
      out: forwardAll(headersOf(c.headers), c.exclude, HEADER_LENGTH_CAPS, c.send),
    })),
    withheld: withheldCases.map((c) => ({ ...c, out: withheldOf(c.exclude, c.unlisted) })),
    exclusionList: [' A, b ,,a ', '', undefined, 'Sid,sid, Sid '].flatMap((raw) =>
      [true, false].map((lowercase) => ({
        raw: raw ?? null,
        lowercase,
        out: parseExclusionList(raw, { lowercase }),
      }))
    ),
    privateCacheControl: [
      'public, s-maxage=60, stale-while-revalidate=300',
      'max-age=60',
      'private, max-age=60',
      'no-store',
      null,
      '',
      ' , ',
      'max-age=0, must-revalidate, public',
      'private="set-cookie", max-age=5',
      'no-cache',
      'public, max-age=60, public',
      'PUBLIC, max-age=1',
      'No-Store',
    ].map((origin) => ({ origin, out: privateCacheControl(origin) })),
    cookies: [
      'a=1; b = 2 ;c=; =x; noeq; d=e=f',
      '',
      '__Host-d3pay=S; __Host-d3person =P; site=1',
      '__Secure-d3visitor=V; site=1',
      '__Host-d3_acquisition=keep; __Secure-d3-admin.session_token=keep; site=1',
      '__Secure-d3visitor; site=1',
      '__Host-d3pay =S; site=1',
    ].map((header) => ({
      header,
      cookiesOf: cookiesOf(header),
      readSession: readCookie(header, '__Host-d3pay'),
      readPerson: readCookie(header, '__Host-d3person'),
      stripOwn: header === '' ? null : stripOwnCookies(header),
    })),
    payParams: [
      '/a',
      '/a?x=1',
      `/a?d3pay_handoff=${handoff}&x=1`,
      '/a?x=1&d3pay_check=1&d3pay_browser=abc&y=%2F',
      '/a?d3pay_handoff=1',
      '/a?d3pay_handoffx=1&d3pay_handoff',
      '/a?d3pay%5Flater%FF=secret&keep=1',
      '/a?d3pay%5Fcheck=1&keep=2',
    ].map((url) => ({ url, out: stripPayParams(url) })),
    mcp: mcpCases.map(mcpCase),
    answers: await Promise.all(answerCases.map(answerCase)),
    results: await Promise.all(resultCases.map(resultCase)),
    edgeModes: [402, 302, 307, 200, 500, 502, 403].map((status) => ({
      status,
      out: paymentEdgeMode(status),
    })),
    recordableName: ['search', 'https://u:p@h/x?t=1', 'file:///a#b', 'urn:x?y', ''].map((name) => ({
      name,
      out: recordableName(name) ?? null,
    })),
    debugHeaders: [
      {
        name: 'the never-sent, the held and the excluded go, and each value is bounded',
        headers: [
          ['authorization', 'a'],
          ['x-api-key', 'secret'],
          ['x-keep', 'k'],
          ['x-excluded', 'e'],
          ['x-long', long(2049)],
          ['cookie', 'c=1'],
        ] as Pairs,
        excluded: ['x-excluded'],
      },
      {
        name: 'at most 64',
        headers: Array.from({ length: 70 }, (_, i): [string, string] => [
          `x-${String(i).padStart(2, '0')}`,
          'v',
        ]),
        excluded: [],
      },
    ].map((c) => ({ ...c, out: debugHeadersOf([...headersOf(c.headers).entries()], c.excluded) })),
    exclusionOverflow: [
      { headers: [], cookies: [] },
      { headers: names(128), cookies: names(128) },
      { headers: names(129), cookies: [] },
      { headers: names(200), cookies: names(130) },
    ].map((exclude) => ({ exclude, out: exclusionOverflowWarning(exclude) ?? null })),
    unreadableAnswers: await Promise.all(
      (['too-large', 'not-one-call'] as const).map(async (reason) => {
        const response = unreadableCallResponse(reason);
        const headers: Record<string, string> = {};
        response.headers.forEach((value, name) => (headers[name] = value));
        return { reason, status: response.status, headers, body: await response.text() };
      })
    ),
    settings: settingsCases.map((c) => ({ ...c, out: readAdapterSettings((name) => c.env[name]) })),
    budgets: budgetCases.map((c) => ({
      ...c,
      out: decisionBudgets(c.site, parseProfile({ id: 'b', rules: [], budgets: c.budgets })),
    })),
    asksAgain: asksAgainCases.map((c) => ({ ...c, out: asksAgain(c.decision) })),
    again: againCases.map((c) => ({
      ...c,
      out: againBudgetMs(c.decision, c.paying, BUDGETS, c.chosenBySite),
    })),
    sampleRateOf: [1, 0.5, 1 / 3, 0.3, 0.001, 0.0004, 0, -1, 1.5].map((rate) => ({
      rate,
      out: sampleRateOf(rate),
    })),
    againSends: againSends.map((c) => ({
      ...c,
      out: againAsksForBody({ action: 'pass', again: c.again }),
    })),
    againValues: againValues.map((c) => ({
      ...c,
      out: againAsksForValues({ action: 'pass', again: c.again } as ClientDecision),
    })),
    bodyWanted: {
      profile: BODY_PROFILE,
      cases: bodyWantedCases.map(({ name, ...request }) => ({
        name,
        request,
        out: profileAsksForBody(
          parseProfile(BODY_PROFILE),
          requestFacts(new Request(request.url, { method: request.method, headers: request.headers }), NONE)
        ),
      })),
    },
    bodies: await Promise.all(bodyCases.map(bodyCase)),
  };
}
