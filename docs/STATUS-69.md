# STATUS-69 — automatic calibration from the pitch markings (fis-v1.6.97)

Run of 10 December 2026, 4:20–4:35 PM. Follows `docs/STATUS-68.md`.

## What shipped

| File | Change |
| --- | --- |
| `js/core/autocalib.js` | **new** — `frameMarkings`, `calibCoverage`, `refineCalib`, `autoCalibrate` |
| `js/core/pitchdetect.js` | **was never in the repo** (contents API returned 404). Pushed this run; the local copy is now published |
| `js/core/pitch.js` | `pitchModelPolylines(dims, { circle })` moved into core; the view delegates to it |
| `js/views-video.js` | the calibration screen measures the four points against the detected paint, nudges them onto it, and reports both numbers |
| `tests/run.mjs` | 11 new assertions (8 behavioural, 3 source guards) |
| `sw.js` | `fis-v1.6.97` |

Test suite: **680 passed, 0 failed**.

## The check, measured both ways

Frames drawn through a known homography, so the right answer is known exactly:

| Case | Samples on paint | Lines matched |
| --- | --- | --- |
| correct calibration | 64/96 = 0.67 | 4/6 |
| corners shifted 15 px | 4/94 = 0.04 | 0/6 |
| corners perturbed 18.8 px, after refinement | 64/96 = 0.67 | 4/6, corner error 18.8 → 1.4 px |
| calibration already correct | unchanged (0.3 px mean move) | — |
| frame with no markings | no number, reason returned | — |

Same code, live on the deployed site (module imported in the page): before 12/105 samples on 0/6 lines (0.11), after 64/96 on 4/6 (0.67), points moved 18.4 px, `applied: true`.

The centre circle is excluded from coverage: the detector finds straight runs only, so counting a curve would measure the detector, not the calibration.

## On the real clip

`video-85daf179.mp4`: 1622 frames, 64.9 s, 640×360. Sampled every 12th frame (136 frames):

- turf share ≥ 0.45: 84/136 frames
- ≥ 3 detected segments: 82/136
- pass the detector's own `usable` gate: 33/136
- detection time: median 39 ms, max 139 ms per frame

**Failure found, with the frame that shows it:** the frame with the most detected lines (21) is a close-up of a goal net — the net mesh reads as pitch markings. Another high-scoring frame was a goal celebration where shirt and limb edges were detected. Line count alone therefore cannot decide whether a frame is a good calibration frame, so automatic calibration without the analyst's four taps is **not shipped**.

## Incident, recorded so it does not repeat

Pushing `js/views-video.js` broke the live video screen for about three minutes, because it imports `autocalib.js`, which imports `pitchdetect.js`, which did not exist in the repository. Fixed by pushing the file. Separately, the service worker served the previous `pitch.js` to the module loader after the new version had deployed; clearing caches and unregistering the worker fixed it. Check the repository, not the local copy, before wiring an import.

## Next

1. Gate the detector so a net or a crowd of shirts cannot pass: require both line families, a consistent vanishing point, and a minimum turf share. Then retry full automatic calibration on wide frames.
2. Exercise the four-tap path in the browser on a real clip (the module is live and proven in node; the tap flow has not been run yet).
3. Player names, then the new UI.
