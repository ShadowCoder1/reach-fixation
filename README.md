# Reaching task with fixation

Centre-out reaching to eight targets with a webcam check that the eyes stay on the centre.

Open: https://shadowcoder1.github.io/reach-fixation/

Short version (40 reaches): https://shadowcoder1.github.io/reach-fixation/?demo=1

Options in the address: `cycles=3,20,3` (baseline, clamp, no feedback; 8 reaches per cycle), `clamp=15` or `clamp=-15` (degrees, counter-clockwise positive; random when left out), `window=0.7` (fixation window during a trial, as a fraction of the target distance; the default), `nofix=1` (fixation measured but never enforced), `fixrule=any` (a gaze shift in any direction stops a trial; by default only a shift towards the target does), `showgaze=1` (for setting up only: shows where the tracker puts the eyes, an orange dot, with the zone that counts as looking at the middle and the numbers the rules use; never in a real run, people follow the dot), `id=...` (participant id written into the data).

The camera picture is processed in the browser and never leaves the computer. Nothing is sent anywhere: the data (JSON and a CSV table) is offered as downloads at the end.

Third-party files: see THIRD_PARTY.txt.
