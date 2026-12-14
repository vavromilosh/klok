// /klok slash command + live-message buttons: definition + handler logic (testable with fake interactions).
import { AttachmentBuilder, InteractionContextType, MessageFlags, SlashCommandBuilder } from 'discord.js';
import { ERR } from './store.js';
import { computeHistory, computeMonth, DAY, localParts } from './session.js';
import {
  BUTTON,
  buildHistoryEmbed,
  buildLivePayload,
  buildMonthEmbed,
  buildOutConfirm,
  buildSummaryEmbed,
  formatDuration,
  formatTime,
  monthName,
  parseButtonId,
} from './format.js';

export const COMMAND_NAME = 'klok';

export const klokCommand = new SlashCommandBuilder()
  .setName(COMMAND_NAME)
  .setDescription('Klok – work time tracking')
  .setContexts(InteractionContextType.Guild)
  .addSubcommand((s) => s.setName('in').setDescription('Start a shift (clock in)'))
  .addSubcommand((s) => s.setName('out').setDescription('End your shift (clock out) and show a summary'))
  .addSubcommand((s) => s.setName('pause').setDescription('Start a pause'))
  .addSubcommand((s) => s.setName('unpause').setDescription('End the pause and get back to work'))
  .addSubcommand((s) => s.setName('status').setDescription('Show your current status'))
  .addSubcommand((s) =>
    s
      .setName('history')
      .setDescription('Overview of the last 7 days')
      .addUserOption((o) => o.setName('person').setDescription('Whose time to show (default: yours)')),
  )
  .addSubcommand((s) =>
    s
      .setName('month')
      .setDescription('Monthly summary of hours worked')
      .addUserOption((o) => o.setName('person').setDescription('Whose time to show (default: yours)'))
      .addIntegerOption((o) =>
        o
          .setName('month')
          .setDescription('Which month (default: current)')
          .addChoices(...Array.from({ length: 12 }, (_, i) => ({ name: monthName(i + 1), value: i + 1 }))),
      )
      .addIntegerOption((o) => o.setName('year').setDescription('Year (default: current)').setMinValue(2020).setMaxValue(2100))
      .addBooleanOption((o) => o.setName('share').setDescription('Show the summary to everyone in the channel (default: only you)')),
  );

export const commandsJson = [klokCommand.toJSON()];

export const MSG = Object.freeze({
  notAllowed: '🔒 Sorry, only selected users can use this bot. If you think this is a mistake, contact the admin.',
  guildOnly: 'This command only works in a server, not in direct messages.',
  wrongChannel: (ids) => `⏱️ Klok only works in ${ids.map((id) => `<#${id}>`).join(', ')}.`,
  error: '⚠️ Something went wrong. Please try again in a moment.',
  alreadyIn: (since, tz) => `You already have an open shift (since ${formatTime(since, tz)}). To end it, use \`/klok out\`.`,
  notIn: "You don't have an open shift right now. Start one with `/klok in`.",
  alreadyPaused: "You're already on a pause. Get back to work with `/klok unpause`.",
  notPaused: "You're not on a pause – you're working. Start a pause with `/klok pause`.",
  paused: (at, tz) => `⏸️ Pause since ${formatTime(at, tz)}. Resume with \`/klok unpause\`.`,
  unpaused: (at, pauseMs, tz) =>
    `▶️ Back to work since ${formatTime(at, tz)} (pause lasted ${formatDuration(pauseMs)}).`,
  notYours: "🙅 This button belongs to someone else's shift.",
  sessionOver: 'This shift has already ended.',
  outDone: '✅ Shift ended. I posted the summary in the channel.',
  outCancelled: "👍 All right, you're still clocked in.",
});

/** "1, 2 ,3" → ['1','2','3']; empty/undefined → [] (= everyone allowed). */
export function parseAllowedUserIds(value) {
  return String(value ?? '')
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

const ephemeral = (content) => ({ content, flags: MessageFlags.Ephemeral });

/**
 * Public messages are sent "silently" (like @silent): they show up in the channel,
 * but nobody gets a push/desktop notification or sound, and nobody is pinged.
 */
export const SILENT = Object.freeze({ flags: MessageFlags.SuppressNotifications, allowedMentions: Object.freeze({ parse: [] }) });

/** Subcommands that only view data – open to everyone in the allowed channel(s). */
const VIEW_SUBCOMMANDS = new Set(['history', 'month']);

/**
 * @param {{
 *   store: ReturnType<import('./store.js').openStore>,
 *   live: { update(sessionId: number): Promise<unknown> },
 *   renderTimeline: (args: { segments: any[], end: number, timeZone: string }) => Promise<Buffer>,
 *   timeZone: string,
 *   allowedUserIds?: string[],   // who may track time (empty = everyone)
 *   allowedChannelIds?: string[], // where Klok works at all (empty = everywhere)
 *   now?: () => number,
 *   logger?: Pick<Console, 'log' | 'warn' | 'error'>,
 * }} deps
 */
export function createCommandHandler({
  store,
  live,
  renderTimeline,
  timeZone,
  allowedUserIds = [],
  allowedChannelIds = [],
  now = Date.now,
  logger = console,
}) {
  const allowed = new Set(allowedUserIds);
  const allowedChannels = new Set(allowedChannelIds);
  const tz = timeZone;

  /** Summary message (embed + timeline PNG) for a finished session. Never throws on render errors. */
  async function buildSummaryMessage(session, segments) {
    let png = null;
    try {
      png = await renderTimeline({ segments, end: session.endedAt, timeZone: tz });
      if (!Buffer.isBuffer(png) && !(png instanceof Uint8Array)) throw new Error('renderTimeline did not return a Buffer');
    } catch (err) {
      logger.error(`[klok out] Timeline rendering failed (session #${session.id}):`, err);
      png = null;
    }
    const embed = buildSummaryEmbed(session, segments, tz, { withImage: Boolean(png) });
    const files = png ? [new AttachmentBuilder(Buffer.from(png), { name: 'timeline.png' })] : [];
    return { embeds: [embed], files };
  }

  const commands = {
    async in(interaction) {
      const t = now();
      const res = store.clockIn(interaction.user.id, { guildId: interaction.guildId, channelId: interaction.channelId }, t);
      if (!res.ok) return interaction.reply(ephemeral(MSG.alreadyIn(res.session.startedAt, tz)));
      const session = res.session;
      let response;
      try {
        response = await interaction.reply({
          ...buildLivePayload(session, store.getSegments(session.id), t, tz),
          ...SILENT,
          withResponse: true,
        });
      } catch (err) {
        // The user never saw a confirmation – undo, so state matches what they saw.
        store.deleteSession(session.id);
        throw err;
      }
      const message = response?.resource?.message;
      if (message?.id) {
        store.setMessage(session.id, message.channelId ?? interaction.channelId, message.id);
      } else {
        logger.warn(`[klok in] Could not determine the message ID for session #${session.id}; no live updates.`);
      }
    },

    async pause(interaction) {
      const res = store.pause(interaction.user.id, now());
      if (!res.ok) return interaction.reply(ephemeral(res.error === ERR.NOT_IN ? MSG.notIn : MSG.alreadyPaused));
      const liveDone = live.update(res.session.id); // never rejects
      await interaction.reply(ephemeral(MSG.paused(res.at, tz)));
      await liveDone;
    },

    async unpause(interaction) {
      const res = store.unpause(interaction.user.id, now());
      if (!res.ok) return interaction.reply(ephemeral(res.error === ERR.NOT_IN ? MSG.notIn : MSG.notPaused));
      const segs = store.getSegments(res.session.id);
      const lastPause = segs.findLast((s) => s.kind === 'pause');
      const pauseMs = lastPause ? lastPause.end - lastPause.start : 0;
      const liveDone = live.update(res.session.id); // never rejects
      await interaction.reply(ephemeral(MSG.unpaused(res.at, pauseMs, tz)));
      await liveDone;
    },

    async status(interaction) {
      const session = store.getOpenSession(interaction.user.id);
      if (!session) return interaction.reply(ephemeral(MSG.notIn));
      return interaction.reply({ ...buildLivePayload(session, store.getSegments(session.id), now(), tz), flags: MessageFlags.Ephemeral });
    },

    async out(interaction) {
      const res = store.clockOut(interaction.user.id, now());
      if (!res.ok) return interaction.reply(ephemeral(MSG.notIn));
      const { session, segments } = res;
      const liveDone = live.update(session.id); // finished → deletes the live message; never rejects
      // Rendering takes well under Discord's 3 s limit, so reply directly (a deferred reply can't be silent).
      await interaction.reply({ ...(await buildSummaryMessage(session, segments)), ...SILENT });
      await liveDone;
    },

    async history(interaction) {
      const t = now();
      // Generous query window; computeHistory clips to exact local days.
      const target = interaction.options.getUser?.('person')?.id ?? interaction.user.id;
      const sessions = store.sessionsOverlapping(target, t - 8 * DAY, t + 1);
      const history = computeHistory(sessions, t, tz, 7);
      return interaction.reply({ embeds: [buildHistoryEmbed(target, history, tz)], flags: MessageFlags.Ephemeral });
    },

    async month(interaction) {
      const t = now();
      const today = localParts(t, tz);
      const month = interaction.options.getInteger('month') ?? today.month;
      const year = interaction.options.getInteger('year') ?? today.year;
      const share = interaction.options.getBoolean('share') ?? false;
      const target = interaction.options.getUser?.('person')?.id ?? interaction.user.id;
      const probe = computeMonth([], year, month, t, tz); // exact local month bounds
      const sessions = store.sessionsOverlapping(target, probe.from, probe.to);
      const summary = computeMonth(sessions, year, month, t, tz);
      const embed = buildMonthEmbed(target, summary, tz);
      return interaction.reply(share ? { embeds: [embed], ...SILENT } : { embeds: [embed], flags: MessageFlags.Ephemeral });
    },
  };

  /** Button clicks on the live message (and on the ephemeral confirmation). */
  async function handleButton(interaction, { action, sessionId }) {
    const session = store.getSession(sessionId);
    if (!session || session.userId !== interaction.user.id) {
      return interaction.reply(ephemeral(session ? MSG.notYours : MSG.sessionOver));
    }
    if (action === BUTTON.outCancel) {
      return interaction.update({ content: MSG.outCancelled, components: [] });
    }
    const open = store.getOpenSession(interaction.user.id);
    if (!open || open.id !== sessionId) {
      return action === BUTTON.outConfirm
        ? interaction.update({ content: MSG.sessionOver, components: [] })
        : interaction.reply(ephemeral(MSG.sessionOver));
    }
    const isLiveMessage = interaction.message?.id && interaction.message.id === open.messageId;

    if (action === BUTTON.pause || action === BUTTON.unpause) {
      // A failed transition (double click, state changed elsewhere) just refreshes the view.
      if (action === BUTTON.pause) store.pause(interaction.user.id, now());
      else store.unpause(interaction.user.id, now());
      const fresh = store.getSession(sessionId);
      await interaction.update(buildLivePayload(fresh, store.getSegments(sessionId), now(), tz));
      if (!isLiveMessage) await live.update(sessionId); // clicked on an ephemeral status copy
      return;
    }

    if (action === BUTTON.out) {
      return interaction.reply({ ...buildOutConfirm(open, store.getSegments(sessionId), now()), flags: MessageFlags.Ephemeral });
    }

    if (action === BUTTON.outConfirm) {
      const res = store.clockOut(interaction.user.id, now());
      if (!res.ok) return interaction.update({ content: MSG.sessionOver, components: [] });
      await interaction.update({ content: MSG.outDone, components: [] });
      const summary = await buildSummaryMessage(res.session, res.segments);
      try {
        const channel = interaction.channel ?? (await interaction.client.channels.fetch(interaction.channelId));
        await channel.send({ ...summary, ...SILENT });
      } catch (err) {
        logger.warn('[klok out] Sending the summary to the channel failed, sending it as a reply instead:', err?.message ?? err);
        await interaction.followUp({ ...summary, ...SILENT });
      }
      await live.update(sessionId); // deletes the live message
      return;
    }

    throw new Error(`Unknown button action: ${action}`);
  }

  async function respondError(interaction) {
    try {
      if (interaction.deferred || interaction.replied) {
        await interaction.followUp(ephemeral(MSG.error));
      } else {
        await interaction.reply(ephemeral(MSG.error));
      }
    } catch (err) {
      logger.error('[klok] Failed to send the error message:', err?.message ?? err);
    }
  }

  /** Entry point for every interaction. Never rejects. */
  return async function handleInteraction(interaction) {
    const isCommand = interaction?.isChatInputCommand?.() && interaction.commandName === COMMAND_NAME;
    const button = interaction?.isButton?.() ? parseButtonId(interaction.customId) : null;
    if (!isCommand && !button) return;
    try {
      if (!interaction.inGuild()) {
        return await interaction.reply(ephemeral(MSG.guildOnly));
      }
      if (allowedChannels.size > 0 && !allowedChannels.has(interaction.channelId)) {
        return await interaction.reply(ephemeral(MSG.wrongChannel([...allowedChannels])));
      }
      const sub = button ? null : interaction.options.getSubcommand();
      const viewOnly = sub !== null && VIEW_SUBCOMMANDS.has(sub);
      if (!viewOnly && allowed.size > 0 && !allowed.has(interaction.user.id)) {
        return await interaction.reply(ephemeral(MSG.notAllowed));
      }
      if (button) return await handleButton(interaction, button);
      const handler = Object.hasOwn(commands, sub) ? commands[sub] : null;
      if (!handler) throw new Error(`Unknown subcommand: ${sub}`);
      await handler(interaction);
    } catch (err) {
      logger.error(`[klok] Error while handling interaction (${interaction.user?.id}):`, err);
      await respondError(interaction);
    }
  };
}
