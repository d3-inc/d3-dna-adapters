#!/usr/bin/env node
/// <reference types="node" />
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { parseArgs } from 'node:util';
import { createTestIssuer, type StoredKey } from '../src/issuer';
import { runSellerCheck } from '../src/seller-check';

const KEYS_PATH = '/.well-known/d3-dna-keys.json';

const USAGE = `seller-check --seller <url> --host <public host> --price-path <path> --status-path <path> --paid-path <path> [options]

Plays DNA against a seller. Serves DNA's key document on 127.0.0.1 and nothing else, then sends the
seller price calls, paid calls with good and bad stamps, and status reads. Start the seller with the
printed DNA_ISSUER and DNA_KEYS_URL before running the cases.

  --seller        the seller's base URL, e.g. http://127.0.0.1:3001
  --host          the seller's public host, the stamp's aud
  --price-path    the price route, e.g. /dna/price
  --status-path   the status route with {order} for the order id, e.g. /dna/orders/{order}
  --paid-path     a path the seller sells, e.g. /renew/example.com
  --query         the paid query without '?', e.g. years=1
  --method        the paid method (default POST)
  --unsold-path   a path the seller does not sell (default <paid-path>/not-for-sale)
  --port          the fake DNA port (default 8799)
  --key-file      where the signing key is kept between runs (default .seller-check-key.json)
  --wait-ms       how long to wait for an order to reach fulfilled or failed (default 15000)
  --serve-only    serve the key document and wait, for starting the seller against it
`;

const { values } = parseArgs({
  options: {
    seller: { type: 'string' },
    host: { type: 'string' },
    'price-path': { type: 'string' },
    'status-path': { type: 'string' },
    'paid-path': { type: 'string' },
    query: { type: 'string', default: '' },
    method: { type: 'string', default: 'POST' },
    'unsold-path': { type: 'string' },
    port: { type: 'string', default: '8799' },
    'key-file': { type: 'string', default: '.seller-check-key.json' },
    'wait-ms': { type: 'string', default: '15000' },
    'serve-only': { type: 'boolean', default: false },
    help: { type: 'boolean', default: false },
  },
});

if (values.help) {
  process.stdout.write(USAGE);
  process.exit(0);
}

const keyFile = values['key-file'];
let stored: StoredKey | undefined;
try {
  stored = JSON.parse(readFileSync(keyFile, 'utf8')) as StoredKey;
} catch {
  stored = undefined;
}

const issuer = await createTestIssuer(stored);
if (!stored) writeFileSync(keyFile, JSON.stringify(issuer.stored()), { mode: 0o600 });

const server = createServer((req, res) => {
  const found = new URL(req.url ?? '/', 'http://127.0.0.1').pathname === KEYS_PATH;
  res.writeHead(found ? 200 : 404, { 'content-type': 'application/json' });
  res.end(found ? JSON.stringify(issuer.jwks) : '{}');
});

const port = Number(values.port);
await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
const issuerName = `http://127.0.0.1:${port}`;
process.stdout.write(
  `fake DNA on ${issuerName}\n  DNA_ISSUER=${issuerName}\n  DNA_KEYS_URL=${issuerName}${KEYS_PATH}\n`
);

if (values['serve-only']) {
  await new Promise(() => undefined);
}

const { seller, host } = values;
const pricePath = values['price-path'];
const statusPath = values['status-path'];
const paidPath = values['paid-path'];
if (!seller || !host || !pricePath || !statusPath?.includes('{order}') || !paidPath) {
  process.stderr.write(USAGE);
  process.exit(2);
}

const results = await runSellerCheck({
  seller,
  host,
  issuer,
  issuerName,
  pricePath,
  statusPath,
  paidPath,
  query: values.query,
  method: values.method,
  unsoldPath: values['unsold-path'],
  outcomeWaitMs: Number(values['wait-ms']),
});

for (const r of results) process.stdout.write(`${r.pass ? 'PASS' : 'FAIL'}  ${r.name}\n      ${r.detail}\n`);
const failed = results.filter((r) => !r.pass).length;
process.stdout.write(
  failed === 0 ? `SELLER_CHECK_OK ${results.length} cases\n` : `${failed} of ${results.length} cases failed\n`
);
server.close();
process.exit(failed === 0 ? 0 : 1);
