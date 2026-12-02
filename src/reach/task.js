// The reaching task on the page: a black full-window canvas in OnPoint's look
// (white start ring in the middle, white cursor, blue target, white sans-serif
// text), the mouse through pointer lock as in OnPoint, two tones, and the data
// at the end. All rules live in core.js; this file only connects it to the
// browser. The live page gives it the tracker's gaze points through sample().
import { ReachCore, toCsv } from './core.js?v=bb73259a83';
// The site build loads every script as name.js?v=<stamp> (tools/build-reach-site.sh): that stamp names the version.
const BUILD = new URL(import.meta.url).searchParams.get('v') || 'dev';

export function createReach({ root, config = {}, seed = null, id = null, lock = true, mute = false, showGaze = false, onRecalibrate = null, onEnd = null }) {
  root.textContent = '';
  Object.assign(root.style, { background: '#000', cursor: 'none', userSelect: 'none', webkitUserSelect: 'none' });
  const canvas = document.createElement('canvas');
  canvas.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;display:block';
  root.appendChild(canvas);
  const ctx = canvas.getContext('2d');
  const now = () => performance.now();
  const startedAt = new Date().toISOString();
  let core = null; let on = false; let raf = 0; let audio = null; let lastGaze = null; let ended = false; let wired = false;
  let gazeN = 0; let gazeFirst = null; let gazeLast = null;

  function layout() {
    const w = root.clientWidth || window.innerWidth; const h = root.clientHeight || window.innerHeight; const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr); ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (!core) core = new ReachCore({ width: w, height: h, config, seed, now: now() }); else core.resize(w, h, now());
  }

  function beep(kind) {
    if (mute) return;
    try {
      audio = audio || new (window.AudioContext || window.webkitAudioContext)();
      const o = audio.createOscillator(); const g = audio.createGain(); const t = audio.currentTime; const d = kind === 'done' ? 0.07 : 0.28;
      o.frequency.value = kind === 'done' ? 880 : 200;
      g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.18, t + 0.01); g.gain.exponentialRampToValueAtTime(0.0001, t + d);
      o.connect(g).connect(audio.destination); o.start(t); o.stop(t + d + 0.02);
    } catch { /* no sound on this browser */ }
  }

  function wrap(text, maxW) {
    const out = []; let line = '';
    for (const word of text.split(' ')) { const next = line ? `${line} ${word}` : word; if (line && ctx.measureText(next).width > maxW) { out.push(line); line = word; } else line = next; }
    if (line) out.push(line);
    return out;
  }
  const disc = (p, r, colour) => { ctx.beginPath(); ctx.arc(p.x, p.y, r, 0, 2 * Math.PI); ctx.fillStyle = colour; ctx.fill(); };

  function draw(v) {
    const g = core.g; const c = core.cfg.colors;
    ctx.fillStyle = c.background; ctx.fillRect(0, 0, g.W, g.H);
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    if (v.lines) {
      // The text sits above the ring and is made smaller until it fits there.
      const top = g.H * 0.09; const room = g.cy - 3 * g.startR - top;
      for (let size = Math.round(g.font * 0.82); size >= 12; size -= 2) {
        ctx.font = `${size}px sans-serif`;
        const paras = v.lines.map((l) => wrap(l, g.W * 0.8)); const lh = size * 1.32; const gap = size * 0.55;
        const height = paras.reduce((s, p) => s + p.length * lh, 0) + gap * (paras.length - 1);
        if (height > room && size > 12 && v.ring) continue;
        let y = v.ring ? top + lh / 2 : g.cy - height / 2 + lh / 2;
        ctx.fillStyle = c.text;
        for (const p of paras) { for (const l of p) { ctx.fillText(l, g.cx, y); y += lh; } y += gap; }
        break;
      }
    }
    if (v.ring) {
      ctx.beginPath(); ctx.arc(g.cx, g.cy, g.startR, 0, 2 * Math.PI); ctx.lineWidth = 2; ctx.strokeStyle = c.start; ctx.stroke();
      if (v.filled) { ctx.fillStyle = c.start; ctx.fill(); }
    }
    if (v.target) disc(v.target, g.targetR, c.target);
    if (v.dot) disc(v.dot, g.targetR, c.start);
    if (v.cursor) disc(v.cursor, g.cursorR, c.cursor);
    ctx.font = `${Math.round(g.font * 0.82)}px sans-serif`;
    if (v.prompt) { ctx.fillStyle = c.text; ctx.fillText(v.prompt, g.cx, v.ring ? g.cy + 3.4 * g.font : g.cy + 2.5 * g.font); }
    if (v.note) { ctx.fillStyle = c.warn; ctx.fillText(v.note, g.cx, g.cy + 5 * g.font); }
    if (v.message) { ctx.font = `${g.font}px sans-serif`; ctx.fillStyle = v.message.warn ? c.warn : c.text; ctx.fillText(v.message.text, g.cx, g.cy - 2.6 * g.font); }
    if (v.hint) { ctx.font = `${Math.round(g.font * 0.7)}px sans-serif`; ctx.fillStyle = c.text; ctx.fillText(v.hint, g.cx, g.cy + 3.4 * g.font); }
    if (showGaze) overlay(core.debug(now()), v);
  }

  // showgaze=1, for setting up and finding faults (a participant would follow the dot, so never in a real run):
  // the orange dot is where the tracker puts the eyes (median of its last seven trusted answers), the grey dots
  // its answers of the last second (red: not trusted, a blink), the grey cross the zero taken at the last space
  // bar press, the orange dashed circle what counts as looking at the middle, and during a trial the orange
  // dashed line the gaze must not cross towards the target. The text below says the same in numbers.
  function overlay(d, v) {
    const g = core.g; const P = (p) => ({ x: g.cx + p.x, y: g.cy + p.y });
    const ORANGE = '#ff9900'; const GREY = '#8c8c8c';
    const ring = (p, r, colour) => { ctx.beginPath(); ctx.arc(p.x, p.y, r, 0, 2 * Math.PI); ctx.strokeStyle = colour; ctx.stroke(); };
    ctx.save(); ctx.lineWidth = 1.5; ctx.setLineDash([6, 6]);
    if (v.phase === 'screen' || v.phase === 'measure') ring({ x: g.cx, y: g.cy }, d.checkMax, '#555');
    const z = P(d.zero);
    if (d.trial && d.trial.rule === 'toward') {
      const a = d.trial.target * Math.PI / 180; const ux = Math.cos(a); const uy = -Math.sin(a);
      const b = P(d.trial.base); const mx = b.x + d.win * ux; const my = b.y + d.win * uy; const half = g.dist;
      ctx.beginPath(); ctx.moveTo(mx - half * uy, my + half * ux); ctx.lineTo(mx + half * uy, my - half * ux); ctx.strokeStyle = ORANGE; ctx.stroke();
    } else ring(d.trial ? P(d.trial.base) : z, d.trial ? d.win : d.holdWin, ORANGE);
    ctx.setLineDash([]);
    ctx.beginPath(); ctx.moveTo(z.x - 7, z.y); ctx.lineTo(z.x + 7, z.y); ctx.moveTo(z.x, z.y - 7); ctx.lineTo(z.x, z.y + 7); ctx.strokeStyle = GREY; ctx.stroke();
    for (const p of d.trail) disc(P(p), 2, p.ok ? GREY : '#b03030');
    if (d.median) disc(P(d.median), 7, ORANGE);

    const side = (val, pos, neg) => `${Math.abs(Math.round(val))} ${val >= 0 ? pos : neg}`;
    const where = (p) => `${side(p.x, 'right', 'left')}, ${side(p.y, 'down', 'up')}`;
    const lines = [];
    if (d.median) lines.push(`gaze: ${where(d.median)} of the middle (px)`);
    else lines.push(`gaze: none${d.face ? '' : ' (no face seen)'}`);
    if (d.trial) {
      lines.push(d.trial.rule === 'toward'
        ? `towards the target: ${d.trial.score === null ? '-' : Math.round(d.trial.score)} px, the trial stops past ${Math.round(d.win)}`
        : `from the resting point: ${d.median ? Math.round(Math.hypot(d.median.x - d.trial.base.x, d.median.y - d.trial.base.y)) : '-'} px, the trial stops past ${Math.round(d.win)}`);
    } else {
      lines.push(`zero (cross): ${where(d.zero)}; gaze to zero ${d.median ? Math.round(Math.hypot(d.median.x - d.zero.x, d.median.y - d.zero.y)) : '-'} px, allowed ${Math.round(d.holdWin)}`);
    }
    lines.push(`${d.rate} answers in the last second, ${d.trusted === null ? 0 : Math.round(d.trusted * 100)}% trusted, eyelid ${d.blink === null ? '-' : d.blink.toFixed(2)}`);
    if (d.lastCheck) {
      const c = d.lastCheck;
      lines.push(c.n ? `last space bar check: ${c.ok ? 'passed' : `failed (${c.why === 'unsteady' ? 'too much scatter' : c.why === 'away' ? 'too far from the middle' : 'eyes not seen'})`}, ${Math.round(Math.hypot(c.x, c.y))} px from the middle (max ${Math.round(d.checkMax)}), scatter ${Math.round(c.spread)} (max ${Math.round(d.spreadMax)})` : 'last space bar check: failed, no trusted gaze answers');
    }
    if (d.lastStop) {
      const s = d.lastStop;
      lines.push(`last stopped trial: ${s.reason}${s.px !== null ? `, ${Math.round(s.px)} px ${d.rule === 'any' ? 'away' : 'towards the target'} (allowed ${Math.round(d.win)})` : ''}`);
    }
    lines.push(`version ${BUILD}`);
    const size = Math.max(11, Math.round(g.font * 0.45)); const lh = size * 1.35;
    ctx.font = `${size}px ui-monospace, Menlo, monospace`; ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic'; ctx.fillStyle = GREY;
    lines.forEach((l, i) => ctx.fillText(l, 12, g.H - 12 - (lines.length - 1 - i) * lh));
    ctx.restore();
  }

  function grab() {
    if (!lock || document.pointerLockElement === root) return;
    try { const p = root.requestPointerLock(); if (p && p.catch) p.catch(() => {}); } catch { /* refused: the mouse still moves the cursor */ }
  }
  function onMove(e) { if (on) core.move(e.movementX || 0, e.movementY || 0, e.timeStamp > 0 ? e.timeStamp : now()); }
  function onKey(e) {
    if (!on || e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    if (k === ' ' || k === 'c') { e.preventDefault(); grab(); core.key(k, now()); }
  }
  function onClick() { if (!on) return; if (!lock) core.resume(now()); else grab(); }
  function onLock() {
    if (!on || !lock) return;
    if (document.pointerLockElement === root) core.resume(now()); else if (!ended) core.pause(now());
  }

  function result() {
    const d = core.data();
    const res = {
      ...d, id, startedAt, savedAt: new Date().toISOString(), userAgent: navigator.userAgent,
      screen: { width: screen.width, height: screen.height, devicePixelRatio: window.devicePixelRatio || 1 },
      build: BUILD, pointerLock: lock, gazeRateHz: gazeN > 1 ? Math.round((gazeN - 1) / ((gazeLast - gazeFirst) / 1000) * 10) / 10 : null,
    };
    return { json: res, csv: toCsv(d, { id }) };
  }

  function frame() {
    if (!on) return;
    const t = now();
    core.tick(t);
    for (const s of core.takeSounds()) beep(s);
    if (core.takeRequest() === 'recalibrate' && onRecalibrate) { draw(core.view(t)); onRecalibrate(); return; }
    draw(core.view(t));
    if (!ended && core.phase === 'screen' && (core.screen.kind === 'done' || core.screen.kind === 'failed') && !core.closing) {
      ended = true;
      setTimeout(() => { if (onEnd) onEnd(result()); }, 2500);
    }
    raf = requestAnimationFrame(frame);
  }

  return {
    open() {
      root.hidden = false; layout();
      if (!wired) {
        wired = true;
        document.addEventListener('mousemove', onMove); window.addEventListener('keydown', onKey);
        root.addEventListener('click', onClick); document.addEventListener('pointerlockchange', onLock);
      }
      if (on) return;
      on = true; raf = requestAnimationFrame(frame);
    },
    // Hidden (the page is leaving, or calibrating again): an open trial is put back and the task waits.
    close(pause = true) {
      if (on && pause && core && !ended && !core.request) core.pause(now());
      on = false; cancelAnimationFrame(raf); root.hidden = true;
      if (document.pointerLockElement === root) document.exitPointerLock();
    },
    recalibrated() { core.recalibrated(now()); },
    layout() { if (on) layout(); },
    // One gaze answer of the tracker: x, y in px of the window (null when there is none).
    sample(s) {
      if (!on || !core) return;
      const at = now(); lastGaze = s; gazeN++; if (gazeFirst === null) gazeFirst = at; gazeLast = at;
      core.gaze({ t: s.t, at, x: s.x, y: s.y, blink: s.blink, face: s.face });
    },
    result,
    hasData: () => !!core && core.trials.length > 0,
    ended: () => ended,
    state: () => (core ? { on, phase: core.phase, screen: core.phase === 'screen' ? core.screen.kind : null, view: core.view(now()), summary: core.summary(), geometry: core.g, hand: { ...core.hand }, lookCheck: core.check, gazeN } : null),
    core: () => core,
  };
}
