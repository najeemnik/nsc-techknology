/**
 * Preview portal (session tooling — not part of the app).
 *
 * Sits in front of the Vite dev server (:5173) and gives each preview an
 * automatic sign-in landing page so the panel opens straight on a dashboard:
 *   - PORT=5175 AUTO_LOGIN=owner   → root signs in as the owner → /owner
 *   - PORT=5174 AUTO_LOGIN=office4 → root signs in as Office 4   → /office4/dashboard
 *
 * Credentials come from PREVIEW_EMAIL / PREVIEW_PASSWORD environment
 * variables at process start — they are interpolated into the served page
 * at runtime and never stored in this file or the repository. The landing
 * page performs a REAL login (audited session, revocable like any other);
 * if it fails, a manual form (office4 also links the normal login page)
 * is shown. Everything else (SPA, /api proxy, HMR) is proxied unchanged.
 * Socket errors are swallowed so aborted health checks cannot kill it.
 */
import http from 'node:http';

const TARGET = { host: '127.0.0.1', port: 5173 };
const LISTEN_PORT = Number(process.env.PORT || 5174);
const MODE = process.env.AUTO_LOGIN || ''; // 'owner' | 'office4' | ''
const EMAIL = process.env.PREVIEW_EMAIL || '';
const PASSWORD = process.env.PREVIEW_PASSWORD || '';

const CONF = {
  owner: { login: '/api/auth/owner/login', target: '/owner', manual: '' },
  office4: { login: '/api/auth/office4/login', target: '/office4/dashboard', manual: '/office4/login' },
};

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function landingHtml() {
  const c = CONF[MODE];
  const manualLink = c.manual
    ? ` <a href="${esc(c.manual)}">Open the login page</a>`
    : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>NiK Smart Count</title>
<style>
  body { font-family: system-ui, sans-serif; display: grid; place-items: center; min-height: 100vh; margin: 0;
         background: #0f1420; color: #e8ecf5; }
  .card { padding: 2rem 2.5rem; border-radius: 16px; background: #161d2e; box-shadow: 0 10px 40px rgba(0,0,0,.35);
          text-align: center; max-width: 22rem; }
  form { display: none; margin-top: 1rem; }
  form.show { display: grid; gap: .6rem; }
  input, button { font: inherit; padding: .6rem .8rem; border-radius: 10px; border: 1px solid #2a3550;
                  background: #0f1420; color: inherit; }
  button { background: #3b6ef5; border: 0; cursor: pointer; }
  a { color: #7aa2ff; }
  .err { color: #ff8f8f; }
</style>
</head>
<body>
<div class="card">
  <div id="msg">Signing you in…</div>
  <form id="f">
    <input id="e" type="email" value="${esc(EMAIL)}" autocomplete="username">
    <input id="p" type="password" value="${esc(PASSWORD)}" autocomplete="current-password">
    <button type="submit">Sign in</button>
  </form>
</div>
<script>
(function () {
  var CONF = { login: ${JSON.stringify(c.login)}, target: ${JSON.stringify(c.target)}, manual: ${JSON.stringify(c.manual)} };
  function done() { location.replace(CONF.target); }
  function fail(text) {
    document.getElementById('msg').innerHTML = '<span class="err">' + text + '</span>${manualLink}';
    document.getElementById('f').classList.add('show');
  }
  async function attempt(email, password) {
    try {
      var res = await fetch(CONF.login, {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email, password: password }),
      });
      var data = await res.json().catch(function () { return {}; });
      if (data.sessionToken) {
        try { sessionStorage.setItem('nsc_session_token', data.sessionToken); } catch (e) {}
      }
      if (data.user) { done(); return true; }
      if (data.mfaRequired && CONF.manual) { location.replace(CONF.manual); return true; }
      fail('Automatic sign-in failed (' + (data.error || res.status) + ').');
      return false;
    } catch (e) {
      fail('Could not reach the server.');
      return false;
    }
  }
  document.getElementById('f').addEventListener('submit', function (ev) {
    ev.preventDefault();
    attempt(document.getElementById('e').value, document.getElementById('p').value);
  });
  (async function () {
    try {
      var me = await fetch('/api/auth/me', { credentials: 'include' });
      if (me.ok) {
        var d = await me.json().catch(function () { return null; });
        if (d && d.user && d.mfaVerified !== false) { done(); return; }
      }
    } catch (e) {}
    if (!${JSON.stringify(EMAIL)}) { fail('No preview credentials configured.'); return; }
    attempt(${JSON.stringify(EMAIL)}, ${JSON.stringify(PASSWORD)});
  })();
})();
</script>
</body>
</html>
`;
}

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
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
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
  if (MODE && CONF[MODE] && (path === '/' || path === '/index.html')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(landingHtml());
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

server.on('clientError', (_err, socket) => {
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
      (MODE ? ` (auto-login ${MODE} → ${CONF[MODE]?.target})` : ' (proxy only)'),
  );
});
