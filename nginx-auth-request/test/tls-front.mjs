// TLS in front of the mock DNA endpoint. Like the real one, it refuses a handshake for any name but its own.
import { readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { createSecureContext, createServer } from 'node:tls';

const { DNA_NAME, TLS_CERT, TLS_KEY, TLS_PORT, MOCK_PORT } = process.env;
const identity = { cert: readFileSync(TLS_CERT), key: readFileSync(TLS_KEY) };
const context = createSecureContext(identity);

createServer(
  {
    ...identity,
    SNICallback: (name, done) => (name === DNA_NAME ? done(null, context) : done(new Error(`not ${name}`))),
  },
  (visitor) => {
    if (visitor.servername !== DNA_NAME) return visitor.destroy();

    const mock = connect(Number(MOCK_PORT), '127.0.0.1');
    visitor.pipe(mock).pipe(visitor);
    visitor.on('error', () => mock.destroy());
    mock.on('error', () => visitor.destroy());
  }
)
  .on('tlsClientError', () => {})
  .listen(Number(TLS_PORT));
