<p align="center">
  <img src="docs/images/banner.png" alt="TRACK YOUR TIME" width="680">
</p>

<p align="center">
  <img src="docs/images/icon.png" alt="KL:OK" width="96">
</p>

# Klok

**Klok** is a small Discord bot that tracks your working time. Clock in when you start, pause when you take a break, clock out when you're done. You get a summary with a timeline of your day. Monthly totals are one command away.

<p align="center">
  <img src="docs/images/timeline.png" alt="Shift timeline: green = work, red = pause, gray = off work" width="800">
</p>

## Features

- **Live panel.** `/klok in` posts a panel with your worked time. It updates every minute and has **Pause / End pause / Clock out** buttons.
- **Safe clock-out.** The *Clock out* button asks for confirmation first, and only the owner of a shift can press its buttons.
- **Shift summary.** When you clock out, the live panel disappears and is replaced by a summary: date, start–end, time worked, pauses, and a **12-hour timeline** image centred on your shift. Work is green, pauses are red, off-work time is gray.
- **Forgot to clock in or out?** Give the real date and time (`/klok out date:Yesterday time:18:30`) or fix a finished shift afterwards (`/klok edit`). Klok also sends you one private reminder if a shift has been open for unusually long.
- **History and monthly totals.** `/klok history` shows the last 7 days. `/klok month` shows a month by day and by week, with days worked and the average per day.
- **View a teammate's time.** `/klok month person:@someone month:December` (visible only to you).
- **Quiet by design.** Public messages are sent as *silent* messages, so nobody gets a sound, push notification or ping.
- **Lockable.** Limit who may track time (by user or by Discord role) and which channel(s) the bot works in. Anyone in an allowed channel can still view summaries.
- **Survives restarts.** Data lives in SQLite, and open shifts resume their live panel after a restart.

## Commands

| Command | What it does |
|---|---|
| `/klok in [date] [time]` | Start a shift and post the live panel. With `time` (and optionally `date`) it starts then instead of now |
| `/klok pause` / `/klok unpause` | Start / end a pause (or use the buttons) |
| `/klok out [date] [time]` | End the shift and post the summary with the timeline. With `time` (and optionally `date`) it ends then instead of now |
| `/klok edit shift [start] [end]` | Fix the start and/or end of one of your finished shifts (only you see the result) |
| `/klok status` | Show your current shift (only you see it) |
| `/klok history [person]` | Last 7 days |
| `/klok month [person] [month] [year] [share]` | Monthly summary. `share:True` posts it to the channel |

**Dates and times** are local (`TZ_NAME`).
- `date` suggests today and the previous 7 days ("Today · Mon 14 Dec", "Yesterday · Sun 13 Dec", "Sat 12 Dec", …). You can also type `2026-12-12`, `12.12.`, `12.12.2026`, `today` or `yesterday`. Without a year it means the most recent such date. Leave `date` out for today.
- `time` is 24-hour: `17:30`, `9:05` and `0905` all work.
- `date` always needs a `time`.

### Forgot to clock out?

- **Still clocked in:** `/klok out time:17:30` ends today's shift at 17:30. For another day add the date, e.g. `/klok out date:Yesterday time:18:30`. If you were on a pause, the pause ends then too. The end must be after the start of your current work block or pause, and not in the future.
- **Forgot to clock in:** `/klok in time:08:30` starts the shift at 08:30 today (`date:` works here too). It can go back at most 7 days and can't overlap your previous shift.
- **Forgot a whole shift:** clock in and out with the same date:
  ```
  /klok in date:12.12. time:08:00
  /klok out date:12.12. time:16:00
  ```
- **Clocked in or out at the wrong time:** `/klok edit shift:… end:17:30` (or `start:08:00`, or both). Pick the shift from the list, which shows your 25 most recent finished shifts, e.g. "Mon 14 Dec · 08:02–16:14 · 7 h 47 min". `start` is set on the day the shift started and `end` on the day it ended, so night shifts work. Pauses inside the shift stay as they are, and the shift can't overlap the shifts before and after it. You get the corrected summary privately.
- **Reminder:** if a shift has been open for longer than `REMIND_AFTER_HOURS` (default 10 h), Klok sends you **one** direct message and shows a warning on the live panel. If your DMs are closed, you only see the warning on the panel. Shifts you start further back than that with `/klok in date: time:` don't trigger the DM.

---

## Setup

You need **Node.js 22.13 or newer** (or Docker) and a Discord server where you can add bots.

### 1. Create the Discord application

1. Go to the [Discord Developer Portal](https://discord.com/developers/applications) → **New Application** and give it a name (e.g. *Klok*).
2. Copy the **Application ID** from *General Information*. This is your `DISCORD_CLIENT_ID`.
3. Open **Bot**, click **Reset Token** and copy the token. This is your `DISCORD_TOKEN`. Keep it secret.
   - Klok needs **no privileged intents**, so leave them off.
   - Optional: turn off **Public Bot** so only you can add it to servers.
4. Optional: upload the icon and banner from [`docs/images`](docs/images).

### 2. Invite the bot to your server

Open this URL, with your Application ID in place of `YOUR_CLIENT_ID`, pick your server and click **Authorize**:

```
https://discord.com/oauth2/authorize?client_id=YOUR_CLIENT_ID&scope=bot+applications.commands&permissions=117760
```

The permissions are View Channels, Send Messages, Embed Links, Attach Files and Read Message History.

### 3. Configure

```bash
git clone https://github.com/vavromilosh/klok.git
cd klok
npm install
cp .env.example .env
```

Fill in `.env`:

| Variable | Required | Description |
|---|---|---|
| `DISCORD_TOKEN` | yes | Bot token from step 1 |
| `DISCORD_CLIENT_ID` | yes | Application ID from step 1 |
| `DISCORD_GUILD_ID` | no | Register commands only on this server (appears instantly). Empty = global |
| `ALLOWED_USER_IDS` | no | Comma-separated user IDs who may **track time**. If this and `ALLOWED_ROLE_IDS` are both empty, everyone may track. Anyone in an allowed channel can still **view** summaries |
| `ALLOWED_ROLE_IDS` | no | Comma-separated role IDs. Members with at least one of these roles may **track time** (in addition to `ALLOWED_USER_IDS`). Empty = no role-based access |
| `ALLOWED_CHANNEL_IDS` | no | Comma-separated channel IDs where Klok works. Empty = everywhere |
| `TZ_NAME` | no | IANA time zone for times and days, default `Europe/Bratislava` |
| `DATA_DIR` | no | Folder for the `klok.db` database, default `./data` |
| `REMIND_AFTER_HOURS` | no | Send one "still working?" DM when a shift has been open this many hours, default `10`. `0` turns it off |
| `PORT` | no | If set, starts a tiny health endpoint (`200 ok`) for hosts that need an open port |

> **How to get IDs:** in Discord go to *User Settings → Advanced → Developer Mode*. Then right-click a user, channel or server → **Copy ID**.

#### Give access with a role

1. In *Server Settings → Roles*, create a role (e.g. `Klok`) and give it to the people who should track time.
2. Right-click the role → **Copy Role ID** and put it in `ALLOWED_ROLE_IDS`.
3. Optional: make the Klok channel visible only to that role and the bot's own role (channel → *Edit Channel → Permissions*: deny *View Channel* for `@everyone`, allow it for both roles).

Tracking is then allowed for anyone listed in `ALLOWED_USER_IDS` **or** holding one of the roles; everyone else gets a private "required role" message. Viewing (`/klok history`, `/klok month`) stays open to anyone in the channel.

### 4. Register the slash command and run

```bash
npm run deploy-commands   # registers /klok (run again whenever command options change)
npm start
```

You should see `✔ Logged in as Klok#1234` followed by the servers the bot is in. Try `/klok in` in Discord. If the command doesn't show up yet, reload Discord with Ctrl/Cmd + R.

---

## Run it 24/7 on Railway (free plan)

[Railway](https://railway.com) can run Klok around the clock. Its Free plan includes $5 of usage every month, and Klok uses roughly $1–1.50 of it (about 100 MB RAM, almost no CPU). Check Railway's current pricing yourself.

1. Install the CLI and log in:
   ```bash
   brew install railway        # or: npm i -g @railway/cli
   railway login
   ```
2. In the project folder, create the project, the service and the settings:
   ```bash
   railway init --name klok
   railway add --service klok \
     --variables "DISCORD_CLIENT_ID=YOUR_CLIENT_ID" \
     --variables "DATA_DIR=/data" \
     --variables "TZ_NAME=Europe/Bratislava"
   railway service link klok
   railway volume add --mount-path /data   # persistent disk for the database
   ```
   Add `ALLOWED_USER_IDS` / `ALLOWED_ROLE_IDS` / `ALLOWED_CHANNEL_IDS` the same way if you want them.
3. In the Railway dashboard, open **klok → Variables** and add `DISCORD_TOKEN`.
4. Register the command once (from your machine, with `.env` filled in) and deploy:
   ```bash
   npm run deploy-commands
   railway up --detach
   ```
5. Check the logs with `railway logs`. You should see `✔ Logged in as …`.

The included [`Dockerfile`](Dockerfile) builds the image (glibc-based, so the canvas renderer works). To deploy changes later, run `railway up --detach` again.

> ⚠️ Don't run the bot locally while it runs on Railway with the same token. Both copies would answer every command.
>
> On a new Railway account you start on a 30-day trial. When it ends, switch the account to the **Free** plan, or the service stops.

### Other hosts

Any host that keeps a Node.js process running **and** has a persistent disk works, e.g. a VPS, a Raspberry Pi or Fly.io. Run it with Docker:

```bash
docker build -t klok .
docker run -d --restart unless-stopped --env-file .env -e DATA_DIR=/data -v klok-data:/data klok
```

Serverless platforms (Vercel, Netlify, etc.) are **not** suitable, because the bot needs a permanent connection to Discord.

---

## Development

```bash
npm test                                     # node:test suite
node scripts/preview-timeline.js previews    # render sample timeline images into ./previews
```

```
src/
  index.js            entry point: env checks, Discord client, health server
  commands.js         /klok command definition + command & button handlers
  format.js           embeds, buttons, durations and dates
  live.js             updates every open live panel once a minute, sends long-shift reminders
  session.js          pure time math (totals, days, months, time zones / DST)
  store.js            SQLite storage (node:sqlite)
  timeline.js         renders the timeline PNG (@napi-rs/canvas)
  deploy-commands.js  registers the slash command
assets/               bundled DejaVu Sans font, so images look the same on any server
test/                 tests
```

## Credits

- Built with [discord.js](https://discord.js.org) and [@napi-rs/canvas](https://github.com/Brooooooklyn/canvas).
- Font: [DejaVu Sans](https://dejavu-fonts.github.io/) (see [`assets/DejaVu-LICENSE.txt`](assets/DejaVu-LICENSE.txt)).

## License

[MIT](LICENSE) © 2026 Miloš Vavro
