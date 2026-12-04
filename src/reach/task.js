// The reaching task on the page: a black full-window canvas in OnPoint's look
// (white start ring in the middle, white cursor, blue target, white sans-serif
// text), the mouse through pointer lock as in OnPoint, two tones, and the data
// at the end. All rules live in core.js; this file only connects it to the
// browser. The live page gives it the tracker's gaze points through sample().
import { ReachCore, toCsv } from './core.js?v=428bf6ef78';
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
      const o = audio.createOscillator(); const g = audio.createGain(); const t = audio.currentTime; const d = kind === 'done' ? 0.07 : kind === 'go' ? 0.12 : 0.28;
      o.frequency.value = kind === 'done' ? 880 : kind === 'go' ? 600 : 200;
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
      // The text sits above the ring, left-aligned in a column in the middle (easier to read with a field loss than
      // centred lines), and is made smaller until it fits there, never below a floor of about 2.6% of the height.
      const top = g.H * 0.05; const room = g.cy - 2.2 * g.startR - top; const floor = Math.max(14, Math.round(g.font * 0.66));
      for (let size = Math.round(g.font * 0.82); size >= floor; size -= 1) {
        ctx.font = `${size}px sans-serif`;
        const colW = Math.min(g.W * 0.86, size * 44);
        const paras = v.lines.map((l) => wrap(l, colW)); const lh = size * 1.3; const gap = size * 0.5;
        const height = paras.reduce((s, p) => s + p.length * lh, 0) + gap * (paras.length - 1);
        if (height > room && size > floor && v.ring) continue;
        const widest = Math.max(...paras.flat().map((l) => ctx.measureText(l).width));
        const x0 = g.cx - widest / 2;
        let y = v.ring ? Math.max(top, g.cy - 2.2 * g.startR - height) + lh / 2 : g.cy - height / 2 + lh / 2;
        ctx.fillStyle = c.text; ctx.textAlign = 'left';
        for (const p of paras) { for (const l of p) { ctx.fillText(l, x0, y); y += lh; } y += gap; }
        ctx.textAlign = 'center';
        break;
      }
    }
    if (v.ring) {
      ctx.beginPath(); ctx.arc(g.cx, g.cy, g.startR, 0, 2 * Math.PI); ctx.lineWidth = 4; ctx.strokeStyle = c.start; ctx.stroke();
      if (v.filled) { ctx.fillStyle = c.start; ctx.fill(); }
    }
    if (v.target) disc(v.target, g.targetR, v.found ? c.found : c.target);
    if (v.gaze) { ctx.beginPath(); ctx.arc(v.gaze.x, v.gaze.y, g.startR * 0.75, 0, 2 * Math.PI); ctx.lineWidth = 6; ctx.strokeStyle = c.gaze; ctx.stroke(); }
    if (v.cursor) disc(v.cursor, g.cursorR, c.cursor);
    ctx.font = `${Math.round(g.font * 0.82)}px sans-serif`;
    if (v.prompt) { ctx.fillStyle = c.text; ctx.fillText(v.prompt, g.cx, v.ring ? g.cy + 3.4 * g.font : g.cy + 2.5 * g.font); }
    if (v.note) { ctx.fillStyle = c.warn; ctx.fillText(v.note, g.cx, g.cy + 5 * g.font); }
    if (v.message) { ctx.font = `${g.font}px sans-serif`; ctx.fillStyle = v.message.warn ? c.warn : c.text; ctx.fillText(v.message.text, g.cx, g.cy - 2.6 * g.font); }
    if (v.hint) { ctx.font = `${Math.round(g.font * 0.7)}px sans-serif`; ctx.fillStyle = c.text; ctx.fillText(v.hint, g.cx, g.cy + 3.4 * g.font); }
    // showgaze=1, for setting up only (a participant would follow it): a small grey dot where the tracker puts the
    // eyes, the median of its last few trusted answers, as the fixation rule sees it.
    if (showGaze) { const m = core.fix.medianAt(); if (m) disc({ x: g.cx + m.x, y: g.cy + m.y }, 5, '#888'); }
  }

  function grab() {
    if (!lock || document.pointerLockElement === root) return;
    try { const p = root.requestPointerLock(); if (p && p.catch) p.catch(() => {}); } catch { /* refused: the mouse still moves the cursor */ }
  }
  function onMove(e) { if (on) core.move(e.movementX || 0, e.movementY || 0, e.timeStamp > 0 ? e.timeStamp : now()); }
  function onKey(e) {
    if (!on || e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    if (k === ' ' && core.phase === 'screen' && core.screen.kind === 'small' && !document.fullscreenElement && document.documentElement.requestFullscreen) document.documentElement.requestFullscreen().catch(() => {});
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
    // A new viewing distance: the task is drawn for it (only while it is closed).
    setView(view) { core.setView(view, now()); },
    layout() { if (on) layout(); },
    // One gaze answer of the tracker: x, y in px of the window (null when there is none), blink (eyelid) or weight (saccade.js), face, dist (cm, from the face size).
    sample(s) {
      if (!on || !core) return;
      const at = now(); lastGaze = s; gazeN++; if (gazeFirst === null) gazeFirst = at; gazeLast = at;
      core.gaze({ t: s.t, at, x: s.x, y: s.y, blink: s.blink, weight: s.weight, face: s.face, dist: s.dist });
    },
    result,
    hasData: () => !!core && core.trials.length > 0,
    ended: () => ended,
    state: () => (core ? { on, phase: core.phase, screen: core.phase === 'screen' ? core.screen.kind : null, view: core.view(now()), summary: core.summary(), geometry: core.g, hand: { ...core.hand }, practice: { look: core.check, stay: core.stayRun }, gazeN } : null),
    core: () => core,
  };
}
