// Test helpers (not a test file itself: no .test.js suffix).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openStore } from '../src/store.js';

export function tempStore() {
  const dir = mkdtempSync(path.join(tmpdir(), 'klok-test-'));
  const dataDir = path.join(dir, 'nested', 'data'); // must be created by openStore
  const store = openStore({ dataDir });
  return {
    store,
    dataDir,
    reopen() {
      store.close();
      return openStore({ dataDir });
    },
    cleanup() {
      try { store.close(); } catch {}
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export const silentLogger = () => {
  const logs = { log: [], warn: [], error: [] };
  return {
    logs,
    log: (...a) => logs.log.push(a.join(' ')),
    warn: (...a) => logs.warn.push(a.join(' ')),
    error: (...a) => logs.error.push(a.join(' ')),
  };
};

/** Fake Discord client whose channels can edit messages; behaviour per channel is configurable. */
export function fakeClient({ editImpl, dmImpl } = {}) {
  const edits = [];
  const deletes = [];
  const sent = [];
  const dms = [];
  return {
    edits,
    deletes,
    sent,
    dms,
    users: {
      async fetch(userId) {
        return {
          id: userId,
          async send(payload) {
            if (dmImpl) await dmImpl(userId, payload);
            dms.push({ userId, payload });
            return { id: 'dm-' + dms.length };
          },
        };
      },
    },
    channels: {
      async fetch(channelId) {
        return {
          id: channelId,
          messages: {
            async edit(messageId, payload) {
              if (editImpl) await editImpl(channelId, messageId, payload);
              edits.push({ channelId, messageId, embed: payload.embeds[0].toJSON(), components: (payload.components ?? []).map((c) => c.toJSON()) });
              return { id: messageId };
            },
            async delete(messageId) {
              if (editImpl) await editImpl(channelId, messageId, null);
              deletes.push({ channelId, messageId });
            },
          },
          async send(payload) {
            sent.push({ channelId, payload });
            return { id: 'sent-' + sent.length };
          },
        };
      },
    },
  };
}

/**
 * Fake guild member for the `roles` option:
 *   undefined → no member; ['r1'] → GuildMemberRoleManager-like ({ cache: Map });
 *   { raw: ['r1'] } → plain array of role IDs (APIInteractionGuildMember).
 */
function fakeMember(roles) {
  if (roles === undefined) return undefined;
  if (roles && Array.isArray(roles.raw)) return { roles: [...roles.raw] };
  return { roles: { cache: new Map(roles.map((id) => [id, { id }])) } };
}

/** Fake ChatInputCommandInteraction capturing replies. */
export function fakeInteraction({ sub, userId = 'u1', roles, guildId = 'g1', channelId = 'c1', messageId = 'm1', replyImpl, options = {}, button, client } = {}) {
  const calls = [];
  const i = {
    calls,
    commandName: 'klok',
    user: { id: userId },
    member: fakeMember(roles),
    guildId,
    channelId,
    replied: false,
    deferred: false,
    isChatInputCommand: () => !button,
    isButton: () => Boolean(button),
    customId: button?.customId,
    message: button ? { id: button.messageId } : undefined,
    client,
    channel: null,
    inGuild: () => guildId !== null,
    options: {
      getSubcommand: () => sub,
      getInteger: (n) => options[n] ?? null,
      getString: (n) => options[n] ?? null,
      getBoolean: (n) => options[n] ?? null,
      getUser: (n) => options[n] ?? null,
    },
    async update(opts) {
      i.replied = true;
      calls.push(['update', opts]);
    },
    async reply(opts) {
      if (replyImpl) await replyImpl(opts);
      i.replied = true;
      calls.push(['reply', opts]);
      if (opts.withResponse) return { resource: { message: { id: messageId, channelId } } };
      return undefined;
    },
    async deferReply(opts) {
      i.deferred = true;
      calls.push(['deferReply', opts]);
    },
    async editReply(opts) {
      calls.push(['editReply', opts]);
    },
    async followUp(opts) {
      calls.push(['followUp', opts]);
    },
  };
  return i;
}

/** Fake AutocompleteInteraction capturing the choices sent with respond(). */
export function fakeAutocomplete({ sub, focused, userId = 'u1', roles, guildId = 'g1', channelId = 'c1', commandName = 'klok', respondImpl } = {}) {
  const i = {
    responses: [],
    commandName,
    user: { id: userId },
    member: fakeMember(roles),
    guildId,
    channelId,
    isAutocomplete: () => true,
    isChatInputCommand: () => false,
    isButton: () => false,
    inGuild: () => guildId !== null,
    options: {
      getSubcommand: () => sub,
      getFocused: (full) => (full ? focused : focused.value),
    },
    async respond(choices) {
      if (respondImpl) await respondImpl(choices);
      i.responses.push(choices);
    },
  };
  return i;
}
