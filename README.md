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
- This lowers risk compared with bulk adding, but no method can guarantee that WhatsApp/Meta will never restrict a number or group. The safest route is invite-link opt-in with admin approval, or the official WhatsApp Business API for scale.

## Own groups, communities and channels

Click **Mere group/community/channel** to list WhatsApp groups, community announcement/subgroups and channels where the connected profile is admin/owner. Tick the targets, write the message, then use **Send now** or **Start schedule**. Read-only targets are shown disabled because WhatsApp will not let that profile post there.
