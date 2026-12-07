# WhatsApp Agent Sender

Local multi-profile WhatsApp Web sender for Devesh bhai's reseller workflow.

## Run

```bash
npm install
npm start
```

Open `http://localhost:3000`.

## Connect WhatsApp

1. Add a profile with a name and phone number.
2. Click **Start / QR** and scan the QR from WhatsApp > Linked devices.
3. Or click **Pairing code**. WhatsApp pairing code is entered inside WhatsApp Linked Devices. It is **not** an SMS OTP.
4. Add more profiles anytime and switch the active profile from the profile list. Each profile keeps separate local WhatsApp auth storage under `data/wwebjs_auth` (gitignored).

## Send

- **Groups:** connect a profile, click **Load groups**, tick groups, write message, click **Send now**.
- **Numbers:** paste numbers in the numbers box. Indian 10-digit numbers are normalized to `+91`.
- **Excel/CSV:** upload `.xlsx`, `.xls`, or `.csv`; the app extracts and dedupes phone numbers from all cells and shows a preview count.
- **Schedule:** set repeat minutes and click **Start schedule**. Once ON, it keeps running on its own at that interval without asking permission every run, including after the app/server restarts, until you press **Stop** for that schedule. Press **Start** in the schedule list to turn a stopped schedule back ON.
- **Agent command:** type commands like `Send this message to VIP and Online Sallutions groups every 2 hours: ...`; the app shows what it understood before you send.

## Residential proxies (a different IP / location per account)

WhatsApp Web sees each linked session from the IP where the browser runs. If all accounts run from the same VPS IP, WhatsApp/Meta sees a lot of activity from one device/IP — that increases the block / logout risk.

- **No proxy comes with the app.** A residential proxy is a paid third-party service (such as Bright Data, Oxylabs, Smartproxy). Buy a plan there — you get the host, port, username and password from them.
- Add a proxy in Settings > **Residential Proxies** (host, port, username, password, country such as `IN`, city optional).
- Assign a proxy to the active account on the WhatsApp Accounts page, or leave it empty to use a random enabled proxy each time.
- A proxy applies on the next connect or reconnect. On reconnect, the app rotates to another enabled proxy (when more than one exists).
- On every profile start the user-agent is also randomised, and the timezone/locale is set from the proxy country (e.g. `IN` → Asia/Kolkata).
- The proxy password is saved in `data/settings.json` and never appears in logs or API responses.
- **Honest limit:** a proxy lowers the risk, it does not remove it. WhatsApp can still force a logout, restriction or ban — especially for bulk/identical messages. Do not expect a free or datacenter proxy to give the same benefit as a residential one.

## Browser fingerprint (each profile looks like a different device)

A stable fingerprint is created for each profile and saved in `data/fingerprints.json`: user-agent (from the Chrome Windows/Mac list), viewport size, platform, timezone and locale. The same saved fingerprint is used every time the profile starts — a new random one is not generated on each restart, otherwise WhatsApp would see a new device every time. Each profile shows its fingerprint label below it on the Accounts page, so you can see that every profile is different. If a proxy country is available, the fingerprint timezone/locale matches that country.

**Honest limit:** this is browser fingerprint randomisation, it does not change WhatsApp's real device ID / phone hardware ID — the phone-side device identity stays the same, it only makes the Web session look different.

## Safety

- Use dry-run first.
- Anti-ban behaviour is ON by default (Settings → Sending Settings → Anti-Ban Settings): random delay between messages (default 8–25 seconds), a long random break (default 5–15 minutes) after every 10 messages, typing simulation, and message variation — write `{option A|option B}` in a message and each person gets a different version. Group adds use the same random delays. A daily per-account limit can be set; 0 means unlimited. On reconnect, a different enabled residential proxy is used when one exists, and the fingerprint can optionally rotate too. None of this makes a ban impossible — WhatsApp can still restrict any number, especially for repeated identical promotional messages. Only message or add people who agreed to be contacted.
- There is no limit on the number of WhatsApp accounts/profiles, and no limit on recipients (Max recipients 0 = unlimited). Every account can be viewed (Accounts → View), logged out, or removed individually.
- **Live Delay Timer (Dashboard):** while a bulk send is running, the Dashboard shows a live countdown to the next message (Sent X of Y) and the current delay range. Change the min/max delay seconds and tap Apply Delay — the new delay applies to the messages not sent yet, and it is also saved to Settings for the next send. It never speeds up a message already sending, and it does not change the proxy or IP mid-run.
- **Send by WhatsApp Sender ID (@lid):** message people by their Sender ID instead of a phone number — Sender page → Select Recipients → Sender IDs. Paste one Sender ID per line (like 123456789012345@lid) or upload an Excel / CSV file of Sender IDs. Type the message above it and Send Now sends it to all of them. Sender IDs go through the exact same pipeline as numbers, so bulk variants (a different wording per person), random 8–25 second gaps between messages, batch breaks, typing simulation and the Live Delay Timer all apply. A Sender ID is sent exactly as-is — never converted to a phone number — and bare numbers are never treated as Sender IDs.
- Repeated identical promotional messages can trigger WhatsApp reports, restrictions, or bans.
- For large-scale legitimate outreach, the official WhatsApp Business API with opt-in users and approved templates is the safer route.
- Do not commit `data/`, `.wwebjs_auth`, uploads, logs, or session files.

## Tests

```bash
npm test
npm run check
```

Live WhatsApp sending is not tested by the unit tests; connect a test profile manually to verify live sends.

## Group link and slow add schedule

- Paste a WhatsApp group link in **Group link / Add numbers** and click **Check Group Link**. The app reports whether that group is joined on the connected WhatsApp profile and whether the profile is admin/owner.
- Add numbers from the Numbers/Excel box or from a number series (start number to end number). Preview the series before starting.
- Slow add schedule requires the consent checkbox. It adds only a small batch at a time (max 10 per batch), waits between numbers, and repeats after the chosen interval until the list finishes or you press Stop. It runs only when the connected WhatsApp profile is admin/owner of that group.
- Delays are configurable per job: delay between numbers (default 8s, server minimum 5s) and pause after each batch (default 60s). Setting either below 8s / 30s shows a ban-risk warning in the UI; low delays do not make adding safer, they increase the restriction risk.
- Invite on fail (default ON): if a number cannot be added directly (e.g. privacy settings), the app sends that number a 1-to-1 message with the group invite link instead of failing silently. Each number's result is recorded separately as `added`, `invited`, `failed` or `skipped`, with the reason.
- This lowers risk compared with bulk adding, but no method can guarantee that WhatsApp/Meta will never restrict a number or group. The safest route is invite-link opt-in with admin approval, or the official WhatsApp Business API for scale.

## Bulk message sending with variants

- Upload an Excel/CSV file of numbers (Sender page → Import), or paste numbers, or pick groups — then Send Now or schedule it.
- **Bulk variants (Sender page → Compose Message → Bulk Message Variants):** write one message, click Generate Variants (default 50, up to 500). The app builds that many different wordings — same meaning, different greeting, synonyms and closer — and deals a different one to each person, so 100 recipients do not all get identical text. Preview the first few before sending. If a message has very few changeable words, the app reports how many unique variants it actually made. Anti-ban random delays and batch breaks apply to bulk sends too.
- Honest limit: variants are local word swaps, not AI paraphrasing, and no bulk method makes a ban impossible — only message people who agreed to be contacted, and keep lists clean.

## Own groups, communities and channels

Click **Mere group/community/channel** to list WhatsApp groups, community announcement/subgroups and channels where the connected profile is admin/owner. Tick the targets, write the message, then use **Send now** or **Start schedule**. Read-only targets are shown disabled because WhatsApp will not let that profile post there.
