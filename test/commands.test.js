import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MessageFlags } from 'discord.js';
import { createCommandHandler, parseAllowedUserIds, memberRoleIds, MSG, commandsJson } from '../src/commands.js';
import { createLiveUpdater } from '../src/live.js';
import { MINUTE, HOUR } from '../src/session.js';
import { tempStore, fakeClient, fakeInteraction, fakeAutocomplete, silentLogger } from './helpers.js';

const TZ = 'Europe/Bratislava';
const T0 = Date.parse('2026-12-14T07:00:00Z'); // 08:00 local
const DAY_MS = 24 * 60 * 60 * 1000;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

function setup(t, { allowedUserIds = [], allowedRoleIds = [], allowedChannelIds = [], renderTimeline, editImpl, remindAfterMs = 0 } = {}) {
  const ts = tempStore();
  t.after(ts.cleanup);
  let clock = T0;
  const now = () => clock;
  const client = fakeClient({ editImpl });
  const logger = silentLogger();
  const live = createLiveUpdater({ client, store: ts.store, timeZone: TZ, now, logger, remindAfterMs });
  const renders = [];
  const handle = createCommandHandler({
    store: ts.store,
    live,
    timeZone: TZ,
    allowedUserIds,
    allowedRoleIds,
    allowedChannelIds,
    remindAfterMs,
    now,
    logger,
    renderTimeline: renderTimeline ?? (async (args) => { renders.push(args); return PNG; }),
  });
  const run = async (sub, opts = {}) => {
    const i = fakeInteraction({ sub, ...opts });
    await handle(i);
    await live.idle();
    return i;
  };
  return { store: ts.store, client, logger, live, handle, run, renders, advance: (ms) => (clock += ms), get now() { return clock; } };
}

const isEphemeral = (opts) => opts.flags === MessageFlags.Ephemeral;
const replyOf = (i) => i.calls.find((c) => c[0] === 'reply')?.[1];

test('command definition has the 8 subcommands, guild only', () => {
  const [cmd] = commandsJson;
  assert.equal(cmd.name, 'klok');
  assert.deepEqual(cmd.options.map((o) => o.name), ['in', 'out', 'edit', 'pause', 'unpause', 'status', 'history', 'month']);
  const opt = (sub) => cmd.options.find((o) => o.name === sub).options ?? [];
  const shape = (sub) => opt(sub).map((o) => [o.name, o.type, o.required ?? false, o.autocomplete ?? false]);
  assert.deepEqual(shape('in'), [['date', 3, false, true], ['time', 3, false, false]]);
  assert.deepEqual(shape('out'), [['date', 3, false, true], ['time', 3, false, false]]);
  assert.deepEqual(shape('edit'), [['shift', 3, true, true], ['start', 3, false, false], ['end', 3, false, false]]);
  assert.deepEqual(opt('pause'), []);
  assert.deepEqual(cmd.contexts, [0]);
  const month = cmd.options.find((o) => o.name === 'month');
  assert.deepEqual(month.options.map((o) => o.name), ['person', 'month', 'year', 'share']);
  assert.equal(month.options[1].choices[11].name, 'December');
  assert.deepEqual(cmd.options.find((o) => o.name === 'history').options.map((o) => o.name), ['person']);
});

test('parseAllowedUserIds', () => {
  assert.deepEqual(parseAllowedUserIds(''), []);
  assert.deepEqual(parseAllowedUserIds(undefined), []);
  assert.deepEqual(parseAllowedUserIds(' 1, 2 ,,3 '), ['1', '2', '3']);
});

test('/klok in replies publicly with live embed and stores message id', async (t) => {
  const ctx = setup(t);
  const i = await ctx.run('in', { messageId: 'msg-1', channelId: 'chan-1' });
  const r = replyOf(i);
  assert.equal(r.withResponse, true);
  assert.ok(!isEphemeral(r));
  assert.equal(r.embeds[0].toJSON().title, '🟢 Working');
  const s = ctx.store.getOpenSession('u1');
  assert.equal(s.messageId, 'msg-1');
  assert.equal(s.channelId, 'chan-1');
  assert.equal(s.guildId, 'g1');
});

test('/klok in twice → ephemeral error', async (t) => {
  const ctx = setup(t);
  await ctx.run('in');
  ctx.advance(5 * MINUTE);
  const r = replyOf(await ctx.run('in'));
  assert.ok(isEphemeral(r));
  assert.equal(r.content, MSG.alreadyIn(T0, TZ));
  assert.match(r.content, /since 08:00/);
});

test('out/pause/unpause without session → notIn', async (t) => {
  const ctx = setup(t);
  for (const sub of ['out', 'pause', 'unpause', 'status']) {
    const r = replyOf(await ctx.run(sub));
    assert.ok(isEphemeral(r), sub);
    assert.equal(r.content, MSG.notIn, sub);
  }
});

test('pause while paused / unpause while working', async (t) => {
  const ctx = setup(t);
  await ctx.run('in');
  assert.equal(replyOf(await ctx.run('unpause')).content, MSG.notPaused);
  await ctx.run('pause');
  assert.equal(replyOf(await ctx.run('pause')).content, MSG.alreadyPaused);
});

test('pause/unpause reply ephemerally and immediately update the live embed', async (t) => {
  const ctx = setup(t);
  await ctx.run('in');
  ctx.advance(2 * HOUR);
  const p = replyOf(await ctx.run('pause'));
  assert.ok(isEphemeral(p));
  assert.equal(p.content, MSG.paused(T0 + 2 * HOUR, TZ));
  assert.equal(ctx.client.edits.length, 1);
  assert.equal(ctx.client.edits[0].messageId, 'm1');
  assert.equal(ctx.client.edits[0].embed.title, '⏸️ On pause');

  ctx.advance(15 * MINUTE);
  const u = replyOf(await ctx.run('unpause'));
  assert.match(u.content, /pause lasted 15 min/);
  assert.equal(ctx.client.edits.at(-1).embed.title, '🟢 Working');
  assert.match(JSON.stringify(ctx.client.edits.at(-1).embed.fields), /15 min \(1 pause\)/);
});

test('/klok status shows ephemeral live embed', async (t) => {
  const ctx = setup(t);
  await ctx.run('in');
  ctx.advance(45 * MINUTE);
  const r = replyOf(await ctx.run('status'));
  assert.ok(isEphemeral(r));
  const e = r.embeds[0].toJSON();
  assert.match(e.description, /## ⏱️ 45 min/);
  assert.equal(r.components.length, 1);
});

test('/klok out while paused: closes pause, summary with image, final live state', async (t) => {
  const ctx = setup(t);
  await ctx.run('in');
  ctx.advance(4 * HOUR);
  await ctx.run('pause');
  ctx.advance(30 * MINUTE);
  const i = await ctx.run('out');
  assert.deepEqual(i.calls.map((c) => c[0]), ['reply']);
  const edit = i.calls[0][1];
  // public but silent: no push notification / sound for others, no pings
  assert.equal(edit.flags, MessageFlags.SuppressNotifications);
  assert.deepEqual(edit.allowedMentions, { parse: [] });
  const e = edit.embeds[0].toJSON();
  const f = Object.fromEntries(e.fields.map((x) => [x.name, x.value]));
  assert.match(e.description, /Monday 14 December 2026/);
  assert.equal(f['Time'], '08:00 – 12:30');
  assert.equal(f['Worked'], '4 h');
  assert.equal(f['Pause'], '30 min');
  assert.equal(f['Pauses'], '1');
  assert.equal(e.image.url, 'attachment://timeline.png');
  assert.equal(edit.files.length, 1);
  assert.equal(edit.files[0].name, 'timeline.png');

  assert.equal(ctx.renders.length, 1);
  assert.equal(ctx.renders[0].end, T0 + 4.5 * HOUR);
  assert.equal(ctx.renders[0].timeZone, TZ);
  assert.deepEqual(ctx.renders[0].segments, [
    { kind: 'work', start: T0, end: T0 + 4 * HOUR },
    { kind: 'pause', start: T0 + 4 * HOUR, end: T0 + 4.5 * HOUR },
  ]);

  // the live message disappears; the summary replaces it
  assert.deepEqual(ctx.client.deletes, [{ channelId: 'c1', messageId: 'm1' }]);
  assert.equal(ctx.store.getSession(1).messageId, null);
  assert.equal(ctx.store.getOpenSession('u1'), null);
});

test('/klok out still sends summary when rendering throws', async (t) => {
  const ctx = setup(t, { renderTimeline: async () => { throw new Error('boom'); } });
  await ctx.run('in');
  ctx.advance(HOUR);
  const i = await ctx.run('out');
  const edit = replyOf(i);
  assert.equal(edit.files.length, 0);
  assert.equal(edit.embeds[0].toJSON().image, undefined);
  assert.ok(ctx.logger.logs.error.some((l) => l.includes('Timeline rendering failed')));
});

test('ALLOWED_USER_IDS gate', async (t) => {
  const ctx = setup(t, { allowedUserIds: ['boss'] });
  const r = replyOf(await ctx.run('in', { userId: 'stranger' }));
  assert.ok(isEphemeral(r));
  assert.equal(r.content, MSG.notAllowed);
  assert.equal(ctx.store.getOpenSession('stranger'), null);
  const ok = replyOf(await ctx.run('in', { userId: 'boss' }));
  assert.ok(!isEphemeral(ok));
});

test('DM usage is refused', async (t) => {
  const ctx = setup(t);
  const r = replyOf(await ctx.run('in', { guildId: null }));
  assert.equal(r.content, MSG.guildOnly);
});

test('handler errors → ephemeral "Something went wrong", never throws', async (t) => {
  const ctx = setup(t);
  ctx.store.close(); // every DB call now throws
  const i = await ctx.run('status');
  const r = replyOf(i);
  assert.ok(isEphemeral(r));
  assert.equal(r.content, MSG.error);
});

test('failed summary reply → error message, session still closed', async (t) => {
  const ctx = setup(t);
  await ctx.run('in');
  let first = true;
  const i = fakeInteraction({ sub: 'out', replyImpl: async () => { if (first) { first = false; throw new Error('network'); } } });
  await ctx.handle(i);
  await ctx.live.idle();
  assert.deepEqual(i.calls.map((c) => c[0]), ['reply']);
  assert.equal(i.calls[0][1].content, MSG.error);
  assert.equal(ctx.store.getOpenSession('u1'), null);
});

test('failed reply on /clock in rolls back the session', async (t) => {
  const ctx = setup(t);
  let first = true;
  const i = fakeInteraction({
    sub: 'in',
    replyImpl: async () => { if (first) { first = false; throw new Error('Unknown interaction'); } },
  });
  await ctx.handle(i);
  assert.equal(ctx.store.getOpenSession('u1'), null);
  assert.equal(replyOf(i).content, MSG.error);
});

test('history: last 7 days with totals', async (t) => {
  const ctx = setup(t);
  // yesterday 8 h shift
  ctx.advance(-24 * HOUR);
  await ctx.run('in');
  ctx.advance(8 * HOUR);
  await ctx.run('out');
  // today: 2 shifts of 1 h
  ctx.advance(16 * HOUR);
  await ctx.run('in'); ctx.advance(HOUR); await ctx.run('out');
  await ctx.run('in'); ctx.advance(HOUR); await ctx.run('out');
  const r = replyOf(await ctx.run('history'));
  assert.ok(isEphemeral(r));
  const e = r.embeds[0].toJSON();
  assert.match(e.description, /Sun 13 Dec\s*` \*\*8 h\*\* · 1 shift/);
  assert.match(e.description, /Mon 14 Dec\s*` \*\*2 h\*\* · 2 shifts/);
  assert.equal(e.fields[0].value, '**10 h** · 3 shifts');
});

test('ignores other commands / non-chat interactions', async (t) => {
  const ctx = setup(t);
  const i = fakeInteraction({ sub: 'in' });
  i.commandName = 'other';
  await ctx.handle(i);
  assert.equal(i.calls.length, 0);
  await ctx.handle({ isChatInputCommand: () => false });
});

// ---- buttons -------------------------------------------------------------
const click = (ctx, customId, { userId = 'u1', messageId = 'm1', roles } = {}) =>
  ctx.run(undefined, { userId, roles, button: { customId, messageId }, client: ctx.client });

test('button: pause/unpause updates the live message in place', async (t) => {
  const ctx = setup(t);
  await ctx.run('in');
  ctx.advance(HOUR);
  const p = await click(ctx, 'klok:pause:1');
  const [kind, payload] = p.calls[0];
  assert.equal(kind, 'update');
  assert.equal(payload.embeds[0].toJSON().title, '⏸️ On pause');
  assert.equal(payload.components[0].toJSON().components[0].custom_id, 'klok:unpause:1');
  assert.equal(ctx.store.getSession(1).status, 'paused');
  ctx.advance(10 * MINUTE);
  const u = await click(ctx, 'klok:unpause:1');
  assert.equal(u.calls[0][1].embeds[0].toJSON().title, '🟢 Working');
  assert.equal(ctx.store.getSession(1).status, 'active');
});

test('button: clock out asks for confirmation, cancel keeps working', async (t) => {
  const ctx = setup(t);
  await ctx.run('in');
  ctx.advance(2 * HOUR);
  const o = await click(ctx, 'klok:out:1');
  const r = replyOf(o);
  assert.ok(isEphemeral(r));
  assert.match(r.content, /Are you sure/);
  assert.match(r.content, /2 h/);
  const ids = r.components[0].toJSON().components.map((c) => c.custom_id);
  assert.deepEqual(ids, ['klok:outconfirm:1', 'klok:outcancel:1']);
  assert.equal(ctx.store.getSession(1).status, 'active'); // nothing ended yet
  const c = await click(ctx, 'klok:outcancel:1', { messageId: 'eph' });
  assert.deepEqual(c.calls[0], ['update', { content: MSG.outCancelled, components: [] }]);
  assert.equal(ctx.store.getSession(1).status, 'active');
});

test('button: confirm clock out → public summary in channel, live message deleted', async (t) => {
  const ctx = setup(t);
  await ctx.run('in');
  ctx.advance(3 * HOUR);
  const i = await click(ctx, 'klok:outconfirm:1', { messageId: 'eph' });
  assert.deepEqual(i.calls[0], ['update', { content: MSG.outDone, components: [] }]);
  assert.equal(ctx.client.sent.length, 1);
  const summary = ctx.client.sent[0].payload;
  assert.equal(summary.embeds[0].toJSON().title, '📋 Shift summary');
  assert.equal(summary.files[0].name, 'timeline.png');
  assert.deepEqual(ctx.client.deletes, [{ channelId: 'c1', messageId: 'm1' }]);
  assert.equal(ctx.store.getOpenSession('u1'), null);
  // a second confirm (double click) does nothing harmful
  const again = await click(ctx, 'klok:outconfirm:1', { messageId: 'eph' });
  assert.deepEqual(again.calls[0], ['update', { content: MSG.sessionOver, components: [] }]);
  assert.equal(ctx.client.sent.length, 1);
});

test('button: someone else cannot press my buttons', async (t) => {
  const ctx = setup(t);
  await ctx.run('in');
  const i = await click(ctx, 'klok:pause:1', { userId: 'intruder' });
  const r = replyOf(i);
  assert.ok(isEphemeral(r));
  assert.equal(r.content, MSG.notYours);
  assert.equal(ctx.store.getSession(1).status, 'active');
});

test('button from an old, finished shift is refused', async (t) => {
  const ctx = setup(t);
  await ctx.run('in');
  await ctx.run('out');
  await ctx.run('in', { messageId: 'm2' }); // new shift #2
  const r = replyOf(await click(ctx, 'klok:pause:1'));
  assert.equal(r.content, MSG.sessionOver);
  assert.equal(ctx.store.getSession(2).status, 'active');
});

test('button: allowlist applies to buttons too', async (t) => {
  const ctx = setup(t, { allowedUserIds: ['u1'] });
  await ctx.run('in');
  const r = replyOf(await click(ctx, 'klok:pause:1', { userId: 'u2' }));
  assert.equal(r.content, MSG.notAllowed);
});

// ---- month ---------------------------------------------------------------
test('/klok month: totals for the current month, ephemeral by default, shareable', async (t) => {
  const ctx = setup(t);
  await ctx.run('in');
  ctx.advance(8 * HOUR);
  await ctx.run('out');
  ctx.advance(DAY_MS);
  await ctx.run('in', { messageId: 'm2' });
  ctx.advance(6 * HOUR + 30 * MINUTE);
  await ctx.run('out');
  const r = replyOf(await ctx.run('month'));
  assert.ok(isEphemeral(r));
  const e = r.embeds[0].toJSON();
  assert.equal(e.title, '🗓️ December 2026');
  assert.match(e.description, /## ⏱️ 14 h 30 min/);
  const f = Object.fromEntries(e.fields.map((x) => [x.name, x.value]));
  assert.equal(f['Days worked'], '2');
  assert.equal(f['Shifts'], '2');
  assert.equal(f['Average per day'], '7 h 15 min');
  const shared = replyOf(await ctx.run('month', { options: { share: true } }));
  assert.equal(shared.flags, MessageFlags.SuppressNotifications);
  const nov = replyOf(await ctx.run('month', { options: { month: 11, year: 2026 } })).embeds[0].toJSON();
  assert.equal(nov.title, '🗓️ November 2026');
  assert.match(nov.description, /## ⏱️ 0 min/);
});

// ---- channel lock, silence, viewing others ---------------------------------
test('/klok in is public but silent', async (t) => {
  const ctx = setup(t);
  const r = replyOf(await ctx.run('in'));
  assert.equal(r.flags, MessageFlags.SuppressNotifications);
  assert.deepEqual(r.allowedMentions, { parse: [] });
});

test('button clock-out summary is sent silently', async (t) => {
  const ctx = setup(t);
  await ctx.run('in');
  await click(ctx, 'klok:outconfirm:1', { messageId: 'eph' });
  assert.equal(ctx.client.sent[0].payload.flags, MessageFlags.SuppressNotifications);
});

test('Klok only works in allowed channels (commands and buttons)', async (t) => {
  const ctx = setup(t, { allowedChannelIds: ['tt'] });
  const r = replyOf(await ctx.run('in', { channelId: 'general' }));
  assert.ok(isEphemeral(r));
  assert.equal(r.content, MSG.wrongChannel(['tt']));
  assert.equal(ctx.store.getOpenSession('u1'), null);
  await ctx.run('in', { channelId: 'tt' });
  assert.ok(ctx.store.getOpenSession('u1'));
});

test('others can view my month/history but cannot track', async (t) => {
  const ctx = setup(t, { allowedUserIds: ['milos'] });
  await ctx.run('in', { userId: 'milos' });
  ctx.advance(5 * HOUR);
  await ctx.run('out', { userId: 'milos' });
  const view = { userId: 'andrej', options: { person: { id: 'milos' } } };
  const m = replyOf(await ctx.run('month', view));
  assert.ok(isEphemeral(m));
  const e = m.embeds[0].toJSON();
  assert.match(e.description, /<@milos>/);
  assert.match(e.description, /## ⏱️ 5 h/);
  const h = replyOf(await ctx.run('history', view)).embeds[0].toJSON();
  assert.match(h.description, /<@milos>/);
  assert.equal(h.fields[0].value, '**5 h** · 1 shift');
  const denied = replyOf(await ctx.run('in', { userId: 'andrej' }));
  assert.equal(denied.content, MSG.notAllowed);
});

// ---- forgotten clock-in / clock-out: date + time ----------------------------------------
const fieldsOf = (embed) => Object.fromEntries(embed.toJSON().fields.map((x) => [x.name, x.value]));
const startedField = (r) => r.embeds[0].toJSON().fields.find((f) => f.name === 'Started').value;

test('/klok in time:HH:MM (no date) starts today at that time, public and silent', async (t) => {
  const ctx = setup(t);
  ctx.advance(15 * MINUTE); // 08:15
  const r = replyOf(await ctx.run('in', { options: { time: '7:30' } }));
  assert.ok(!isEphemeral(r));
  assert.equal(r.flags, MessageFlags.SuppressNotifications);
  assert.deepEqual(r.allowedMentions, { parse: [] });
  assert.equal(startedField(r), '07:30');
  assert.match(r.embeds[0].toJSON().description, /## ⏱️ 45 min/);
  const s = ctx.store.getOpenSession('u1');
  assert.equal(s.startedAt, T0 - 30 * MINUTE);
  assert.equal(s.messageId, 'm1');
});

test('/klok in date + time: explicit day, panel shows the date when not today', async (t) => {
  const ctx = setup(t);
  const r = replyOf(await ctx.run('in', { options: { date: 'Yesterday', time: '2200' } }));
  assert.equal(startedField(r), 'Sun 13 Dec 22:00');
  assert.equal(ctx.store.getOpenSession('u1').startedAt, T0 - 10 * HOUR);
});

test('/klok in accepts the autocomplete value, dotted dates and suggestion names', async (t) => {
  const ctx = setup(t);
  const cases = [
    ['2026-12-12', T0 - 2 * DAY_MS],
    ['12.12.', T0 - 2 * DAY_MS],
    ['12. 12. 2026', T0 - 2 * DAY_MS],
    ['Sat 12 Dec', T0 - 2 * DAY_MS],
    ['Today · Mon 14 Dec', T0 - HOUR],
  ];
  // the oldest day offered in the list works even earlier in the day than "now" (08:00)
  await ctx.run('in', { options: { date: '2026-12-07', time: '06:00' } });
  assert.equal(ctx.store.getOpenSession('u1').startedAt, T0 - 7 * DAY_MS - 2 * HOUR);
  ctx.store.deleteSession(ctx.store.getOpenSession('u1').id);
  for (const [date, expected] of cases) {
    await ctx.run('in', { options: { date, time: date.startsWith('Today') ? '07:00' : '08:00' } });
    assert.equal(ctx.store.getOpenSession('u1').startedAt, expected, date);
    ctx.store.deleteSession(ctx.store.getOpenSession('u1').id);
  }
});

test('/klok in date/time errors are explicit and change nothing', async (t) => {
  const ctx = setup(t);
  const msg = async (options) => {
    const r = replyOf(await ctx.run('in', { options }));
    assert.ok(isEphemeral(r));
    return r.content;
  };
  assert.equal(await msg({ date: 'yesterday' }), MSG.needTime);
  assert.equal(await msg({ date: 'someday', time: '08:00' }), MSG.badDate('someday'));
  assert.equal(await msg({ time: '7.30' }), MSG.badTime('7.30'));
  assert.equal(await msg({ time: '09:00' }), '⚠️ Mon 14 Dec 09:00 is in the future. Nothing was changed.');
  assert.equal(await msg({ date: '2026-12-05', time: '08:00' }), '⚠️ Sat 5 Dec 08:00 is too far back. A shift can start at most 7 days back.');
  assert.match(await msg({ date: '29.3.', time: '02:30' }), /02:30 doesn't exist on Sun 29 Mar/);
  assert.equal(ctx.store.getOpenSession('u1'), null);
  // exactly within 7 days is fine
  await ctx.run('in', { options: { date: '7.12.', time: '08:00' } });
  assert.equal(ctx.store.getOpenSession('u1').startedAt, T0 - 7 * DAY_MS);
});

test('/klok in date + time: no overlap with the previous shift; already-in wins', async (t) => {
  const ctx = setup(t);
  await ctx.run('in');
  ctx.advance(2 * HOUR);
  await ctx.run('out'); // 08:00–10:00
  ctx.advance(HOUR); // 11:00
  const r = replyOf(await ctx.run('in', { options: { time: '09:30' } }));
  assert.equal(r.content, '⚠️ Can\'t start at Mon 14 Dec 09:30: your previous shift ended at Mon 14 Dec 10:00. Pick a time after that.');
  assert.equal(ctx.store.getOpenSession('u1'), null);
  await ctx.run('in', { options: { time: '10:00' } });
  assert.equal(ctx.store.getOpenSession('u1').startedAt, T0 + 2 * HOUR);
  assert.equal(replyOf(await ctx.run('in', { options: { time: 'bad' } })).content, MSG.alreadyIn(T0 + 2 * HOUR, TZ));
});

test('a whole forgotten shift: /klok in date:12.12. time:08:00 + /klok out date:12.12. time:16:00', async (t) => {
  const ctx = setup(t);
  await ctx.run('in', { options: { date: '12.12.', time: '08:00' } });
  const r = replyOf(await ctx.run('out', { options: { date: '12.12.', time: '16:00' } }));
  assert.equal(r.flags, MessageFlags.SuppressNotifications);
  const e = r.embeds[0].toJSON();
  assert.match(e.description, /Saturday 12 December 2026/);
  assert.equal(fieldsOf(r.embeds[0])['Time'], '08:00 – 16:00');
  assert.equal(fieldsOf(r.embeds[0])['Worked'], '8 h');
  assert.equal(ctx.store.getSession(1).endedAt, T0 - 2 * DAY_MS + 8 * HOUR);
});

test('/klok in backdated past the reminder threshold does not trigger the DM', async (t) => {
  const ctx = setup(t, { remindAfterMs: 10 * HOUR });
  await ctx.run('in', { options: { date: '12.12.', time: '08:00' } });
  const s = ctx.store.getOpenSession('u1');
  assert.equal(s.remindedAt, T0);
  await ctx.live.tick();
  assert.equal(ctx.client.dms.length, 0);
  // a short backdate keeps the reminder armed
  await ctx.run('out'); // ends 08:00
  ctx.advance(2 * HOUR); // 10:00
  await ctx.run('in', { options: { time: '09:00' }, messageId: 'm2' });
  assert.equal(ctx.store.getOpenSession('u1').startedAt, T0 + HOUR);
  assert.equal(ctx.store.getOpenSession('u1').remindedAt, null);
});

test('/klok out time:HH:MM while paused ends shift and pause at that time', async (t) => {
  const ctx = setup(t);
  await ctx.run('in'); // 08:00
  ctx.advance(3 * HOUR);
  await ctx.run('pause'); // 11:00
  ctx.advance(7 * HOUR); // 18:00, forgot to clock out
  const r = replyOf(await ctx.run('out', { options: { time: '12:00' } }));
  assert.equal(r.flags, MessageFlags.SuppressNotifications);
  assert.deepEqual(r.allowedMentions, { parse: [] });
  const f = fieldsOf(r.embeds[0]);
  assert.equal(f['Time'], '08:00 – 12:00');
  assert.equal(f['Worked'], '3 h');
  assert.equal(f['Pause'], '1 h');
  assert.equal(ctx.renders[0].end, T0 + 4 * HOUR);
  assert.deepEqual(ctx.renders[0].segments, [
    { kind: 'work', start: T0, end: T0 + 3 * HOUR },
    { kind: 'pause', start: T0 + 3 * HOUR, end: T0 + 4 * HOUR },
  ]);
  assert.deepEqual(ctx.client.deletes, [{ channelId: 'c1', messageId: 'm1' }]);
  assert.equal(ctx.store.getOpenSession('u1'), null);
});

test('/klok out date + time on another day (overnight shift forgotten)', async (t) => {
  const ctx = setup(t);
  ctx.advance(-10 * HOUR); // Sun 22:00
  await ctx.run('in');
  ctx.advance(12 * HOUR); // Mon 10:00
  const r = replyOf(await ctx.run('out', { options: { date: 'yesterday', time: '23:30' } }));
  assert.equal(fieldsOf(r.embeds[0])['Time'], '22:00 – 23:30');
  assert.match(r.embeds[0].toJSON().description, /Sunday 13 December 2026/);
});

test('/klok out date/time errors: explicit date+time, nothing changes', async (t) => {
  const ctx = setup(t);
  assert.equal(replyOf(await ctx.run('out', { options: { time: '07:00' } })).content, MSG.notIn);
  await ctx.run('in'); // 08:00
  ctx.advance(3 * HOUR);
  await ctx.run('pause'); // 11:00
  ctx.advance(HOUR); // 12:00
  const msg = async (options) => {
    const r = replyOf(await ctx.run('out', { options }));
    assert.ok(isEphemeral(r));
    return r.content;
  };
  assert.equal(
    await msg({ time: '10:30' }),
    "⚠️ Can't clock out at Mon 14 Dec 10:30: your pause started at Mon 14 Dec 11:00. The end has to be later than that. Nothing was changed.",
  );
  assert.match(await msg({ date: 'yesterday', time: '18:00' }), /Can't clock out at Sun 13 Dec 18:00: your pause started at Mon 14 Dec 11:00/);
  assert.equal(await msg({ time: '12:30' }), '⚠️ Mon 14 Dec 12:30 is in the future. Nothing was changed.');
  assert.equal(await msg({ date: 'today' }), MSG.needTime);
  assert.equal(await msg({ time: 'abc' }), MSG.badTime('abc'));
  ctx.advance(-HOUR);
  await ctx.run('unpause'); // 11:00
  assert.match(await msg({ time: '11:00' }), /you got back to work at Mon 14 Dec 11:00/);
  assert.equal(ctx.store.getOpenSession('u1').status, 'active');
  assert.equal(ctx.client.deletes.length, 0);
});

test('/klok out time before the shift started names the shift start', async (t) => {
  const ctx = setup(t);
  await ctx.run('in'); // 08:00
  ctx.advance(HOUR);
  const r = replyOf(await ctx.run('out', { options: { time: '07:59' } }));
  assert.match(r.content, /Can't clock out at Mon 14 Dec 07:59: your shift started at Mon 14 Dec 08:00/);
});

// ---- /klok edit ------------------------------------------------------------------
async function workedShift(ctx, hours, { pauseAfter, messageId } = {}) {
  await ctx.run('in', { messageId });
  if (pauseAfter) {
    ctx.advance(pauseAfter * HOUR);
    await ctx.run('pause');
    ctx.advance(HOUR);
    await ctx.run('unpause');
    ctx.advance((hours - pauseAfter - 1) * HOUR);
  } else ctx.advance(hours * HOUR);
  await ctx.run('out');
}

test('/klok edit shift + start + end: ephemeral corrected summary with date and timeline', async (t) => {
  const ctx = setup(t);
  await workedShift(ctx, 9, { pauseAfter: 4 }); // 08:00–17:00, pause 12–13
  ctx.advance(3 * HOUR); // 20:00
  const r = replyOf(await ctx.run('edit', { options: { shift: '1', start: '7:45', end: '16:30' } }));
  assert.ok(isEphemeral(r));
  assert.equal(r.content, '✏️ Shift corrected: Mon 14 Dec 07:45 – 16:30.');
  const f = fieldsOf(r.embeds[0]);
  assert.equal(f['Time'], '07:45 – 16:30');
  assert.equal(f['Worked'], '7 h 45 min');
  assert.equal(f['Pause'], '1 h');
  assert.equal(r.files[0].name, 'timeline.png');
  assert.deepEqual(ctx.renders.at(-1).segments, [
    { kind: 'work', start: T0 - 15 * MINUTE, end: T0 + 4 * HOUR },
    { kind: 'pause', start: T0 + 4 * HOUR, end: T0 + 5 * HOUR },
    { kind: 'work', start: T0 + 5 * HOUR, end: T0 + 8.5 * HOUR },
  ]);
  const r2 = replyOf(await ctx.run('edit', { options: { shift: '1', end: '1700' } }));
  assert.equal(fieldsOf(r2.embeds[0])['Time'], '07:45 – 17:00');
});

test('/klok edit overnight: start on the start day, end on the end day', async (t) => {
  const ctx = setup(t);
  ctx.advance(-10 * HOUR); // Sun 22:00
  await ctx.run('in');
  ctx.advance(8 * HOUR); // Mon 06:00
  await ctx.run('out');
  ctx.advance(4 * HOUR); // Mon 10:00
  const r = replyOf(await ctx.run('edit', { options: { shift: '1', start: '21:30', end: '07:00' } }));
  assert.equal(r.content, '✏️ Shift corrected: Sun 13 Dec 21:30 – Mon 14 Dec 07:00.');
  assert.equal(ctx.store.getSession(1).startedAt, T0 - 10.5 * HOUR);
  assert.equal(ctx.store.getSession(1).endedAt, T0 - HOUR);
  const r2 = replyOf(await ctx.run('edit', { options: { shift: '1', end: '23:00' } })); // Mon 23:00 → future
  assert.equal(r2.content, "⚠️ The end can't be Mon 14 Dec 23:00, that's in the future. Nothing was changed.");
});

test('/klok edit an older shift: bounded by its neighbours, allowed while clocked in', async (t) => {
  const ctx = setup(t);
  await workedShift(ctx, 2); // #1 08:00–10:00
  ctx.advance(HOUR);
  await workedShift(ctx, 2, { messageId: 'm2' }); // #2 11:00–13:00
  ctx.advance(HOUR);
  await ctx.run('in', { messageId: 'm3' }); // #3 open since 14:00
  ctx.advance(HOUR); // 15:00
  const msg = async (options) => replyOf(await ctx.run('edit', { options })).content;
  assert.equal(await msg({ shift: '1', end: '11:30' }), "⚠️ The end can't be Mon 14 Dec 11:30: your next shift started at Mon 14 Dec 11:00. Nothing was changed.");
  assert.equal(await msg({ shift: '2', end: '14:30' }), "⚠️ The end can't be Mon 14 Dec 14:30: your next shift started at Mon 14 Dec 14:00. Nothing was changed.");
  assert.equal(await msg({ shift: '2', start: '09:30' }), "⚠️ The start can't be Mon 14 Dec 09:30: your previous shift ended at Mon 14 Dec 10:00. Nothing was changed.");
  assert.match(await msg({ shift: '1', end: '10:45' }), /^✏️ Shift corrected: Mon 14 Dec 08:00 – 10:45\.$/);
  assert.match(await msg({ shift: '2', end: '14:00' }), /11:00 – 14:00/);
  assert.equal(await msg({ shift: '3', end: '14:30' }), MSG.editPickShift('3')); // the open shift isn't editable
});

test('/klok edit: guidance and validation errors', async (t) => {
  const ctx = setup(t);
  const msg = async (options, userId) => {
    const r = replyOf(await ctx.run('edit', { options, userId }));
    assert.ok(isEphemeral(r));
    return r.content;
  };
  assert.equal(await msg({ shift: '1', start: '08:00' }), MSG.editPickShift('1'));
  await workedShift(ctx, 4, { pauseAfter: 1 }); // 08:00–12:00, pause 09–10
  ctx.advance(HOUR); // 13:00
  assert.equal(await msg({ shift: 'Mon 14 Dec', start: '08:00' }), MSG.editPickShift('Mon 14 Dec'));
  assert.equal(await msg({ shift: '1', start: '08:00' }, 'intruder'), MSG.editPickShift('1'));
  assert.equal(await msg({ shift: '1' }), MSG.editNeedsOption);
  assert.equal(await msg({ shift: '1', start: '25:00' }), MSG.badTime('25:00'));
  assert.equal(await msg({ shift: '1', end: 'x' }), MSG.badTime('x'));
  assert.match(await msg({ shift: '1', start: '09:00' }), /start can't be Mon 14 Dec 09:00: it must be before Mon 14 Dec 09:00/);
  assert.match(await msg({ shift: '1', end: '10:00' }), /end can't be Mon 14 Dec 10:00: it must be after Mon 14 Dec 10:00/);
  assert.match(await msg({ shift: '1', end: '13:30' }), /that's in the future/);
  const s = ctx.store.getSession(1);
  assert.equal(s.startedAt, T0);
  assert.equal(s.endedAt, T0 + 4 * HOUR);
});

test('/klok edit respects the user allowlist', async (t) => {
  const ctx = setup(t, { allowedUserIds: ['u1'] });
  assert.equal(replyOf(await ctx.run('edit', { userId: 'u2', options: { shift: '1', start: '08:00' } })).content, MSG.notAllowed);
});

// ---- autocomplete ----------------------------------------------------------------
async function complete(ctx, sub, name, value = '', opts = {}) {
  const i = fakeAutocomplete({ sub, focused: { name, value }, ...opts });
  await ctx.handle(i);
  assert.equal(i.responses.length, 1, 'responds exactly once');
  return i.responses[0];
}

test('autocomplete date: 8 days newest first, filtered by typed text', async (t) => {
  const ctx = setup(t);
  for (const sub of ['in', 'out']) {
    const all = await complete(ctx, sub, 'date');
    assert.equal(all.length, 8);
    assert.deepEqual(all[0], { name: 'Today · Mon 14 Dec', value: '2026-12-14' });
    assert.deepEqual(all[1], { name: 'Yesterday · Sun 13 Dec', value: '2026-12-13' });
  }
  assert.deepEqual(await complete(ctx, 'in', 'date', 'sat'), [{ name: 'Sat 12 Dec', value: '2026-12-12' }]);
  assert.deepEqual(await complete(ctx, 'in', 'date', 'zzz'), []);
});

test('autocomplete shift: own finished shifts, newest first, filtered', async (t) => {
  const ctx = setup(t);
  ctx.advance(-DAY_MS); // Sun 08:00
  await workedShift(ctx, 8);
  ctx.advance(16 * HOUR); // Mon 08:00
  await workedShift(ctx, 2, { pauseAfter: 1, messageId: 'm2' }); // 08:00–10:00 with 1 h pause
  await ctx.run('in', { userId: 'u2', messageId: 'm3' });
  await ctx.run('out', { userId: 'u2' });
  await ctx.run('in', { messageId: 'm4' }); // open, not listed
  const all = await complete(ctx, 'edit', 'shift');
  assert.deepEqual(all, [
    { name: 'Mon 14 Dec · 08:00–10:00 · 1 h', value: '2' },
    { name: 'Sun 13 Dec · 08:00–16:00 · 8 h', value: '1' },
  ]);
  assert.deepEqual((await complete(ctx, 'edit', 'shift', 'sun')).map((c) => c.value), ['1']);
  assert.deepEqual(await complete(ctx, 'edit', 'shift', '', { userId: 'nobody' }), []);
});

test('autocomplete: gates, unknown options, errors → empty list, never throws', async (t) => {
  const ctx = setup(t, { allowedUserIds: ['u1'], allowedChannelIds: ['c1'] });
  assert.deepEqual(await complete(ctx, 'in', 'date', '', { userId: 'u2' }), []);
  assert.deepEqual(await complete(ctx, 'in', 'date', '', { channelId: 'other' }), []);
  assert.deepEqual(await complete(ctx, 'in', 'date', '', { guildId: null }), []);
  assert.deepEqual(await complete(ctx, 'edit', 'start'), []);
  assert.deepEqual(await complete(ctx, 'month', 'date'), []);
  assert.equal((await complete(ctx, 'in', 'date')).length, 8);

  // another command's autocomplete is ignored
  const other = fakeAutocomplete({ sub: 'in', focused: { name: 'date', value: '' }, commandName: 'other' });
  await ctx.handle(other);
  assert.equal(other.responses.length, 0);

  // respond() failing (interaction expired) is logged, not thrown
  const failing = fakeAutocomplete({ sub: 'in', focused: { name: 'date', value: '' }, respondImpl: async () => { throw new Error('Unknown interaction'); } });
  await ctx.handle(failing);
  assert.ok(ctx.logger.logs.warn.some((l) => l.includes('autocomplete')));

  // DB failure → []
  ctx.store.close();
  assert.deepEqual(await complete(ctx, 'edit', 'shift'), []);
  assert.ok(ctx.logger.logs.error.some((l) => l.includes('Autocomplete failed')));
});

// ---- long-shift warning in commands ------------------------------------------------
test('/klok status and buttons show the long-shift warning past REMIND_AFTER_HOURS', async (t) => {
  const ctx = setup(t, { remindAfterMs: 10 * HOUR });
  await ctx.run('in');
  ctx.advance(9 * HOUR);
  assert.doesNotMatch(replyOf(await ctx.run('status')).embeds[0].toJSON().description, /⚠️/);
  ctx.advance(2 * HOUR);
  assert.match(replyOf(await ctx.run('status')).embeds[0].toJSON().description, /⚠️ Clocked in for over 10 h/);
  const p = await click(ctx, 'klok:pause:1');
  assert.match(p.calls[0][1].embeds[0].toJSON().description, /⚠️ Clocked in for over 10 h/);
});

// ---- ALLOWED_ROLE_IDS ----------------------------------------------------------------
test('memberRoleIds reads a role manager, a raw array, or nothing', () => {
  assert.deepEqual(memberRoleIds({ roles: { cache: new Map([['r1', {}], ['r2', {}]]) } }), ['r1', 'r2']);
  assert.deepEqual(memberRoleIds({ roles: ['r1', 'r3'] }), ['r1', 'r3']);
  assert.deepEqual(memberRoleIds(undefined), []);
  assert.deepEqual(memberRoleIds(null), []);
  assert.deepEqual(memberRoleIds({}), []);
});

test('ALLOWED_ROLE_IDS: member with the role may track (role manager and raw array)', async (t) => {
  const ctx = setup(t, { allowedRoleIds: ['worker'] });
  const a = replyOf(await ctx.run('in', { userId: 'a', roles: ['other', 'worker'] }));
  assert.ok(!isEphemeral(a));
  assert.ok(ctx.store.getOpenSession('a'));
  const b = replyOf(await ctx.run('in', { userId: 'b', roles: { raw: ['worker'] } }));
  assert.ok(!isEphemeral(b));
  assert.ok(ctx.store.getOpenSession('b'));
});

test('ALLOWED_ROLE_IDS: member without the role (or no member) is refused', async (t) => {
  const ctx = setup(t, { allowedRoleIds: ['worker'] });
  for (const roles of [['other'], { raw: ['other'] }, [], undefined]) {
    const r = replyOf(await ctx.run('in', { userId: 'x', roles }));
    assert.ok(isEphemeral(r));
    assert.equal(r.content, MSG.notAllowed);
  }
  assert.equal(ctx.store.getOpenSession('x'), null);
  assert.equal(replyOf(await ctx.run('status', { userId: 'x', roles: ['other'] })).content, MSG.notAllowed);
});

test('ALLOWED_ROLE_IDS + ALLOWED_USER_IDS: listed user without the role is allowed', async (t) => {
  const ctx = setup(t, { allowedUserIds: ['boss'], allowedRoleIds: ['worker'] });
  assert.ok(!isEphemeral(replyOf(await ctx.run('in', { userId: 'boss' }))));
  assert.ok(!isEphemeral(replyOf(await ctx.run('in', { userId: 'w', roles: ['worker'] }))));
  assert.equal(replyOf(await ctx.run('in', { userId: 'x', roles: ['other'] })).content, MSG.notAllowed);
});

test('both allowlists empty → everyone may track, with or without roles', async (t) => {
  const ctx = setup(t);
  assert.ok(!isEphemeral(replyOf(await ctx.run('in', { userId: 'a' }))));
  assert.ok(!isEphemeral(replyOf(await ctx.run('in', { userId: 'b', roles: ['whatever'] }))));
});

test('ALLOWED_ROLE_IDS applies to buttons', async (t) => {
  const ctx = setup(t, { allowedRoleIds: ['worker'] });
  await ctx.run('in', { roles: ['worker'] });
  const denied = replyOf(await click(ctx, 'klok:pause:1', { roles: ['other'] }));
  assert.equal(denied.content, MSG.notAllowed);
  assert.ok(isEphemeral(denied));
  assert.equal(ctx.store.getSession(1).status, 'active');
  const ok = await click(ctx, 'klok:pause:1', { roles: { raw: ['worker'] } });
  assert.equal(ok.calls[0][0], 'update');
  assert.equal(ctx.store.getSession(1).status, 'paused');
});

test('ALLOWED_ROLE_IDS applies to autocomplete', async (t) => {
  const ctx = setup(t, { allowedRoleIds: ['worker'] });
  assert.deepEqual(await complete(ctx, 'in', 'date', '', { roles: ['other'] }), []);
  assert.deepEqual(await complete(ctx, 'in', 'date', ''), []);
  assert.equal((await complete(ctx, 'in', 'date', '', { roles: ['worker'] })).length, 8);
  assert.equal((await complete(ctx, 'out', 'date', '', { roles: { raw: ['worker'] } })).length, 8);
});

test('ALLOWED_ROLE_IDS: viewing month/history works without the role', async (t) => {
  const ctx = setup(t, { allowedRoleIds: ['worker'] });
  await ctx.run('in', { userId: 'w', roles: ['worker'] });
  ctx.advance(3 * HOUR);
  await ctx.run('out', { userId: 'w', roles: ['worker'] });
  const view = { userId: 'guest', options: { person: { id: 'w' } } };
  const m = replyOf(await ctx.run('month', view));
  assert.ok(isEphemeral(m));
  assert.match(m.embeds[0].toJSON().description, /## ⏱️ 3 h/);
  const h = replyOf(await ctx.run('history', { ...view, roles: ['other'] }));
  assert.equal(h.embeds[0].toJSON().fields[0].value, '**3 h** · 1 shift');
});

// ---- several shifts on one day ---------------------------------------------
test('second shift of the day: timeline shows the whole day, embed adds a day total', async (t) => {
  const ctx = setup(t);
  await ctx.run('in'); // 08:00
  ctx.advance(4 * HOUR);
  const first = replyOf(await ctx.run('out')); // 12:00
  assert.equal(first.embeds[0].toJSON().fields.find((f) => f.name === 'Day total'), undefined);
  assert.equal(ctx.renders.at(-1).title, undefined);

  ctx.advance(3 * HOUR);
  await ctx.run('in', { messageId: 'm2' }); // 15:00
  ctx.advance(3 * HOUR);
  const second = replyOf(await ctx.run('out')); // 18:00
  const e = second.embeds[0].toJSON();
  const f = Object.fromEntries(e.fields.map((x) => [x.name, x.value]));
  assert.equal(f['Time'], '15:00 – 18:00'); // the shift itself
  assert.equal(f['Worked'], '3 h');
  assert.equal(f['Day total'], '**7 h** · 2 shifts');
  const r = ctx.renders.at(-1);
  assert.equal(r.title, 'Day timeline · 2 shifts');
  assert.equal(r.end, T0 + 10 * HOUR);
  assert.deepEqual(r.segments, [
    { kind: 'work', start: T0, end: T0 + 4 * HOUR },
    { kind: 'work', start: T0 + 7 * HOUR, end: T0 + 10 * HOUR },
  ]);
});

test('a shift on another day is not mixed into the day timeline', async (t) => {
  const ctx = setup(t);
  await ctx.run('in');
  ctx.advance(2 * HOUR);
  await ctx.run('out');
  ctx.advance(DAY_MS);
  await ctx.run('in', { messageId: 'm2' });
  ctx.advance(HOUR);
  const r = replyOf(await ctx.run('out'));
  assert.equal(r.embeds[0].toJSON().fields.find((x) => x.name === 'Day total'), undefined);
  assert.equal(ctx.renders.at(-1).segments.length, 1);
});
