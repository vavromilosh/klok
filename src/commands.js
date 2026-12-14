// /klok slash command + live-message buttons: definition + handler logic (testable with fake interactions).
import { AttachmentBuilder, InteractionContextType, MessageFlags, SlashCommandBuilder } from 'discord.js';
import { ERR } from './store.js';
import {
  computeHistory,
  computeMonth,
  computeTotals,
  DAY,
  dayKey,
  localDateTime,
  localParts,
  parseClockTime,
  parseDateInput,
  parseDayKey,
  startOfLocalDay,
  startOfNextLocalDay,
} from './session.js';
import {
  BUTTON,
  buildHistoryEmbed,
  buildLivePayload,
  buildMonthEmbed,
  buildDateChoices,
  buildOutConfirm,
  buildShiftChoiceName,
  buildSummaryEmbed,
  filterChoices,
  formatDayTime,
  formatDuration,
  formatRange,
  formatShortDay,
  formatTime,
  isLongShift,
  monthName,
  parseButtonId,
} from './format.js';

export const COMMAND_NAME = 'klok';

/** Optional `date` (autocomplete) + `time` options of /klok in and /klok out. */
function addDateTimeOptions(sub, purpose) {
  return sub
    .addStringOption((o) =>
      o.setName('date').setDescription(`${purpose}: day (default today), e.g. Yesterday or 12.12.`).setAutocomplete(true).setMaxLength(30),
    )
    .addStringOption((o) => o.setName('time').setDescription(`${purpose}: time, 24-hour HH:MM (e.g. 17:30)`).setMaxLength(10));
}

export const klokCommand = new SlashCommandBuilder()
  .setName(COMMAND_NAME)
  .setDescription('Klok – work time tracking')
  .setContexts(InteractionContextType.Guild)
  .addSubcommand((s) =>
    addDateTimeOptions(s.setName('in').setDescription('Start a shift (clock in)'), 'Forgot to clock in? When you started'),
  )
  .addSubcommand((s) =>
    addDateTimeOptions(
      s.setName('out').setDescription('End your shift (clock out) and show a summary'),
      'Forgot to clock out? When you stopped',
    ),
  )
  .addSubcommand((s) =>
    s
      .setName('edit')
      .setDescription('Fix the start and/or end of one of your finished shifts')
      .addStringOption((o) => o.setName('shift').setDescription('Which shift (pick from the list)').setRequired(true).setAutocomplete(true))
      .addStringOption((o) => o.setName('start').setDescription('Correct start time on the shift\'s start day, 24-hour HH:MM').setMaxLength(10))
      .addStringOption((o) => o.setName('end').setDescription('Correct end time on the shift\'s end day, 24-hour HH:MM').setMaxLength(10)),
  )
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

/** User input shown inside `code` (backticks removed so it can't break the formatting). */
const code = (value) => `\`${String(value).replaceAll('`', "'")}\``;

export const MSG = Object.freeze({
  notAllowed: '🔒 Only members with the required role can track time here. Ask a server admin for access.',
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
  // retroactive times / edit
  badTime: (value) => `⚠️ ${code(value)} is not a valid time. Use the 24-hour format HH:MM, e.g. \`08:30\` or \`1730\`.`,
  badDate: (value) =>
    `⚠️ ${code(value)} is not a date I understand. Pick one from the list, or type e.g. \`12.12.\`, \`2026-12-12\` or \`yesterday\`.`,
  needTime: 'Add a time too, e.g. `time:16:30`.',
  noSuchTime: (dayMs, time, tz) =>
    `⚠️ ${time} doesn't exist on ${formatShortDay(dayMs, tz)} (the clocks jump forward that night). Please pick another time.`,
  inFuture: (at, tz) => `⚠️ ${formatDayTime(at, tz)} is in the future. Nothing was changed.`,
  inTooOld: (at, tz) => `⚠️ ${formatDayTime(at, tz)} is too far back. A shift can start at most 7 days back.`,
  inOverlap: (at, prevEnd, tz) =>
    `⚠️ Can't start at ${formatDayTime(at, tz)}: your previous shift ended at ${formatDayTime(prevEnd, tz)}. Pick a time after that.`,
  outTooEarly: (at, limit, what, tz) =>
    `⚠️ Can't clock out at ${formatDayTime(at, tz)}: ${what} at ${formatDayTime(limit, tz)}. The end has to be later than that. Nothing was changed.`,
  editNeedsOption: 'Tell me what to fix: add `start:HH:MM`, `end:HH:MM` or both.',
  editPickShift: (value) => `⚠️ ${code(value)} isn't one of your finished shifts. Pick a shift from the list.`,
  editStartTooLate: (start, limit, tz) =>
    `⚠️ The start can't be ${formatDayTime(start, tz)}: it must be before ${formatDayTime(limit, tz)}, when the first part of the shift ended. Nothing was changed.`,
  editStartOverlap: (start, prevEnd, tz) =>
    `⚠️ The start can't be ${formatDayTime(start, tz)}: your previous shift ended at ${formatDayTime(prevEnd, tz)}. Nothing was changed.`,
  editEndTooEarly: (end, limit, tz) =>
    `⚠️ The end can't be ${formatDayTime(end, tz)}: it must be after ${formatDayTime(limit, tz)}, when the last part of the shift started. Nothing was changed.`,
  editEndOverlap: (end, nextStart, tz) =>
    `⚠️ The end can't be ${formatDayTime(end, tz)}: your next shift started at ${formatDayTime(nextStart, tz)}. Nothing was changed.`,
  editEndFuture: (end, tz) => `⚠️ The end can't be ${formatDayTime(end, tz)}, that's in the future. Nothing was changed.`,
  edited: (session, tz) =>
    `✏️ Shift corrected: ${formatShortDay(session.startedAt, tz)} ${formatRange(session.startedAt, session.endedAt, tz)}.`,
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

/**
 * Role IDs of the interaction's member. `member.roles` is a GuildMemberRoleManager (cached guild)
 * or a plain array of role-id strings (APIInteractionGuildMember). Missing member → no roles.
 */
export function memberRoleIds(member) {
  const roles = member?.roles;
  if (!roles) return [];
  if (Array.isArray(roles)) return roles.map(String);
  if (roles.cache && typeof roles.cache.keys === 'function') return [...roles.cache.keys()].map(String);
  return [];
}

/** Subcommands that only view data – open to everyone in the allowed channel(s). */
const VIEW_SUBCOMMANDS = new Set(['history', 'month']);

/**
 * @param {{
 *   store: ReturnType<import('./store.js').openStore>,
 *   live: { update(sessionId: number): Promise<unknown> },
 *   renderTimeline: (args: { segments: any[], end: number, timeZone: string }) => Promise<Buffer>,
 *   timeZone: string,
 *   allowedUserIds?: string[],   // who may track time (with allowedRoleIds: both empty = everyone)
 *   allowedRoleIds?: string[],   // members with any of these roles may track time too
 *   allowedChannelIds?: string[], // where Klok works at all (empty = everywhere)
 *   remindAfterMs?: number,      // long-shift warning on the panel (0 = off)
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
  allowedRoleIds = [],
  allowedChannelIds = [],
  remindAfterMs = 0,
  now = Date.now,
  logger = console,
}) {
  const liveOpts = { remindAfterMs };
  const allowed = new Set(allowedUserIds);
  const allowedRoles = new Set(allowedRoleIds);
  const allowedChannels = new Set(allowedChannelIds);
  const tz = timeZone;

  /** May this user track time? Both lists empty → everyone; otherwise listed user OR any allowed role. */
  function canTrack(interaction) {
    if (allowed.size === 0 && allowedRoles.size === 0) return true;
    if (allowed.has(interaction.user?.id)) return true;
    if (allowedRoles.size === 0) return false;
    return memberRoleIds(interaction.member).some((id) => allowedRoles.has(id));
  }

  /** Summary message (embed + timeline PNG) for a finished session. Never throws on render errors. */
  /**
   * All finished shifts of the user that started on the same local day as `session`
   * (always including `session` itself), oldest first.
   */
  function finishedShiftsOfDay(session, segments) {
    const from = startOfLocalDay(session.startedAt, tz);
    const to = startOfNextLocalDay(session.startedAt, tz);
    const list = store
      .sessionsOverlapping(session.userId, from, to)
      .filter((d) => d.session.status === 'done' && d.startedAt >= from && d.startedAt < to && d.session.id !== session.id)
      .map((d) => ({ session: d.session, segments: d.segments }));
    list.push({ session, segments });
    return list.sort((a, b) => a.session.startedAt - b.session.startedAt);
  }

  async function buildSummaryMessage(session, segments) {
    // With several shifts on the same day, the timeline shows the whole day and the embed adds a day total.
    const dayShifts = finishedShiftsOfDay(session, segments);
    const multi = dayShifts.length > 1;
    const daySegments = multi ? dayShifts.flatMap((d) => d.segments) : segments;
    const dayEnd = multi ? Math.max(...dayShifts.map((d) => d.session.endedAt ?? d.session.startedAt)) : session.endedAt;
    const day = multi
      ? { workMs: dayShifts.reduce((a, d) => a + computeTotals(d.segments, d.session.endedAt).workMs, 0), shifts: dayShifts.length }
      : null;
    let png = null;
    try {
      png = await renderTimeline({
        segments: daySegments,
        end: dayEnd,
        timeZone: tz,
        title: multi ? `Day timeline · ${dayShifts.length} shifts` : undefined,
      });
      if (!Buffer.isBuffer(png) && !(png instanceof Uint8Array)) throw new Error('renderTimeline did not return a Buffer');
    } catch (err) {
      logger.error(`[klok out] Timeline rendering failed (session #${session.id}):`, err);
      png = null;
    }
    const embed = buildSummaryEmbed(session, segments, tz, { withImage: Boolean(png), day });
    const files = png ? [new AttachmentBuilder(Buffer.from(png), { name: 'timeline.png' })] : [];
    return { embeds: [embed], files };
  }

  /** "today"/"yesterday"/ISO/"12.12." or the exact name of a date suggestion → { year, month, day }. */
  function resolveDate(text, t) {
    const parsed = parseDateInput(text, t, tz);
    if (parsed) return parsed;
    const typed = String(text).trim().toLowerCase();
    const choice = buildDateChoices(t, tz).find((c) => c.name.toLowerCase() === typed);
    return choice ? parseDayKey(choice.value) : null;
  }

  /**
   * The `date` + `time` options of /klok in and /klok out.
   * @returns {{ at: number | null } | { error: string }} at = null → no options → now
   */
  function resolveDateTime(interaction, t) {
    const dateText = interaction.options.getString?.('date') ?? null;
    const timeText = interaction.options.getString?.('time') ?? null;
    if (dateText === null && timeText === null) return { at: null };
    if (timeText === null) return { error: MSG.needTime };
    const time = parseClockTime(timeText);
    if (!time) return { error: MSG.badTime(timeText) };
    const date = dateText === null ? parseDayKey(dayKey(t, tz)) : resolveDate(dateText, t);
    if (!date) return { error: MSG.badDate(dateText) };
    const at = localDateTime(date, time, tz);
    if (at === null) return { error: MSG.noSuchTime(localDateTime(date, { hour: 12, minute: 0 }, tz), timeText.trim(), tz) };
    if (at > t) return { error: MSG.inFuture(at, tz) };
    return { at };
  }

  const commands = {
    async in(interaction) {
      const t = now();
      const open = store.getOpenSession(interaction.user.id);
      if (open) return interaction.reply(ephemeral(MSG.alreadyIn(open.startedAt, tz)));
      const when = resolveDateTime(interaction, t);
      if (when.error) return interaction.reply(ephemeral(when.error));
      const { at } = when;
      const res = store.clockIn(interaction.user.id, { guildId: interaction.guildId, channelId: interaction.channelId, at }, t);
      if (!res.ok) {
        if (res.error === ERR.ALREADY_IN) return interaction.reply(ephemeral(MSG.alreadyIn(res.session.startedAt, tz)));
        if (res.error === ERR.TOO_OLD) return interaction.reply(ephemeral(MSG.inTooOld(at, tz)));
        if (res.error === ERR.OVERLAP) return interaction.reply(ephemeral(MSG.inOverlap(at, res.limit, tz)));
        return interaction.reply(ephemeral(MSG.inFuture(at, tz)));
      }
      // Backdated beyond the reminder threshold: the user is obviously aware – don't DM "still working?".
      if (at !== null && isLongShift(res.session, t, remindAfterMs)) store.markReminded(res.session.id, t);
      const session = res.session;
      let response;
      try {
        response = await interaction.reply({
          ...buildLivePayload(session, store.getSegments(session.id), t, tz, liveOpts),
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
      return interaction.reply({
        ...buildLivePayload(session, store.getSegments(session.id), now(), tz, liveOpts),
        flags: MessageFlags.Ephemeral,
      });
    },

    async out(interaction) {
      const t = now();
      if (!store.getOpenSession(interaction.user.id)) return interaction.reply(ephemeral(MSG.notIn));
      const when = resolveDateTime(interaction, t);
      if (when.error) return interaction.reply(ephemeral(when.error));
      const { at } = when;
      const res = store.clockOut(interaction.user.id, t, { at });
      if (!res.ok) {
        if (res.error === ERR.NOT_IN) return interaction.reply(ephemeral(MSG.notIn));
        if (res.error === ERR.BEFORE_SEGMENT) {
          const what = res.kind === 'pause' ? 'your pause started' : res.isFirst ? 'your shift started' : 'you got back to work';
          return interaction.reply(ephemeral(MSG.outTooEarly(at, res.limit, what, tz)));
        }
        return interaction.reply(ephemeral(MSG.inFuture(at, tz)));
      }
      const { session, segments } = res;
      const liveDone = live.update(session.id); // finished → deletes the live message; never rejects
      // Rendering takes well under Discord's 3 s limit, so reply directly (a deferred reply can't be silent).
      await interaction.reply({ ...(await buildSummaryMessage(session, segments)), ...SILENT });
      await liveDone;
    },

    async edit(interaction) {
      const t = now();
      const userId = interaction.user.id;
      const shiftText = interaction.options.getString?.('shift') ?? '';
      const startText = interaction.options.getString?.('start') ?? null;
      const endText = interaction.options.getString?.('end') ?? null;
      const id = /^\d+$/.test(String(shiftText).trim()) ? Number(shiftText) : null;
      const session = id === null ? null : store.getSession(id);
      if (!session || session.userId !== userId || session.status !== 'done') {
        return interaction.reply(ephemeral(MSG.editPickShift(shiftText)));
      }
      if (startText === null && endText === null) return interaction.reply(ephemeral(MSG.editNeedsOption));
      const startTime = startText === null ? null : parseClockTime(startText);
      if (startText !== null && !startTime) return interaction.reply(ephemeral(MSG.badTime(startText)));
      const endTime = endText === null ? null : parseClockTime(endText);
      if (endText !== null && !endTime) return interaction.reply(ephemeral(MSG.badTime(endText)));

      // start applies to the shift's start day, end to its end day (local time).
      let start = null;
      let end = null;
      if (startTime) {
        start = localDateTime(parseDayKey(dayKey(session.startedAt, tz)), startTime, tz);
        if (start === null) return interaction.reply(ephemeral(MSG.noSuchTime(session.startedAt, startText.trim(), tz)));
      }
      if (endTime) {
        end = localDateTime(parseDayKey(dayKey(session.endedAt, tz)), endTime, tz);
        if (end === null) return interaction.reply(ephemeral(MSG.noSuchTime(session.endedAt, endText.trim(), tz)));
      }

      const res = store.editShift(userId, session.id, { start, end }, t);
      if (!res.ok) {
        const text = {
          [ERR.NOT_FOUND]: () => MSG.editPickShift(shiftText),
          [ERR.START_TOO_LATE]: () => MSG.editStartTooLate(start, res.limit, tz),
          [ERR.OVERLAP]: () => MSG.editStartOverlap(start, res.limit, tz),
          [ERR.IN_FUTURE]: () => MSG.editEndFuture(end, tz),
          [ERR.END_TOO_EARLY]: () => MSG.editEndTooEarly(end, res.limit, tz),
          [ERR.OVERLAP_NEXT]: () => MSG.editEndOverlap(end, res.limit, tz),
        }[res.error];
        return interaction.reply(ephemeral(text ? text() : MSG.error));
      }
      const summary = await buildSummaryMessage(res.session, res.segments);
      return interaction.reply({ content: MSG.edited(res.session, tz), ...summary, flags: MessageFlags.Ephemeral });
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
      await interaction.update(buildLivePayload(fresh, store.getSegments(sessionId), now(), tz, liveOpts));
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

  /** Autocomplete choices for the focused option. */
  function autocompleteChoices(sub, focused, userId) {
    if (focused.name === 'date' && (sub === 'in' || sub === 'out')) {
      return filterChoices(buildDateChoices(now(), tz), focused.value);
    }
    if (focused.name === 'shift' && sub === 'edit') {
      const choices = store
        .listFinishedSessions(userId, 25)
        .map(({ session, segments }) => ({ name: buildShiftChoiceName(session, segments, tz), value: String(session.id) }));
      return filterChoices(choices, focused.value);
    }
    return [];
  }

  /** Autocomplete for /klok (same channel and user/role gates as the commands). Never rejects. */
  async function handleAutocomplete(interaction) {
    let choices = [];
    try {
      const gated =
        !interaction.inGuild() ||
        (allowedChannels.size > 0 && !allowedChannels.has(interaction.channelId)) ||
        !canTrack(interaction);
      if (!gated) {
        choices = autocompleteChoices(interaction.options.getSubcommand(), interaction.options.getFocused(true), interaction.user.id);
      }
    } catch (err) {
      logger.error(`[klok] Autocomplete failed (${interaction.user?.id}):`, err);
      choices = [];
    }
    try {
      await interaction.respond(choices);
    } catch (err) {
      logger.warn('[klok] Sending autocomplete choices failed:', err?.message ?? err);
    }
  }

  /** Entry point for every interaction. Never rejects. */
  return async function handleInteraction(interaction) {
    if (interaction?.isAutocomplete?.()) {
      if (interaction.commandName === COMMAND_NAME) await handleAutocomplete(interaction);
      return;
    }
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
      if (!viewOnly && !canTrack(interaction)) {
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
