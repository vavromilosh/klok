import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeWindow, renderTimeline } from '../src/timeline.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const HALF_HOUR = 30 * MIN;
// Local Bratislava winter time (UTC+1) → epoch ms.
const at = (y, mo, d, h, mi = 0) => Date.UTC(y, mo - 1, d, h - 1, mi);
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function segs(...times) {
  const out = [];
  for (let i = 0; i < times.length - 1; i++) {
    out.push({ kind: i % 2 ? 'pause' : 'work', start: times[i], end: times[i + 1] });
  }
  return out;
}

const center = (a, b) => (a + b) / 2;

test('computeWindow: normal shift → 12 h window centred and snapped to 30 min', () => {
  const s = at(2026, 12, 14, 8, 0);
  const e = at(2026, 12, 14, 16, 0);
  const { from, to } = computeWindow(segs(s, at(2026, 12, 14, 12), at(2026, 12, 14, 12, 30), e), e);
  assert.equal(to - from, 12 * HOUR);
  assert.equal(from, at(2026, 12, 14, 6, 0));
  assert.equal(to, at(2026, 12, 14, 18, 0));
});

test('computeWindow: odd times stay centred within 15 min after snapping', () => {
  const s = at(2026, 12, 14, 8, 2);
  const e = at(2026, 12, 14, 16, 14);
  const { from, to } = computeWindow(segs(s, e), e);
  assert.equal(to - from, 12 * HOUR);
  assert.equal(from % HALF_HOUR, 0);
  assert.ok(Math.abs(center(from, to) - center(s, e)) <= 15 * MIN);
  assert.ok(from <= s && to >= e);
});

test('computeWindow: very short shift (3 min) → 12 h window around it', () => {
  const s = at(2026, 12, 14, 13, 7);
  const e = at(2026, 12, 14, 13, 10);
  const { from, to } = computeWindow(segs(s, e), e);
  assert.equal(to - from, 12 * HOUR);
  assert.ok(from <= s && to >= e);
  assert.ok(Math.abs(center(from, to) - center(s, e)) <= 15 * MIN);
});

test('computeWindow: shift of almost 12 h is never cut by snapping', () => {
  const s = at(2026, 12, 14, 6, 10);
  const e = at(2026, 12, 14, 18, 0); // 11 h 50 min
  const { from, to } = computeWindow(segs(s, e), e);
  assert.equal(to - from, 12 * HOUR);
  assert.ok(from <= s && to >= e);
});

test('computeWindow: long shift (14 h) → shift + 1 h padding each side', () => {
  const s = at(2026, 12, 14, 6, 0);
  const e = at(2026, 12, 14, 20, 0);
  const { from, to } = computeWindow(segs(s, at(2026, 12, 14, 11), at(2026, 12, 14, 11, 30), e), e);
  assert.equal(from, s - HOUR);
  assert.equal(to, e + HOUR);
});

test('computeWindow: long shift with odd times → padding ≥ 1 h, edges on 30 min', () => {
  const s = at(2026, 12, 14, 5, 45);
  const e = at(2026, 12, 14, 19, 50);
  const { from, to } = computeWindow(segs(s, e), e);
  assert.ok(s - from >= HOUR && s - from < HOUR + HALF_HOUR);
  assert.ok(to - e >= HOUR && to - e < HOUR + HALF_HOUR);
  assert.equal(from % HALF_HOUR, 0);
  assert.equal(to % HALF_HOUR, 0);
});

test('computeWindow: shift crossing midnight', () => {
  const s = at(2026, 12, 14, 22, 0);
  const e = at(2026, 12, 15, 6, 0);
  const { from, to } = computeWindow(segs(s, at(2026, 12, 15, 1), at(2026, 12, 15, 1, 30), e), e);
  assert.equal(from, at(2026, 12, 14, 20, 0));
  assert.equal(to, at(2026, 12, 15, 8, 0));
});

test('computeWindow: running segment (end null) is treated as clock-out', () => {
  const s = at(2026, 12, 14, 9, 0);
  const e = at(2026, 12, 14, 13, 0);
  const { from, to } = computeWindow([{ kind: 'work', start: s, end: null }], e);
  assert.equal(from, at(2026, 12, 14, 5, 0));
  assert.equal(to, at(2026, 12, 14, 17, 0));
});

test('renderTimeline returns a PNG buffer', async () => {
  const s = at(2026, 12, 14, 8, 2);
  const e = at(2026, 12, 14, 16, 14);
  const segments = segs(s, at(2026, 12, 14, 10, 30), at(2026, 12, 14, 10, 45), at(2026, 12, 14, 12, 30), at(2026, 12, 14, 12, 40), e);
  const png = await renderTimeline({ segments, end: e, timeZone: 'Europe/Bratislava' });
  assert.ok(Buffer.isBuffer(png));
  assert.deepEqual(png.subarray(0, 8), PNG_SIG);
  assert.ok(png.length < 300 * 1024, `PNG too large: ${png.length} B`);
});

test('renderTimeline handles edge cases (short, long, midnight, DST, running, empty)', async () => {
  const cases = [
    { segments: segs(at(2026, 12, 14, 13, 7), at(2026, 12, 14, 13, 10)), end: at(2026, 12, 14, 13, 10) },
    { segments: segs(at(2026, 12, 14, 5, 0), at(2026, 12, 15, 5, 0)), end: at(2026, 12, 15, 5, 0) },
    { segments: segs(at(2026, 12, 14, 22), at(2026, 12, 15, 6)), end: at(2026, 12, 15, 6) },
    // DST fall-back night 24./25. 10. 2026
    { segments: segs(Date.UTC(2026, 9, 24, 20), Date.UTC(2026, 9, 25, 4)), end: Date.UTC(2026, 9, 25, 4) },
    { segments: [{ kind: 'work', start: at(2026, 12, 14, 9), end: null }], end: at(2026, 12, 14, 11) },
    { segments: [], end: at(2026, 12, 14, 11) },
  ];
  for (const c of cases) {
    const png = await renderTimeline({ ...c, timeZone: 'Europe/Bratislava' });
    assert.deepEqual(png.subarray(0, 8), PNG_SIG);
  }
});
