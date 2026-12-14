// English text formatting and embed builders.
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } from 'discord.js';
import { HOUR, MINUTE, computeTotals, dayKey, lastLocalDays } from './session.js';

export const DEFAULT_TZ = 'Europe/Bratislava';
export const COLORS = {
  work: 0x2ecc71,
  pause: 0xe67e22,
  done: 0x95a5a6,
  info: 0x5865f2,
};

/** "7 h 32 min" / "45 min" / "<1 min" / "0 min" / "2 h" */
export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '0 min';
  if (ms < MINUTE) return '<1 min';
  const totalMin = Math.floor(ms / MINUTE);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h === 0) return `${m} min`;
  if (m === 0) return `${h} h`;
  return `${h} h ${m} min`;
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const monthName = (m) => MONTHS[m - 1];

const fmtCache = new Map();
function fmt(timeZone, options) {
  const key = timeZone + JSON.stringify(options);
  let f = fmtCache.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', { timeZone, ...options });
    fmtCache.set(key, f);
  }
  return f;
}

/** Local weekday (short/long), day and month (1-12) of `ms`. */
function dateParts(ms, timeZone, weekday) {
  const out = {};
  for (const p of fmt(timeZone, { weekday, day: 'numeric', month: 'numeric', year: 'numeric' }).formatToParts(new Date(ms))) {
    out[p.type] = p.value;
  }
  return { weekday: out.weekday, day: Number(out.day), month: Number(out.month), year: Number(out.year) };
}

/** "08:05" (24-hour clock) */
export function formatTime(ms, timeZone = DEFAULT_TZ) {
  return fmt(timeZone, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ms));
}

/** "Monday 14 December 2026" */
export function formatDate(ms, timeZone = DEFAULT_TZ) {
  const p = dateParts(ms, timeZone, 'long');
  return `${p.weekday} ${p.day} ${monthName(p.month)} ${p.year}`;
}

/** "Mon 14 Dec" (always a 3-letter month, so list columns stay aligned) */
export function formatShortDay(ms, timeZone = DEFAULT_TZ) {
  const p = dateParts(ms, timeZone, 'short');
  return `${p.weekday} ${p.day} ${monthName(p.month).slice(0, 3)}`;
}

/** English plural: plural(n, ['shift', 'shifts']) */
export function plural(n, [one, many]) {
  return n === 1 ? one : many;
}

export const shiftsWord = (n) => `${n} ${plural(n, ['shift', 'shifts'])}`;
export const pausesWord = (n) => `${n} ${plural(n, ['pause', 'pauses'])}`;

/** Start–end text, adding the date of the end when the shift crosses midnight. */
export function formatRange(start, end, timeZone = DEFAULT_TZ) {
  const sameDay = dayKey(start, timeZone) === dayKey(end, timeZone);
  const endText = sameDay ? formatTime(end, timeZone) : `${formatShortDay(end, timeZone)} ${formatTime(end, timeZone)}`;
  return `${formatTime(start, timeZone)} – ${endText}`;
}

/** "08:00" when `ms` is on the same local day as `ref`, otherwise "Sun 13 Dec 08:00". */
export function formatWhen(ms, ref, timeZone = DEFAULT_TZ) {
  if (dayKey(ms, timeZone) === dayKey(ref, timeZone)) return formatTime(ms, timeZone);
  return `${formatShortDay(ms, timeZone)} ${formatTime(ms, timeZone)}`;
}

/** "Mon 14 Dec 18:30" – always with the day (used in errors, so the resolved time is unambiguous). */
export function formatDayTime(ms, timeZone = DEFAULT_TZ) {
  return `${formatShortDay(ms, timeZone)} ${formatTime(ms, timeZone)}`;
}

/** Discord limits autocomplete choices to 25, with names of at most 100 characters. */
export const MAX_CHOICES = 25;
const choiceName = (name) => (name.length > 100 ? `${name.slice(0, 99)}…` : name);

/** Keep choices whose name contains `typed` (case-insensitive), at most 25. */
export function filterChoices(choices, typed) {
  const needle = String(typed ?? '').trim().toLowerCase();
  return choices
    .filter((c) => !needle || c.name.toLowerCase().includes(needle))
    .slice(0, MAX_CHOICES)
    .map((c) => ({ name: choiceName(c.name), value: c.value }));
}

/**
 * Autocomplete choices for the `date` option: today and the previous 7 local days, newest first.
 * [{ name: 'Today · Mon 14 Dec', value: '2026-12-14' }, { name: 'Yesterday · Sun 13 Dec', … }, { name: 'Sat 12 Dec', … }]
 */
export function buildDateChoices(now, timeZone = DEFAULT_TZ, days = 8) {
  return lastLocalDays(now, timeZone, days)
    .reverse()
    .map((d, i) => {
      const label = formatShortDay(d.from, timeZone);
      return { name: i === 0 ? `Today · ${label}` : i === 1 ? `Yesterday · ${label}` : label, value: d.key };
    });
}

/** "Mon 14 Dec · 08:02–16:14 · 7 h 47 min" (overnight: "Sun 13 Dec · 22:00–Mon 14 Dec 02:00 · 4 h"). */
export function buildShiftChoiceName(session, segments, timeZone = DEFAULT_TZ) {
  const end = session.endedAt ?? segments.at(-1)?.end ?? session.startedAt;
  const t = computeTotals(segments, end);
  const sameDay = dayKey(session.startedAt, timeZone) === dayKey(end, timeZone);
  const endText = sameDay ? formatTime(end, timeZone) : formatDayTime(end, timeZone);
  return `${formatShortDay(session.startedAt, timeZone)} · ${formatTime(session.startedAt, timeZone)}–${endText} · ${formatDuration(t.workMs)}`;
}

/** True once an open shift has been running for at least `remindAfterMs` (0 = never). */
export function isLongShift(session, now, remindAfterMs) {
  return remindAfterMs > 0 && session.status !== 'done' && now - session.startedAt >= remindAfterMs;
}

/** Rounded down to whole hours ("10 h") from one hour up, so the reminder doesn't read "10 h 1 min". */
const roughDuration = (ms) => (ms >= HOUR ? `${Math.floor(ms / HOUR)} h` : formatDuration(ms));

/** Direct message sent once when a shift has been open for longer than REMIND_AFTER_HOURS. */
export function buildReminderText(session, now, timeZone = DEFAULT_TZ) {
  const where = session.channelId ? ` in <#${session.channelId}>` : '';
  return (
    `⏰ You've been clocked in for ${roughDuration(now - session.startedAt)} (since ${formatWhen(session.startedAt, now, timeZone)}). ` +
    `Still working? If you forgot to clock out, use \`/klok out time:HH:MM\`${where} (add \`date:\` if it was another day).`
  );
}

const LIVE_FOOTER = 'Updates every minute · or use /klok pause · /klok unpause · /klok out';

/** Custom-id helpers for the live message buttons: "klok:<action>:<sessionId>". */
export const BUTTON = Object.freeze({
  pause: 'pause',
  unpause: 'unpause',
  out: 'out', // asks for confirmation
  outConfirm: 'outconfirm',
  outCancel: 'outcancel',
});
export const buttonId = (action, sessionId) => `klok:${action}:${sessionId}`;
export function parseButtonId(customId) {
  const m = /^klok:([a-z]+):(\d+)$/.exec(String(customId ?? ''));
  return m ? { action: m[1], sessionId: Number(m[2]) } : null;
}

/** Buttons under the live message: pause/unpause + clock out. */
export function buildLiveComponents(session) {
  if (session.status === 'done') return [];
  const paused = session.status === 'paused';
  const toggle = paused
    ? new ButtonBuilder().setCustomId(buttonId(BUTTON.unpause, session.id)).setLabel('End pause').setEmoji('▶️').setStyle(ButtonStyle.Success)
    : new ButtonBuilder().setCustomId(buttonId(BUTTON.pause, session.id)).setLabel('Pause').setEmoji('⏸️').setStyle(ButtonStyle.Secondary);
  const out = new ButtonBuilder().setCustomId(buttonId(BUTTON.out, session.id)).setLabel('Clock out').setEmoji('🏁').setStyle(ButtonStyle.Danger);
  return [new ActionRowBuilder().addComponents(toggle, out)];
}

/** Ephemeral "are you sure?" step before clocking out via the button. */
export function buildOutConfirm(session, segments, now) {
  const t = computeTotals(segments, now);
  return {
    content: `🏁 **Are you sure you want to end your shift?** You've worked **${formatDuration(t.workMs)}** so far.`,
    components: [
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(buttonId(BUTTON.outConfirm, session.id)).setLabel('Yes, clock out').setEmoji('✅').setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId(buttonId(BUTTON.outCancel, session.id)).setLabel('Cancel').setStyle(ButtonStyle.Secondary),
      ),
    ],
  };
}

/**
 * Embed for the live message (and /klok status).
 * @param {{ userId: string, status: 'active'|'paused'|'done', startedAt: number, endedAt: number|null }} session
 * @param {import('./session.js').Segment[]} segments
 */
export function buildLiveEmbed(session, segments, now, timeZone = DEFAULT_TZ, { remindAfterMs = 0 } = {}) {
  if (session.status === 'done') return buildFinalLiveEmbed(session, segments, timeZone);
  const t = computeTotals(segments, now);
  const paused = session.status === 'paused';
  let description = `<@${session.userId}>\n## ⏱️ ${formatDuration(t.workMs)}`;
  if (isLongShift(session, now, remindAfterMs)) {
    description +=
      `\n⚠️ Clocked in for over ${formatDuration(remindAfterMs)}. Forgot to clock out? Use \`/klok out time:HH:MM\`.`;
  }
  const embed = new EmbedBuilder()
    .setColor(paused ? COLORS.pause : COLORS.work)
    .setTitle(paused ? '⏸️ On pause' : '🟢 Working')
    .setDescription(description)
    .addFields(
      { name: 'Started', value: formatWhen(session.startedAt, now, timeZone), inline: true },
      { name: 'Pause', value: t.pauseCount ? `${formatDuration(t.pauseMs)} (${pausesWord(t.pauseCount)})` : '0 min', inline: true },
    )
    .setFooter({ text: LIVE_FOOTER })
    .setTimestamp(now);
  if (paused) {
    const open = segments.at(-1);
    if (open && open.kind === 'pause') {
      embed.addFields({ name: 'Pause since', value: formatWhen(open.start, now, timeZone), inline: true });
    }
  }
  return embed;
}

/** Full message payload (embed + buttons) for the live message. */
export function buildLivePayload(session, segments, now, timeZone = DEFAULT_TZ, opts = {}) {
  return { embeds: [buildLiveEmbed(session, segments, now, timeZone, opts)], components: buildLiveComponents(session) };
}

/** Final state of the live message after clock-out. */
export function buildFinalLiveEmbed(session, segments, timeZone = DEFAULT_TZ) {
  const end = session.endedAt ?? segments.at(-1)?.end ?? session.startedAt;
  const t = computeTotals(segments, end);
  return new EmbedBuilder()
    .setColor(COLORS.done)
    .setTitle('🏁 Shift ended')
    .setDescription(`<@${session.userId}>`)
    .addFields(
      { name: 'Time', value: formatRange(session.startedAt, end, timeZone), inline: true },
      { name: 'Worked', value: formatDuration(t.workMs), inline: true },
      { name: 'Pause', value: formatDuration(t.pauseMs), inline: true },
    )
    .setFooter({ text: 'This shift has ended. Start a new one with /klok in.' })
    .setTimestamp(end);
}

/** Summary embed sent as the reply to /klok out. */
export function buildSummaryEmbed(session, segments, timeZone = DEFAULT_TZ, { withImage = false, day = null } = {}) {
  const end = session.endedAt ?? segments.at(-1)?.end ?? session.startedAt;
  const t = computeTotals(segments, end);
  const sameDay = dayKey(session.startedAt, timeZone) === dayKey(end, timeZone);
  const date = sameDay
    ? formatDate(session.startedAt, timeZone)
    : `${formatDate(session.startedAt, timeZone)} – ${formatDate(end, timeZone)}`;
  const embed = new EmbedBuilder()
    .setColor(COLORS.done)
    .setTitle('📋 Shift summary')
    .setDescription(`<@${session.userId}> · ${date}`)
    .addFields(
      { name: 'Time', value: formatRange(session.startedAt, end, timeZone), inline: true },
      { name: 'Worked', value: formatDuration(t.workMs), inline: true },
      { name: 'Pause', value: formatDuration(t.pauseMs), inline: true },
      { name: 'Pauses', value: String(t.pauseCount), inline: true },
    )
    .setTimestamp(end);
  // Several shifts that day → whole-day total (the timeline then shows the whole day too).
  if (day && day.shifts > 1) {
    embed.addFields({ name: 'Day total', value: `**${formatDuration(day.workMs)}** · ${shiftsWord(day.shifts)}` });
  }
  if (withImage) embed.setImage('attachment://timeline.png');
  return embed;
}

/** Embed for /klok history. */
export function buildHistoryEmbed(userId, history, timeZone = DEFAULT_TZ) {
  const lines = history.days.map((d) => {
    const label = formatShortDay(d.from, timeZone);
    if (d.workMs === 0 && d.shifts === 0) return `\`${label.padEnd(10)}\` —`;
    return `\`${label.padEnd(10)}\` **${formatDuration(d.workMs)}** · ${shiftsWord(d.shifts)}`;
  });
  return new EmbedBuilder()
    .setColor(COLORS.info)
    .setTitle('📅 Last 7 days')
    .setDescription(`<@${userId}>\n\n${lines.join('\n')}`)
    .addFields({
      name: 'Total this week',
      value: `**${formatDuration(history.totalMs)}** · ${shiftsWord(history.totalShifts)}`,
    });
}

/** Embed for /klok month. */
export function buildMonthEmbed(userId, month, timeZone = DEFAULT_TZ) {
  const title = `🗓️ ${monthName(month.month)} ${month.year}`;
  const worked = month.days.filter((d) => d.workMs > 0);
  const lines = worked.map(
    (d) => `\`${formatShortDay(d.from, timeZone).padEnd(10)}\` **${formatDuration(d.workMs)}**${d.shifts > 1 ? ` · ${shiftsWord(d.shifts)}` : ''}`,
  );
  const weeks = month.weeks
    .filter((w) => w.workMs > 0)
    .map((w) => `\`${formatShortDay(w.from, timeZone)} – ${formatShortDay(w.to - 1, timeZone)}\` **${formatDuration(w.workMs)}**`);
  const avg = worked.length ? month.totalMs / worked.length : 0;
  const embed = new EmbedBuilder()
    .setColor(COLORS.info)
    .setTitle(title)
    .setDescription(
      `<@${userId}>\n## ⏱️ ${formatDuration(month.totalMs)}\n` +
        (lines.length ? `\n${lines.join('\n')}` : '\nNo shifts worked this month yet.'),
    )
    .addFields(
      { name: 'Days worked', value: String(worked.length), inline: true },
      { name: 'Shifts', value: String(month.totalShifts), inline: true },
      { name: 'Average per day', value: formatDuration(avg), inline: true },
    );
  if (weeks.length) embed.addFields({ name: 'By week', value: weeks.join('\n') });
  return embed;
}
