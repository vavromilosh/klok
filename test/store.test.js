import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { ERR } from '../src/store.js';
import { tempStore } from './helpers.js';

test('creates data dir, db file and uses WAL', (t) => {
  const ts = tempStore();
  t.after(ts.cleanup);
  assert.ok(existsSync(path.join(ts.dataDir, 'klok.db')));
  assert.equal(ts.store.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
});

test('full lifecycle: in → pause → unpause → pause → out (while paused)', (t) => {
  const ts = tempStore();
  t.after(ts.cleanup);
  const s = ts.store;
  const r1 = s.clockIn('u1', { guildId: 'g', channelId: 'c' }, 1000);
  assert.equal(r1.ok, true);
  assert.equal(r1.session.status, 'active');
  assert.equal(r1.session.startedAt, 1000);
  assert.equal(s.clockIn('u1', {}, 2000).error, ERR.ALREADY_IN);
  assert.equal(s.unpause('u1', 2000).error, ERR.NOT_PAUSED);
  const p = s.pause('u1', 5000);
  assert.equal(p.ok, true);
  assert.equal(p.at, 5000);
  assert.equal(p.session.status, 'paused');
  assert.equal(s.pause('u1', 6000).error, ERR.ALREADY_PAUSED);
  assert.equal(s.unpause('u1', 7000).session.status, 'active');
  s.pause('u1', 9000);
  const out = s.clockOut('u1', 10_000);
  assert.equal(out.ok, true);
  assert.equal(out.session.status, 'done');
  assert.equal(out.session.endedAt, 10_000);
  assert.deepEqual(out.segments, [
    { kind: 'work', start: 1000, end: 5000 },
    { kind: 'pause', start: 5000, end: 7000 },
    { kind: 'work', start: 7000, end: 9000 },
    { kind: 'pause', start: 9000, end: 10_000 },
  ]);
  assert.equal(s.getOpenSession('u1'), null);
  assert.equal(s.clockOut('u1', 11_000).error, ERR.NOT_IN);
  assert.equal(s.pause('u1', 11_000).error, ERR.NOT_IN);
  assert.equal(s.unpause('u1', 11_000).error, ERR.NOT_IN);
  // can clock in again after out
  assert.equal(s.clockIn('u1', {}, 12_000).ok, true);
});

test('multi-user: independent sessions', (t) => {
  const ts = tempStore();
  t.after(ts.cleanup);
  const s = ts.store;
  s.clockIn('a', {}, 0);
  s.clockIn('b', {}, 10);
  s.pause('a', 20);
  assert.equal(s.getOpenSession('a').status, 'paused');
  assert.equal(s.getOpenSession('b').status, 'active');
  assert.equal(s.listOpenSessions().length, 2);
  s.clockOut('b', 30);
  assert.deepEqual(s.listOpenSessions().map((x) => x.userId), ['a']);
});

test('DB enforces at most one open session per user', (t) => {
  const ts = tempStore();
  t.after(ts.cleanup);
  ts.store.clockIn('u1', {}, 0);
  assert.throws(() =>
    ts.store.db.prepare(`INSERT INTO sessions (user_id, started_at, status) VALUES ('u1', 1, 'active')`).run(),
  );
});

test('clock skew: out/pause earlier than running segment start is clamped', (t) => {
  const ts = tempStore();
  t.after(ts.cleanup);
  const s = ts.store;
  s.clockIn('u1', {}, 10_000);
  const p = s.pause('u1', 5000);
  assert.equal(p.at, 10_000);
  const out = s.clockOut('u1', 1);
  assert.equal(out.session.endedAt, 10_000);
  for (const seg of out.segments) assert.ok(seg.end >= seg.start);
});

test('state survives reopen (restart)', (t) => {
  const ts = tempStore();
  t.after(ts.cleanup);
  ts.store.clockIn('u1', { guildId: 'g', channelId: 'c' }, 100);
  const id = ts.store.getOpenSession('u1').id;
  ts.store.setMessage(id, 'c2', 'm9');
  ts.store.pause('u1', 200);
  const s2 = ts.reopen();
  t.after(() => s2.close());
  const open = s2.listOpenSessions();
  assert.equal(open.length, 1);
  assert.deepEqual(
    { ...open[0] },
    { id, userId: 'u1', guildId: 'g', channelId: 'c2', messageId: 'm9', startedAt: 100, endedAt: null, status: 'paused' },
  );
  assert.deepEqual(s2.getSegments(id), [
    { kind: 'work', start: 100, end: 200 },
    { kind: 'pause', start: 200, end: null },
  ]);
  assert.equal(s2.unpause('u1', 300).ok, true);
});

test('clearMessage and deleteSession', (t) => {
  const ts = tempStore();
  t.after(ts.cleanup);
  const { session } = ts.store.clockIn('u1', {}, 0);
  ts.store.setMessage(session.id, 'c', 'm');
  ts.store.clearMessage(session.id);
  assert.equal(ts.store.getSession(session.id).messageId, null);
  ts.store.deleteSession(session.id);
  assert.equal(ts.store.getSession(session.id), null);
  assert.deepEqual(ts.store.getSegments(session.id), []); // cascade
  assert.equal(ts.store.clockIn('u1', {}, 1).ok, true);
});

test('sessionsOverlapping returns sessions touching the window with segments', (t) => {
  const ts = tempStore();
  t.after(ts.cleanup);
  const s = ts.store;
  s.clockIn('u1', {}, 0); s.clockOut('u1', 100);       // before window
  s.clockIn('u1', {}, 150); s.clockOut('u1', 250);     // overlaps start
  s.clockIn('u1', {}, 400);                            // open
  s.clockIn('u2', {}, 300);                            // other user
  const res = s.sessionsOverlapping('u1', 200, 1000);
  assert.deepEqual(res.map((r) => r.startedAt), [150, 400]);
  assert.equal(res[1].segments[0].end, null);
});

test('close is idempotent', (t) => {
  const ts = tempStore();
  t.after(ts.cleanup);
  ts.store.close();
  ts.store.close();
});
