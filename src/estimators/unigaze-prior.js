// The prior of the personal calibration layer "cam.og.zero" for the UniGaze-B stream: offset and gain per axis,
// from 51 people of the Eye of the Typer dot tests. Copied from lab/results/e3_prior_unigaze_eott.json,
// layers["cam.og.zero"] (made by lab/experiments/owner_teacher.py prior). Axis 0 is pitch, axis 1 is yaw; the
// coefficients of an axis are [gain minus 1, times 10 per degree ; offset in degrees]. mean is zero (the prior is
// centred on "no correction"), var the mean square of each coefficient over people (deg^2), sigma2 the pooled
// variance of the per-fixation residual of each axis (deg^2). The ridge penalty of coefficient k on axis j is
// sigma2[j] / var[j][k], as lab/fovea_lab/personal.py Linear.fit builds it.
// The network itself is under the ModelGo MG-NC-RAI-2.0 licence (research use, non-commercial).
export const PRIOR_OG_ZERO = {"mean": [[0.0, 0.0], [0.0, 0.0]], "var": [[2.1230678455080265, 11.007305648244955], [1.211299540536747, 1.8875536153843475]], "sigma2": [1.3471720972134482, 3.584905641750233], "people": 51};
