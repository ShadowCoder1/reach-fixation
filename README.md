# Reaching task with fixation

Centre-out reaching to eight targets with a webcam check that the eyes stay on the centre. The eye tracker is saccade.js (`@saccadejs/core` 1.0.0, https://github.com/jspsych/saccadejs), its 13-dot calibration with the default timing, its eye model and its default fit. In Chrome and Edge it runs on its own thread, so it does not slow the cursor down.

Open: https://shadowcoder1.github.io/reach-fixation/

Short version (40 reaches): https://shadowcoder1.github.io/reach-fixation/?demo=1

Options in the address: `cycles=3,20,3` (baseline, clamp, no feedback; 8 reaches per cycle), `clamp=15` or `clamp=-15` (degrees, counter-clockwise positive; random when left out), `window=0.6` (how far the gaze may move from the middle during a reach, as a fraction of a quarter of the screen height; the default), `fixrule=toward` (only a gaze shift towards the target stops a trial; by default a shift in any direction does), `nofix=1` (fixation measured but never enforced), `showgaze=1` (a small grey dot where the tracker puts the eyes; for setting up only, people follow the dot), `id=...` (participant id written into the data).

Before the reaches there are two practice parts with the gaze shown as a yellow ring: the eyes go to each of the eight targets (the check that the tracker works), then they stay on the middle while the targets appear. The data holds both under `practice`.

Escape pauses the task; the pause screen has a button to end it early and keep the data.

The camera picture is processed in the browser and never leaves the computer. Nothing is sent anywhere: the data (JSON and a CSV table) is offered as downloads at the end.

Third-party code: see THIRD_PARTY.txt.
