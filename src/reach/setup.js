// The experimenter's page (setup.html): builds the participant link from the form and checks the design: targets
// per cycle in the blind and the seen field, the time it takes, whether a look within the fixation window could
// bring a blind-field target into the seen field, and whether the targets fit on the screen.
import { SPOT_BAND } from './blindspot.js?v=428bf6ef78';
import { targetSet } from './core.js?v=428bf6ef78';

const $ = (id) => document.getElementById(id);
const IDS = ['field', 'meridian', 'ecc', 'sparing', 'size', 'windowdeg', 'distcm', 'blindspot', 'screencm', 'c1', 'c2', 'c3', 'clamp', 'clampdir', 'breakmin', 'recalmin', 'pid'];
const rad = (d) => d * Math.PI / 180;
const fmt = (v) => String(Math.round(v * 10) / 10);

function li(text, bad = false) { const e = document.createElement('li'); e.textContent = text; if (bad) e.className = 'bad'; return e; }

function update() {
  const v = (id) => $(id).value.trim(); const n = (id) => Number(v(id));
  const field = v('field'); const meridian = $('meridian').checked;
  const { targets, fields } = targetSet(field || null, meridian);
  const ecc = n('ecc'); const sparing = n('sparing'); const size = n('size'); const w = n('windowdeg'); const dist = n('distcm');
  const scr = v('screencm') === '' ? null : n('screencm');
  const cyc = [n('c1'), n('c2'), n('c3')]; const reaches = cyc.reduce((s, c) => s + c, 0) * targets.length;
  const out = [];
  const count = (k) => targets.filter((a) => fields && fields[a] === k).length;
  out.push(li(field
    ? `${targets.length} targets a cycle: ${count('blind')} in the blind field, ${count('seen')} at the mirror places in the seen field${count('meridian') ? `, ${count('meridian')} on the vertical meridian` : ''} (polar angles ${targets.join(', ')}; 0 is right, counter-clockwise). A beep marks each target.`
    : `8 targets all around the middle (polar angles ${targets.join(', ')}).`));
  const minutes = reaches * 4.4 / 60; const recal = n('recalmin'); const spot = $('blindspot').checked;
  const recals = recal > 0 ? Math.floor(minutes / recal) : 0;
  out.push(li(`${reaches} reaches in all (${cyc.map((c) => c * targets.length).join(' + ')}), about ${Math.round(minutes + 3 + recals * 0.7 + (spot ? 0.5 * (1 + recals) : 0))} minutes with ${spot ? 'the practice, the rests, the calibrations and the distance checks' : 'the practice, the rests and the calibrations'}.`));
  if (cyc.every((c) => c === 0)) out.push(li('There are no trials.', true));
  if (!(ecc > sparing)) out.push(li(`The targets (${fmt(ecc)} degrees) must be further out than the macular sparing (${fmt(sparing)} degrees).`, true));
  // The worst case: the eyes at the edge of the fixation window, towards the target. How far the target's edge then
  // is from the seen field: from the vertical meridian (and the horizontal one for a quadrant), and from the spared
  // middle.
  if (field) {
    const quad = field.length === 3; let worst = Infinity; let at = null;
    for (const a of targets.filter((t) => fields[t] === 'blind')) {
      const m = Math.min(ecc * Math.abs(Math.cos(rad(a))), quad ? ecc * Math.abs(Math.sin(rad(a))) : Infinity, ecc - sparing) - w - size / 2;
      if (m < worst) { worst = m; at = a; }
    }
    out.push(li(worst > 0
      ? `With the eyes anywhere in the fixation window, every blind-field target stays at least ${fmt(worst)} degrees inside the blind field (closest: the target at ${at}).`
      : `A look that stays inside the fixation window could bring the target at ${at} into the seen field (by ${fmt(-worst)} degrees). Use targets further out, a smaller window, or smaller targets.`, worst <= 0));
  }
  const pxCm = (deg) => dist * Math.tan(rad(deg));
  if (scr) {
    const half = scr / 2; const r = pxCm(size / 2);
    const xNeed = Math.max(...targets.map((a) => pxCm(ecc) * Math.abs(Math.cos(rad(a))))) + r;
    const yNeed = Math.max(...targets.map((a) => pxCm(ecc) * Math.abs(Math.sin(rad(a))))) + r;
    // The height is not asked for: checked for the two usual shapes, 16:10 (most Macs) and 16:9 (most other laptops).
    const fits = (ratio) => xNeed <= half && yNeed <= half * ratio;
    const need = `they need ${fmt(2 * xNeed)} x ${fmt(2 * yNeed)} cm`;
    out.push(fits(9 / 16) ? li(`The targets fit on a screen ${fmt(scr)} cm wide (${need}; the task checks the real screen).`)
      : fits(10 / 16) ? li(`The targets fit on a 16:10 screen ${fmt(scr)} cm wide (most Macs) but not on a 16:9 one (most other laptops): ${need}, and a 16:9 screen this wide is ${fmt(scr * 9 / 16)} cm tall. The task checks the real screen and says if they do not fit.`, true)
      : li(`The targets do not fit on a screen ${fmt(scr)} cm wide at ${fmt(dist)} cm (${need}). Use a smaller target distance or sit closer.`, true));
  } else out.push(li('The participant measures the screen with a bank card; the task checks that the targets fit.'));
  const lo = Math.round(dist * (1 - SPOT_BAND)); const hi = Math.round(dist * (1 + SPOT_BAND));
  out.push(li(spot
    ? `The blind-spot test measures how far the participant sits (about 3 cm off on average in Li et al. 2020), with the ${field && field[0] === 'L' ? 'right eye (its blind spot is on the right, in the seen field)' : 'left eye (its blind spot is on the left)'}. ${lo} to ${hi} cm is accepted and the targets are drawn for the distance measured; otherwise the participant is asked to move to ${fmt(dist)} cm. Each trial also gets a distance from the size of the face in the camera picture.`
    : `The distance is not measured: the participant is asked to sit at ${fmt(dist)} cm and the targets are drawn for ${fmt(dist)} cm.`, false));
  out.push(li(`At ${fmt(dist)} cm, 1 degree is ${fmt(pxCm(1) * 10)} mm on the screen; the targets are ${fmt(pxCm(ecc))} cm from the middle.`));
  $('checks').replaceChildren(...out);

  const qs = new URLSearchParams();
  if (field) qs.set('field', field);
  if (field && meridian) qs.set('meridian', '1');
  qs.set('ecc', fmt(ecc)); qs.set('size', fmt(size)); qs.set('windowdeg', fmt(w)); if (sparing > 0) qs.set('sparing', fmt(sparing));
  qs.set('distcm', fmt(dist)); if (!spot) qs.set('blindspot', '0'); if (scr) qs.set('screencm', fmt(scr));
  qs.set('cycles', cyc.join(','));
  // clamp=+-N: that size and direction; clampdeg=N: that size, the direction drawn at random for each participant
  if (cyc[1] > 0) { if (v('clampdir') === '') qs.set('clampdeg', fmt(n('clamp'))); else qs.set('clamp', fmt(Number(v('clampdir')) * n('clamp'))); }
  qs.set('breakmin', String(n('breakmin'))); qs.set('recalmin', String(n('recalmin')));
  if (v('pid')) qs.set('id', v('pid'));
  for (const [k, val] of [...qs]) if (val === '') qs.delete(k);
  $('link').value = `${new URL('./', location.href).href}?${qs.toString()}`;
  $('copied').textContent = '';
}

for (const id of IDS) { $(id).addEventListener('input', update); $(id).addEventListener('change', update); }
$('copy').addEventListener('click', async () => { $('link').select(); try { await navigator.clipboard.writeText($('link').value); $('copied').textContent = 'Copied.'; } catch { document.execCommand('copy'); $('copied').textContent = 'Copied.'; } });
update();
