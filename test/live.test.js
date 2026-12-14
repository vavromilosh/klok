import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLiveUpdater, isPermanentEditError } from '../src/live.js';
import { MINUTE } from '../src/session.js';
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
