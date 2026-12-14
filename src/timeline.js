// Klok – timeline image renderer (PNG) for a finished work session.
// See CONTRACT.md: renderTimeline({ segments, end, timeZone }) and computeWindow(segments, end).

import { createCanvas, GlobalFonts } from '@napi-rs/canvas';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/** @typedef {{ kind: 'work' | 'pause', start: number, end: number | null }} Segment */

const MIN = 60_000;
const HOUR = 60 * MIN;
const HALF_HOUR = 30 * MIN;
const BASE_WINDOW = 12 * HOUR;
const LONG_PADDING = HOUR;

// ---------------------------------------------------------------------------
// Fonts (bundled so rendering is identical on a fontless Linux server)
// ---------------------------------------------------------------------------
// Registered under two distinct family aliases so the weight selection is
// explicit and never depends on font matching heuristics.
const FONT_REGULAR = 'Klok Sans';
const FONT_BOLD = 'Klok Sans Bold';
const ASSETS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets');
let fontsRegistered = false;

function ensureFonts() {
  if (fontsRegistered) return;
  GlobalFonts.registerFromPath(path.join(ASSETS_DIR, 'DejaVuSans.ttf'), FONT_REGULAR);
  GlobalFonts.registerFromPath(path.join(ASSETS_DIR, 'DejaVuSans-Bold.ttf'), FONT_BOLD);
  fontsRegistered = true;
}

const font = (size, bold = false) => `${size}px "${bold ? FONT_BOLD : FONT_REGULAR}"`;

// ---------------------------------------------------------------------------
// Colors (Discord dark theme friendly)
// ---------------------------------------------------------------------------
const C = {
  card: '#232428',
  cardBorder: '#313338',
  text: '#f2f3f5',
  muted: '#b5bac1',
  faint: '#80848e',
  off: '#4e5058',
  work: '#3ba55d',
  pause: '#ed4245',
  tick: '#6d6f78',
  marker: '#dbdee1',
};

// ---------------------------------------------------------------------------
// Data helpers
// ---------------------------------------------------------------------------

/** Normalise segments: resolve `end: null`, drop empty/invalid ones, sort. */
function normalise(segments, end) {
  return (segments || [])
    .map((s) => ({ kind: s.kind, start: s.start, end: s.end == null ? end : Math.min(s.end, end) }))
    .filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end) && s.end >= s.start)
    .sort((a, b) => a.start - b.start);
}

function shiftBounds(segments, end) {
  const segs = normalise(segments, end);
  const start = segs.length ? Math.min(segs[0].start, end) : end;
  return { start, end: Math.max(start, end) };
}

/**
 * Visible time window for a session.
 * - Shift ≤ 12 h: 12 h window centred on the shift, edges snapped to 30 min
 *   (only if the shift still fits comfortably after snapping).
 * - Shift > 12 h: shift + 1 h padding each side, outer edges snapped to 30 min.
 * @param {Segment[]} segments
 * @param {number} end epoch ms of clock-out
 * @returns {{ from: number, to: number }}
 */
export function computeWindow(segments, end) {
  const shift = shiftBounds(segments, end);
  const dur = shift.end - shift.start;

  if (dur <= BASE_WINDOW) {
    const center = (shift.start + shift.end) / 2;
    const rawFrom = center - BASE_WINDOW / 2;
    const snappedFrom = Math.round(rawFrom / HALF_HOUR) * HALF_HOUR;
    const snappedTo = snappedFrom + BASE_WINDOW;
    // Snapping moves the centre by ≤ 15 min; keep it only if the shift stays
    // inside (a shift close to 12 h would otherwise get cut) – else exact centre.
    if (snappedFrom <= shift.start && snappedTo >= shift.end) {
      return { from: snappedFrom, to: snappedTo };
    }
    return { from: rawFrom, to: rawFrom + BASE_WINDOW };
  }

  return {
    from: Math.floor((shift.start - LONG_PADDING) / HALF_HOUR) * HALF_HOUR,
    to: Math.ceil((shift.end + LONG_PADDING) / HALF_HOUR) * HALF_HOUR,
  };
}

// ---------------------------------------------------------------------------
// Time-zone formatting (all from epoch ms → DST safe)
// ---------------------------------------------------------------------------
const fmtCache = new Map();
function partsFormatter(timeZone) {
  let f = fmtCache.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
      hourCycle: 'h23',
    });
    fmtCache.set(timeZone, f);
  }
  return f;
}

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function localParts(ms, timeZone) {
  const out = {};
  for (const p of partsFormatter(timeZone).formatToParts(new Date(ms))) out[p.type] = p.value;
  return {
    year: Number(out.year),
    month: Number(out.month),
    day: Number(out.day),
    hour: Number(out.hour) % 24,
    minute: Number(out.minute),
    weekday: out.weekday,
  };
}

const pad2 = (n) => String(n).padStart(2, '0');
const hhmm = (p) => `${pad2(p.hour)}:${pad2(p.minute)}`;
const dayMonth = (p) => `${p.day} ${MONTHS_SHORT[p.month - 1]}`;
const dateLong = (p) => `${p.weekday} ${p.day} ${MONTHS_SHORT[p.month - 1]} ${p.year}`;
const sameDay = (a, b) => a.year === b.year && a.month === b.month && a.day === b.day;

function formatDuration(ms) {
  const totalMin = Math.round(ms / MIN);
  if (ms > 0 && totalMin === 0) return '< 1 min';
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h === 0) return `${m} min`;
  if (m === 0) return `${h} h`;
  return `${h} h ${m} min`;
}

/**
 * Whole-hour ticks (local time) inside [from, to], found by scanning epoch ms in
 * 15-minute steps so that DST transitions and :30/:45 offsets are handled.
 */
function hourTicks(from, to, timeZone) {
  const ticks = [];
  const step = 15 * MIN;
  for (let t = Math.ceil(from / step) * step; t <= to; t += step) {
    const p = localParts(t, timeZone);
    if (p.minute === 0) ticks.push({ t, p });
  }
  return ticks;
}

// ---------------------------------------------------------------------------
// Drawing helpers
// ---------------------------------------------------------------------------
function roundRect(ctx, x, y, w, h, r) {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

/** Draw runs of [text, color, bold] right-aligned at x. */
function drawRunsRight(ctx, runs, xRight, y, size) {
  let width = 0;
  for (const [text, , bold] of runs) {
    ctx.font = font(size, bold);
    width += ctx.measureText(text).width;
  }
  let x = xRight - width;
  ctx.textAlign = 'left';
  for (const [text, color, bold] of runs) {
    ctx.font = font(size, bold);
    ctx.fillStyle = color;
    ctx.fillText(text, x, y);
    x += ctx.measureText(text).width;
  }
}

// ---------------------------------------------------------------------------
// Renderer
// ---------------------------------------------------------------------------
const W = 1000;
const H = 240;
const SCALE = 2;

/**
 * Render the session timeline as a PNG.
 * @param {{ segments: Segment[], end: number, timeZone?: string }} opts
 * @returns {Promise<Buffer>}
 */
export async function renderTimeline({ segments, end, timeZone, title = 'Shift timeline' }) {
  ensureFonts();
  const tz = timeZone || process.env.TZ_NAME || 'Europe/Bratislava';
  const segs = normalise(segments, end);
  const shift = shiftBounds(segments, end);
  const { from, to } = computeWindow(segments, end);

  let workMs = 0;
  let pauseMs = 0;
  for (const s of segs) {
    if (s.kind === 'pause') pauseMs += s.end - s.start;
    else workMs += s.end - s.start;
  }

  const canvas = createCanvas(W * SCALE, H * SCALE);
  const ctx = canvas.getContext('2d');
  ctx.scale(SCALE, SCALE);
  ctx.textBaseline = 'alphabetic';

  // Card background (transparent rounded corners blend with the embed).
  roundRect(ctx, 0.5, 0.5, W - 1, H - 1, 14);
  ctx.fillStyle = C.card;
  ctx.fill();
  ctx.lineWidth = 1;
  ctx.strokeStyle = C.cardBorder;
  ctx.stroke();

  const PAD = 40;
  const barX = PAD;
  const barW = W - 2 * PAD;
  const barY = 112;
  const barH = 34;
  const xOf = (t) => barX + ((t - from) / (to - from)) * barW;

  // --- Title row ----------------------------------------------------------
  const startP = localParts(shift.start, tz);
  const endP = localParts(shift.end, tz);
  ctx.textAlign = 'left';
  ctx.fillStyle = C.text;
  ctx.font = font(20, true);
  ctx.fillText(title, PAD, 40);

  const range = sameDay(startP, endP)
    ? `${dateLong(startP)}  ·  ${hhmm(startP)} – ${hhmm(endP)}`
    : `${dateLong(startP)} ${hhmm(startP)} – ${dateLong(endP)} ${hhmm(endP)}`;
  ctx.font = font(13);
  ctx.fillStyle = C.muted;
  ctx.fillText(range, PAD, 62);

  drawRunsRight(
    ctx,
    [
      ['Work ', C.muted, false],
      [formatDuration(workMs), C.text, true],
      ['   ·   ', C.faint, false],
      ['Pause ', C.muted, false],
      [formatDuration(pauseMs), C.text, true],
    ],
    W - PAD,
    40,
    16,
  );
  ctx.font = font(13);
  ctx.fillStyle = C.faint;
  ctx.textAlign = 'right';
  // Work + pause (not end − start), so gaps between several shifts of a day are not counted.
  ctx.fillText(`Total ${formatDuration(workMs + pauseMs)}`, W - PAD, 62);

  // --- Bar ----------------------------------------------------------------
  ctx.save();
  roundRect(ctx, barX, barY, barW, barH, 9);
  ctx.fillStyle = C.off;
  ctx.fill();
  ctx.clip();

  const MIN_W = 2.5;
  const drawSeg = (s, color) => {
    let x1 = xOf(s.start);
    let x2 = xOf(s.end);
    if (x2 - x1 < MIN_W) {
      const mid = (x1 + x2) / 2;
      x1 = mid - MIN_W / 2;
      x2 = mid + MIN_W / 2;
    }
    ctx.fillStyle = color;
    ctx.fillRect(x1, barY, x2 - x1, barH);
  };
  // Work first, pauses on top so even tiny pauses stay visible.
  for (const s of segs) if (s.kind !== 'pause') drawSeg(s, C.work);
  for (const s of segs) if (s.kind === 'pause') drawSeg(s, C.pause);

  // Subtle hour grid lines inside the bar.
  const ticks = hourTicks(from, to, tz);
  ctx.fillStyle = 'rgba(0,0,0,0.13)';
  for (const { t } of ticks) {
    const x = xOf(t);
    if (x > barX + 2 && x < barX + barW - 2) ctx.fillRect(Math.round(x * 2) / 2 - 0.5, barY, 1, barH);
  }
  ctx.restore();

  // --- Hour ticks & labels ------------------------------------------------
  const windowHours = (to - from) / HOUR;
  const labelStep = [1, 2, 3, 4, 6].find((s) => windowHours / s <= 14) ?? 6;
  const tickTop = barY + barH + 4;
  let lastLabelRight = -Infinity;
  for (const { t, p } of ticks) {
    const x = xOf(t);
    const major = p.hour % labelStep === 0;
    const isMidnight = p.hour === 0;
    ctx.fillStyle = major ? C.tick : 'rgba(109,111,120,0.55)';
    ctx.fillRect(Math.round(x * 2) / 2 - 0.5, tickTop, 1, major ? 7 : 4);
    if (!major) continue;

    const label = hhmm(p);
    ctx.font = font(12, isMidnight);
    const w = ctx.measureText(label).width;
    let lx = x;
    lx = Math.max(w / 2 + 8, Math.min(W - w / 2 - 8, lx));
    if (lx - w / 2 < lastLabelRight + 6) continue; // never overlap (e.g. DST fall-back)
    lastLabelRight = lx + w / 2;
    ctx.textAlign = 'center';
    ctx.fillStyle = isMidnight ? C.text : C.muted;
    ctx.fillText(label, lx, tickTop + 23);
    if (isMidnight) {
      ctx.font = font(11);
      ctx.fillStyle = C.faint;
      ctx.fillText(dayMonth(p), lx, tickTop + 39);
    }
  }

  // --- Clock-in / clock-out markers ----------------------------------------
  const inX = xOf(shift.start);
  const outX = xOf(shift.end);
  const labelY = barY - 16;
  const drawMarker = (x) => {
    ctx.fillStyle = C.marker;
    ctx.beginPath();
    ctx.moveTo(x - 4.5, barY - 9);
    ctx.lineTo(x + 4.5, barY - 9);
    ctx.lineTo(x, barY - 3);
    ctx.closePath();
    ctx.fill();
  };
  drawMarker(inX);
  if (outX - inX > 9) drawMarker(outX); // very short shift → one marker

  const measureLabel = (title, time) => {
    ctx.font = font(12);
    const tw = ctx.measureText(title).width;
    ctx.font = font(12, true);
    return { tw, width: tw + ctx.measureText(time).width };
  };
  const drawLabelAt = (title, time, x0) => {
    const { tw } = measureLabel(title, time);
    ctx.textAlign = 'left';
    ctx.font = font(12);
    ctx.fillStyle = C.muted;
    ctx.fillText(title, x0, labelY);
    ctx.font = font(12, true);
    ctx.fillStyle = C.text;
    ctx.fillText(time, x0 + tw, labelY);
  };
  const minX = PAD - 12;
  const maxX = W - PAD + 12;
  const inTxt = ['Clock in ', hhmm(startP)];
  const outTxt = ['Clock out ', hhmm(endP)];
  const inW = measureLabel(...inTxt).width;
  const outW = measureLabel(...outTxt).width;
  // Clock-in label extends to the left of its marker, clock-out label to the
  // right, so they never collide; clamp to the card and keep a gap if clamped.
  const GAP = 14;
  let inX0 = Math.max(minX, inX + 6 - inW);
  let outX0 = Math.min(maxX - outW, outX - 6);
  if (outX0 < inX0 + inW + GAP) {
    if (inX0 === minX) outX0 = inX0 + inW + GAP;
    else inX0 = outX0 - GAP - inW;
  }
  drawLabelAt(...inTxt, inX0);
  drawLabelAt(...outTxt, outX0);

  // --- Legend ---------------------------------------------------------------
  const legendY = H - 22;
  let lx = PAD;
  ctx.textAlign = 'left';
  for (const [label, color] of [
    ['Work', C.work],
    ['Pause', C.pause],
    ['Off work', C.off],
  ]) {
    roundRect(ctx, lx, legendY - 10, 12, 12, 3);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.font = font(12);
    ctx.fillStyle = C.muted;
    ctx.fillText(label, lx + 18, legendY);
    lx += 18 + ctx.measureText(label).width + 22;
  }

  ctx.textAlign = 'right';
  ctx.font = font(11);
  ctx.fillStyle = C.faint;
  ctx.fillText(tz, W - PAD, legendY);

  return canvas.encode('png');
}
