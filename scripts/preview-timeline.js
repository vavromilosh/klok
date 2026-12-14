// Render sample timelines to PNG files for visual inspection.
// Usage: node scripts/preview-timeline.js [outDir]   (default: ./previews)
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { renderTimeline } from '../src/timeline.js';

const outDir = path.resolve(process.argv[2] || 'previews');
const timeZone = 'Europe/Bratislava';

// Local Bratislava time → epoch ms (offset given explicitly: +1 winter, +2 summer).
const at = (y, mo, d, h, mi, offsetH = 1) => Date.UTC(y, mo - 1, d, h - offsetH, mi);

/** Build contiguous segments from a list of boundary times, alternating work/pause. */
function build(times) {
  const segs = [];
  for (let i = 0; i < times.length - 1; i++) {
    segs.push({ kind: i % 2 === 0 ? 'work' : 'pause', start: times[i], end: times[i + 1] });
  }
  return { segments: segs, end: times[times.length - 1] };
}

const scenarios = {
  'normal-day': build([
    at(2026, 12, 14, 8, 2),
    at(2026, 12, 14, 10, 30),
    at(2026, 12, 14, 10, 45),
    at(2026, 12, 14, 12, 30),
    at(2026, 12, 14, 12, 40),
    at(2026, 12, 14, 16, 14),
  ]),
  'short-shift': build([at(2026, 12, 14, 13, 7), at(2026, 12, 14, 13, 10)]),
  'long-14h': build([
    at(2026, 12, 14, 5, 45),
    at(2026, 12, 14, 11, 0),
    at(2026, 12, 14, 11, 40),
    at(2026, 12, 14, 15, 0),
    at(2026, 12, 14, 15, 5),
    at(2026, 12, 14, 19, 45),
  ]),
  'over-midnight': build([
    at(2026, 12, 14, 21, 50),
    at(2026, 12, 15, 1, 15),
    at(2026, 12, 15, 1, 45),
    at(2026, 12, 15, 6, 20),
  ]),
  // DST end (25 Oct 2026, 03:00 CEST → 02:00 CET): 02:00 occurs twice.
  'dst-fallback': build([
    at(2026, 10, 24, 22, 0, 2),
    at(2026, 10, 25, 0, 30, 2),
    at(2026, 10, 25, 1, 0, 2),
    at(2026, 10, 25, 5, 0, 1),
  ]),
};

await mkdir(outDir, { recursive: true });
for (const [name, { segments, end }] of Object.entries(scenarios)) {
  const png = await renderTimeline({ segments, end, timeZone });
  const file = path.join(outDir, `${name}.png`);
  await writeFile(file, png);
  console.log(`${file}  (${(png.length / 1024).toFixed(1)} kB)`);
}
