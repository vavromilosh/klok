// Klok – entry point. Run with: npm start  (node --env-file-if-exists=.env src/index.js)
import http from 'node:http';
import { Client, Events, GatewayIntentBits } from 'discord.js';
import { openStore } from './store.js';
import { createLiveUpdater, parseRemindAfterHours } from './live.js';
import { createCommandHandler, parseAllowedUserIds } from './commands.js';
import { DEFAULT_TZ } from './format.js';

function fail(message) {
  console.error(`✖ ${message}`);
  process.exit(1);
}

const token = process.env.DISCORD_TOKEN?.trim();
if (!token) {
  fail(
    'Missing environment variable DISCORD_TOKEN.\n' +
      '  Copy .env.example to .env, fill in the bot token and start again (npm start).',
  );
}

const timeZone = process.env.TZ_NAME?.trim() || DEFAULT_TZ;
try {
  new Intl.DateTimeFormat('en-GB', { timeZone });
} catch {
  fail(`Invalid time zone TZ_NAME="${timeZone}" (example: Europe/Bratislava).`);
}

const allowedUserIds = parseAllowedUserIds(process.env.ALLOWED_USER_IDS);
const allowedRoleIds = parseAllowedUserIds(process.env.ALLOWED_ROLE_IDS);
const allowedChannelIds = parseAllowedUserIds(process.env.ALLOWED_CHANNEL_IDS);
const dataDir = process.env.DATA_DIR?.trim() || './data';
const remindAfterMs = parseRemindAfterHours(process.env.REMIND_AFTER_HOURS);
if (remindAfterMs === null) {
  fail(`Invalid REMIND_AFTER_HOURS="${process.env.REMIND_AFTER_HOURS}" (a number of hours, e.g. 10; 0 turns reminders off).`);
}

process.on('unhandledRejection', (reason) => console.error('[process] Unhandled rejection:', reason));
process.on('uncaughtException', (err) => console.error('[process] Uncaught exception:', err));

let store;
try {
  store = openStore({ dataDir });
} catch (err) {
  fail(`Could not open the database in "${dataDir}": ${err.message}`);
}

// Timeline rendering is loaded lazily: if it fails, /klok out still sends the summary without an image.
let timelineModule = null;
async function renderTimeline(args) {
  timelineModule ??= await import('./timeline.js');
  return timelineModule.renderTimeline(args);
}
import('./timeline.js').then(
  (m) => (timelineModule = m),
  (err) => console.warn('[timeline] Could not load the module, summaries will have no image:', err.message),
);

const client = new Client({ intents: [GatewayIntentBits.Guilds] });
const live = createLiveUpdater({ client, store, timeZone, remindAfterMs });
const handleInteraction = createCommandHandler({
  store,
  live,
  renderTimeline,
  timeZone,
  allowedUserIds,
  allowedRoleIds,
  allowedChannelIds,
  remindAfterMs,
});

client.once(Events.ClientReady, (c) => {
  const open = store.listOpenSessions().length;
  console.log(
    `✔ Logged in as ${c.user.tag}. Time zone: ${timeZone}. ` +
      `Allowed users: ${allowedUserIds.length ? allowedUserIds.join(', ') : allowedRoleIds.length ? 'none (roles only)' : 'everyone'}. ` +
      `Allowed roles: ${allowedRoleIds.length ? allowedRoleIds.join(', ') : allowedUserIds.length ? 'none (users only)' : 'any'}. ` +
      `Channels: ${allowedChannelIds.length ? allowedChannelIds.join(', ') : 'all'}. ` +
      `Long-shift reminder: ${remindAfterMs ? `after ${remindAfterMs / 3_600_000} h` : 'off'}. ` +
      `Open shifts: ${open}.`,
  );
  const guilds = [...c.guilds.cache.values()].map((g) => `${g.name} (${g.id})`);
  console.log(`  Servers: ${guilds.length ? guilds.join(', ') : 'none – invite the bot to a server'}`);
  live.start(); // also immediately refreshes sessions left open before a restart
});
client.on(Events.InteractionCreate, (interaction) => void handleInteraction(interaction));
client.on(Events.Error, (err) => console.error('[discord] Client error:', err));
client.on(Events.Warn, (msg) => console.warn('[discord]', msg));

// Optional health endpoint for hosts that require an open port.
let healthServer = null;
const port = process.env.PORT?.trim();
if (port) {
  healthServer = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('ok');
  });
  healthServer.on('error', (err) => console.error(`[health] Server on port ${port} failed:`, err.message));
  healthServer.listen(Number(port), () => console.log(`[health] Listening on port ${port}`));
}

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[process] ${signal} – shutting down…`);
  const force = setTimeout(() => process.exit(0), 5000);
  force.unref();
  try {
    live.stop();
    await Promise.race([live.idle(), new Promise((r) => setTimeout(r, 3000))]);
    healthServer?.close();
    await client.destroy();
  } catch (err) {
    console.error('[process] Error during shutdown:', err);
  } finally {
    try {
      store.close();
    } catch (err) {
      console.error('[process] Closing the database failed:', err);
    }
    process.exit(0);
  }
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

try {
  await client.login(token);
} catch (err) {
  const hint =
    err?.code === 'TokenInvalid'
      ? 'DISCORD_TOKEN is invalid. Check the token in the Developer Portal (Bot → Reset Token).'
      : `Logging in to Discord failed: ${err?.message ?? err}`;
  try {
    store.close();
  } catch {}
  fail(hint);
}
