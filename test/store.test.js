import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ERR, MAX_BACKDATE_MS, openStore } from '../src/store.js';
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
    { id, userId: 'u1', guildId: 'g', channelId: 'c2', messageId: 'm9', startedAt: 100, endedAt: null, status: 'paused', remindedAt: null },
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

// ---- retroactive clock in / out ------------------------------------------------
const H = 3_600_000;

test('clockIn with `at`: starts in the past (up to 7 days), validated', (t) => {
  const ts = tempStore();
  t.after(ts.cleanup);
  const s = ts.store;
  const now = 100 * H;
  assert.equal(s.clockIn('u1', { at: now + 1 }, now).error, ERR.IN_FUTURE);
  const old = s.clockIn('u1', { at: now - MAX_BACKDATE_MS - 1 }, now);
  assert.equal(old.error, ERR.TOO_OLD);
  assert.equal(s.getOpenSession('u1'), null);
  const r = s.clockIn('u1', { at: now - 2 * H }, now);
  assert.equal(r.ok, true);
  assert.equal(r.session.startedAt, now - 2 * H);
  assert.deepEqual(s.getSegments(r.session.id), [{ kind: 'work', start: now - 2 * H, end: null }]);
  // exactly MAX_BACKDATE_MS back is still allowed
  assert.equal(MAX_BACKDATE_MS, 8 * 24 * H);
  s.clockOut('u1', now);
  assert.equal(s.clockIn('u2', { at: now - MAX_BACKDATE_MS }, now).ok, true);
});

test('clockIn with `at` cannot overlap the previous shift', (t) => {
  const ts = tempStore();
  t.after(ts.cleanup);
  const s = ts.store;
  s.clockIn('u1', {}, 10 * H);
  s.clockOut('u1', 12 * H);
  const r = s.clockIn('u1', { at: 11 * H }, 13 * H);
  assert.deepEqual(r, { ok: false, error: ERR.OVERLAP, limit: 12 * H });
  assert.equal(s.getOpenSession('u1'), null);
  assert.equal(s.clockIn('u1', { at: 12 * H }, 13 * H).ok, true); // touching is fine
  // another user's shift doesn't matter
  s.clockIn('u2', {}, 10 * H); s.clockOut('u2', 14 * H);
  assert.equal(s.clockIn('u3', { at: 11 * H }, 14 * H).ok, true);
});

test('clockOut with `at`: ends in the past, closes a running pause at that time', (t) => {
  const ts = tempStore();
  t.after(ts.cleanup);
  const s = ts.store;
  s.clockIn('u1', {}, 0);
  s.pause('u1', 4 * H);
  const out = s.clockOut('u1', 20 * H, { at: 5 * H });
  assert.equal(out.ok, true);
  assert.equal(out.session.endedAt, 5 * H);
  assert.equal(out.session.status, 'done');
  assert.deepEqual(out.segments, [
    { kind: 'work', start: 0, end: 4 * H },
    { kind: 'pause', start: 4 * H, end: 5 * H },
  ]);
});

test('clockOut with `at` must be after the start of the last segment, else nothing changes', (t) => {
  const ts = tempStore();
  t.after(ts.cleanup);
  const s = ts.store;
  s.clockIn('u1', {}, 1 * H);
  let r = s.clockOut('u1', 10 * H, { at: 1 * H });
  assert.equal(r.error, ERR.BEFORE_SEGMENT);
  assert.equal(r.limit, 1 * H);
  assert.equal(r.kind, 'work');
  assert.equal(r.isFirst, true);
  s.pause('u1', 3 * H);
  r = s.clockOut('u1', 10 * H, { at: 2 * H });
  assert.equal(r.error, ERR.BEFORE_SEGMENT);
  assert.equal(r.kind, 'pause');
  assert.equal(r.limit, 3 * H);
  s.unpause('u1', 4 * H);
  r = s.clockOut('u1', 10 * H, { at: 4 * H });
  assert.equal(r.kind, 'work');
  assert.equal(r.isFirst, false);
  assert.equal(s.clockOut('u1', 10 * H, { at: 11 * H }).error, ERR.IN_FUTURE);
  assert.equal(s.getOpenSession('u1').status, 'active');
  assert.deepEqual(s.getSegments(1).map((x) => x.end), [3 * H, 4 * H, null]);
  assert.equal(s.clockOut('u2', 10 * H, { at: 5 * H }).error, ERR.NOT_IN);
});

// ---- /klok edit ------------------------------------------------------------------
function finishedShift(s, user, start, end, pauses = []) {
  s.clockIn(user, {}, start);
  for (const [a, b] of pauses) { s.pause(user, a); s.unpause(user, b); }
  return s.clockOut(user, end).session;
}

test('editShift moves only the first start and the last end; pauses stay', (t) => {
  const ts = tempStore();
  t.after(ts.cleanup);
  const s = ts.store;
  const sess = finishedShift(s, 'u1', 8 * H, 16 * H, [[12 * H, 13 * H]]);
  const r = s.editShift('u1', sess.id, { start: 7 * H, end: 17 * H }, 20 * H);
  assert.equal(r.ok, true);
  assert.equal(r.session.startedAt, 7 * H);
  assert.equal(r.session.endedAt, 17 * H);
  assert.equal(r.previous.startedAt, 8 * H);
  assert.deepEqual(r.segments, [
    { kind: 'work', start: 7 * H, end: 12 * H },
    { kind: 'pause', start: 12 * H, end: 13 * H },
    { kind: 'work', start: 13 * H, end: 17 * H },
  ]);
  assert.deepEqual(s.getSegments(sess.id), r.segments);
  const r2 = s.editShift('u1', sess.id, { end: 15 * H }, 20 * H); // only the end
  assert.equal(r2.session.startedAt, 7 * H);
  assert.equal(r2.segments.at(-1).end, 15 * H);
});

test('editShift validation leaves the shift untouched', (t) => {
  const ts = tempStore();
  t.after(ts.cleanup);
  const s = ts.store;
  finishedShift(s, 'u1', 2 * H, 4 * H);
  const sess = finishedShift(s, 'u1', 8 * H, 16 * H, [[12 * H, 13 * H]]);
  const before = s.getSegments(sess.id);
  const e = (change, now = 20 * H) => s.editShift('u1', sess.id, change, now);
  assert.deepEqual(e({ start: 12 * H }), { ok: false, error: ERR.START_TOO_LATE, limit: 12 * H, session: sess });
  assert.equal(e({ start: 3 * H }).error, ERR.OVERLAP);
  assert.equal(e({ start: 3 * H }).limit, 4 * H);
  assert.equal(e({ start: 4 * H }).ok, true); // touching the previous shift is fine
  s.editShift('u1', sess.id, { start: 8 * H }, 20 * H);
  assert.equal(e({ end: 13 * H }).error, ERR.END_TOO_EARLY);
  assert.equal(e({ end: 13 * H }).limit, 13 * H);
  assert.equal(e({ end: 21 * H }).error, ERR.IN_FUTURE);
  assert.equal(e({ end: 21 * H }, 21 * H).ok, true); // == now is fine
  s.editShift('u1', sess.id, { end: 16 * H }, 21 * H);
  assert.deepEqual(s.getSegments(sess.id), before);
  assert.equal(s.getSession(sess.id).startedAt, 8 * H);
  assert.equal(s.getSession(sess.id).endedAt, 16 * H);
});

test('editShift: any finished shift, bounded by the previous and the next shift', (t) => {
  const ts = tempStore();
  t.after(ts.cleanup);
  const s = ts.store;
  const a = finishedShift(s, 'u1', 1 * H, 3 * H);
  const b = finishedShift(s, 'u1', 5 * H, 7 * H);
  finishedShift(s, 'u1', 9 * H, 11 * H);
  // editing the middle shift
  assert.deepEqual(s.editShift('u1', b.id, { end: 10 * H }, 20 * H), { ok: false, error: ERR.OVERLAP_NEXT, limit: 9 * H, session: b });
  assert.equal(s.editShift('u1', b.id, { start: 2 * H }, 20 * H).limit, 3 * H);
  assert.equal(s.editShift('u1', b.id, { start: 3 * H, end: 9 * H }, 20 * H).ok, true); // touching both is fine
  // the oldest shift has no previous one
  assert.equal(s.editShift('u1', a.id, { start: 0 }, 20 * H).ok, true);
  assert.equal(s.editShift('u1', a.id, { end: 4 * H }, 20 * H).error, ERR.OVERLAP_NEXT);
});

test('editShift: allowed while another shift is open, but not past its start', (t) => {
  const ts = tempStore();
  t.after(ts.cleanup);
  const s = ts.store;
  const a = finishedShift(s, 'u1', 1 * H, 2 * H);
  s.clockIn('u1', {}, 3 * H);
  assert.equal(s.editShift('u1', a.id, { end: 3.5 * H }, 4 * H).error, ERR.OVERLAP_NEXT);
  assert.equal(s.editShift('u1', a.id, { end: 3 * H }, 4 * H).ok, true);
  // the open shift itself can't be edited
  assert.equal(s.editShift('u1', s.getOpenSession('u1').id, { start: 2.5 * H }, 4 * H).error, ERR.NOT_FOUND);
});

test('editShift single segment: start must stay before the (new) end', (t) => {
  const ts = tempStore();
  t.after(ts.cleanup);
  const s = ts.store;
  const sess = finishedShift(s, 'u1', 8 * H, 10 * H);
  assert.equal(s.editShift('u1', sess.id, { start: 10 * H }, 20 * H).error, ERR.START_TOO_LATE);
  assert.equal(s.editShift('u1', sess.id, { start: 9 * H, end: 9 * H }, 20 * H).error, ERR.START_TOO_LATE);
  assert.equal(s.editShift('u1', sess.id, { end: 8 * H }, 20 * H).error, ERR.END_TOO_EARLY);
  const ok = s.editShift('u1', sess.id, { start: 11 * H, end: 12 * H }, 20 * H);
  assert.deepEqual(ok.segments, [{ kind: 'work', start: 11 * H, end: 12 * H }]);
});

test('editShift refuses unknown shifts and other users\' shifts', (t) => {
  const ts = tempStore();
  t.after(ts.cleanup);
  const s = ts.store;
  assert.equal(s.editShift('u1', 999, { start: 1 }, 10).error, ERR.NOT_FOUND);
  const a = finishedShift(s, 'u1', 1 * H, 2 * H);
  assert.equal(s.editShift('intruder', a.id, { start: 0 }, 5 * H).error, ERR.NOT_FOUND);
  assert.equal(s.getSession(a.id).startedAt, 1 * H);
});

test('listFinishedSessions: newest first, with segments, limited, only finished', (t) => {
  const ts = tempStore();
  t.after(ts.cleanup);
  const s = ts.store;
  for (let i = 0; i < 30; i++) finishedShift(s, 'u1', i * 10 * H, (i * 10 + 1) * H);
  finishedShift(s, 'u2', 0, H);
  s.clockIn('u1', {}, 1000 * H);
  const list = s.listFinishedSessions('u1');
  assert.equal(list.length, 25);
  assert.equal(list[0].session.startedAt, 290 * H);
  assert.equal(list[24].session.startedAt, 50 * H);
  assert.deepEqual(list[0].segments, [{ kind: 'work', start: 290 * H, end: 291 * H }]);
  assert.equal(s.listFinishedSessions('u1', 3).length, 3);
  assert.deepEqual(s.listFinishedSessions('nobody'), []);
});

// ---- reminders & migration -------------------------------------------------------
test('markReminded only succeeds once and survives a restart', (t) => {
  const ts = tempStore();
  t.after(ts.cleanup);
  const { session } = ts.store.clockIn('u1', {}, 0);
  assert.equal(session.remindedAt, null);
  assert.equal(ts.store.markReminded(session.id, 500), true);
  assert.equal(ts.store.markReminded(session.id, 600), false);
  const s2 = ts.reopen();
  t.after(() => s2.close());
  assert.equal(s2.getOpenSession('u1').remindedAt, 500);
  assert.equal(s2.markReminded(session.id, 700), false);
});

test('migration adds reminded_at to a database from an older version', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'klok-mig-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const old = new DatabaseSync(path.join(dir, 'klok.db'));
  old.exec(`
    CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, guild_id TEXT, channel_id TEXT,
      message_id TEXT, started_at INTEGER NOT NULL, ended_at INTEGER,
      status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'done')));
    CREATE TABLE segments (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('work', 'pause')), start_at INTEGER NOT NULL, end_at INTEGER);
    INSERT INTO sessions (user_id, started_at, status) VALUES ('u1', 100, 'active');
    INSERT INTO segments (session_id, kind, start_at) VALUES (1, 'work', 100);
  `);
  old.close();
  const s = openStore({ dataDir: dir });
  t.after(() => s.close());
  const cols = s.db.prepare('PRAGMA table_info(sessions)').all().map((c) => c.name);
  assert.ok(cols.includes('reminded_at'));
  const open = s.getOpenSession('u1');
  assert.equal(open.remindedAt, null);
  assert.equal(open.startedAt, 100);
  assert.equal(s.markReminded(open.id, 200), true);
  s.close();
  const again = openStore({ dataDir: dir }); // migrating twice is a no-op
  assert.equal(again.getOpenSession('u1').remindedAt, 200);
  again.close();
});
