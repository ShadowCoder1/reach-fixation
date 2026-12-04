# Reaching task with fixation

Centre-out reaching to eight targets with a webcam check that the eyes stay on the centre. The eye tracker is saccade.js (`@saccadejs/core` 1.0.0, https://github.com/jspsych/saccadejs), its 13-dot calibration with the default timing, its eye model and its default fit. In Chrome and Edge it runs on its own thread, so it does not slow the cursor down.

Set up a participant: https://shadowcoder1.github.io/reach-fixation/setup.html (the experimenter fills in the blind field, the target distance, the screen and the viewing distance, the trials and the rests; the page checks the design and gives the participant link).

Short demo: https://shadowcoder1.github.io/reach-fixation/?demo=1

Blind field (`field=RH`, `LH`, `RUQ`, `LUQ`, `RLQ` or `LLQ`): half the targets fall in the blind field and half at the mirror places in the seen field, each cycle; none closer than 22.5 degrees of polar angle to a meridian unless `meridian=1` adds the vertical meridian. A beep marks each target onset, and in the eye practice the target moves out from the middle so that it can be followed into the blind field.

Degrees of visual angle: `ecc` (target distance), `size` (target diameter), `windowdeg` (fixation window radius) and `sparing` (macular sparing; the targets must lie beyond it), with `distcm` (the viewing distance the participant is asked to sit at) and `screencm` (screen width; without it the participant measures the screen with a bank card). The task stops with a message when the targets do not fit on the screen.

Viewing distance: measured with the blind-spot test of the virtual chinrest (Li, Joo, Yeatman and Reinecke 2020, Scientific Reports 10:904) after the camera check and again before every planned calibration. One eye is covered; the other looks at a square while a red dot moves away from it, and the participant presses the space bar when the dot disappears; the distance is the square-to-dot distance over tan(13.5 degrees), from the 5 presses that agree best. The open eye is the one whose blind spot lies in the seen field (the right eye for `LH`, `LUQ`, `LLQ`). A distance within 20% of `distcm` is taken and the targets are drawn for it; otherwise the participant is asked to move and the test is done again. Between tests, each trial gets a distance from the size of the face in the camera picture (`head_dist_cm` in the CSV, beside `view_dist_cm`, the distance the trial was drawn for). `blindspot=0` turns the test off (the distance asked for is then taken as it is).

Calibration: saccade.js's 13 places, the middle first and last, the other 12 in a random order, the dot gliding from one to the next. Rests come every `breakmin` minutes (default 5) and the calibration is done again at a rest every `recalmin` minutes (default 10).

Other options: `cycles=3,20,3` (cursor shown, clamped, no cursor; one reach per target a cycle; `0,0,N` is no-feedback reaching only), `clamp=15` or `clamp=-15` (degrees, counter-clockwise positive), `clampdeg=15` (size, direction at random), `window=0.6` (fixation window as a fraction of a quarter of the screen height, when not in degrees), `fixrule=toward`, `nofix=1` (fixation measured but never enforced), `showgaze=1` (setting up only), `id=...`.

Before the reaches there are two practice parts with the gaze shown as a yellow ring: the eyes go to each target, then they stay on the middle while the targets appear. The data holds both under `practice`; each trial row has its `target_field`.

Escape pauses the task; the pause screen has a button to end it early and keep the data.

The camera picture is processed in the browser and never leaves the computer. Nothing is sent anywhere: the data (JSON and a CSV table) is offered as downloads at the end.

Third-party code: see THIRD_PARTY.txt.
