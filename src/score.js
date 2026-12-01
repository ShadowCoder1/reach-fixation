// Scoring of gaze predictions against the stimulus log. The same function
// scores every estimator.
//
// Input rows, one per frame in time order:
//   {frameId, t, stim, pred}   stim as in the bundle (or null), pred {x, y} or null
// Only frames with a visible target in phase 'hold' are scored (settled
// samples). They are grouped by block and target.
//
// Per target:
//   offsetPx   distance from the mean prediction to the target (accuracy)
//   medErrPx   median distance of single samples to the target
//   sdPx       within-fixation SD: sqrt(var x + var y) (precision)
//   rmsS2SPx   RMS of the distance between predictions on consecutive frames
// Per block and per role: the mean and median over targets of offsetPx, the
// RMS over targets of sdPx, the pooled rmsS2SPx, and the share of samples
// without a prediction.
//
// Degrees. When the screen diagonal (inches) and the eye to screen distance
// (cm) are known, the same figures are given in degrees of visual angle. The
// eye is assumed to sit on the line through the centre of the screen, at the
// stated distance; with a free head this is an approximation.

const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const median = (a) => { if (!a.length) return null; const b = [...a].sort((x, y) => x - y); const m = b.length >> 1; return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2; };
const rms = (a) => (a.length ? Math.sqrt(a.reduce((x, y) => x + y * y, 0) / a.length) : null);
const variance = (a) => { if (a.length < 2) return 0; const m = mean(a); return a.reduce((x, y) => x + (y - m) ** 2, 0) / (a.length - 1); };
const r = (v, d = 3) => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);

export function screenGeometry(screen) {
  const s = screen || {};
  const known = s.width > 0 && s.height > 0 && s.diagonalIn > 0 && s.distanceCm > 0;
  if (!known) return { known: false, note: 'no screen diagonal or viewing distance in meta.json: degrees not computed' };
  const pxPerCm = Math.hypot(s.width, s.height) / (s.diagonalIn * 2.54);
  return {
    known: true, pxPerCm, distanceCm: s.distanceCm, cx: s.width / 2, cy: s.height / 2,
    widthCm: s.width / pxPerCm, heightCm: s.height / pxPerCm,
    note: 'eye assumed on the screen centre line at the stated distance',
  };
}

// Angle in degrees between the lines of sight to two screen points.
export function angleBetween(g, x1, y1, x2, y2) {
  const D = g.distanceCm;
  const ax = (x1 - g.cx) / g.pxPerCm; const ay = (y1 - g.cy) / g.pxPerCm;
  const bx = (x2 - g.cx) / g.pxPerCm; const by = (y2 - g.cy) / g.pxPerCm;
  const dot = ax * bx + ay * by + D * D;
  const na = Math.sqrt(ax * ax + ay * ay + D * D); const nb = Math.sqrt(bx * bx + by * by + D * D);
  return Math.acos(Math.min(1, dot / (na * nb))) * 180 / Math.PI;
}

function toDeg(g, x, y) {
  return [Math.atan((x - g.cx) / g.pxPerCm / g.distanceCm) * 180 / Math.PI, Math.atan((y - g.cy) / g.pxPerCm / g.distanceCm) * 180 / Math.PI];
}

function summarise(targets, g) {
  const withPred = targets.filter((t) => t.nPred > 0);
  const n = targets.reduce((a, t) => a + t.n, 0); const nPred = targets.reduce((a, t) => a + t.nPred, 0);
  const s2sPx = []; const s2sDeg = [];
  for (const t of withPred) { s2sPx.push(...t._s2sPx); if (g.known) s2sDeg.push(...t._s2sDeg); }
  const out = {
    targets: targets.length, targetsScored: withPred.length, samples: n, samplesWithPrediction: nPred,
    lossFraction: n ? r(1 - nPred / n, 4) : null,
    accuracyPx: { mean: r(mean(withPred.map((t) => t.offsetPx)), 2), median: r(median(withPred.map((t) => t.offsetPx)), 2) },
    accuracyXPx: r(mean(withPred.map((t) => Math.abs(t.meanX - t.x))), 2),
    accuracyYPx: r(mean(withPred.map((t) => Math.abs(t.meanY - t.y))), 2),
    sampleErrorPx: { median: r(median(withPred.map((t) => t.medErrPx)), 2) },
    sdPx: r(rms(withPred.map((t) => t.sdPx)), 2),
    rmsS2SPx: r(rms(s2sPx), 2),
  };
  if (g.known) {
    out.accuracyDeg = { mean: r(mean(withPred.map((t) => t.offsetDeg))), median: r(median(withPred.map((t) => t.offsetDeg))) };
    out.sampleErrorDeg = { median: r(median(withPred.map((t) => t.medErrDeg))) };
    out.sdDeg = r(rms(withPred.map((t) => t.sdDeg)));
    out.rmsS2SDeg = r(rms(s2sDeg));
  }
  return out;
}

export function scoreSession(rows, screen) {
  const g = screenGeometry(screen);
  const groups = new Map(); const order = [];
  for (const row of rows) {
    const s = row.stim;
    if (!s || !s.visible || s.phase !== 'hold') continue;
    const key = `${s.block}|${s.targetId}`;
    let grp = groups.get(key);
    if (!grp) { grp = { block: s.block, role: s.role, kind: s.kind, targetId: s.targetId, rows: [] }; groups.set(key, grp); order.push(key); }
    grp.rows.push(row);
  }

  const targets = order.map((key) => {
    const grp = groups.get(key);
    const tx = mean(grp.rows.map((q) => q.stim.x)); const ty = mean(grp.rows.map((q) => q.stim.y));
    const p = grp.rows.filter((q) => q.pred);
    const t = {
      block: grp.block, role: grp.role, kind: grp.kind, targetId: grp.targetId,
      x: r(tx, 2), y: r(ty, 2), n: grp.rows.length, nPred: p.length,
      _s2sPx: [], _s2sDeg: [],
    };
    if (!p.length) return t;
    const xs = p.map((q) => q.pred.x); const ys = p.map((q) => q.pred.y);
    t.meanX = mean(xs); t.meanY = mean(ys);
    t.offsetPx = Math.hypot(t.meanX - tx, t.meanY - ty);
    t.medErrPx = median(p.map((q) => Math.hypot(q.pred.x - q.stim.x, q.pred.y - q.stim.y)));
    t.sdPx = Math.sqrt(variance(xs) + variance(ys));
    for (let k = 1; k < p.length; k++) {
      if (p[k].frameId - p[k - 1].frameId === 1) t._s2sPx.push(Math.hypot(p[k].pred.x - p[k - 1].pred.x, p[k].pred.y - p[k - 1].pred.y));
    }
    t.rmsS2SPx = rms(t._s2sPx);
    if (g.known) {
      t.offsetDeg = angleBetween(g, t.meanX, t.meanY, tx, ty);
      t.medErrDeg = median(p.map((q) => angleBetween(g, q.pred.x, q.pred.y, q.stim.x, q.stim.y)));
      const d = p.map((q) => toDeg(g, q.pred.x, q.pred.y));
      t.sdDeg = Math.sqrt(variance(d.map((v) => v[0])) + variance(d.map((v) => v[1])));
      for (let k = 1; k < p.length; k++) {
        if (p[k].frameId - p[k - 1].frameId === 1) t._s2sDeg.push(Math.hypot(d[k][0] - d[k - 1][0], d[k][1] - d[k - 1][1]));
      }
      t.rmsS2SDeg = rms(t._s2sDeg);
    }
    return t;
  });

  const blocks = [];
  for (const t of targets) {
    let b = blocks.find((q) => q.block === t.block);
    if (!b) { b = { block: t.block, role: t.role, kind: t.kind, _targets: [] }; blocks.push(b); }
    b._targets.push(t);
  }
  const byRole = {};
  for (const role of [...new Set(targets.map((t) => t.role))]) byRole[role] = summarise(targets.filter((t) => t.role === role), g);

  // Mean-gaze baseline: always answer the centre of the calibration targets.
  let meanGaze = null;
  const cal = targets.filter((t) => t.role === 'calibration'); const val = targets.filter((t) => t.role === 'validation');
  if (cal.length && val.length) {
    const mx = mean(cal.map((t) => t.x)); const my = mean(cal.map((t) => t.y));
    meanGaze = { x: r(mx, 1), y: r(my, 1), accuracyPx: r(mean(val.map((t) => Math.hypot(t.x - mx, t.y - my))), 2) };
    if (g.known) meanGaze.accuracyDeg = r(mean(val.map((t) => angleBetween(g, mx, my, t.x, t.y))));
  }

  const clean = (t) => {
    const o = {};
    for (const [k, v] of Object.entries(t)) if (!k.startsWith('_')) o[k] = typeof v === 'number' ? r(v, 3) : v;
    return o;
  };
  return {
    geometry: g.known ? { known: true, pxPerCm: r(g.pxPerCm, 3), distanceCm: g.distanceCm, widthCm: r(g.widthCm, 2), heightCm: r(g.heightCm, 2), note: g.note } : g,
    validation: byRole.validation || null,
    byRole,
    meanGazeBaseline: meanGaze,
    blocks: blocks.map((b) => ({ block: b.block, role: b.role, kind: b.kind, summary: summarise(b._targets, g), targets: b._targets.map(clean) })),
  };
}
