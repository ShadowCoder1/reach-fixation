// Touch-up: a small correction on top of a saved profile, fitted on a few
// targets in the posture of the moment.
//
// A profile was fitted in one posture on one day. Sitting a little differently
// moves its answers, mostly by a constant shift. The touch-up shows a few
// targets, compares where the profile says the eye was with where each target
// was, and fits per screen axis
//
//     corrected = p + offset + (gain - 1) * (p - pivot)
//
// where p is the profile's answer and pivot is the middle of the answers it
// was fitted on. offset moves everything, gain stretches around the pivot.
//
// What it does, in order:
//  1. Per target, the settled samples (phase 'hold') are reduced to their
//     median, which a glance away or a late arrival does not move. Samples
//     more than 3 robust SDs from it are counted as strays. A target with
//     fewer than minSamples answers is not used.
//  2. Targets where the person was clearly not looking at the target are
//     left out: the shift a target asks for (target minus answer) is compared
//     with the median shift of all targets, and one that is further from it
//     than rejectSigmas noise SDs (plus what a plausible gain could explain
//     at that target) is rejected. This is repeated once without it.
//  3. Offset and gain are the MAP estimate under Gaussian priors centred on
//     "no correction": offset 0 with SD offsetPriorPx, gain 1 with SD
//     gainPrior. With five good targets the offset prior hardly matters, with
//     two it pulls the offset noticeably towards zero. The noise SD of one
//     target (sigmaPx, per axis) is the profile's own cross-validated error:
//     a target centre is off by the model's local error, not by frame noise.
//  4. How much of that is used is decided per axis by the targets themselves
//     (mode 'auto'). Three candidates: no correction, the offset, the offset
//     and the gain. Each is scored by leave-one-target-out: the candidate is
//     fitted on the other targets and its error on the one left out is
//     noted. The offset is used only if it predicts the left-out targets
//     better than no correction does, and the gain only if it predicts them
//     better than both of the others. A tie goes to the simpler one. So a
//     touch-up taken in the posture of the calibration, where there is
//     nothing to correct, mostly leaves the profile alone, and a gain needs
//     five usable targets that span the axis.
//  5. The residual is reported three ways: before, after on the same targets
//     (flattering: they were fitted), and leave-one-target-out (each target
//     corrected by a fit on the others), which is the honest one.
// Fewer than minTargets usable targets: no correction, and the reason.
//
// Priors (defaults). offsetPriorPx: 5 cm on the screen when the pixel size is
// known (about 5 degrees at 57 cm), else 250 px. gainPrior: 0.15, the spread
// of the per-person gain in the literature review (research/00-synthesis.md,
// section 4 item 1: about 1.2 deg at 10 deg eccentricity for a 1-SD person).
//
// Measured on the first owner session (tools/test/live-sim.mjs prints it): a
// touch-up helps when the posture has changed since the calibration and does
// not when it has not, because five targets of a method this noisy place an
// offset no better than about 50 px per axis.
//
// No DOM. Runs on the page and in Node.

export const TOUCHUP_DEFAULTS = {
  offsetPriorCm: 5,       // prior SD of the offset when px per cm is known
  offsetPriorPx: 250,     // prior SD of the offset otherwise
  gainPrior: 0.15,        // prior SD of gain - 1
  sigmaFloorPx: 60,       // one target is never trusted to better than this, per axis
  sigmaDefaultPx: 110,    // per-axis noise SD of a target when the profile gives none
  mode: 'auto',           // 'auto' (step 4), 'offset' (offset always, no gain), 'gain' (offset and gain always), 'none'
  minSamples: 5,          // answers a target needs
  minTargets: 3,          // usable targets a correction needs
  rejectSigmas: 3.5,      // see step 2
  minGainTargets: 4,      // targets a gain fit needs (so five for 'auto', which fits with one left out)
  minSpreadFrac: 0.12,    // targets must span this share of the screen axis (SD) for a gain
};

const median = (a) => { const b = Float64Array.from(a).sort(); const n = b.length; return n ? (n % 2 ? b[n >> 1] : 0.5 * (b[(n >> 1) - 1] + b[n >> 1])) : NaN; };
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);
const robustSd = (a, m) => 1.4826 * median(a.map((v) => Math.abs(v - m)));
const r1 = (v) => (Number.isFinite(v) ? Math.round(v * 10) / 10 : null);
const r4 = (v) => (Number.isFinite(v) ? Math.round(v * 10000) / 10000 : null);

export const NO_CORRECTION = Object.freeze({ ok: false, x: Object.freeze({ offset: 0, gain: 1, pivot: 0 }), y: Object.freeze({ offset: 0, gain: 1, pivot: 0 }) });

// Apply a correction to one answer {x, y}. c null or not ok: the answer itself.
export function applyCorrection(c, p) {
  if (!p) return null;
  if (!c || !c.ok) return { x: p.x, y: p.y };
  return {
    x: p.x + c.x.offset + (c.x.gain - 1) * (p.x - c.x.pivot),
    y: p.y + c.y.offset + (c.y.gain - 1) * (p.y - c.y.pivot),
  };
}

// Per-axis noise SD of one target centre, from a profile's cross-validated
// error (a mean distance in px: for a round Gaussian that is SD * sqrt(pi/2)).
export function sigmaFromProfile(profile, o = TOUCHUP_DEFAULTS) {
  const e = profile && profile.fit && profile.fit.crossValidatedErrorPx;
  return e > 0 ? Math.max(o.sigmaFloorPx, e / Math.sqrt(Math.PI / 2)) : o.sigmaDefaultPx;
}

// Rows of a touch-up run -> one record per target.
// rows: [{stim, pred}] in time order. stim as in the bundle (block, targetId,
// x, y, visible, phase), pred the profile's uncorrected answer or null.
export function targetsFromRows(rows, o = TOUCHUP_DEFAULTS) {
  const groups = new Map();
  for (const row of rows) {
    const s = row.stim;
    if (!s || !s.visible || s.phase !== 'hold') continue;
    const key = `${s.block}|${s.targetId}`;
    let g = groups.get(key);
    if (!g) { g = { id: s.targetId, block: s.block, tx: [], ty: [], px: [], py: [], n: 0 }; groups.set(key, g); }
    g.n += 1; g.tx.push(s.x); g.ty.push(s.y);
    if (row.pred && Number.isFinite(row.pred.x) && Number.isFinite(row.pred.y)) { g.px.push(row.pred.x); g.py.push(row.pred.y); }
  }
  return [...groups.values()].map((g) => {
    const t = { id: g.id, block: g.block, tx: mean(g.tx), ty: mean(g.ty), n: g.n, nPred: g.px.length, used: false, rejected: null };
    if (g.px.length < o.minSamples) { t.rejected = g.px.length ? `only ${g.px.length} answers (blinks or no face)` : 'no answer (no face, or eyes closed)'; return t; }
    const mx = median(g.px); const my = median(g.py);
    const sx = Math.max(robustSd(g.px, mx), 1); const sy = Math.max(robustSd(g.py, my), 1);
    let strays = 0;
    for (let k = 0; k < g.px.length; k++) if (Math.abs(g.px[k] - mx) > 3 * sx || Math.abs(g.py[k] - my) > 3 * sy) strays += 1;
    t.px = mx; t.py = my; t.sdPx = Math.hypot(sx, sy); t.strays = strays;
    return t;
  });
}

// MAP fit of one axis. p: the answers. d: the shift each target asks for
// (target - answer). model: 'none' | 'offset' | 'gain'. A gain that the
// targets cannot carry (too few, or bunched on this axis) falls back to the
// offset. Returns {offset, gain, pivot, model, ...}.
function fitAxis(p, d, model, sigma, tauO, tauG, span, o) {
  const n = p.length;
  const pivot = mean(p);
  let su2 = 0; let sud = 0; let sd = 0;
  for (let k = 0; k < n; k++) { const u = p[k] - pivot; su2 += u * u; sud += u * d[k]; sd += d[k]; }
  const s2 = sigma * sigma;
  const nEff = n + s2 / (tauO * tauO);
  const offset = sd / nEff;
  const hDen = su2 + s2 / (tauG * tauG);
  const h = sud / hDen;
  const canGain = n >= o.minGainTargets && Math.sqrt(su2 / n) >= o.minSpreadFrac * span;
  const used = model === 'gain' && !canGain ? 'offset' : model;
  return {
    offset: used === 'none' ? 0 : offset, gain: used === 'gain' ? 1 + h : 1, pivot, model: used, canGain,
    offsetEstimate: offset, offsetSd: sigma / Math.sqrt(nEff), offsetShrink: n / nEff,
    gainEstimate: 1 + h, gainSd: sigma / Math.sqrt(hDen),
  };
}

const applyAxis = (a, v) => v + a.offset + (a.gain - 1) * (v - a.pivot);

// Leave-one-target-out error of one model on one axis: mean absolute error on
// the target left out, in px.
function looAxis(p, t, model, sigma, tauO, tauG, span, o) {
  const n = p.length;
  if (model === 'none') return mean(p.map((v, k) => Math.abs(t[k] - v)));
  if (n < 3) return Infinity;
  let sum = 0;
  for (let k = 0; k < n; k++) {
    const pr = p.filter((_, j) => j !== k); const tr = t.filter((_, j) => j !== k);
    const a = fitAxis(pr, tr.map((v, j) => v - pr[j]), model, sigma, tauO, tauG, span, o);
    sum += Math.abs(t[k] - applyAxis(a, p[k]));
  }
  return sum / n;
}

// Choose the model of one axis (step 4) and fit it on all the targets.
function chooseAxis(p, t, sigma, tauO, tauG, span, o) {
  const d = t.map((v, k) => v - p[k]);
  const loo = { none: looAxis(p, t, 'none', sigma, tauO, tauG, span, o), offset: looAxis(p, t, 'offset', sigma, tauO, tauG, span, o), gain: null };
  const full = fitAxis(p, d, 'gain', sigma, tauO, tauG, span, o);
  // With one target left out the gain must still be carried by the rest.
  const gainPossible = full.canGain && p.length - 1 >= o.minGainTargets;
  if (gainPossible) loo.gain = looAxis(p, t, 'gain', sigma, tauO, tauG, span, o);
  let model;
  if (o.mode === 'none') model = 'none';
  else if (o.mode === 'offset') model = 'offset';
  else if (o.mode === 'gain') model = 'gain';
  else {
    model = 'none';
    if (loo.offset < loo.none) model = 'offset';
    if (gainPossible && loo.gain < Math.min(loo.none, loo.offset)) model = 'gain';
  }
  const a = fitAxis(p, d, model, sigma, tauO, tauG, span, o);
  return { ...a, loo, gainPossible };
}

// Fit both axes with given models (used for the leave-one-out residual).
function fitWithModels(used, mx, my, sigma, tauO, tauG, screen, o) {
  return {
    ok: true,
    x: fitAxis(used.map((t) => t.px), used.map((t) => t.tx - t.px), mx, sigma, tauO, tauG, screen.width || 1512, o),
    y: fitAxis(used.map((t) => t.py), used.map((t) => t.ty - t.py), my, sigma, tauO, tauG, screen.height || 945, o),
  };
}

function fitTargets(used, sigma, tauO, tauG, screen, o) {
  return {
    ok: true,
    x: chooseAxis(used.map((t) => t.px), used.map((t) => t.tx), sigma, tauO, tauG, screen.width || 1512, o),
    y: chooseAxis(used.map((t) => t.py), used.map((t) => t.ty), sigma, tauO, tauG, screen.height || 945, o),
  };
}

// Fit a correction.
//   targets  from targetsFromRows (or hand-made: {id, tx, ty, px, py, nPred})
//   opts     {sigmaPx, pxPerCm, screen {width, height}, ...TOUCHUP_DEFAULTS}
// Returns the correction: {ok, x {offset, gain, pivot, ...}, y {...}, prior,
// targets [...], residual {beforePx, afterPx, looPx}, reason}.
export function fitTouchup(targets, opts = {}) {
  const o = { ...TOUCHUP_DEFAULTS, ...opts };
  const screen = o.screen || {};
  const sigma = Math.max(o.sigmaFloorPx, o.sigmaPx > 0 ? o.sigmaPx : o.sigmaDefaultPx);
  const tauO = o.pxPerCm > 0 ? o.offsetPriorCm * o.pxPerCm : o.offsetPriorPx;
  const tauG = o.gainPrior;
  const list = targets.map((t) => ({ ...t, used: false, rejected: t.rejected || (Number.isFinite(t.px) && Number.isFinite(t.py) ? null : 'no answer') }));
  let cand = list.filter((t) => !t.rejected);

  // Step 2: targets the person was clearly not looking at.
  for (let round = 0; round < 2 && cand.length >= 3; round++) {
    const mx = median(cand.map((t) => t.tx - t.px)); const my = median(cand.map((t) => t.ty - t.py));
    const cx = mean(cand.map((t) => t.px)); const cy = mean(cand.map((t) => t.py));
    let worst = null; let worstBy = 0;
    for (const t of cand) {
      const dev = Math.hypot(t.tx - t.px - mx, t.ty - t.py - my);
      // A gain within two prior SDs of 1 can explain this much at this target.
      const allow = o.rejectSigmas * sigma + 2 * tauG * Math.hypot(t.px - cx, t.py - cy);
      if (dev > allow && dev - allow > worstBy) { worst = t; worstBy = dev - allow; t._dev = dev; t._allow = allow; }
    }
    if (!worst) break;
    worst.rejected = `its answer is ${Math.round(worst._dev)} px from where the other targets put it (limit ${Math.round(worst._allow)} px): the eyes were probably not on this target`;
    cand = cand.filter((t) => t !== worst);
  }
  for (const t of list) { delete t._dev; delete t._allow; }

  const prior = { offsetSdPx: r1(tauO), gainSd: tauG, targetNoiseSdPx: r1(sigma), mode: o.mode, note: 'both priors are centred on no correction (offset 0, gain 1)' };
  const before = (t) => Math.hypot(t.tx - t.px, t.ty - t.py);
  const summary = (a) => (a.length ? { mean: r1(mean(a)), median: r1(median(a)), n: a.length } : null);
  const clean = (t) => ({
    id: t.id, block: t.block ?? null, x: r1(t.tx), y: r1(t.ty), n: t.n ?? null, nPred: t.nPred ?? null,
    answerX: r1(t.px), answerY: r1(t.py), sdPx: r1(t.sdPx), strays: t.strays ?? null,
    used: t.used, rejected: t.rejected, beforePx: r1(t.beforePx), afterPx: r1(t.afterPx), looPx: r1(t.looPx),
  });

  if (cand.length < o.minTargets) {
    for (const t of list) if (!t.rejected) t.beforePx = before(t);
    return {
      ok: false, x: { offset: 0, gain: 1, pivot: 0, model: 'none' }, y: { offset: 0, gain: 1, pivot: 0, model: 'none' }, prior,
      reason: `only ${cand.length} of ${list.length} targets could be used (${o.minTargets} are needed), so no correction was made`,
      targets: list.map(clean), targetsUsed: cand.length,
      residual: { beforePx: summary(list.filter((t) => !t.rejected).map(before)), afterPx: null, looPx: null },
    };
  }

  const fit = fitTargets(cand, sigma, tauO, tauG, screen, o);
  for (const t of cand) {
    t.used = true; t.beforePx = before(t);
    const c = applyCorrection(fit, { x: t.px, y: t.py });
    t.afterPx = Math.hypot(t.tx - c.x, t.ty - c.y);
    // Leave this target out, fit on the others, correct this one.
    const rest = cand.filter((q) => q !== t);
    if (rest.length >= 2) {
      const f = fitWithModels(rest, fit.x.model, fit.y.model, sigma, tauO, tauG, screen, o);
      const cc = applyCorrection(f, { x: t.px, y: t.py });
      t.looPx = Math.hypot(t.tx - cc.x, t.ty - cc.y);
    }
  }
  // model: what is applied on this axis. loo: the leave-one-target-out error
  // (mean absolute, px, this axis) of each candidate, which decided it.
  // offsetEstimate and gainEstimate are the fitted values whether used or not.
  const axis = (a) => ({
    offset: r4(a.offset), gain: r4(a.gain), pivot: r4(a.pivot), model: a.model, gainUsed: a.model === 'gain',
    looPx: { none: r1(a.loo.none), offset: r1(a.loo.offset), gain: a.loo.gain === null ? null : r1(a.loo.gain) },
    offsetEstimate: r1(a.offsetEstimate), offsetSdPx: r1(a.offsetSd), offsetShrink: r4(a.offsetShrink),
    gainEstimate: r4(a.gainEstimate), gainSd: r4(a.gainSd), gainPossible: a.gainPossible,
  });
  const changed = fit.x.model !== 'none' || fit.y.model !== 'none';
  return {
    ok: true, changed, x: axis(fit.x), y: axis(fit.y), prior, reason: null,
    targets: list.map(clean), targetsUsed: cand.length,
    residual: {
      beforePx: summary(cand.map((t) => t.beforePx)),
      afterPx: summary(cand.map((t) => t.afterPx)),
      looPx: summary(cand.filter((t) => Number.isFinite(t.looPx)).map((t) => t.looPx)),
      note: 'afterPx is on the fitted targets themselves. looPx corrects each target with a fit on the others.',
    },
  };
}

// Rows of a touch-up run -> correction.
export function touchupFromRows(rows, opts = {}) {
  return fitTouchup(targetsFromRows(rows, { ...TOUCHUP_DEFAULTS, ...opts }), opts);
}
