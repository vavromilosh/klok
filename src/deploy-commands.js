// Registers the /klok command. Run with: npm run deploy-commands
// DISCORD_GUILD_ID set → guild command (instant); otherwise global (may take up to ~1 h to appear).
import { REST, Routes } from 'discord.js';
import { commandsJson } from './commands.js';

const token = process.env.DISCORD_TOKEN?.trim();
const clientId = process.env.DISCORD_CLIENT_ID?.trim();
const guildId = process.env.DISCORD_GUILD_ID?.trim();

const missing = [!token && 'DISCORD_TOKEN', !clientId && 'DISCORD_CLIENT_ID'].filter(Boolean);
if (missing.length) {
  console.error(`✖ Missing: ${missing.join(', ')}. Add it to .env (see .env.example) and run again.`);
  process.exit(1);
}

const rest = new REST({ version: '10' }).setToken(token);
const route = guildId ? Routes.applicationGuildCommands(clientId, guildId) : Routes.applicationCommands(clientId);

try {
  const result = await rest.put(route, { body: commandsJson });
  const names = Array.isArray(result) ? result.map((c) => `/${c.name}`).join(', ') : '/klok';
  console.log(
    guildId
      ? `✔ Commands registered for server ${guildId}: ${names}`
      : `✔ Commands registered globally: ${names} (they may take a while to appear)`,
  );
} catch (err) {
  console.error(`✖ Command registration failed: ${err?.status ? `HTTP ${err.status} – ` : ''}${err?.message ?? err}`);
  process.exit(1);
}
