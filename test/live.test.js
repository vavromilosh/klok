import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLiveUpdater, isPermanentEditError, parseRemindAfterHours } from '../src/live.js';
import { MINUTE, HOUR } from '../src/session.js';
import { tempStore, fakeClient, silentLogger } from './helpers.js';

const TZ = 'Europe/Bratislava';

function setup(t, client) {
  const ts = tempStore();
  t.after(ts.cleanup);
  let clock = 0;
  const logger = silentLogger();
  const live = createLiveUpdater({ client, store: ts.store, timeZone: TZ, now: () => clock, logger, intervalMs: 20 });
  t.after(() => live.stop());
  return { store: ts.store, live, logger, setNow: (v) => (clock = v) };
}

test('tick edits every open session with a message, skips others', async (t) => {
  const client = fakeClient();
  const { store, live, setNow } = setup(t, client);
  const a = store.clockIn('a', {}, 0).session;
  store.setMessage(a.id, 'ca', 'ma');
  const b = store.clockIn('b', {}, 0).session;
  store.setMessage(b.id, 'cb', 'mb');
  store.clockIn('c', {}, 0); // no message → skipped
  const d = store.clockIn('d', {}, 0).session;
  store.setMessage(d.id, 'cd', 'md');
  store.clockOut('d', 10); // done → not part of tick
  setNow(5 * MINUTE);
  await live.tick();
  assert.deepEqual(client.edits.map((e) => e.messageId).sort(), ['ma', 'mb']);
  assert.match(client.edits[0].embed.description, /⏱️ 5 min/);
  assert.equal(client.edits[0].components[0].components.length, 2); // pause + clock out buttons
});

test('deleted message: logs, clears message id, stops updating, no throw', async (t) => {
  const client = fakeClient({
    editImpl: async (channelId) => {
      if (channelId === 'gone') throw Object.assign(new Error('Unknown Message'), { code: 10008, status: 404 });
    },
  });
  const { store, live, logger } = setup(t, client);
  const a = store.clockIn('a', {}, 0).session;
  store.setMessage(a.id, 'gone', 'x');
  const b = store.clockIn('b', {}, 0).session;
  store.setMessage(b.id, 'ok', 'y');
  await live.tick();
  assert.equal(store.getSession(a.id).messageId, null);
  assert.equal(store.getSession(b.id).messageId, 'y');
  assert.ok(logger.logs.warn.some((l) => l.includes('disabling live updates')));
  await live.tick();
  assert.deepEqual(client.edits.map((e) => e.messageId), ['y', 'y']);
});

test('transient error keeps the session for the next tick', async (t) => {
  let fail = true;
  const client = fakeClient({ editImpl: async () => { if (fail) { fail = false; throw new Error('ECONNRESET'); } } });
  const { store, live } = setup(t, client);
  const a = store.clockIn('a', {}, 0).session;
  store.setMessage(a.id, 'c', 'm');
  await live.tick();
  assert.equal(store.getSession(a.id).messageId, 'm');
  await live.tick();
  assert.equal(client.edits.length, 1);
});

test('channel fetch failure is handled', async (t) => {
  const client = { channels: { fetch: async () => { throw Object.assign(new Error('Unknown Channel'), { code: 10003 }); } } };
  const { store, live } = setup(t, client);
  const a = store.clockIn('a', {}, 0).session;
  store.setMessage(a.id, 'c', 'm');
  assert.equal(await live.update(a.id), false);
  assert.equal(store.getSession(a.id).messageId, null);
});

test('updates are serialized per session and render fresh state', async (t) => {
  let release;
  const gate = new Promise((r) => (release = r));
  let firstCall = true;
  const client = fakeClient({ editImpl: async () => { if (firstCall) { firstCall = false; await gate; } } });
  const { store, live } = setup(t, client);
  const a = store.clockIn('a', {}, 0).session;
  store.setMessage(a.id, 'c', 'm');
  const p1 = live.update(a.id);
  await new Promise((r) => setImmediate(r)); // p1 has rendered "working" and is stuck in edit
  store.pause('a', 10);
  const p2 = live.update(a.id); // must land after p1
  release();
  await Promise.all([p1, p2]);
  assert.deepEqual(client.edits.map((e) => e.embed.title), ['🟢 Working', '⏸️ On pause']);
});

test('start() refreshes immediately (resume after restart) and then on interval', async (t) => {
  const client = fakeClient();
  const { store, live } = setup(t, client);
  const a = store.clockIn('a', {}, 0).session;
  store.setMessage(a.id, 'c', 'm');
  live.start();
  await new Promise((r) => setTimeout(r, 70));
  live.stop();
  await live.idle();
  assert.ok(client.edits.length >= 2, `edits: ${client.edits.length}`);
});

test('isPermanentEditError', () => {
  assert.equal(isPermanentEditError({ code: 10008 }), true);
  assert.equal(isPermanentEditError({ status: 404 }), true);
  assert.equal(isPermanentEditError(new Error('ECONNRESET')), false);
  assert.equal(isPermanentEditError(undefined), false);
});

// ---- long-shift reminder ------------------------------------------------------------
function remindSetup(t, { client = fakeClient(), remindAfterMs = 10 * HOUR } = {}) {
  const ts = tempStore();
  t.after(ts.cleanup);
  let clock = 0;
  const logger = silentLogger();
  const make = (store) => createLiveUpdater({ client, store, timeZone: TZ, now: () => clock, logger, remindAfterMs });
  const live = make(ts.store);
  return { ts, client, logger, live, make, store: ts.store, setNow: (v) => (clock = v) };
}

test('parseRemindAfterHours', () => {
  assert.equal(parseRemindAfterHours(undefined), 10 * HOUR);
  assert.equal(parseRemindAfterHours(''), 10 * HOUR);
  assert.equal(parseRemindAfterHours(' 8 '), 8 * HOUR);
  assert.equal(parseRemindAfterHours('1.5'), 1.5 * HOUR);
  assert.equal(parseRemindAfterHours('0'), 0);
  for (const bad of ['-1', 'ten', '1e3', '10h']) assert.equal(parseRemindAfterHours(bad), null, bad);
});

test('reminder: one DM after the threshold, never again (also after restart)', async (t) => {
  const ctx = remindSetup(t);
  const a = ctx.store.clockIn('a', { channelId: 'work' }, 0).session;
  ctx.store.setMessage(a.id, 'work', 'ma');
  ctx.setNow(10 * HOUR - MINUTE);
  await ctx.live.tick();
  assert.equal(ctx.client.dms.length, 0);
  assert.doesNotMatch(ctx.client.edits.at(-1).embed.description, /⚠️/);

  ctx.setNow(10 * HOUR);
  await ctx.live.tick();
  assert.equal(ctx.client.dms.length, 1);
  assert.equal(ctx.client.dms[0].userId, 'a');
  assert.match(ctx.client.dms[0].payload.content, /^⏰ You've been clocked in for 10 h \(since 01:00\)\. Still working\?.*`\/klok out time:HH:MM` in <#work> \(add `date:` if it was another day\)\.$/);
  assert.equal(ctx.store.getSession(a.id).remindedAt, 10 * HOUR);
  assert.match(ctx.client.edits.at(-1).embed.description, /⚠️ Clocked in for over 10 h/); // panel warning

  ctx.setNow(11 * HOUR);
  await ctx.live.tick();
  assert.equal(ctx.client.dms.length, 1);

  // restart: a fresh updater on the reopened DB doesn't resend
  const s2 = ctx.ts.reopen();
  t.after(() => s2.close());
  const live2 = ctx.make(s2);
  await live2.tick();
  assert.equal(ctx.client.dms.length, 1);
});

test('reminder works for shifts without a live panel, and per shift', async (t) => {
  const ctx = remindSetup(t, { remindAfterMs: HOUR });
  ctx.store.clockIn('a', {}, 0); // no message
  ctx.setNow(2 * HOUR);
  await ctx.live.tick();
  assert.deepEqual(ctx.client.dms.map((d) => d.userId), ['a']);
  assert.equal(ctx.client.edits.length, 0);
  // a new shift gets its own reminder
  ctx.store.clockOut('a', 2 * HOUR);
  ctx.store.clockIn('a', {}, 2 * HOUR);
  ctx.setNow(3 * HOUR);
  await ctx.live.tick();
  assert.equal(ctx.client.dms.length, 2);
});

test('reminder: closed DMs → logged once, marked as sent, no retry, no crash', async (t) => {
  let attempts = 0;
  const client = fakeClient({
    dmImpl: async () => { attempts++; throw Object.assign(new Error('Cannot send messages to this user'), { code: 50007 }); },
  });
  const ctx = remindSetup(t, { client });
  const a = ctx.store.clockIn('a', {}, 0).session;
  ctx.store.setMessage(a.id, 'c', 'm');
  for (const h of [10, 11, 12]) {
    ctx.setNow(h * HOUR);
    await ctx.live.tick();
  }
  assert.equal(attempts, 1);
  assert.equal(ctx.logger.logs.warn.filter((l) => l.includes('[remind]')).length, 1);
  assert.match(ctx.logger.logs.warn[0], /50007/);
  assert.equal(ctx.store.getSession(a.id).remindedAt, 10 * HOUR);
  assert.equal(client.edits.length, 3); // the panel kept updating
});

test('reminder: users.fetch failure is handled too', async (t) => {
  const client = fakeClient();
  client.users.fetch = async () => { throw new Error('Unknown User'); };
  const ctx = remindSetup(t, { client });
  ctx.store.clockIn('a', {}, 0);
  ctx.setNow(10 * HOUR);
  await ctx.live.tick();
  await ctx.live.tick();
  assert.equal(ctx.logger.logs.warn.length, 1);
  assert.notEqual(ctx.store.getOpenSession('a').remindedAt, null);
});

test('reminder disabled with 0, and paused shifts count from the start', async (t) => {
  const off = remindSetup(t, { remindAfterMs: 0 });
  const a = off.store.clockIn('a', {}, 0).session;
  off.store.setMessage(a.id, 'c', 'm');
  off.setNow(100 * HOUR);
  await off.live.tick();
  assert.equal(off.client.dms.length, 0);
  assert.equal(off.store.getSession(a.id).remindedAt, null);
  assert.doesNotMatch(off.client.edits[0].embed.description, /⚠️/);

  const on = remindSetup(t, { remindAfterMs: 2 * HOUR });
  on.store.clockIn('b', {}, 0);
  on.store.pause('b', HOUR);
  on.setNow(2 * HOUR);
  await on.live.tick();
  assert.equal(on.client.dms.length, 1);
});
