import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MINUTE, HOUR, computeTotals, workBetween, startOfLocalDay, startOfNextLocalDay,
  dayKey, lastLocalDays, computeHistory, tzOffset,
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
