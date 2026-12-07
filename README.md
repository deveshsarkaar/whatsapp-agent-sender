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
- **Agent command:** type commands like `VIP aur Online Sallutions groups me ye message har 2 ghante bhejo: ...`; the app shows what it understood before you send.

## Residential proxies (alag IP / location per account)

WhatsApp Web har linked session ko us IP se dekhta hai jahan se browser chalta hai. Agar saare accounts ek hi VPS IP se chalte hain, to WhatsApp/Meta ko ek hi device/IP se bahut saara kaam dikhta hai — isse block / logout ka risk badhta hai.

- **App me koi proxy nahi milta.** Residential proxy ek paid third-party service hai (jaise Bright Data, Oxylabs, Smartproxy). Wahan se plan khareedo — wahan se host, port, username aur password milta hai.
- Settings > **Residential Proxies** me proxy add karo (host, port, username, password, country jaise `IN`, city optional).
- WhatsApp Accounts page par active account ko proxy assign karo, ya khali chhodo to har baar random enabled proxy use hoga.
- Proxy agli baar connect ya reconnect par lagta hai. Reconnect par app dusre enabled proxy par rotate karta hai (jab ek se zyada hon).
- Har profile start par user-agent bhi random hota hai, aur proxy ke country ke hisaab se timezone/locale set hota hai (jaise `IN` → Asia/Kolkata).
- Proxy password `data/settings.json` me save hota hai aur kabhi log ya API response me nahi dikhta.
- **Honest limit:** proxy risk kam karta hai, khatam nahi karta. WhatsApp phir bhi force logout, restriction ya ban kar sakta hai — khaas taur par bulk/identical messages par. Free proxy ya datacenter proxy se residential jaisa fayda mat expect karo.

## Browser fingerprint (har profile alag device jaisa dikhe)

Har profile ke liye ek stable fingerprint banta hai aur `data/fingerprints.json` me save hota hai: user-agent (Chrome Windows/Mac list se), viewport size, platform, timezone aur locale. Profile start hote waqt wahi saved fingerprint use hota hai — har restart par naya random nahi banta, warna WhatsApp ko har baar naya device lagega. Accounts page par har profile ke neeche uska fingerprint label dikhta hai, taaki dekh sako har profile alag hai. Proxy country mile to fingerprint ki timezone/locale usi country se match karti hai.

**Honest limit:** ye browser fingerprint randomisation hai, WhatsApp ka asli device ID / phone hardware ID nahi badalta — phone-side device identity wahi rehti hai, ye sirf Web session ko alag dikhata hai.

## Safety

- Use dry-run first.
- Keep delays between messages and a max-recipient limit.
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

- Paste a WhatsApp group link in **Group link / Add numbers** and click **Group check karo**. The app reports whether that group is joined on the connected WhatsApp profile and whether the profile is admin/owner.
- Add numbers from the Numbers/Excel box or from a number series (start number to end number). Preview the series before starting.
- Slow add schedule requires the consent checkbox. It adds only a small batch at a time (max 10 per batch), waits between numbers, and repeats after the chosen interval until the list finishes or you press Stop. It runs only when the connected WhatsApp profile is admin/owner of that group.
- Delays are configurable per job: delay between numbers (default 8s, server minimum 5s) and pause after each batch (default 60s). Setting either below 8s / 30s shows a ban-risk warning in the UI; low delays do not make adding safer, they increase the restriction risk.
- Invite on fail (default ON): if a number cannot be added directly (e.g. privacy settings), the app sends that number a 1-to-1 message with the group invite link instead of failing silently. Each number's result is recorded separately as `added`, `invited`, `failed` or `skipped`, with the reason.
- This lowers risk compared with bulk adding, but no method can guarantee that WhatsApp/Meta will never restrict a number or group. The safest route is invite-link opt-in with admin approval, or the official WhatsApp Business API for scale.

## Own groups, communities and channels

Click **Mere group/community/channel** to list WhatsApp groups, community announcement/subgroups and channels where the connected profile is admin/owner. Tick the targets, write the message, then use **Send now** or **Start schedule**. Read-only targets are shown disabled because WhatsApp will not let that profile post there.
