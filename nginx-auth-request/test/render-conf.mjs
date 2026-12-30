// Usage: node render-conf.mjs <host> <out>. Each swap must match once, so the suite never drifts from the recipe.
import { readFileSync, writeFileSync } from 'node:fs';

const [host, out] = process.argv.slice(2);
const TLS_PORT = 9021;
const ORIGIN_PORT = 3020;
const LISTEN_PORT = 8130;

const SWAPS = [
  ['server edge-api.d3.com:443;', `server ${host}:${TLS_PORT};`],
  ['/etc/ssl/certs/ca-certificates.crt;', '/etc/nginx/dna-test-ca.pem;'],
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

// A location of the site's own with an add_header, checked like the main one.
conf = conf.replace(
  '    location @d3_edge_failopen {',
  `    location /own/ {
        auth_request /_d3_edge;
        auth_request_set $d3_link $upstream_http_x_d3_append_link;
        error_page 500 = @d3_edge_failopen;
        add_header X-Own 1;
        proxy_pass http://${host}:${ORIGIN_PORT};
    }

    location @d3_edge_failopen {`
);

writeFileSync(
  out,
  `worker_processes 1;\nerror_log /dev/stderr warn;\nevents {}\nhttp {\n  access_log off;\n${conf}\n}\n`
);
