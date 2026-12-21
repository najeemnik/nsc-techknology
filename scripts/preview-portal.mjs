/**
 * Preview portal (session tooling — not part of the app).
 *
 * Sits in front of the Vite dev server (:5173) and gives each preview its own
 * first page, so the Arena preview panel can show two separate links:
 *   - PORT=5175                → root opens the OWNER login page (default SPA entry)
 *   - PORT=5174 PREVIEW_REDIRECT=/office4 → root redirects to the OFFICE 4 login page
 *
 * Everything else (SPA assets, /api proxy, HMR websockets) is piped through
 * unchanged to the Vite server, which proxies /api to the API on :3000.
 */
import http from 'node:http';

const TARGET = { host: '127.0.0.1', port: 5173 };
const LISTEN_PORT = Number(process.env.PORT || 5174);
const REDIRECT_ROOT = process.env.PREVIEW_REDIRECT || '';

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
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'text/plain' });
    }
    res.end('preview portal: upstream unavailable');
  });
  req.pipe(upstream);
}

const server = http.createServer((req, res) => {
  const path = (req.url || '/').split('?')[0];
  if (REDIRECT_ROOT && path === '/') {
    res.writeHead(302, { Location: REDIRECT_ROOT });
    res.end();
    return;
  }
  proxyRequest(req, res);
});

// Vite HMR uses websockets — forward upgrade requests too.
server.on('upgrade', (req, socket, head) => {
  const upstream = http.request({ ...TARGET, path: req.url, headers: targetHeaders(req) });
  upstream.on('upgrade', (upRes, upSocket, upHead) => {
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

server.listen(LISTEN_PORT, '0.0.0.0', () => {
  console.log(
    `preview portal :${LISTEN_PORT} → :${TARGET.port}` +
      (REDIRECT_ROOT ? ` (root → ${REDIRECT_ROOT})` : ' (root = owner login)'),
  );
});
