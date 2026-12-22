/**
 * Preview portal (session tooling — not part of the app).
 *
 * "No login page" previews: with AUTO_LOGIN=owner|office4 the portal never
 * shows the app's login screen — every page load silently signs in with the
 * PREVIEW_EMAIL / PREVIEW_PASSWORD supplied at process start (real, audited
 * sessions; credentials are interpolated at runtime, never stored here) and
 * boots the SPA straight on the dashboard:
 *   - PORT=5175 AUTO_LOGIN=owner   → /owner
 *   - PORT=5174 AUTO_LOGIN=office4 → /office4/dashboard
 *
 * Mechanics:
 *   1. Navigation requests (Accept: text/html, not /api): if the browser
 *      already has a valid session cookie → proxy the SPA directly;
 *      otherwise serve a landing page that checks the stored bearer token,
 *      falls back to a real login, then boots the SPA in place (history
 *      + document.write) so no redirect loop and no login screen can appear.
 *   2. Every proxied HTML response gets a tiny watchdog script injected: if
 *      the SPA ever lands on a login route (e.g. after Logout), it silently
 *      signs in again within a frame.
 *   3. Everything else (assets, /api, HMR websockets) is proxied unchanged.
 * Socket errors are swallowed so aborted health checks cannot kill it.
 */
import http from 'node:http';

const TARGET = { host: '127.0.0.1', port: 5173 };
const API = { host: '127.0.0.1', port: 3000 };
const LISTEN_PORT = Number(process.env.PORT || 5174);
const MODE = process.env.AUTO_LOGIN || ''; // 'owner' | 'office4' | ''
const EMAIL = process.env.PREVIEW_EMAIL || '';
const PASSWORD = process.env.PREVIEW_PASSWORD || '';

const CONF = {
  owner: {
    login: '/api/auth/owner/login',
    target: '/owner',
    manual: '',
    loginPaths: ['/', '/forgot-password'],
  },
  office4: {
    login: '/api/auth/office4/login',
    target: '/office4/dashboard',
    manual: '/office4/login',
    loginPaths: ['/', '/office4', '/office4/login'],
  },
};

function esc(s) {
  return String(s).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
}

function isLoginPath(path) {
  const c = CONF[MODE];
  return !!c && c.loginPaths.includes(path.split('?')[0]);
}

// ---------------------------------------------------------------------------
// Landing page: silent sign-in, then boot the SPA in the same document.
// ---------------------------------------------------------------------------
function landingHtml(originalPath) {
  const c = CONF[MODE];
  const startPath = isLoginPath(originalPath) ? c.target : originalPath;
  const manualLink = c.manual ? ` <a href="${esc(c.manual)}">Open the login page</a>` : '';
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
  <div id="msg">Starting…</div>
  <form id="f">
    <input id="e" type="email" value="${esc(EMAIL)}" autocomplete="username">
    <input id="p" type="password" value="${esc(PASSWORD)}" autocomplete="current-password">
    <button type="submit">Sign in</button>
  </form>
</div>
<script>
(function () {
  var CONF = {
    login: ${JSON.stringify(c.login)},
    target: ${JSON.stringify(c.target)},
    start: ${JSON.stringify(startPath)},
    manual: ${JSON.stringify(c.manual)},
    email: ${JSON.stringify(EMAIL)},
    password: ${JSON.stringify(PASSWORD)},
  };
  function fail(text) {
    document.getElementById('msg').innerHTML = '<span class="err">' + text + '</span>${manualLink}';
    document.getElementById('f').classList.add('show');
  }
  function saveTok(t) { try { sessionStorage.setItem('nsc_session_token', t); } catch (e) {} }
  function tokHdr() {
    var t = null;
    try { t = sessionStorage.getItem('nsc_session_token'); } catch (e) {}
    return t ? { Authorization: 'Bearer ' + t } : {};
  }
  async function writeSpa() {
    try {
      var r = await fetch(CONF.start, { credentials: 'include' });
      var html = await r.text();
      document.open('text/html', 'replace');
      document.write(html);
      document.close();
    } catch (e) {
      location.replace(CONF.start);
    }
  }
  function boot() {
    try { history.replaceState(null, '', CONF.start); } catch (e) {}
    writeSpa();
  }
  async function attempt(email, password) {
    try {
      var res = await fetch(CONF.login, {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email, password: password }),
      });
      var data = await res.json().catch(function () { return {}; });
      if (data.sessionToken) saveTok(data.sessionToken);
      if (data.user) { boot(); return; }
      if (data.mfaRequired) {
        if (CONF.manual) { location.replace(CONF.manual); } else { fail('MFA is required for this account.'); }
        return;
      }
      fail('Automatic sign-in failed (' + (data.error || res.status) + ').');
    } catch (e) {
      fail('Could not reach the server.');
    }
  }
  document.getElementById('f').addEventListener('submit', function (ev) {
    ev.preventDefault();
    attempt(document.getElementById('e').value, document.getElementById('p').value);
  });
  (async function () {
    try {
      var me = await fetch('/api/auth/me', { credentials: 'include', headers: tokHdr() });
      if (me.ok) {
        var d = await me.json().catch(function () { return null; });
        if (d && d.user && d.mfaVerified !== false) { boot(); return; }
      }
    } catch (e) {}
    if (!CONF.email) { fail('No preview credentials configured.'); return; }
    attempt(CONF.email, CONF.password);
  })();
})();
</script>
</body>
</html>
`;
}

// ---------------------------------------------------------------------------
// Watchdog injected into every SPA page: if the app ever shows a login route
// (logout, deep link), silently sign in again — the login page never stays.
// ---------------------------------------------------------------------------
function watchdogScript() {
  const c = CONF[MODE];
  return `<script data-preview-watchdog>
(function () {
  var CONF = {
    login: ${JSON.stringify(c.login)},
    target: ${JSON.stringify(c.target)},
    email: ${JSON.stringify(EMAIL)},
    password: ${JSON.stringify(PASSWORD)},
    paths: ${JSON.stringify(c.loginPaths)},
  };
  var busy = false, cool = 0, giveUp = false;
  function onLoginRoute() { return CONF.paths.indexOf(location.pathname) !== -1; }
  async function rescue() {
    if (busy || giveUp || Date.now() < cool || !onLoginRoute()) return;
    busy = true;
    try {
      var res = await fetch(CONF.login, {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: CONF.email, password: CONF.password }),
      });
      var d = await res.json().catch(function () { return {}; });
      if (d.sessionToken) { try { sessionStorage.setItem('nsc_session_token', d.sessionToken); } catch (e) {} }
      if (d.user) { location.replace(CONF.target); return; }
      if (d.mfaRequired) { giveUp = true; return; } // manual MFA needed — leave the page as-is
      cool = Date.now() + 2000;
    } catch (e) { cool = Date.now() + 2000; }
    busy = false;
  }
  (function tick() { rescue(); requestAnimationFrame(tick); })();
})();
</script>`;
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------
function targetHeaders(req) {
  const headers = { ...req.headers, host: `${TARGET.host}:${TARGET.port}` };
  // Open mode (AUTH_DISABLED): identify which portal is calling so the API
  // can hand the SPA the matching synthetic role (office4 vs owner).
  if (MODE) headers['x-preview-role'] = MODE === 'office4' ? 'platform_admin' : 'owner';
  return headers;
}

function injectWatchdog(html) {
  if (!MODE || html.includes('data-preview-watchdog')) return html;
  const wd = watchdogScript();
  if (html.includes('</head>')) return html.replace('</head>', `${wd}\n</head>`);
  if (html.includes('<body>')) return html.replace('<body>', `<body>${wd}`);
  return html + wd;
}

function proxyRequest(req, res) {
  const upstream = http.request(
    { ...TARGET, method: req.method, path: req.url, headers: targetHeaders(req) },
    (upRes) => {
      const ct = String(upRes.headers['content-type'] || '');
      if (MODE && ct.includes('text/html')) {
        // Buffer small HTML docs so the watchdog can be injected.
        const chunks = [];
        upRes.on('data', (c) => chunks.push(c));
        upRes.on('end', () => {
          try {
            const html = injectWatchdog(Buffer.concat(chunks).toString('utf8'));
            const headers = { ...upRes.headers };
            delete headers['content-length'];
            delete headers['transfer-encoding'];
            res.writeHead(upRes.statusCode ?? 200, headers);
            res.end(html);
          } catch {
            try {
              res.end();
            } catch {
              /* ignore */
            }
          }
        });
        upRes.on('error', () => {
          try {
            res.end();
          } catch {
            /* ignore */
          }
        });
        return;
      }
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

/** Fast path: a valid session cookie means "serve the SPA directly". */
function hasValidSession(cookieHeader, done) {
  if (!MODE || !cookieHeader || !cookieHeader.includes('nsc_session=')) {
    done(false);
    return;
  }
  const probe = http.request(
    { ...API, method: 'GET', path: '/api/auth/me', headers: { cookie: cookieHeader } },
    (upRes) => {
      let body = '';
      upRes.on('data', (c) => (body += c));
      upRes.on('end', () => {
        try {
          const d = JSON.parse(body);
          done(!!(d && d.user && d.mfaVerified !== false));
        } catch {
          done(false);
        }
      });
    },
  );
  probe.on('error', () => done(false));
  probe.end();
}

const server = http.createServer((req, res) => {
  const path = (req.url || '/').split('?')[0];
  const wantsHtml = String(req.headers.accept || '').includes('text/html');
  const isApi = path.startsWith('/api');

  if (MODE && CONF[MODE] && wantsHtml && !isApi) {
    hasValidSession(req.headers.cookie, (ok) => {
      if (ok) {
        proxyRequest(req, res); // already signed in → normal SPA
      } else {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(landingHtml(path));
      }
    });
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

process.on('uncaughtException', (err) => {
  console.error('preview portal swallowed:', err?.message ?? err);
});
process.on('unhandledRejection', (err) => {
  console.error('preview portal rejection:', err?.message ?? err);
});

server.listen(LISTEN_PORT, '0.0.0.0', () => {
  console.log(
    `preview portal :${LISTEN_PORT} → :${TARGET.port}` +
      (MODE ? ` (no-login ${MODE} → ${CONF[MODE]?.target})` : ' (proxy only)'),
  );
});
