# AGENTS.md — instructions for AI agents working on this repo

WhatsApp Agent Sender: a local, multi-profile WhatsApp Web sender
(Node.js + Express + whatsapp-web.js). It connects existing WhatsApp numbers
via QR code or pairing code (Linked Devices) and sends bulk messages to
groups, phone numbers and WhatsApp Chat IDs (`...@lid`).

## For an agent that wants to OPERATE the app (not change code)

Read `docs/agent-guide.md` first, then the machine-readable spec at
`GET /api/openapi.json` (served from `docs/openapi.json`). The guide walks
through connecting WhatsApp, sending, Chat IDs, group adds, status and logs —
everything over HTTP, with no human help. The spec is the authoritative
reference for request/response shapes.

Honest limits, always: when `ADMIN_PASSWORD` is set or any license exists,
API routes require admin/license auth; this is **WhatsApp Web automation, not
the official API**, so
ban/logout risk is real and nothing here makes a ban impossible; anti-ban
defaults are deliberately slow (8–25s between messages, 5–15 min break every
10 messages). Only message people who agreed to be contacted. Never treat a
Chat ID's digits as a phone number.

## Project layout

- `server.js` — Express app, all `/api/*` routes. Exports `app`; only listens
  when run directly (`node server.js`).
- `src/whatsappManager.js` — profiles, WhatsApp clients, QR/pairing, reconnect
  + keepalive, auto-replies on incoming messages.
- `src/sender.js` — the bulk-send pipeline (variants, anti-ban delays, batch
  breaks, typing simulation, retry/uncertain handling, pause/stop control).
- `src/groupTools.js` — groups/targets, communities, group-link inspect,
  number series, slow group-add batches.
- `src/phone.js` — phone normalisation, phone/Chat ID extraction from text
  and workbooks. A Chat ID is only `^\d{6,25}@lid$`; bare digits are never a
  Chat ID.
- `src/antiBan.js` — anti-ban defaults + normalisation.
- `src/variants.js` — local word-swap variant generation, greetings, footers.
- `src/media.js` — media upload storage (`data/media/`, max 16 MB in code,
  10 MB effective upload cap).
- `src/optouts.js` — opt-out (suppression) list, enforced in every send.
- `src/proxies.js` — residential proxy validation/sanitisation (passwords are
  never returned in API responses).
- `src/fingerprints.js` — stable per-profile browser fingerprint.
- `src/commandParser.js` — natural-language (Hinglish/English) command parsing.
- `src/licenses.js` — hashed license keys/sessions, validity + WhatsApp account limits, revoke/delete/regenerate logout.
- `src/store.js` — JSON file store under `data/`.
- `public/` — sender UI (`index.html`, `app.js`, `style.css`) and admin panel (`admin.html`, served on `admin.*` host).
- `docs/openapi.json` — OpenAPI 3.0 spec for the whole API. Keep it in sync
  with `server.js` when routes change; `tests/openapi.test.js` checks that
  every route in `server.js` is listed in the spec.
- `docs/agent-guide.md` — step-by-step operator guide for another AI agent.
- `tests/` — unit tests (see below). Live WhatsApp sending is never tested
  by the unit tests.

## Run

```bash
npm install
npm start        # port 3000 (or $PORT), binds 0.0.0.0
```

State lives in `data/` (gitignored): settings, logs, schedules, add-jobs,
templates, saved lists, auto-replies, opt-outs, media, fingerprints, licenses and the
WhatsApp sessions under `data/wwebjs_auth/`. Never commit `data/`.

## Tests

```bash
npm test        # node --test tests/*.test.js
npm run check   # node --check server.js and every src/*.js
```

Both must pass before any commit. Tests use `node:test` + `node:assert/strict`
and never send a real WhatsApp message; verify live sends manually with a test
profile and a dry run first.

## Git / deploy — read this before pushing

- **Use snapshot push only, never plain `git push`.** Plain `git push origin
  main` fails (the gh CLI is not logged in). Push via the snapshot tool:
  `/opt/hatch/bin/github push-files --owner deveshsarkaar --repo
  whatsapp-agent-sender --branch main --message "<msg>" --source-dir
  ~/workspace/whatsapp-agent-sender --paths-file <paths-file>`, and record the
  returned remote sha in
  `~/workspace/whatsapp-agent-sender.muse-github-snapshot-sync.json`.
- **Do not push without the owner's explicit approval.** A push is a separate
  step the owner approves; committing locally is fine, pushing is not.
- **Deploy (VPS) is also a separate, owner-approved step.** The production
  server runs in Docker on the owner's Hostinger VPS
  (`srv1939472.hstgr.cloud`). The image is built from the **sibling**
  Dockerfile `/opt/whatsapp-agent-sender.Dockerfile` on the VPS — the repo
  itself has **no Dockerfile**. Container `whatsapp-agent-sender`, volume
  `/opt/whatsapp-agent-sender-data:/app/data`, network `shp_web`, restart
  `unless-stopped`, Traefik labels for `whatsapp.softwarehub.tech` and
  `admin.whatsapp.softwarehub.tech` (websecure, TLS, letsencrypt, service
  port 3000), with `ADMIN_PASSWORD` set in the container environment. No
  basic-auth labels; app-level admin/license auth protects the API. Keep the previous image as fallback; do not delete it.
- **Stale Chromium SingletonLock:** after a container stop, a stale
  `SingletonLock` can remain in the persisted `wwebjs_auth` session. The app
  now clears a provably stale lock automatically before launching a profile
  (old hostname/container or dead/non-Chromium pid), preserving all session
  data. It does not remove a lock held by a live Chromium using the same
  session directory; that profile retries with backoff instead.
- Never log out the connected WhatsApp account, enter a phone number or
  pairing code, or send a WhatsApp message during a deploy. Never change
  settings you were not asked to change.
