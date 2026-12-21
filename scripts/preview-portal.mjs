/**
 * Preview portal (session tooling — not part of the app).
 *
 * Sits in front of the Vite dev server (:5173) and gives each preview its own
 * first page, so the Arena preview panel can show two separate links:
 *   - PORT=5175                        → root opens the OWNER login page (SPA entry)
 *   - PORT=5174 REDIRECT_HTML=true     → root serves a200 HTML page that
 *                                         immediately lands on /office4
 *                                         (OFFICE 4 login page)
 *
 * Everything else (SPA assets, /api proxy, HMR websockets) is piped through
 * unchanged to the Vite server, which proxies /api to the API on :3000.
 * Socket errors are swallowed so an aborted preview health check can never
 * take the portal down.
 */
import http from 'node:http';

const TARGET = { host: '127.0.0.1', port: 5173 };
const LISTEN_PORT = Number(process.env.PORT || 5174);
const OFFICE4_ROOT = process.env.REDIRECT_HTML === 'true';

const REDIRECT_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="0; url=/office4">
<title>NiK Smart Count</title>
<script>location.replace('/office4');</script>
</head>
<body>
<p style="font-family: system-ui, sans-serif; padding: 2rem;">
Opening the Office 4 login… <a href="/office4">Continue</a>
</p>
</body>
</html>
`;

function targetHeaders(req) {
  return { ...req.headers, host: `${TARGET.host}:${TARGET.port}` };
}

function proxyRequest(req, res) {
  const upstream = http.request(
    { ...TARGET, method: req.method, path: req.url, headers: targetHeaders(req) },
    (upRes) => {
      res.writeHead(upRes.statusCode ?? 502, upRes.headers);
      upRes.pipe(res);
    },
  );
  upstream.on('error', () => {
    try {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'text/plain' });
      }
      res.end('preview portal: upstream unavailable');
    } catch {
      /* socket already gone */
    }
  });
  upstream.on('close', () => {
    if (!res.writableEnded) {
      try {
        res.end();
      } catch {
        /* ignore */
      }
    }
  });
  req.on('error', () => upstream.destroy());
  res.on('error', () => upstream.destroy());
  req.pipe(upstream);
}

const server = http.createServer((req, res) => {
  const path = (req.url || '/').split('?')[0];
  if (OFFICE4_ROOT && path === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(REDIRECT_HTML);
    return;
  }
  proxyRequest(req, res);
});

// Vite HMR uses websockets — forward upgrade requests too.
server.on('upgrade', (req, socket, head) => {
  socket.on('error', () => undefined);
  const upstream = http.request({ ...TARGET, path: req.url, headers: targetHeaders(req) });
  upstream.on('upgrade', (upRes, upSocket, upHead) => {
    upSocket.on('error', () => undefined);
    let raw = `HTTP/1.1 101 ${upRes.statusMessage || 'Switching Protocols'}\r\n`;
    for (const [k, v] of Object.entries(upRes.headers)) {
      raw += `${k}: ${Array.isArray(v) ? v.join(', ') : v}\r\n`;
    }
    raw += '\r\n';
    socket.write(raw);
    if (upHead?.length) socket.write(upHead);
    upSocket.pipe(socket);
    socket.pipe(upSocket);
  });
  upstream.on('error', () => socket.destroy());
  if (head?.length) upstream.write(head);
  socket.pipe(upstream);
});

server.on('clientError', (err, socket) => {
  socket.on('error', () => undefined);
  if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
});

// A preview health check must never kill the portal.
process.on('uncaughtException', (err) => {
  console.error('preview portal swallowed:', err?.message ?? err);
});
process.on('unhandledRejection', (err) => {
  console.error('preview portal rejection:', err?.message ?? err);
});

server.listen(LISTEN_PORT, '0.0.0.0', () => {
  console.log(
    `preview portal :${LISTEN_PORT} → :${TARGET.port}` +
      (OFFICE4_ROOT ? ' (root = office4 login page)' : ' (root = owner login)'),
  );
});
