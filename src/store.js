// Persistence on node:sqlite. All state transitions are validated and run in
// a transaction, so they are atomic (and synchronous – no await in between).
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     TEXT    NOT NULL,
  guild_id    TEXT,
  channel_id  TEXT,
  message_id  TEXT,
  started_at  INTEGER NOT NULL,
  ended_at    INTEGER,
  status      TEXT    NOT NULL CHECK (status IN ('active', 'paused', 'done')),
  reminded_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS sessions_one_open_per_user ON sessions (user_id) WHERE status <> 'done';
CREATE INDEX IF NOT EXISTS sessions_user_started ON sessions (user_id, started_at);

CREATE TABLE IF NOT EXISTS segments (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id  INTEGER NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
  kind        TEXT    NOT NULL CHECK (kind IN ('work', 'pause')),
  start_at    INTEGER NOT NULL,
  end_at      INTEGER
);
CREATE INDEX IF NOT EXISTS segments_session ON segments (session_id, start_at);
`;

/** Error codes returned by state transitions (mapped to user-facing text in commands.js). */
export const ERR = Object.freeze({
  ALREADY_IN: 'already_in',
  NOT_IN: 'not_in',
  ALREADY_PAUSED: 'already_paused',
  NOT_PAUSED: 'not_paused',
  // retroactive clock in / out
  IN_FUTURE: 'in_future',
  TOO_OLD: 'too_old',
  OVERLAP: 'overlap',
  BEFORE_SEGMENT: 'before_segment',
  // /klok edit
  NOT_FOUND: 'not_found',
  START_TOO_LATE: 'start_too_late',
  END_TOO_EARLY: 'end_too_early',
  OVERLAP_NEXT: 'overlap_next',
});

/** How far back `/klok in date: time:` may start a shift. */
// 8 × 24 h, so every day offered in the date list (today + the previous 7 days) works at any time of day.
export const MAX_BACKDATE_MS = 8 * 24 * 60 * 60 * 1000;

/** Add columns that newer versions need to databases created by older versions. */
function migrate(db) {
  const cols = new Set(db.prepare('PRAGMA table_info(sessions)').all().map((c) => c.name));
  if (!cols.has('reminded_at')) db.exec('ALTER TABLE sessions ADD COLUMN reminded_at INTEGER');
}

function rowToSession(r) {
  if (!r) return null;
  return {
    id: Number(r.id),
    userId: r.user_id,
    guildId: r.guild_id,
    channelId: r.channel_id,
    messageId: r.message_id,
    startedAt: Number(r.started_at),
    endedAt: r.ended_at === null ? null : Number(r.ended_at),
    status: r.status,
    remindedAt: r.reminded_at == null ? null : Number(r.reminded_at),
  };
}

function rowToSegment(r) {
  return { kind: r.kind, start: Number(r.start_at), end: r.end_at === null ? null : Number(r.end_at) };
}

/**
 * @param {{ dataDir?: string, filename?: string }} [opts]
 */
export function openStore({ dataDir = process.env.DATA_DIR || './data', filename = 'klok.db' } = {}) {
  mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, filename);
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  migrate(db);

  const q = {
    openByUser: db.prepare(`SELECT * FROM sessions WHERE user_id = ? AND status <> 'done'`),
    byId: db.prepare(`SELECT * FROM sessions WHERE id = ?`),
    allOpen: db.prepare(`SELECT * FROM sessions WHERE status <> 'done' ORDER BY id`),
    insertSession: db.prepare(
      `INSERT INTO sessions (user_id, guild_id, channel_id, started_at, status) VALUES (?, ?, ?, ?, 'active')`,
    ),
    recentFinished: db.prepare(
      `SELECT * FROM sessions WHERE user_id = ? AND status = 'done' ORDER BY started_at DESC, id DESC LIMIT ?`,
    ),
    latestEndExcept: db.prepare(`SELECT MAX(ended_at) AS e FROM sessions WHERE user_id = ? AND status = 'done' AND id <> ?`),
    prevEnd: db.prepare(
      `SELECT MAX(ended_at) AS e FROM sessions WHERE user_id = ? AND status = 'done' AND id <> ? AND started_at < ?`,
    ),
    nextStart: db.prepare(`SELECT MIN(started_at) AS s FROM sessions WHERE user_id = ? AND id <> ? AND started_at > ?`),
    setSegmentStart: db.prepare(`UPDATE segments SET start_at = ? WHERE id = ?`),
    setTimes: db.prepare(`UPDATE sessions SET started_at = ?, ended_at = ? WHERE id = ?`),
    markReminded: db.prepare(`UPDATE sessions SET reminded_at = ? WHERE id = ? AND reminded_at IS NULL AND status <> 'done'`),
    setStatus: db.prepare(`UPDATE sessions SET status = ? WHERE id = ?`),
    endSession: db.prepare(`UPDATE sessions SET status = 'done', ended_at = ? WHERE id = ?`),
    setMessage: db.prepare(`UPDATE sessions SET channel_id = ?, message_id = ? WHERE id = ?`),
    clearMessage: db.prepare(`UPDATE sessions SET message_id = NULL WHERE id = ?`),
    deleteSession: db.prepare(`DELETE FROM sessions WHERE id = ?`),
    segments: db.prepare(`SELECT * FROM segments WHERE session_id = ? ORDER BY start_at, id`),
    lastSegment: db.prepare(`SELECT * FROM segments WHERE session_id = ? ORDER BY start_at DESC, id DESC LIMIT 1`),
    insertSegment: db.prepare(`INSERT INTO segments (session_id, kind, start_at, end_at) VALUES (?, ?, ?, NULL)`),
    closeSegment: db.prepare(`UPDATE segments SET end_at = ? WHERE id = ?`),
    userSessionsOverlapping: db.prepare(
      `SELECT * FROM sessions WHERE user_id = ? AND started_at < ? AND (ended_at IS NULL OR ended_at >= ?) ORDER BY started_at`,
    ),
  };

  let closed = false;

  function tx(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  /** Close the running segment at `now` (never before its start); returns the effective time used. */
  function closeOpenSegment(sessionId, now) {
    const last = q.lastSegment.get(sessionId);
    if (!last || last.end_at !== null) return now;
    const at = Math.max(now, Number(last.start_at));
    q.closeSegment.run(at, last.id);
    return at;
  }

  /** `now` clamped so it is never before the start of the running segment (clock skew guard). */
  function clampNow(sessionId, now) {
    const last = q.lastSegment.get(sessionId);
    return last ? Math.max(now, Number(last.start_at)) : now;
  }

  const store = {
    db,
    path: dbPath,

    getOpenSession(userId) {
      return rowToSession(q.openByUser.get(userId));
    },

    getSession(id) {
      return rowToSession(q.byId.get(id));
    },

    listOpenSessions() {
      return q.allOpen.all().map(rowToSession);
    },

    getSegments(sessionId) {
      return q.segments.all(sessionId).map(rowToSegment);
    },

    /**
     * Start a shift at `now`, or retroactively at `at` (<= now, at most MAX_BACKDATE_MS ago,
     * not before the end of the user's previous shift).
     * @returns {{ ok: true, session } | { ok: false, error: string, session?, limit? }}
     */
    clockIn(userId, { guildId = null, channelId = null, at = null } = {}, now) {
      return tx(() => {
        const existing = rowToSession(q.openByUser.get(userId));
        if (existing) return { ok: false, error: ERR.ALREADY_IN, session: existing };
        let start = now;
        if (at !== null && at !== undefined) {
          if (at > now) return { ok: false, error: ERR.IN_FUTURE };
          if (now - at > MAX_BACKDATE_MS) return { ok: false, error: ERR.TOO_OLD, limit: now - MAX_BACKDATE_MS };
          const prevEnd = q.latestEndExcept.get(userId, -1)?.e;
          if (prevEnd !== null && prevEnd !== undefined && at < Number(prevEnd)) {
            return { ok: false, error: ERR.OVERLAP, limit: Number(prevEnd) };
          }
          start = at;
        }
        const { lastInsertRowid } = q.insertSession.run(userId, guildId, channelId, start);
        const id = Number(lastInsertRowid);
        q.insertSegment.run(id, 'work', start);
        return { ok: true, session: rowToSession(q.byId.get(id)) };
      });
    },

    pause(userId, now) {
      return tx(() => {
        const s = rowToSession(q.openByUser.get(userId));
        if (!s) return { ok: false, error: ERR.NOT_IN };
        if (s.status === 'paused') return { ok: false, error: ERR.ALREADY_PAUSED, session: s };
        const at = closeOpenSegment(s.id, now);
        q.insertSegment.run(s.id, 'pause', at);
        q.setStatus.run('paused', s.id);
        return { ok: true, session: rowToSession(q.byId.get(s.id)), at };
      });
    },

    unpause(userId, now) {
      return tx(() => {
        const s = rowToSession(q.openByUser.get(userId));
        if (!s) return { ok: false, error: ERR.NOT_IN };
        if (s.status !== 'paused') return { ok: false, error: ERR.NOT_PAUSED, session: s };
        const at = closeOpenSegment(s.id, now);
        q.insertSegment.run(s.id, 'work', at);
        q.setStatus.run('active', s.id);
        return { ok: true, session: rowToSession(q.byId.get(s.id)), at };
      });
    },

    /**
     * Clock out at `now`, or retroactively at `opts.at` (<= now and strictly after the start of the
     * last segment). A running pause is closed at the same time.
     */
    clockOut(userId, now, { at: requested = null } = {}) {
      return tx(() => {
        const s = rowToSession(q.openByUser.get(userId));
        if (!s) return { ok: false, error: ERR.NOT_IN };
        let at;
        if (requested !== null && requested !== undefined) {
          const last = q.lastSegment.get(s.id);
          const lastStart = last ? Number(last.start_at) : s.startedAt;
          if (requested > now) return { ok: false, error: ERR.IN_FUTURE, session: s };
          if (requested <= lastStart) {
            return { ok: false, error: ERR.BEFORE_SEGMENT, session: s, limit: lastStart, kind: last?.kind ?? 'work', isFirst: lastStart === s.startedAt };
          }
          at = requested;
        } else {
          at = Math.max(clampNow(s.id, now), s.startedAt);
        }
        closeOpenSegment(s.id, at);
        q.endSession.run(at, s.id);
        return { ok: true, session: rowToSession(q.byId.get(s.id)), segments: q.segments.all(s.id).map(rowToSegment) };
      });
    },

    /**
     * The user's most recent finished shifts, newest first, each with its segments.
     * @returns {{ session, segments }[]}
     */
    listFinishedSessions(userId, limit = 25) {
      return q.recentFinished.all(userId, limit).map((r) => {
        const session = rowToSession(r);
        return { session, segments: store.getSegments(session.id) };
      });
    },

    /**
     * Move the start and/or end of one of the user's finished shifts. Only the first segment's
     * start and the last segment's end change; pauses inside stay. Validated and atomic:
     * no empty/negative segment, end <= now, no overlap with the shifts before and after
     * (including an open shift).
     * @param {{ start?: number | null, end?: number | null }} change
     */
    editShift(userId, sessionId, { start = null, end = null }, now) {
      return tx(() => {
        const s = rowToSession(q.byId.get(sessionId));
        if (!s || s.userId !== userId || s.status !== 'done') return { ok: false, error: ERR.NOT_FOUND };
        const segs = q.segments.all(s.id);
        if (!segs.length) return { ok: false, error: ERR.NOT_FOUND };
        const first = segs[0];
        const last = segs.at(-1);
        const newStart = start ?? Number(first.start_at);
        const newEnd = end ?? Number(last.end_at ?? s.endedAt);
        const firstEnd = segs.length === 1 ? newEnd : Number(first.end_at);
        const lastStart = segs.length === 1 ? newStart : Number(last.start_at);
        if (start !== null) {
          if (newStart >= firstEnd) return { ok: false, error: ERR.START_TOO_LATE, limit: firstEnd, session: s };
          const prevEnd = q.prevEnd.get(userId, s.id, s.startedAt)?.e;
          if (prevEnd !== null && prevEnd !== undefined && newStart < Number(prevEnd)) {
            return { ok: false, error: ERR.OVERLAP, limit: Number(prevEnd), session: s };
          }
        }
        if (end !== null) {
          if (newEnd > now) return { ok: false, error: ERR.IN_FUTURE, session: s };
          if (newEnd <= lastStart) return { ok: false, error: ERR.END_TOO_EARLY, limit: lastStart, session: s };
          const nextStart = q.nextStart.get(userId, s.id, s.startedAt)?.s;
          if (nextStart !== null && nextStart !== undefined && newEnd > Number(nextStart)) {
            return { ok: false, error: ERR.OVERLAP_NEXT, limit: Number(nextStart), session: s };
          }
        }
        q.setSegmentStart.run(newStart, first.id);
        q.closeSegment.run(newEnd, last.id);
        q.setTimes.run(newStart, newEnd, s.id);
        const segments = q.segments.all(s.id).map(rowToSegment);
        // Defensive: never commit an inconsistent shift.
        for (const seg of segments) {
          if (seg.end === null || seg.end <= seg.start) throw new Error(`editShift produced an invalid segment in session #${s.id}`);
        }
        return { ok: true, session: rowToSession(q.byId.get(s.id)), segments, previous: s };
      });
    },

    /**
     * Record that the long-shift reminder was sent. Returns true only for the first caller,
     * so a reminder is never sent twice (even across restarts).
     */
    markReminded(sessionId, at) {
      return Number(q.markReminded.run(at, sessionId).changes) > 0;
    },

    setMessage(sessionId, channelId, messageId) {
      q.setMessage.run(channelId, messageId, sessionId);
    },

    /** Stop live updates for a session (e.g. its message was deleted). */
    clearMessage(sessionId) {
      q.clearMessage.run(sessionId);
    },

    deleteSession(sessionId) {
      q.deleteSession.run(sessionId);
    },

    /**
     * Sessions of a user overlapping [from, to), each with its segments.
     * @returns {{ session, startedAt: number, segments }[]}
     */
    sessionsOverlapping(userId, from, to) {
      return q.userSessionsOverlapping.all(userId, to, from).map((r) => {
        const session = rowToSession(r);
        return { session, startedAt: session.startedAt, segments: store.getSegments(session.id) };
      });
    },

    close() {
      if (closed) return;
      closed = true;
      db.close();
    },
  };
  return store;
}
