# Installation & Deployment

## Requirements

- **Node.js ≥ 22** (uses built-in `node:sqlite`; on older Node install is not supported)
- npm 10+
- Linux/macOS/Windows; a single small VM is enough for typical stores
- TLS terminator (nginx/Caddy) for production HTTPS

## Install

```bash
git clone <your-fork-url> nik-smart-count
cd nik-smart-count
npm ci                      # reproducible install from package-lock.json
cp .env.example .env
```

Edit `.env`:

```ini
SESSION_SECRET=<openssl rand -hex 32>
COOKIE_SECURE=true           # required behind HTTPS
SESSION_TTL_HOURS=12
DATABASE_PATH=./data/nsc.db
BACKUP_DIR=./data/backups
BACKUP_ENCRYPTION_KEY=<openssl rand -hex 32>   # backups are AES-256-GCM with this
VAPID_PUBLIC_KEY=...         # npx web-push generate-vapid-keys
VAPID_PRIVATE_KEY=...
VAPID_SUBJECT=mailto:admin@example.com
SCHEDULER_TICK_MS=300000
PORT=3000
NODE_ENV=production
```

## Database

```bash
npm run migrate     # applies db/migrations/001…010 (idempotent, ordered)
```

Migrations run automatically at server start as well; running them manually
at deploy time makes failures visible before traffic arrives.

**Do not run `npm run seed` in production.** It refuses when
`NODE_ENV=production` (override only for deliberate demo builds with
`FORCE_DEMO_SEED=1`).

## Build & run

```bash
npm run build       # tsc → dist-server/, vite → dist-client/
npm start           # node dist-server/server/src/index.js  (serves API + client)
```

The production server serves the built SPA and `/api` from one origin — no
separate web server for the client is required.

### Development

```bash
npm run dev         # tsx watch API + Vite dev server (allowedHosts: true for previews)
```

## Reverse proxy (nginx example)

```nginx
server {
  listen 443 ssl http2;
  server_name store.example.com;
  ssl_certificate     /etc/letsencrypt/live/store.example.com/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/store.example.com/privkey.pem;

  client_max_body_size 10m;          # attachments / base64 images

  location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
  }
}
server { listen 80; server_name store.example.com; return 301 https://$host$request_uri; }
```

Set `COOKIE_SECURE=true` **only** when TLS is actually terminated in front.

## systemd unit

```ini
[Unit]
Description=NiK Smart Count
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/nik-smart-count
EnvironmentFile=/opt/nik-smart-count/.env
ExecStart=/usr/bin/node dist-server/server/src/index.js
Restart=on-failure
User=nik

[Install]
WantedBy=multi-user.target
```

## Updating

```bash
git pull
npm ci
npm run typecheck && npm test     # green before switching traffic
npm run build
sudo systemctl restart nik-smart-count
```

Migrations are applied on start; check logs for `migration … ok`.

## Health & logs

- `GET /api/health` → `{"status":"ok",...}` (unauthenticated liveness probe)
- `GET /api/about` → 401 without a session (auth-gated, by design)
- `GET /api/auth/me` → 401 without session (confirms API is up)
- stdout carries structured request/scheduler/backup logs; forward with
  journald or your log agent. **Reset tokens are never logged.**

## Uninstall / data removal

Stop the service, delete the app directory and (only if you intend to destroy
data) `data/` — back up first (docs/BACKUP_AND_RECOVERY.md).
