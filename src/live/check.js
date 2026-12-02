// Scoring of a run of targets on the live page (a touch-up, an accuracy
// check, the validation block of a calibration), in pixels, centimetres and,
// when the viewing distance is known, degrees. The arithmetic is score.js.
//
// rows: what LiveTracker.collect gathered, one per frame:
//   {frameId, t, stim, pred, corrected, filtered}
// pred is the profile's own answer, corrected the answer after the touch-up
// correction (unfiltered), filtered the output of the filter.
//
// No DOM. Runs on the page and in Node.

import { scoreSession } from '../score.js?v=bb73259a83';
import { pxPerCm } from './profile.js?v=bb73259a83';

export const IF_DISTANCES_CM = [50, 60, 70];
const r = (v, d = 2) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : null);

function scoreOf(rows, which, screen, role) {
  const s = scoreSession(rows.map((q) => ({ frameId: q.frameId, t: q.t, stim: q.stim, pred: q[which] || null })), screen);
  return { summary: s.byRole[role] || null, blocks: s.blocks.filter((b) => b.role === role), geometry: s.geometry };
}

// role: the role of the block that was shown ('validation' for a check).
// screen: {width, height, diagonalIn, distanceCm}.
export function scoreRun(rows, screen, role = 'validation') {
  const raw = scoreOf(rows, 'corrected', screen, role);
  const filt = scoreOf(rows, 'filtered', screen, role);
  const base = scoreOf(rows, 'pred', screen, role);
  const ppcm = pxPerCm(screen);
  if (!raw.summary) return { ok: false, reason: 'no settled samples on any target', targets: [], pxPerCm: r(ppcm, 3) };
  const v = raw.summary; const f = filt.summary; const b = base.summary;
  const cm = (px) => (ppcm && px !== null && px !== undefined ? r(px / ppcm, 2) : null);
  const targets = [];
  for (const blk of raw.blocks) {
    for (const t of blk.targets) {
      const ft = (filt.blocks.find((q) => q.block === blk.block) || { targets: [] }).targets.find((q) => q.targetId === t.targetId) || {};
      const bt = (base.blocks.find((q) => q.block === blk.block) || { targets: [] }).targets.find((q) => q.targetId === t.targetId) || {};
      targets.push({
        id: t.targetId, block: t.block, x: t.x, y: t.y, n: t.n, nPred: t.nPred,
        meanX: r(t.meanX), meanY: r(t.meanY), errorPx: r(t.offsetPx), sdPx: r(t.sdPx),
        filteredMeanX: r(ft.meanX), filteredMeanY: r(ft.meanY), filteredErrorPx: r(ft.offsetPx), filteredSdPx: r(ft.sdPx),
        uncorrectedMeanX: r(bt.meanX), uncorrectedMeanY: r(bt.meanY), uncorrectedErrorPx: r(bt.offsetPx),
        errorDeg: r(t.offsetDeg, 3),
      });
    }
  }
  const out = {
    ok: v.targetsScored > 0, reason: v.targetsScored > 0 ? null : 'no target had an answer (no face, or eyes closed)',
    targets, targetsShown: v.targets, targetsScored: v.targetsScored, lossFraction: v.lossFraction, pxPerCm: r(ppcm, 3),
    // Accuracy: distance from the mean answer to the target, per target, on
    // settled samples. The filtered output has the same mean position, so its
    // accuracy is nearly the same: what the filter changes is the steadiness.
    px: { mean: v.accuracyPx.mean, median: v.accuracyPx.median, horizontal: v.accuracyXPx, vertical: v.accuracyYPx, sdRaw: v.sdPx, sdFiltered: f ? f.sdPx : null, s2sRaw: v.rmsS2SPx, s2sFiltered: f ? f.rmsS2SPx : null, filteredMean: f ? f.accuracyPx.mean : null, filteredMedian: f ? f.accuracyPx.median : null },
    uncorrectedPx: b ? { mean: b.accuracyPx.mean, median: b.accuracyPx.median } : null,
    cm: ppcm ? { mean: cm(v.accuracyPx.mean), median: cm(v.accuracyPx.median), sdRaw: cm(v.sdPx), sdFiltered: f ? cm(f.sdPx) : null } : null,
    pctWidth: screen && screen.width > 0 ? { mean: r(100 * v.accuracyPx.mean / screen.width, 3), median: r(100 * v.accuracyPx.median / screen.width, 3) } : null,
    deg: null, degIf: null, distanceCm: screen && screen.distanceCm > 0 ? screen.distanceCm : null,
  };
  if (raw.geometry.known && v.accuracyDeg) {
    out.deg = { mean: v.accuracyDeg.mean, median: v.accuracyDeg.median, sdRaw: v.sdDeg, sdFiltered: f ? f.sdDeg : null, note: raw.geometry.note };
  } else if (ppcm) {
    // No distance: say what the same error would be at a few distances.
    out.degIf = IF_DISTANCES_CM.map((d) => {
      const s = scoreOf(rows, 'corrected', { ...screen, distanceCm: d }, role).summary;
      const sf = scoreOf(rows, 'filtered', { ...screen, distanceCm: d }, role).summary;
      return { distanceCm: d, mean: s.accuracyDeg.mean, median: s.accuracyDeg.median, sdRaw: s.sdDeg, sdFiltered: sf ? sf.sdDeg : null };
    });
  }
  return out;
}

// One or two plain sentences for the page.
export function describeRun(res) {
  if (!res || !res.ok) return res && res.reason ? `No result: ${res.reason}.` : 'No result.';
  const p = res.px; const f0 = (v) => (v === null || v === undefined ? 'n/a' : Number(v).toFixed(0)); const f1 = (v) => (v === null || v === undefined ? 'n/a' : Number(v).toFixed(1));
  let s = `mean error ${f0(p.mean)} px, median ${f0(p.median)} px`;
  if (res.cm) s += ` (${f1(res.cm.mean)} and ${f1(res.cm.median)} cm on the screen)`;
  else if (res.pctWidth) s += ` (${res.pctWidth.mean.toFixed(1)}% and ${res.pctWidth.median.toFixed(1)}% of the screen width)`;
  if (res.deg) s += `, ${f1(res.deg.mean)} and ${f1(res.deg.median)} degrees at ${res.distanceCm} cm`;
  else if (res.degIf) s += `. No viewing distance was given: the median would be ${res.degIf.map((d) => `${f1(d.median)} degrees at ${d.distanceCm} cm`).join(', ')}`;
  s += `. Steadiness within a fixation (SD): ${f0(p.sdRaw)} px unfiltered, ${f0(p.sdFiltered)} px filtered. ${res.targetsScored} of ${res.targetsShown} targets scored`;
  if (res.lossFraction > 0.2) s += `, ${(100 * res.lossFraction).toFixed(0)}% of samples had no answer`;
  return `${s}.`;
}
