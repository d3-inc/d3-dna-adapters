// Turns the shipped d3-edge.conf into the config the suite runs: the same
// location blocks, pointed at the mock DNA and the echo origin over plain HTTP.
// Every swap must match exactly once, so a recipe edit that moves one of these
// lines fails here instead of testing something the recipe no longer ships.
// Usage: node render-conf.mjs <host> <out>
import { readFileSync, writeFileSync } from 'node:fs';

const [host, out] = process.argv.slice(2);
const MOCK_PORT = 9020;
const ORIGIN_PORT = 3020;
const LISTEN_PORT = 8130;

const SWAPS = [
  ['server edge-api.d3.com:443;', `server ${host}:${MOCK_PORT};`],
  ['proxy_pass https://d3_edge/v1/forward-auth;', 'proxy_pass http://d3_edge/v1/forward-auth;'],
  ['listen 443 ssl;', `listen ${LISTEN_PORT};`],
  ['server_name example.com;', 'server_name _;'],
  ['proxy_set_header x-d3-adapter-key "d3_k_REPLACE_ME";', 'proxy_set_header x-d3-adapter-key "test-key";'],
];

let conf = readFileSync(new URL('../d3-edge.conf', import.meta.url), 'utf8');
for (const [from, to] of SWAPS) {
  const count = conf.split(from).length - 1;
  if (count !== 1) throw new Error(`d3-edge.conf has ${count} of "${from}", the suite expects 1`);
  conf = conf.replace(from, to);
}

// Both copies of the site's own upstream, in the checked location and its fail-open twin.
const backend = 'proxy_pass http://backend:3000;';
if (conf.split(backend).length - 1 !== 2) throw new Error(`d3-edge.conf no longer has two "${backend}"`);
conf = conf.replaceAll(backend, `proxy_pass http://${host}:${ORIGIN_PORT};`);

// TLS to DNA is the one thing the mock cannot serve.
const tls = /^\s*proxy_ssl_\w+ .*;\n/gm;
if ((conf.match(tls) ?? []).length !== 3) {
  throw new Error('d3-edge.conf no longer has its three proxy_ssl_ lines');
}

conf = conf.replace(tls, '');

writeFileSync(
  out,
  `worker_processes 1;\nerror_log /dev/stderr warn;\nevents {}\nhttp {\n  access_log off;\n${conf}\n}\n`
);
