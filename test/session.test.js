import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MINUTE, HOUR, computeTotals, workBetween, startOfLocalDay, startOfNextLocalDay,
  dayKey, lastLocalDays, computeHistory, tzOffset,
  parseClockTime, wallClockInstants, localTimeOccurrences, latestLocalTime, nearestLocalTime,
} from '../src/session.js';

const TZ = 'Europe/Bratislava';
const at = (iso) => Date.parse(iso);

test('computeTotals: work only, running', () => {
  const s = [{ kind: 'work', start: 0, end: null }];
  assert.deepEqual(computeTotals(s, 90 * MINUTE), { workMs: 90 * MINUTE, pauseMs: 0, pauseCount: 0, startedAt: 0, endedAt: null });
});

test('computeTotals: work/pause/work closed', () => {
  const s = [
    { kind: 'work', start: 0, end: 2 * HOUR },
    { kind: 'pause', start: 2 * HOUR, end: 2 * HOUR + 30 * MINUTE },
    { kind: 'work', start: 2 * HOUR + 30 * MINUTE, end: 5 * HOUR },
  ];
  const t = computeTotals(s, 99 * HOUR);
  assert.equal(t.workMs, 4.5 * HOUR);
  assert.equal(t.pauseMs, 30 * MINUTE);
  assert.equal(t.pauseCount, 1);
  assert.equal(t.endedAt, 5 * HOUR);
});

test('computeTotals: running pause counts toward pause', () => {
  const s = [
    { kind: 'work', start: 0, end: HOUR },
    { kind: 'pause', start: HOUR, end: null },
  ];
  const t = computeTotals(s, HOUR + 10 * MINUTE);
  assert.equal(t.workMs, HOUR);
  assert.equal(t.pauseMs, 10 * MINUTE);
  assert.equal(t.pauseCount, 1);
});

test('computeTotals: now before start (clock skew) never negative', () => {
  const t = computeTotals([{ kind: 'work', start: 1000, end: null }], 0);
  assert.equal(t.workMs, 0);
});

test('computeTotals: empty', () => {
  assert.deepEqual(computeTotals([], 5), { workMs: 0, pauseMs: 0, pauseCount: 0, startedAt: null, endedAt: null });
});

test('workBetween clips to window', () => {
  const s = [
    { kind: 'work', start: 0, end: 10 },
    { kind: 'pause', start: 10, end: 20 },
    { kind: 'work', start: 20, end: null },
  ];
  assert.equal(workBetween(s, 5, 25, 30), 5 + 5);
  assert.equal(workBetween(s, 0, 100, 30), 10 + 10);
});

test('tzOffset CET/CEST', () => {
  assert.equal(tzOffset(at('2026-12-14T12:00:00Z'), TZ), HOUR);
  assert.equal(tzOffset(at('2026-07-14T12:00:00Z'), TZ), 2 * HOUR);
});

test('startOfLocalDay / next day, including DST days', () => {
  assert.equal(startOfLocalDay(at('2026-12-14T15:00:00Z'), TZ), at('2026-12-13T23:00:00Z'));
  assert.equal(startOfLocalDay(at('2026-12-13T23:30:00Z'), TZ), at('2026-12-13T23:00:00Z')); // 00:30 local
  assert.equal(startOfLocalDay(at('2026-12-13T22:30:00Z'), TZ), at('2026-12-12T23:00:00Z')); // 23:30 local prev day
  // DST start 2026-03-29 (23 h day), DST end 2026-10-25 (25 h day)
  assert.equal(startOfNextLocalDay(at('2026-03-29T10:00:00Z'), TZ) - startOfLocalDay(at('2026-03-29T10:00:00Z'), TZ), 23 * HOUR);
  assert.equal(startOfNextLocalDay(at('2026-10-25T10:00:00Z'), TZ) - startOfLocalDay(at('2026-10-25T10:00:00Z'), TZ), 25 * HOUR);
  assert.equal(startOfLocalDay(at('2026-03-29T10:00:00Z'), TZ), at('2026-03-28T23:00:00Z'));
  assert.equal(startOfLocalDay(at('2026-10-25T10:00:00Z'), TZ), at('2026-10-24T22:00:00Z'));
});

test('lastLocalDays: 7 contiguous days ending today', () => {
  const days = lastLocalDays(at('2026-12-14T10:00:00Z'), TZ, 7);
  assert.equal(days.length, 7);
  assert.equal(days[0].key, '2026-12-08');
  assert.equal(days[6].key, '2026-12-14');
  for (let i = 1; i < 7; i++) assert.equal(days[i].from, days[i - 1].to);
  // across DST change
  const d2 = lastLocalDays(at('2026-11-01T10:00:00Z'), TZ, 10);
  assert.deepEqual(d2.map((d) => d.key).slice(0, 3), ['2026-10-23', '2026-10-24', '2026-10-25']);
  for (let i = 1; i < d2.length; i++) assert.equal(d2[i].from, d2[i - 1].to);
});

test('dayKey uses local time zone', () => {
  assert.equal(dayKey(at('2026-12-13T23:30:00Z'), TZ), '2026-12-14');
});

test('computeHistory splits at local midnight and counts shifts by start day', () => {
  const now = at('2026-12-14T10:00:00Z'); // 11:00 local Monday
  const sessions = [
    // Sun 13.12. 22:00 – Mon 14.12. 02:00 local (crosses midnight)
    { startedAt: at('2026-12-13T21:00:00Z'), segments: [{ kind: 'work', start: at('2026-12-13T21:00:00Z'), end: at('2026-12-14T01:00:00Z') }] },
    // Mon 08:00 local, open, 30 min pause
    {
      startedAt: at('2026-12-14T07:00:00Z'),
      segments: [
        { kind: 'work', start: at('2026-12-14T07:00:00Z'), end: at('2026-12-14T08:00:00Z') },
        { kind: 'pause', start: at('2026-12-14T08:00:00Z'), end: at('2026-12-14T08:30:00Z') },
        { kind: 'work', start: at('2026-12-14T08:30:00Z'), end: null },
      ],
    },
    // older than 7 days – ignored
    { startedAt: at('2026-12-01T07:00:00Z'), segments: [{ kind: 'work', start: at('2026-12-01T07:00:00Z'), end: at('2026-12-01T15:00:00Z') }] },
  ];
  const h = computeHistory(sessions, now, TZ, 7);
  const sun = h.days.find((d) => d.key === '2026-12-13');
  const mon = h.days.find((d) => d.key === '2026-12-14');
  assert.equal(sun.workMs, 2 * HOUR);
  assert.equal(sun.shifts, 1);
  assert.equal(mon.workMs, 2 * HOUR + 2.5 * HOUR); // 00:00-02:00 + 1h + 1.5h
  assert.equal(mon.shifts, 1);
  assert.equal(h.totalMs, 6.5 * HOUR);
  assert.equal(h.totalShifts, 2);
});

test('computeMonth: days, Monday weeks, midnight split, DST month', async () => {
  const { computeMonth } = await import('../src/session.js');
  const TZ2 = 'Europe/Bratislava';
  const dec = computeMonth([], 2026, 12, Date.parse('2027-01-05T00:00:00Z'), TZ2);
  assert.equal(dec.days.length, 31);
  assert.equal(dec.from, Date.parse('2026-11-30T23:00:00Z'));
  assert.equal(dec.to, Date.parse('2026-12-31T23:00:00Z'));
  assert.equal(dec.weeks.length, 5); // Tue 1.–Sun 6., then 4 weeks from Mondays
  assert.equal(dec.weeks[1].from, Date.parse('2026-12-06T23:00:00Z')); // Mon 7. 12.
  // a shift 31. 12. 22:00 – 1. 1. 02:00 counts 2 h in December
  const s = { startedAt: Date.parse('2026-12-31T21:00:00Z'), segments: [{ kind: 'work', start: Date.parse('2026-12-31T21:00:00Z'), end: Date.parse('2027-01-01T01:00:00Z') }] };
  const m = computeMonth([s], 2026, 12, Date.parse('2027-01-05T00:00:00Z'), TZ2);
  assert.equal(m.totalMs, 2 * 3600_000);
  assert.equal(m.totalShifts, 1);
  const oct = computeMonth([], 2026, 10, Date.parse('2027-01-05T00:00:00Z'), TZ2); // DST ends 25. 10.
  assert.equal(oct.days.length, 31);
  assert.equal(oct.to - oct.from, 31 * 24 * 3600_000 + 3600_000);
});

// ---- wall-clock times typed by the user ----------------------------------------
test('parseClockTime accepts HH:MM, H:MM and HHMM only', () => {
  assert.deepEqual(parseClockTime('17:30'), { hour: 17, minute: 30 });
  assert.deepEqual(parseClockTime('8:05'), { hour: 8, minute: 5 });
  assert.deepEqual(parseClockTime('08:05'), { hour: 8, minute: 5 });
  assert.deepEqual(parseClockTime('0930'), { hour: 9, minute: 30 });
  assert.deepEqual(parseClockTime(' 23:59 '), { hour: 23, minute: 59 });
  assert.deepEqual(parseClockTime('00:00'), { hour: 0, minute: 0 });
  for (const bad of ['24:00', '12:60', '930', '1:5', '12.30', 'noon', '', null, undefined, '-1:00', '12:30:00', '123:00']) {
    assert.equal(parseClockTime(bad), null, String(bad));
  }
});

test('wallClockInstants: normal day, spring gap, fall overlap', () => {
  assert.deepEqual(wallClockInstants(2026, 12, 14, 8, 0, TZ), [at('2026-12-14T07:00:00Z')]);
  assert.deepEqual(wallClockInstants(2026, 7, 1, 8, 0, TZ), [at('2026-07-01T06:00:00Z')]);
  // 29 Mar 2026: 02:00 → 03:00, so 02:30 does not exist
  assert.deepEqual(wallClockInstants(2026, 3, 29, 2, 30, TZ), []);
  // 25 Oct 2026: 03:00 → 02:00, so 02:30 happens twice
  assert.deepEqual(wallClockInstants(2026, 10, 25, 2, 30, TZ), [at('2026-10-25T00:30:00Z'), at('2026-10-25T01:30:00Z')]);
});

test('localTimeOccurrences lists every day in range', () => {
  const list = localTimeOccurrences(9, 0, at('2026-12-13T00:00:00Z'), at('2026-12-15T12:00:00Z'), TZ);
  assert.deepEqual(list, [at('2026-12-13T08:00:00Z'), at('2026-12-14T08:00:00Z'), at('2026-12-15T08:00:00Z')]);
});

test('latestLocalTime: latest occurrence <= now', () => {
  const now = at('2026-12-14T16:00:30Z'); // 17:00:30 local
  assert.equal(latestLocalTime({ hour: 16, minute: 30 }, now, TZ), at('2026-12-14T15:30:00Z'));
  assert.equal(latestLocalTime({ hour: 17, minute: 0 }, now, TZ), at('2026-12-14T16:00:00Z')); // this minute
  assert.equal(latestLocalTime({ hour: 17, minute: 1 }, now, TZ), at('2026-12-13T16:01:00Z')); // yesterday
  assert.equal(latestLocalTime({ hour: 23, minute: 0 }, now, TZ), at('2026-12-13T22:00:00Z'));
  // after midnight, "23:00" is yesterday evening
  assert.equal(latestLocalTime({ hour: 23, minute: 0 }, at('2026-12-15T00:30:00Z'), TZ), at('2026-12-14T22:00:00Z'));
  // DST: day after spring-forward, 02:30 of that morning didn't exist → previous day's
  assert.equal(latestLocalTime({ hour: 2, minute: 30 }, at('2026-03-29T05:00:00Z'), TZ), at('2026-03-28T01:30:00Z'));
  // DST: fall back, 02:30 twice → the later one
  assert.equal(latestLocalTime({ hour: 2, minute: 30 }, at('2026-10-25T05:00:00Z'), TZ), at('2026-10-25T01:30:00Z'));
});

test('nearestLocalTime: closest occurrence within ±12 h', () => {
  const ref = at('2026-12-14T16:00:00Z'); // 17:00 local
  assert.equal(nearestLocalTime({ hour: 17, minute: 30 }, ref, TZ), at('2026-12-14T16:30:00Z'));
  assert.equal(nearestLocalTime({ hour: 1, minute: 0 }, ref, TZ), at('2026-12-15T00:00:00Z')); // past midnight
  assert.equal(nearestLocalTime({ hour: 8, minute: 0 }, ref, TZ), at('2026-12-14T07:00:00Z'));
  // exactly 12 h either way → the earlier one
  assert.equal(nearestLocalTime({ hour: 5, minute: 0 }, ref, TZ), at('2026-12-14T04:00:00Z'));
  // night shift started 22:00, user types 23:15 → same evening
  assert.equal(nearestLocalTime({ hour: 23, minute: 15 }, at('2026-12-13T21:00:00Z'), TZ), at('2026-12-13T22:15:00Z'));
  assert.equal(nearestLocalTime({ hour: 2, minute: 30 }, at('2026-03-29T01:00:00Z'), TZ, 30 * MINUTE), null); // gap
});
