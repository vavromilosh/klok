// Pure time math over Segment[] – no I/O, no Discord, no clock access.
// Every function that needs "the current time" takes it as an argument.

/** @typedef {{ kind: 'work' | 'pause', start: number, end: number | null }} Segment */

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/**
 * Effective end of a segment: its end, or `now` when still running.
 * Never earlier than its start (protects against clock skew).
 */
export function segmentEnd(seg, now) {
  const end = seg.end ?? now;
  return Math.max(seg.start, end);
}

/** Length of the part of [start, end) that falls inside [from, to). */
export function overlap(start, end, from, to) {
  return Math.max(0, Math.min(end, to) - Math.max(start, from));
}

/**
 * Totals for one session.
 * @param {Segment[]} segments
 * @param {number} now epoch ms, used for running segments
 * @returns {{ workMs: number, pauseMs: number, pauseCount: number, startedAt: number | null, endedAt: number | null }}
 */
export function computeTotals(segments, now) {
  let workMs = 0;
  let pauseMs = 0;
  let pauseCount = 0;
  for (const seg of segments) {
    const len = segmentEnd(seg, now) - seg.start;
    if (seg.kind === 'work') workMs += len;
    else {
      pauseMs += len;
      pauseCount += 1;
    }
  }
  const startedAt = segments.length ? segments[0].start : null;
  const last = segments.at(-1);
  const endedAt = last && last.end !== null ? last.end : null;
  return { workMs, pauseMs, pauseCount, startedAt, endedAt };
}

/**
 * Work time of a session that falls into [from, to).
 * @param {Segment[]} segments
 */
export function workBetween(segments, from, to, now) {
  let ms = 0;
  for (const seg of segments) {
    if (seg.kind !== 'work') continue;
    ms += overlap(seg.start, segmentEnd(seg, now), from, to);
  }
  return ms;
}

/** Currently running segment (end === null) or null. */
export function openSegment(segments) {
  const last = segments.at(-1);
  return last && last.end === null ? last : null;
}

// ---------------------------------------------------------------------------
// Time-zone aware calendar helpers (Intl only, no dependencies)
// ---------------------------------------------------------------------------

const partsFormatters = new Map();
function partsFormatter(timeZone) {
  let f = partsFormatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    partsFormatters.set(timeZone, f);
  }
  return f;
}

/** Wall-clock parts of `ms` in `timeZone`. */
export function localParts(ms, timeZone) {
  const out = {};
  for (const p of partsFormatter(timeZone).formatToParts(new Date(ms))) {
    if (p.type !== 'literal') out[p.type] = Number(p.value);
  }
  if (out.hour === 24) out.hour = 0; // defensive: some ICU versions emit 24
  return out; // { year, month, day, hour, minute, second }
}

/** Offset of `timeZone` from UTC at instant `ms`, in ms (e.g. +3600000 for CET). */
export function tzOffset(ms, timeZone) {
  const p = localParts(ms, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/** Epoch ms of local midnight (00:00 in `timeZone`) of the calendar day containing `ms`. */
export function startOfLocalDay(ms, timeZone) {
  const p = localParts(ms, timeZone);
  const guess = Date.UTC(p.year, p.month - 1, p.day);
  let t = guess - tzOffset(guess, timeZone);
  t = guess - tzOffset(t, timeZone); // second pass handles offset changes (DST)
  return t;
}

/** Local midnight of the day after the day containing `ms`. */
export function startOfNextLocalDay(ms, timeZone) {
  return startOfLocalDay(startOfLocalDay(ms, timeZone) + 36 * HOUR, timeZone);
}

/** 'YYYY-MM-DD' of `ms` in `timeZone`. */
export function dayKey(ms, timeZone) {
  const p = localParts(ms, timeZone);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

/**
 * The last `days` local calendar days ending with today, oldest first.
 * @returns {{ key: string, from: number, to: number }[]}
 */
export function lastLocalDays(now, timeZone, days = 7) {
  const result = [];
  let from = startOfLocalDay(now, timeZone);
  for (let i = 0; i < days; i++) {
    const to = startOfNextLocalDay(from, timeZone);
    result.unshift({ key: dayKey(from, timeZone), from, to });
    from = startOfLocalDay(from - 12 * HOUR, timeZone);
  }
  return result;
}

/**
 * Per-day history for one user.
 * Work time is split exactly at local midnight; a shift counts for the day it started.
 * @param {{ startedAt: number, segments: Segment[] }[]} sessions
 * @returns {{ days: { key: string, from: number, to: number, workMs: number, shifts: number }[], totalMs: number, totalShifts: number }}
 */
export function computeHistory(sessions, now, timeZone, days = 7) {
  const list = lastLocalDays(now, timeZone, days).map((d) => ({ ...d, workMs: 0, shifts: 0 }));
  for (const s of sessions) {
    for (const d of list) {
      d.workMs += workBetween(s.segments, d.from, Math.min(d.to, now), now);
      if (s.startedAt >= d.from && s.startedAt < d.to) d.shifts += 1;
    }
  }
  const totalMs = list.reduce((a, d) => a + d.workMs, 0);
  const totalShifts = list.reduce((a, d) => a + d.shifts, 0);
  return { days: list, totalMs, totalShifts };
}

/** Local midnight of day 1 of `month` (1-12) in `year`. */
export function startOfLocalMonth(year, month, timeZone) {
  // Noon UTC on the 1st is the 1st in every real time zone; then snap to local midnight.
  return startOfLocalDay(Date.UTC(year, month - 1, 1, 12), timeZone);
}

/**
 * Monthly summary for one user: per-day and per-week (Mon–Sun, clipped to the month) work.
 * Work is split exactly at local midnight; a shift counts for the day it started.
 * @param {{ startedAt: number, segments: Segment[] }[]} sessions
 */
export function computeMonth(sessions, year, month, now, timeZone) {
  const from = startOfLocalMonth(year, month, timeZone);
  const to = month === 12 ? startOfLocalMonth(year + 1, 1, timeZone) : startOfLocalMonth(year, month + 1, timeZone);
  const days = [];
  for (let d = from; d < to; d = startOfNextLocalDay(d, timeZone)) {
    days.push({ key: dayKey(d, timeZone), from: d, to: startOfNextLocalDay(d, timeZone), workMs: 0, shifts: 0 });
  }
  const until = Math.min(to, now);
  for (const s of sessions) {
    for (const d of days) {
      if (d.from >= until) break;
      d.workMs += workBetween(s.segments, d.from, Math.min(d.to, until), now);
      if (s.startedAt >= d.from && s.startedAt < d.to) d.shifts += 1;
    }
  }
  // Group days into weeks starting on Monday.
  const weeks = [];
  for (const d of days) {
    const weekday = new Date(Date.UTC(...dayKey(d.from, timeZone).split('-').map((v, i) => Number(v) - (i === 1 ? 1 : 0)))).getUTCDay();
    if (!weeks.length || weekday === 1) weeks.push({ from: d.from, to: d.to, workMs: 0 });
    const w = weeks.at(-1);
    w.to = d.to;
    w.workMs += d.workMs;
  }
  const totalMs = days.reduce((a, d) => a + d.workMs, 0);
  const totalShifts = days.reduce((a, d) => a + d.shifts, 0);
  return { year, month, from, to, days, weeks, totalMs, totalShifts };
}
