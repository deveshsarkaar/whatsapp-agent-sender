# Agent guide — operating WhatsApp Agent Sender from another AI's sandbox

This guide is for an **AI agent** that has been given access to a running
WhatsApp Agent Sender app (by its owner) and needs to understand and operate
it over HTTP, with no human help. Read this file first, then use the
machine-readable spec at `GET /api/openapi.json` for exact request/response
shapes. Everything below is also in that spec — this guide is the walkthrough.

## What this app is

A local, multi-profile **WhatsApp Web** sender (Node.js + Express +
whatsapp-web.js). It connects existing WhatsApp numbers via QR code or pairing
code (Linked Devices), sends bulk messages to groups, phone numbers and
WhatsApp Chat IDs (`...@lid`), adds members to groups on a slow schedule,
exports community members, and schedules repeat sends. The web UI lives at `/`
and the API under `/api/*`.

**Read the honest notes before you send anything** (they are also at the top of
the OpenAPI spec):

- **License key authentication.** When `ADMIN_PASSWORD` is set or any license
  exists, API routes require an admin session cookie, a license session cookie
  from `POST /api/license/login`, or an `X-License-Key` header. Admin key
  management is on the admin subdomain. A license limits WhatsApp
  accounts/profiles, not login devices. Deleting, revoking or regenerating a
  key logs out every session using that key.
- **WhatsApp Web automation, not the official API.** This drives WhatsApp Web
  through a headless Chromium browser, which is against WhatsApp's terms of
  service. Accounts can be force-logged-out, restricted or banned — especially
  for bulk or identical promotional messages. **Nothing in this app makes a ban
  impossible.** Anti-ban settings only lower the risk.
- **Only message people who agreed to be contacted.** The opt-out list is
  enforced in every send.
- **Uncertain is not failed.** A recipient reported as `uncertain` (timeout /
  network error) may already have received the message. Never blindly re-send
  uncertain recipients — that can duplicate the message. Only `failed`
  recipients are safe to retry.

## 1. Run it locally

```bash
cd whatsapp-agent-sender
npm install
npm start
```

The server listens on port `3000` (or `$PORT`) on `0.0.0.0`. Open
`http://localhost:3000` for the UI. The live production server is
`https://whatsapp.softwarehub.tech` (owner's Hostinger VPS).

State lives in `data/` (gitignored): `settings.json`, `logs.json`,
`schedules.json`, `add-jobs.json`, `templates.json`, `saved-lists.json`,
`auto-replies.json`, `optouts.json`, `media.json`, `fingerprints.json` and the
WhatsApp sessions under `data/wwebjs_auth/`. Never commit `data/`.

## 2. First call: check state

```bash
curl http://localhost:3000/api/state
```

This returns everything in one call: `profiles` (each with live connection
state), `activeProfileId`, `schedules`, `addJobs`, `templates`, `savedLists`,
`settings` (proxy passwords stripped), `proxies` (passwords stripped),
`autoReplies`, and the last 200 `logs`.

A profile is usable when its `connected` is `true` (or `status` is `ready` and
`socketState` is `CONNECTED`). If `needsRelink` is `true`, the profile was
force-logged-out and must be re-linked (step 3) — do not treat it as connected.

Most endpoints accept an optional `profileId` (JSON body field, or
`?profileId=` query parameter). When omitted, the server's **active profile**
is used. Switch it with `POST /api/active-profile` (`{ "id": "<profileId>" }`).

## 3. Connect a WhatsApp number

Profiles are WhatsApp accounts. There is no limit on how many can be added.

```bash
# Create a profile (phone optional; Indian 10-digit numbers become +91)
curl -X POST http://localhost:3000/api/profiles \
  -H 'Content-Type: application/json' \
  -d '{"name": "Software Hub", "phone": "+918980169527"}'
# -> { "id": "profile-...", "name": "Software Hub", "phone": "+918980169527", "createdAt": "..." }
```

Then start it — this begins a QR login:

```bash
curl -X POST http://localhost:3000/api/profiles/<id>/start
# -> profile state; while waiting for a scan, qrDataUrl holds a data-URL PNG.
```

Poll `GET /api/state` (or `GET /api/profiles/<id>`) and read `qrDataUrl`.
Show that QR to the owner to scan in **WhatsApp > Linked Devices**. The
profile becomes `ready`/`connected` after the scan.

**Pairing code instead of QR** (the owner types a code into their phone —
this is **not** an SMS OTP; no code is sent to the phone by SMS):

```bash
curl -X POST http://localhost:3000/api/profiles/<id>/pairing-code \
  -H 'Content-Type: application/json' \
  -d '{"phone": "+918980169527"}'
# -> { "code": "ABCD-EFGH" }  (null when already connected)
```

The owner enters the code in their phone's WhatsApp > Linked Devices > Link
with phone number.

Other profile calls: `GET /api/profiles/<id>` (detail + sent counts),
`POST /api/profiles/<id>/logout` (logs the number out; profile stays),
`DELETE /api/profiles/<id>` (removes the profile),
`POST /api/profiles/<id>/proxy` (`{ "proxyId": "<id>" | "none" | null }` —
assigns a residential proxy; takes effect on next connect/reconnect).

On server restart, previously-linked profiles auto-start one at a time and
transient drops auto-reconnect with backoff in the same QR or pairing-code
mode. Duplicate starts for one profile are serialized, and a stale Chromium
lock left by an old container/process is cleared automatically before launch
(session data is preserved). A forced logout / auth failure is never faked as
connected — it surfaces as `needsRelink: true`.

## 4. Send a message

**Dry run first.** Every send accepts `dryRun: true`, which resolves
recipients and reports what would happen without sending anything.

```bash
curl -X POST http://localhost:3000/api/send \
  -H 'Content-Type: application/json' \
  -d '{
    "message": "Hello {name}, this is a test.",
    "numbers": ["+919820000000"],
    "dryRun": true
  }'
```

`POST /api/send` accepts, in one call:

| Field | Meaning |
| --- | --- |
| `message` | **Required.** Text. `{option A\|option B}` spintax is expanded differently per recipient when message variation is on. `{name}` is replaced with the recipient's name only when a real name is known — never invented. |
| `groupIds` | Group ids (`...@g.us`). The profile must be able to send in the group. |
| `numbers` / `numbersText` | Phone numbers, or free text with numbers pasted in (extracted + deduped). |
| `senderIds` / `senderIdsText` | WhatsApp **Chat IDs** (`...@lid`), or text with `@lid` values pasted in. Sent exactly as-is; bare digits are never treated as Chat IDs. |
| `variants` / `variantCount` | Explicit variant wordings, or a count (1–500) for the server to generate. A different wording is dealt to each recipient. Preview them first with `POST /api/variants`. |
| `mediaId` | Id from `POST /api/upload-media`. The message text is sent as the media caption. |
| `dryRun` | Resolve recipients without sending. |
| `maxRecipients` | Cap for this send. `0` = unlimited. |
| `antiBan` | Per-send anti-ban override (see step 7). |
| `greetingEnabled` / `footerEnabled` | Time-based greeting prepend / footer quote append when variants are generated. Greeting on by default, footer off. |

Response: `{ "results": [...], "runId": "run-..." }`. Each result is one
recipient: `{ "status", "type": "group"|"number"|"lid", "id", "label",
"chatId", "messageId", "reason" }`. Statuses: `sent`, `failed` (permanent —
chat not found, not registered, blocked; safe to retry), `uncertain` (timeout /
network — may already be delivered; do **not** re-send blindly), `skipped`
(max-recipients or daily limit), `skipped-optout`, `dry_run`.

**Timing — plan for it.** `POST /api/send` waits until the whole send
finishes. With the default anti-ban delays (random 8–25 seconds between
messages, random 5–15 minute break after every 10 messages), 100 recipients
take roughly 15–40 minutes. Use a long HTTP timeout. To watch progress, poll
`GET /api/runs` — the running send shows `sent`, `total` and `nextInSec`
(countdown to the next message).

**While a send is running** you can change its delay
(`POST /api/runs/<id>/delay` `{ "minDelaySec", "maxDelaySec" }` — applies to
messages not sent yet, and is also saved to Settings), pause it
(`POST /api/runs/<id>/pause`), resume it (`POST /api/runs/<id>/resume`) or
stop it (`POST /api/runs/<id>/stop` — ends immediately, keeps results so far).

**Uploading recipient files** (all `multipart/form-data`, field name `file`,
max 10 MB):

```bash
# Phone numbers: .csv parsed as text, anything else as an Excel workbook
curl -X POST http://localhost:3000/api/upload-numbers -F file=@numbers.xlsx
# -> { "count": 120, "numbers": ["+91..."] }

# Chat IDs: ONLY explicit ...@lid values are read; plain numbers are ignored
curl -X POST http://localhost:3000/api/upload-chat-ids -F file=@chat-ids.csv
# -> { "count": 69, "senderIds": ["123...@lid"] }

# Media attachment (image/video -> type 'image', anything else 'document')
curl -X POST http://localhost:3000/api/upload-media -F file=@photo.jpg
# -> { "mediaId": "media-...", "filename": "photo.jpg", ... }
```

## 5. Send to Chat IDs

A WhatsApp **Chat ID** (`...@lid`) reaches a person even when you do not have
their phone number. It goes through the exact same pipeline as numbers —
variants, anti-ban delays, batch breaks, typing simulation, daily limit, Live
Delay Timer. Send to them exactly like numbers, using `senderIds`:

```bash
curl -X POST http://localhost:3000/api/send \
  -H 'Content-Type: application/json' \
  -d '{"message": "Hello!", "senderIds": ["123456789012345@lid"]}'
```

To get Chat IDs from a community, see step 6. To extract them from a file,
use `POST /api/upload-chat-ids` (step 4). **Never treat a Chat ID's digits as
a phone number**, and never convert a phone number into a Chat ID yourself —
only WhatsApp's own mapping counts.

## 6. Groups, communities and adding members

```bash
# Groups the active profile is in
curl "http://localhost:3000/api/groups?profileId=<id>"

# All sendable targets: groups, community announcement groups, subgroups, channels
curl "http://localhost:3000/api/targets?profileId=<id>"
# Add &ownOnly=1 for only targets the profile owns (admin/owner)

# Joined communities (announcement group + subgroups)
curl "http://localhost:3000/api/communities?profileId=<id>"

# Member Chat IDs of selected communities (max 5000 rows; Name, Number,
# ChatID, Source, ParticipantRole). Number stays empty unless WhatsApp
# exposes a real phone number for that member.
curl -X POST http://localhost:3000/api/communities/members \
  -H 'Content-Type: application/json' \
  -d '{"communityIds": ["<announcementGroupId>"]}'
```

**Inspect a group invite link** before adding anyone — it tells you whether
the profile joined the group and whether it is admin/owner (adding needs
admin/owner):

```bash
curl -X POST http://localhost:3000/api/group-link/inspect \
  -H 'Content-Type: application/json' \
  -d '{"link": "https://chat.whatsapp.com/..."}'
# -> { "inviteCode", "id", "name", "participants", "isJoined", "isAdmin", "isOwner", "ownGroup", "note" }
```

**Add members on a slow schedule.** `consentConfirmed: true` is required —
only add numbers that agreed to join. At most 10 numbers per batch, with
configurable delays; the job repeats every `intervalMinutes` until the list
finishes or is stopped. Numbers that cannot be added directly (e.g. privacy
settings) get a 1-to-1 invite link message instead when `inviteOnFail` is on
(default). Each number's result is recorded as `added`, `invited`, `failed`
or `skipped`.

```bash
curl -X POST http://localhost:3000/api/group-add-jobs \
  -H 'Content-Type: application/json' \
  -d '{
    "consentConfirmed": true,
    "groupId": "120363427471932495@g.us",
    "numbers": ["+919820000000", "+919820000001"],
    "batchSize": 5,
    "intervalMinutes": 30,
    "runFirstBatchNow": true
  }'
# -> the job object (id "add-job-..."). Watch it in GET /api/state -> addJobs.
```

Manage jobs: `POST /api/group-add-jobs/<id>/stop`,
`POST /api/group-add-jobs/<id>/start`, `DELETE /api/group-add-jobs/<id>`.
Preview a number series first with `POST /api/contact-series/preview`
(`{ "from", "to", "limit" }` -> `{ "total", "numbers", "truncated" }`).

## 7. Settings, anti-ban, proxies

```bash
# Save settings (merged over settings.json). antiBan is normalized on save.
# NOTE: a 'proxies' field in this body is IGNORED — use /api/proxies.
curl -X POST http://localhost:3000/api/settings \
  -H 'Content-Type: application/json' \
  -d '{"antiBan": {"minDelaySec": 8, "maxDelaySec": 25}}'
```

Anti-ban defaults (deliberately slow): enabled `true`; random delay
**8–25 seconds** between sends/adds; long random break **5–15 minutes** after
every **10** messages; `dailyLimit` **0** (= unlimited); typing simulation
on; message variation (spintax) on; retry attempts **1** (exponential backoff
from 4s, jittered, capped at 2 minutes — timeouts/network errors and
permanent errors are never retried); rotate fingerprint on reconnect off.
These settings lower the ban risk; they do not remove it. Setting tiny delays
or huge batches raises the risk.

Proxies (residential proxies are a **paid third-party service** — the app
sells none and creates no residential IP itself; buy a plan from e.g. Bright
Data, Oxylabs or Smartproxy):

```bash
curl http://localhost:3000/api/proxies            # list (passwords never returned)
curl -X POST http://localhost:3000/api/proxies \
  -H 'Content-Type: application/json' \
  -d '{"host": "proxy.example.com", "port": 8080, "username": "u", "password": "p",
       "protocol": "http", "sessionType": "sticky", "country": "IN", "label": "India 1"}'
curl -X POST http://localhost:3000/api/proxies/<id>/test   # real IP check via the proxy
curl -X DELETE http://localhost:3000/api/proxies/<id>
```

A proxy applies on the next profile start / reconnect. On reconnect the app
rotates to another enabled proxy when more than one exists. Each profile also
keeps a stable browser fingerprint (user-agent, viewport, platform, timezone,
locale from the proxy country) in `data/fingerprints.json` — this is browser
fingerprint randomisation, it does not change WhatsApp's real device ID.

## 8. Schedules, templates, lists, auto-replies, opt-outs

- **Repeat sends:** `POST /api/schedules` with the same body shape as
  `POST /api/send` plus `intervalMinutes` (>= 1) and optional `startAt`.
  Once enabled a schedule runs on its own — including after a server restart —
  until stopped. Manage with `POST /api/schedules/<id>/stop|start` and
  `DELETE /api/schedules/<id>`.
- **Templates:** `POST /api/templates` (`{ "name", "message" }`),
  `DELETE /api/templates/<id>`.
- **Saved recipient lists:** `POST /api/saved-lists`
  (`{ "name", "groupIds", "numbers", "numbersText" }`),
  `DELETE /api/saved-lists/<id>`.
- **Auto-replies (live):** `POST /api/auto-replies`
  (`{ "keyword", "reply", "enabled" }`). On every incoming message (not from
  the profile itself), unless `settings.autoReplyEnabled` is `false`, the
  first enabled rule whose keyword appears in the message (case-insensitive
  substring) triggers a reply. Toggle with
  `POST /api/auto-replies/<id>/toggle`, delete with
  `DELETE /api/auto-replies/<id>`.
- **Opt-out list:** `GET /api/optouts`, `POST /api/optouts`
  (`{ "value": "<phone or ...@lid>" }`), `DELETE /api/optouts/<value>`.
  Anyone here is never messaged in any send (reported as `skipped-optout`).
- **Natural-language command:** `POST /api/command` (`{ "text": "..." }`) only
  *parses* a Hinglish/English command (e.g. "Send this message to VIP groups
  every 2 hours: ...") into `{ action, groupKeywords, numbers,
  intervalMinutes, message, understood }`. It sends nothing.
- **Webhook test:** `POST /api/webhook/test` (`{ "url" }`, falls back to the
  saved `webhookUrl`) sends `{ type: "test", at, source:
  "whatsapp-agent-sender" }` and returns `{ ok, status }`.

## 9. Check status and logs

- `GET /api/state` — full snapshot (start here; logs = last 200 entries).
- `GET /api/runs` — live/recent bulk sends with countdowns.
- `GET /api/version` — `{ name, version, updateAvailable }`
  (`updateAvailable` is currently always `false` — not a live update check).
- `GET /api/export/logs.csv` — all logs as a CSV download
  (`at, type, profileId, label, chatId, status, reason`).
- `POST /api/data/clear-logs` — empties the log. Cannot be undone.

Errors are HTTP 400 (or 404 when an id is not found) with
`{ "error": "<human-readable message>" }`.

## 10. Key limits (do not work around these)

- **License auth.** See the top of this guide. Send `X-License-Key: <key>` for API access, or login first for a session cookie.
- **WhatsApp Web automation.** Ban/logout risk is real; anti-ban only lowers
  it. Never claim a send is ban-proof.
- **Slow by design.** 8–25s between messages, 5–15 min break every 10
  messages. A 100-person send takes ~15–40 minutes. Do not set near-zero
  delays to speed it up.
- **No per-batch proxy switch.** A live send cannot change its IP mid-run
  without dropping the WhatsApp session; proxy rotation happens on reconnect.
- **Fingerprint ≠ device ID.** Fingerprint randomisation does not change the
  phone's real device identity.
- **Chat IDs are opaque.** Never derive a phone number from a Chat ID's
  digits, and never convert a phone number into a Chat ID yourself.
- **Uncertain ≠ failed.** Never blindly re-send `uncertain` recipients.
- **Variants are local word swaps**, not AI paraphrasing; if a message has
  few changeable words, fewer variants are generated than requested.
- **Media:** uploads are capped at 10 MB; only the latest 50 media entries
  are kept; a send fails if its `mediaId` is no longer available.
- **Community export:** at most 5000 member rows per call.
- **Group-add jobs:** at most 5000 numbers per job, at most 10 per batch,
  minimum 5 minutes between batches; the profile must be admin/owner.
- **Live tests only.** The unit tests (`npm test`) never send a real WhatsApp
  message — verify live sends manually with a test profile and a dry run
  first.

## 11. Tests and checks

```bash
npm test        # unit tests (node --test tests/*.test.js)
npm run check   # node --check on server.js and every src/*.js
```

## 12. Deploy notes (for the owner's setup)

The production server runs in Docker on the owner's Hostinger VPS
(`srv1939472.hstgr.cloud`). The image is built from the **sibling**
Dockerfile `/opt/whatsapp-agent-sender.Dockerfile` on the VPS (the repo itself
has no Dockerfile). The container is named `whatsapp-agent-sender`, volume
`/opt/whatsapp-agent-sender-data:/app/data`, network `shp_web`, Traefik labels
for `whatsapp.softwarehub.tech`. Keep the previous image as fallback when
recreating the container. After a container stop, a stale Chromium
`SingletonLock` can remain in the persisted session data; the app now clears
a provably stale lock automatically before launching a profile and preserves
all session data. A lock held by a live Chromium for the same session is not
removed. See `AGENTS.md` at the repo root for the full notes.
