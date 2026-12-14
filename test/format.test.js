import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatDuration, formatTime, formatDate, formatShortDay, plural, formatRange,
  buildLiveEmbed, buildSummaryEmbed, buildFinalLiveEmbed, buildHistoryEmbed, COLORS,
  buildLiveComponents, buildMonthEmbed, buildOutConfirm, parseButtonId, buttonId,
  formatWhen, isLongShift, buildReminderText, buildLivePayload,
  formatDayTime, filterChoices, buildDateChoices, buildShiftChoiceName, MAX_CHOICES,
} from '../src/format.js';
import { MINUTE, HOUR, computeHistory } from '../src/session.js';

const TZ = 'Europe/Bratislava';
const at = (iso) => Date.parse(iso);

test('formatDuration', () => {
  assert.equal(formatDuration(0), '0 min');
  assert.equal(formatDuration(-5), '0 min');
  assert.equal(formatDuration(1), '<1 min');
  assert.equal(formatDuration(59_999), '<1 min');
  assert.equal(formatDuration(MINUTE), '1 min');
  assert.equal(formatDuration(45 * MINUTE + 59_000), '45 min');
  assert.equal(formatDuration(7 * HOUR + 32 * MINUTE), '7 h 32 min');
  assert.equal(formatDuration(2 * HOUR), '2 h');
  assert.equal(formatDuration(26 * HOUR + 1 * MINUTE), '26 h 1 min');
});

test('formatTime / formatDate in English with TZ', () => {
  assert.equal(formatTime(at('2026-12-14T07:05:00Z'), TZ), '08:05');
  assert.equal(formatTime(at('2026-12-14T23:30:00Z'), TZ), '00:30');
  assert.equal(formatDate(at('2026-12-14T10:00:00Z'), TZ), 'Monday 14 December 2026');
  assert.equal(formatDate(at('2026-12-13T23:30:00Z'), TZ), 'Monday 14 December 2026');
  assert.equal(formatShortDay(at('2026-12-14T10:00:00Z'), TZ), 'Mon 14 Dec');
  assert.equal(formatShortDay(at('2026-09-30T10:00:00Z'), TZ), 'Wed 30 Sep');
  assert.equal(formatTime(at('2026-12-14T14:05:00Z'), TZ), '15:05'); // 24-hour clock
});

test('plural', () => {
  const w = ['shift', 'shifts'];
  assert.deepEqual([0, 1, 2, 4, 5, 11].map((n) => plural(n, w)), ['shifts', 'shift', 'shifts', 'shifts', 'shifts', 'shifts']);
});

test('formatRange across midnight shows end day', () => {
  assert.equal(formatRange(at('2026-12-14T07:00:00Z'), at('2026-12-14T15:30:00Z'), TZ), '08:00 – 16:30');
  assert.equal(formatRange(at('2026-12-13T21:00:00Z'), at('2026-12-14T01:00:00Z'), TZ), '22:00 – Mon 14 Dec 02:00');
});

const session = { id: 1, userId: '42', status: 'active', startedAt: at('2026-12-14T07:00:00Z'), endedAt: null };

test('buildLiveEmbed active / paused', () => {
  const segs = [{ kind: 'work', start: session.startedAt, end: null }];
  const e = buildLiveEmbed(session, segs, session.startedAt + 90 * MINUTE, TZ).toJSON();
  assert.equal(e.title, '🟢 Working');
  assert.equal(e.color, COLORS.work);
  assert.equal(e.fields.find((f) => f.name === 'Started').value, '08:00');
  assert.match(e.description, /<@42>\n## ⏱️ 1 h 30 min/);
  assert.equal(e.fields.find((f) => f.name === 'Worked'), undefined);
  assert.match(e.footer.text, /\/klok out/);

  const segs2 = [
    { kind: 'work', start: session.startedAt, end: session.startedAt + HOUR },
    { kind: 'pause', start: session.startedAt + HOUR, end: null },
  ];
  const p = buildLiveEmbed({ ...session, status: 'paused' }, segs2, session.startedAt + HOUR + 5 * MINUTE, TZ).toJSON();
  assert.equal(p.title, '⏸️ On pause');
  assert.equal(p.color, COLORS.pause);
  assert.equal(p.fields.find((f) => f.name === 'Pause since').value, '09:00');
  assert.equal(p.fields.find((f) => f.name === 'Pause').value, '5 min (1 pause)');
});

test('buildLiveEmbed of a done session renders the final state', () => {
  const end = session.startedAt + 8 * HOUR;
  const done = { ...session, status: 'done', endedAt: end };
  const segs = [{ kind: 'work', start: session.startedAt, end }];
  const e = buildLiveEmbed(done, segs, end + HOUR, TZ).toJSON();
  assert.deepEqual(e, buildFinalLiveEmbed(done, segs, TZ).toJSON());
  assert.match(e.title, /Shift ended/);
  assert.equal(e.fields.find((f) => f.name === 'Worked').value, '8 h');
});

test('buildSummaryEmbed', () => {
  const s0 = session.startedAt;
  const end = s0 + 9 * HOUR;
  const segs = [
    { kind: 'work', start: s0, end: s0 + 4 * HOUR },
    { kind: 'pause', start: s0 + 4 * HOUR, end: s0 + 4 * HOUR + 30 * MINUTE },
    { kind: 'work', start: s0 + 4 * HOUR + 30 * MINUTE, end: s0 + 6 * HOUR },
    { kind: 'pause', start: s0 + 6 * HOUR, end: s0 + 6 * HOUR + 28 * MINUTE },
    { kind: 'work', start: s0 + 6 * HOUR + 28 * MINUTE, end },
  ];
  const e = buildSummaryEmbed({ ...session, status: 'done', endedAt: end }, segs, TZ, { withImage: true }).toJSON();
  assert.match(e.description, /Monday 14 December 2026/);
  const f = Object.fromEntries(e.fields.map((x) => [x.name, x.value]));
  assert.equal(f['Time'], '08:00 – 17:00');
  assert.equal(f['Worked'], '8 h 2 min');
  assert.equal(f['Pause'], '58 min');
  assert.equal(f['Pauses'], '2');
  assert.equal(e.image.url, 'attachment://timeline.png');
  const noImg = buildSummaryEmbed({ ...session, status: 'done', endedAt: end }, segs, TZ).toJSON();
  assert.equal(noImg.image, undefined);
});

test('buildHistoryEmbed', () => {
  const now = at('2026-12-14T10:00:00Z');
  const h = computeHistory(
    [{ startedAt: now - 2 * HOUR, segments: [{ kind: 'work', start: now - 2 * HOUR, end: now - HOUR }] }],
    now, TZ, 7,
  );
  const e = buildHistoryEmbed('42', h, TZ).toJSON();
  assert.match(e.description, /Mon 14 Dec\s*` \*\*1 h\*\* · 1 shift/);
  assert.equal(e.description.split('\n').filter((l) => l.includes('—')).length, 6);
  assert.equal(e.fields[0].value, '**1 h** · 1 shift');
});

test('button ids round-trip and live components follow state', () => {
  assert.deepEqual(parseButtonId(buttonId('pause', 7)), { action: 'pause', sessionId: 7 });
  assert.equal(parseButtonId('something-else'), null);
  const active = buildLiveComponents({ ...session, status: 'active' })[0].toJSON().components;
  assert.deepEqual(active.map((c) => c.custom_id), ['klok:pause:1', 'klok:out:1']);
  const paused = buildLiveComponents({ ...session, status: 'paused' })[0].toJSON().components;
  assert.deepEqual(paused.map((c) => c.custom_id), ['klok:unpause:1', 'klok:out:1']);
  assert.deepEqual(buildLiveComponents({ ...session, status: 'done' }), []);
  const confirm = buildOutConfirm(session, [{ kind: 'work', start: session.startedAt, end: null }], session.startedAt + HOUR);
  assert.match(confirm.content, /1 h/);
});

// ---- forgotten clock-out ----------------------------------------------------------
test('formatWhen adds the day only when it differs from the reference', () => {
  const ref = at('2026-12-14T16:00:00Z');
  assert.equal(formatWhen(at('2026-12-14T07:00:00Z'), ref, TZ), '08:00');
  assert.equal(formatWhen(at('2026-12-13T21:30:00Z'), ref, TZ), 'Sun 13 Dec 22:30');
});

test('live embed shows the start day when the shift began on another day', () => {
  const s = { ...session, startedAt: at('2026-12-13T21:00:00Z') }; // Sun 22:00
  const e = buildLiveEmbed(s, [{ kind: 'work', start: s.startedAt, end: null }], at('2026-12-14T01:00:00Z'), TZ).toJSON();
  assert.equal(e.fields.find((f) => f.name === 'Started').value, 'Sun 13 Dec 22:00');
});

test('isLongShift', () => {
  assert.equal(isLongShift(session, session.startedAt + 10 * HOUR, 10 * HOUR), true);
  assert.equal(isLongShift(session, session.startedAt + 10 * HOUR - 1, 10 * HOUR), false);
  assert.equal(isLongShift(session, session.startedAt + 99 * HOUR, 0), false); // disabled
  assert.equal(isLongShift({ ...session, status: 'done' }, session.startedAt + 99 * HOUR, HOUR), false);
});

test('live embed warns once the shift is longer than the reminder threshold', () => {
  const segs = [{ kind: 'work', start: session.startedAt, end: null }];
  const before = buildLiveEmbed(session, segs, session.startedAt + 9 * HOUR, TZ, { remindAfterMs: 10 * HOUR }).toJSON();
  assert.doesNotMatch(before.description, /⚠️/);
  const after = buildLiveEmbed(session, segs, session.startedAt + 10 * HOUR + 5 * MINUTE, TZ, { remindAfterMs: 10 * HOUR }).toJSON();
  assert.match(after.description, /## ⏱️ 10 h 5 min\n⚠️ Clocked in for over 10 h\. Forgot to clock out\? Use `\/klok out time:HH:MM`\./);
  const off = buildLivePayload(session, segs, session.startedAt + 50 * HOUR, TZ).embeds[0].toJSON();
  assert.doesNotMatch(off.description, /⚠️/); // no threshold given → no warning
});

test('buildReminderText', () => {
  const s = { ...session, channelId: 'c9' };
  assert.equal(
    buildReminderText(s, s.startedAt + 10 * HOUR + 7 * MINUTE, TZ),
    "⏰ You've been clocked in for 10 h (since 08:00). Still working? If you forgot to clock out, use `/klok out time:HH:MM` in <#c9> (add `date:` if it was another day).",
  );
  assert.match(buildReminderText({ ...s, channelId: null }, s.startedAt + 30 * MINUTE, TZ), /for 30 min .*HH:MM` \(add `date:`/);
});

test('formatDayTime always includes the day', () => {
  assert.equal(formatDayTime(at('2026-12-14T17:30:00Z'), TZ), 'Mon 14 Dec 18:30');
});

test('buildDateChoices: today + previous 7 days, newest first, ISO values', () => {
  const choices = buildDateChoices(at('2026-12-14T10:00:00Z'), TZ);
  assert.equal(choices.length, 8);
  assert.deepEqual(choices.slice(0, 3), [
    { name: 'Today · Mon 14 Dec', value: '2026-12-14' },
    { name: 'Yesterday · Sun 13 Dec', value: '2026-12-13' },
    { name: 'Sat 12 Dec', value: '2026-12-12' },
  ]);
  assert.deepEqual(choices.at(-1), { name: 'Mon 7 Dec', value: '2026-12-07' });
  // just after local midnight, "today" is already the new day
  assert.equal(buildDateChoices(at('2026-12-14T23:10:00Z'), TZ)[0].value, '2026-12-15');
});

test('filterChoices: case-insensitive substring on the name, max 25, names ≤ 100 chars', () => {
  const choices = buildDateChoices(at('2026-12-14T10:00:00Z'), TZ);
  assert.deepEqual(filterChoices(choices, 'yes').map((c) => c.value), ['2026-12-13']);
  assert.deepEqual(filterChoices(choices, 'SAT').map((c) => c.value), ['2026-12-12']);
  assert.equal(filterChoices(choices, '').length, 8);
  assert.deepEqual(filterChoices(choices, 'xyz'), []);
  const many = Array.from({ length: 40 }, (_, i) => ({ name: `n${i}`, value: String(i) }));
  assert.equal(filterChoices(many, '').length, MAX_CHOICES);
  const long = filterChoices([{ name: 'x'.repeat(150), value: '1' }], '');
  assert.equal(long[0].name.length, 100);
});

test('buildShiftChoiceName: day · range · worked time', () => {
  const s = { id: 3, userId: 'u', status: 'done', startedAt: at('2026-12-14T07:02:00Z'), endedAt: at('2026-12-14T15:14:00Z') };
  const segs = [
    { kind: 'work', start: s.startedAt, end: at('2026-12-14T11:00:00Z') },
    { kind: 'pause', start: at('2026-12-14T11:00:00Z'), end: at('2026-12-14T11:25:00Z') },
    { kind: 'work', start: at('2026-12-14T11:25:00Z'), end: s.endedAt },
  ];
  assert.equal(buildShiftChoiceName(s, segs, TZ), 'Mon 14 Dec · 08:02–16:14 · 7 h 47 min');
  const night = { ...s, startedAt: at('2026-12-13T21:00:00Z'), endedAt: at('2026-12-14T01:00:00Z') };
  assert.equal(
    buildShiftChoiceName(night, [{ kind: 'work', start: night.startedAt, end: night.endedAt }], TZ),
    'Sun 13 Dec · 22:00–Mon 14 Dec 02:00 · 4 h',
  );
});
