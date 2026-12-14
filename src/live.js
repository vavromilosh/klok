// Keeps the public "live" message of every open session up to date.
// One interval for all sessions; edits go through the channel (bot token),
// not the interaction token, which expires after 15 minutes.
import { buildLivePayload, buildReminderText, isLongShift } from './format.js';
import { HOUR } from './session.js';

export const DEFAULT_REMIND_AFTER_HOURS = 10;

/**
 * REMIND_AFTER_HOURS → milliseconds. Empty/undefined → default (10 h); "0" → 0 (disabled).
 * Decimals are allowed ("1.5"). Returns null for anything invalid (negative, not a number).
 */
export function parseRemindAfterHours(value) {
  const s = String(value ?? '').trim();
  if (s === '') return DEFAULT_REMIND_AFTER_HOURS * HOUR;
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  return Math.round(Number(s) * HOUR);
}

// Discord API error codes after which retrying makes no sense.
const PERMANENT_ERROR_CODES = new Set([
  10003, // Unknown Channel
  10008, // Unknown Message
  50001, // Missing Access
  50005, // Cannot edit a message authored by another user
  50013, // Missing Permissions
]);

export function isPermanentEditError(err) {
  return PERMANENT_ERROR_CODES.has(Number(err?.code)) || err?.status === 404 || err?.status === 403;
}

/**
 * @param {{
 *   client: { channels: { fetch(id: string): Promise<any> }, users?: { fetch(id: string): Promise<any> } },
 *   store: ReturnType<import('./store.js').openStore>,
 *   timeZone: string,
 *   intervalMs?: number,
 *   remindAfterMs?: number, // DM the owner once a shift is open this long; 0 = off
 *   now?: () => number,
 *   logger?: Pick<Console, 'log' | 'warn' | 'error'>,
 * }} deps
 */
export function createLiveUpdater({
  client,
  store,
  timeZone,
  intervalMs = 60_000,
  remindAfterMs = 0,
  now = Date.now,
  logger = console,
}) {
  let timer = null;
  let ticking = false;
  /** Per-session promise chains so edits of one message never overtake each other. */
  const chains = new Map();

  async function doUpdate(sessionId) {
    // Read fresh state at execution time, so a queued edit never shows stale data.
    const session = store.getSession(sessionId);
    if (!session || !session.channelId || !session.messageId) return false;
    const segments = store.getSegments(sessionId);
    const done = session.status === 'done';
    try {
      const channel = await client.channels.fetch(session.channelId);
      if (!channel || !channel.messages) throw Object.assign(new Error('Channel not available'), { code: 10003 });
      if (done) {
        // Finished shift: the live message disappears; the public summary replaces it.
        await channel.messages.delete(session.messageId);
        store.clearMessage(sessionId);
      } else {
        await channel.messages.edit(session.messageId, buildLivePayload(session, segments, now(), timeZone, { remindAfterMs }));
      }
      return true;
    } catch (err) {
      if (isPermanentEditError(err)) {
        logger.warn(
          `[live] The message of session #${sessionId} cannot be edited (${err.code ?? err.status ?? err.message}); disabling live updates for it.`,
        );
        try {
          store.clearMessage(sessionId);
        } catch (e) {
          logger.error('[live] clearMessage failed:', e);
        }
      } else {
        logger.warn(`[live] Editing the message of session #${sessionId} failed, will retry later:`, err?.message ?? err);
      }
      return false;
    }
  }

  /**
   * Re-render the message of one session right now (serialized per session).
   * Never rejects. Open session → edit embed + buttons; finished session → delete the live message.
   */
  function update(sessionId) {
    const prev = chains.get(sessionId) ?? Promise.resolve();
    const next = prev.then(() => doUpdate(sessionId)).catch((err) => {
      logger.error(`[live] Unexpected error while updating session #${sessionId}:`, err);
      return false;
    });
    chains.set(sessionId, next);
    next.finally(() => {
      if (chains.get(sessionId) === next) chains.delete(sessionId);
    });
    return next;
  }

  /**
   * Send the one-time "still working?" DM if the shift has been open too long. Never rejects.
   * The reminder is marked as sent *before* sending, so it goes out at most once – also when
   * the DM fails (DMs closed) or the bot restarts.
   */
  async function remindIfDue(session) {
    try {
      const t = now();
      if (session.remindedAt !== null && session.remindedAt !== undefined) return false;
      if (!isLongShift(session, t, remindAfterMs)) return false;
      if (!store.markReminded(session.id, t)) return false; // someone else already did
      try {
        const user = await client.users.fetch(session.userId);
        await user.send({ content: buildReminderText(session, t, timeZone), allowedMentions: { parse: [] } });
        logger.log(`[remind] Sent the long-shift reminder for session #${session.id}.`);
        return true;
      } catch (err) {
        logger.warn(
          `[remind] Could not DM user ${session.userId} about session #${session.id} (${err?.code ?? err?.message ?? err}); not retrying.`,
        );
        return false;
      }
    } catch (err) {
      logger.error(`[remind] Unexpected error for session #${session.id}:`, err);
      return false;
    }
  }

  /** Send due reminders and update every open session that has a live message. Never rejects. */
  async function tick() {
    if (ticking) return; // previous round still running (slow API) – skip
    ticking = true;
    try {
      let open;
      try {
        open = store.listOpenSessions();
      } catch (err) {
        logger.error('[live] Loading open sessions failed:', err);
        return;
      }
      for (const s of open) {
        if (remindAfterMs > 0) await remindIfDue(s);
        if (s.channelId && s.messageId) await update(s.id);
      }
    } finally {
      ticking = false;
    }
  }

  return {
    update,
    tick,
    remindIfDue,
    /** Start the interval and immediately refresh open sessions (resume after restart). */
    start() {
      if (timer) return;
      timer = setInterval(() => void tick(), intervalMs);
      timer.unref?.();
      void tick();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
    /** Wait for in-flight edits (used on shutdown and in tests). */
    async idle() {
      await Promise.all([...chains.values()]);
    },
  };
}
