# nosleep-status-webshare

Webshare proxy bandwidth widget and lightweight backend API proxy for the Uptime Kuma status page.

## Structure

- `widget/` — frontend widget assets served from `/opt/web-suite/www/webshare-widget/` (`widget.js`, `widget.css`)
- `api/` — zero-dependency Node.js ES module (`server.mjs`) mounted directly into `node:22-alpine`, plus `.env.example`

## Configuration

Copy `api/.env.example` to `api/.env` (or pass `WEBSHARE_API_KEY_FILE` via Docker secrets, as used in production). Real `.env` files and key material are ignored by Git.

```bash
node --check widget/widget.js
node --check api/server.mjs
```
