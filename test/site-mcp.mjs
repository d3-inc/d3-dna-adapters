// Both proxy suites check the same Pay transport, including replies a site must suppress.
export function replySiteMcp(req, res) {
  if (req.method === 'DELETE') return res.writeHead(204).end();

  const session = req.headers['mcp-session-id'];
  if (session === 'redirect') return res.writeHead(302, { location: '/login' }).end();

  if (session === 'html') return res.writeHead(200, { 'content-type': 'text/html' }).end('login');

  if (session === 'hang') return;

  return res
    .writeHead(200, {
      'content-type': session === 'charset' ? 'application/json; charset=utf-8' : 'application/json',
      'mcp-session-id': 'session',
      'set-cookie': 'private',
      'x-secret': 'private',
    })
    .end('{"result":true}');
}
