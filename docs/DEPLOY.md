# Running Weft's relay for a team (production checklist)

The relay is one Node process plus one SQLite file. Each teammate runs the Weft app on their own laptop; only metadata (paths, task states, messages) reaches the relay. Terminals, code and agent logins stay local.

```
NODE_ENV=production KNOTS_DB=/data/knots.db PORT=8080 \
KNOTS_PUBLIC_URL=https://weft.example.com \
KNOTS_GOOGLE_CLIENT_ID=... KNOTS_GOOGLE_CLIENT_SECRET=... KNOTS_ALLOWED_DOMAINS=yourco.com \
node bin/knots.js server
```
Docker: `docker build -t weft . && docker run -p 8080:8080 -v weft:/data -e NODE_ENV=production ... weft`.

## Environment reference
| Variable | Purpose |
|---|---|
| `PORT`, `KNOTS_DB` | listen port and SQLite path (back this file up; WAL mode) |
| `NODE_ENV=production` | turns **name-only signup off** unless `KNOTS_OPEN_SIGNUP=1` |
| `KNOTS_OPEN_SIGNUP` | `1`/`0` override for name-only signup (dev/LAN only) |
| `KNOTS_PUBLIC_URL` | the relay's public https URL; required for Google sign-in redirects |
| `KNOTS_GOOGLE_CLIENT_ID` / `_SECRET` | enable "Continue with Google" (OAuth client of type Web, redirect URI `<KNOTS_PUBLIC_URL>/api/auth/google/callback`) |
| `KNOTS_ALLOWED_DOMAINS` | comma list; only these email domains may register or sign in |
| `KNOTS_TRUST_PROXY=1` | use `X-Forwarded-For` for rate limiting when behind a reverse proxy |
| `KNOTS_HOME` | on laptops: where `harness.json` (0600) and `control.json` live (default `~/.knots`) |

## Sign-in
- **Email + password:** `POST /api/auth/register|login`. Passwords are scrypt-hashed; 10+ characters; 10 attempts per 15 min per IP and account; each login gets its own revocable token (`POST /api/auth/logout` revokes only that one).
- **Google:** authorization-code flow with PKCE and single-use state; only verified emails; optional domain allowlist; an existing password account with the same verified email is linked rather than duplicated.
- After Google sign-in the relay shows a one-time token page; paste it into Weft (Connect > Token). A direct hand-off to the desktop app is not built yet.
- Not built yet: email verification and password reset for password accounts, SSO beyond Google (SAML/OIDC for Okta/Entra), roles beyond lead/member, an audit export. Put the relay behind your own SSO proxy or use the Google domain allowlist until then.

## Before you go live
1. Terminate TLS in front (Caddy, nginx, Fly, Cloud Run). Cookies are not used; tokens are bearer tokens, so HTTPS is mandatory.
2. Set `NODE_ENV=production`, Google (or password-only with `KNOTS_ALLOWED_DOMAINS`), and `KNOTS_PUBLIC_URL`.
3. Monitor `GET /healthz`. Back up `KNOTS_DB` (it contains token hashes, password hashes and task/message metadata).
4. Rate limiting is in-memory per process: run one relay instance, or add a shared limiter before scaling out.
5. Slack: create an app with a `/weft` slash command pointing at `<relay>/api/integrations/slack/<project>/command`; a project lead saves the signing secret in Weft (Settings > Control & Slack).
