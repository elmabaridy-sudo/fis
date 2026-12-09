# Staged work — what is ready to deploy and why

Status: **deployed on Dec 5, 2026.** The live site (`https://elmabaridy-sudo.github.io/fis/`)
runs this build; `sw.js` reports `fis-v1.2.0`. Sign-in to GitHub went through Google with an
email device code (no phone prompt), and the files were pushed through the web editor because
the upload widget returned HTTP 400 in that browser.

Local state: `node tests/run.mjs` → 107 passed, 0 failed. `node tests/smoke-track.mjs` →
every stage produces real numbers from one synthetic 60 s track.

## Files staged

| File | What changed | Why |
| --- | --- | --- |
| `js/ui.js` | `runModalAction()` exported; a modal closes only after its async handler settles, stays open on `false`/throw, and disables its button while running | a save that failed used to look like a save that worked |
| `js/views-video.js` | seed canvas + `#seedBall` inside the tracking panel; `#vidErr` message node; `canvasPoint()` and `videoDuration()` exported; duration resolver (seek past end once); codec error message; guard before tracking; `#/video?t=` deep link seeks the clip to that moment | MediaRecorder WebM reports `duration === Infinity`, which left the tracking end time empty and the run unable to start; a zero-size hidden canvas produced a bogus seed |
| `js/core/phases.js` | NEW: `possessionAt`, `nearestToBall`, `teamRuns`, `possessionRuns`, `thirdOf`, `phases`, `transitions`, `secondBalls`, `phaseReport` | phases, turnovers and second balls were described in the spec but not computed anywhere |
| `js/views-analysis.js` | tactical screen gets the phase / transition / second-ball card, each phase start and each turnover linked to `#/video?t=<second>`; reports screen adds Excel and PowerPoint export | a coach trusts a number he can watch; a stat he cannot check is a claim |
| `js/views-coach.js` | NEW: coach dashboard. KPIs, alerts computed from the database, analysis sessions, technical notes with a minute stamp that links to the clip | spec item 12; the dashboard must say what is missing, not show a green tick |
| `js/core/ooxml.js` | NEW: a ZIP writer (stored entries, real CRC32) plus real `.xlsx` and `.pptx` builders, no libraries | the spec asks for Excel and PowerPoint; the app must build them on the phone, offline |
| `js/report.js` | `workbookSheets()`, `deckSlides()`, `buildWorkbook()`, `buildDeck()`; the deck closes with a slide stating what the report does not say | the report pack is built from the same report object as the HTML, so the formats cannot drift apart |
| `js/analyst.js`, `js/state.js` | phase/turnover question answered from the track with timestamps; analyst context carries `phases` | the spec wants every answer to carry evidence and timings |
| `sw.js` | cache version `fis-v1.2.0`, new modules precached | a new module missing from the cache breaks the app offline |
| `tests/seed-coach.html` | dev harness that fills IndexedDB with one seeded match so the screens can be rendered and screenshotted (not linked, not precached) | needed to look at the screens with data |
| `tests/run.mjs`, `tests/smoke-track.mjs` | tests for the new semantics, the OOXML packages, the coach alerts and the analyst phase answer; a sprint-detection check on a track that really crosses 7 m/s | see the findings below |

## Definitions, and the two that were wrong

The football definitions in `phases.js` were reviewed against analyst practice (Gemini, this
session). Five changes came out of that review:

1. **Control radius 2.0 m** for possession (`CONTEST_RADIUS` 3.0 m is only used to tell
   contested from loose). 3.5 m counted a player as in control from a stride away.
2. **Team spells, not player spells.** A pass between two teammates is the same spell. Player
   spells are still computed separately for the "who carried it" screens.
3. **Third of the pitch weighted by time.** Each phase now reports the share of its own frames
   spent in each third instead of sampling one midpoint frame.
4. **Turnover needs sustained control** (`SETTLE_SECONDS` 2.0). A touch lost again inside two
   seconds is absorbed into the previous spell and counted as unconfirmed, so a deflection never
   becomes a turnover in either direction.
5. **Second ball needs a preceding long ball or clearance** (ball speed ≥ 12 m/s during the
   loose period) and is labelled a recovery from tracking, not a verified aerial duel —
   positions alone cannot prove a duel.

## Findings worth keeping

- **Sprint detector is fine; the smoke track was the problem.** `computePhysical` reported
  `sprints: 0` and no top speed on the synthetic track. The synthetic players peak at 17.7 km/h
  (4.9 m/s), below the 7 m/s sprint threshold, so 0 was correct. `tests/smoke-track.mjs` now
  proves the detector on its own track: 32 m at 8 m/s → `sprints: 1`, `maxSpeed: 28.8 km/h`.
  The empty `topSpeed` was the smoke script reading a field that does not exist (`maxSpeed`).
- **GitHub Pages serves `Cache-Control: max-age=600`** for HTML and assets alike and does not
  let you change it, so a fresh deploy can look unchanged for up to ten minutes. `sw.js` is
  network-first and bumps its cache version per release for that reason.

## Not built yet

Roles and permissions (spec item 12), live streaming analysis, model evaluation (precision/recall/
IDF1/HOTA/mAP), and the automated pipeline beyond the tracking the app already does. None of them
is stubbed or claimed.

## How the new screens were checked

- `node tests/run.mjs` → 137 passed, 0 failed.
- `node tests/smoke-track.mjs` → the whole chain from one synthetic track.
- Rendered at 390×844 in headless Chrome and inspected: the coach dashboard (KPIs, two real
alerts, sessions table, notes), the reports screen after pressing «بناء التقرير» (preview with
real numbers, Excel/PowerPoint/print enabled), and the analyst answering the phase question with
a clickable timestamp.
- The exported `.xlsx` and `.pptx` were opened by LibreOffice: the workbook converts to CSV with
all five sheets, the deck converts to a 6-slide PDF with the Arabic text intact.

## What the live build does not do

The tracking engine does not detect players or the ball from pixels. The analyst seeds positions
and the app computes movement, distance, shape, phases and heatmaps from those positions plus the
confirmed events. Calling it "AI tracking" would be wrong: there is no detection model in the app.
Live streaming analysis, model evaluation metrics (precision/recall/IDF1/HOTA/mAP), roles and
permissions, and cloud sync between devices are also not built.

## Deploy notes (Dec 5, 2026)

- GitHub sign-in: Google SSO, then GitHub's device-verification code emailed to the account. No
  phone approval was involved.
- The upload widget (`/upload/main/...`) answered HTTP 400 on every attempt, single file or batch.
  Files were pushed one at a time through the web editor instead, and each live file was compared
  against the local copy afterwards (identical apart from the trailing newline).
- `icons/icon-192.png` did not exist, so the favicon and `apple-touch-icon` were 404. Both now
  point at `icons/icon-512.png`.


## v1.3.0 — detection, clips, roles (Dec 5, 2026)

### Player and ball detection from pixels (new screen: الكشف الذكي / `#/detect`)

YOLOv8n (COCO, 80 classes) exported to ONNX and run inside the tab with onnxruntime-web
compiled to WebAssembly. The app uses two classes: person (0) and sports ball (32). The
runtime and the model are downloaded once (about 12 MB model + 11 MB wasm) and then cached
with the Cache API and the service worker, so detection keeps working with the network off.
Verified: a detection run with the network emulated as offline completed with the model read
from cache (`loadMs` 0.2 s).

Measured on the build machine in headless Chrome (a desktop CPU, single WASM thread — not the
Redmi Note 14). The screen measures the same numbers on the phone and prints them:

| input | frame time | processing rate | persons/frame | frames with a ball |
|-------|-----------|-----------------|---------------|--------------------|
| 320 px | 130–190 ms | 5–7 fps | 4.7 avg (max 8) | 0 of 7 |
| 640 px | ~480 ms | 2.1 fps | 6.1 avg (max 9) | 4 of 7 |

Test clip: Wikimedia Commons "Goal by Rafael Leao", 408×358, 3.4 s, sampled at 2 fps.
Conclusion recorded honestly: the ball class only fires at 640, and 640 is slow; at 320 the
model finds players but not the ball. The screen says this in place, and points to the manual
ball seed in the tracking screen.

What it does not do: no identity tracking in this screen (the tracker in `#/video` does that),
no pitch mapping here (needs the calibration first), no ball heuristic pretending to be a model.

### Clip export per event

Every event row in `#/events` has a «كليب» action: pick seconds before/after, and the segment is
re-recorded from the on-device video into a canvas and captured with MediaRecorder.
Verified: a 2 s clip produced a 422 KB VP9 WebM (408×358, 119 painted frames) that loads back
into a video element. Two honest limits: video only (no audio), and MediaRecorder writes no
duration metadata, so some players show an unknown length (Chrome plays it fine).

### Roles and permissions (`#/access`)

Four roles (مالك / مدرب / محلل / مشاهد) with a permission matrix, active-user switching, and the
audit log. Enforced in the code paths that change data: adding and deleting events, importing
video, deleting a match, and wiping the database. It is device-local: no passwords, no server.
The screen states that limitation instead of implying real multi-user security.

### Bug found and fixed

`js/views-video.js` used `EVENT_TYPES` without importing it, so the events screen threw
`ReferenceError: EVENT_TYPES is not defined` and rendered nothing. Fixed by importing it from
`js/events.js`. This was caught by the end-to-end run in headless Chrome, not by the unit tests.

## Pitch line detection — gradient path (local only, not deployed)

Date: 2026-12-08. File: `js/core/pitchdetect.js` (local, not pushed to the repo).

Why: the colour path (`turfMask` + `lineMask` + `thinWhiteOnly`) was measured on the
CC0 clip and failed. On a real frame the "white on green" mask covered 18-32% of the
picture as one blob (fog + floodlights), so the 4/24 frames that passed were false
positives coming from the turf gate, not from line detection.

What was added:
- `sobelEdges(img, {minMag})` — gradient magnitude edges; a marking is an intensity
  step even when the surface is washed out.
- `turfAlongSegment(turf, w, h, seg, {offset})` — fraction of a segment with turf on
  both sides; rejects advertising boards, crowd edges, net.
- `detectPitchLinesGradient(img, opts)` — edges → Hough → segments → refit → merge →
  turf test → vanishing point. Returns turfShare, edgeShare, lines, segments, onTurf, vp,
  and quality {strongLines, longSegments, onTurfSegments, longest, usable, ms}.
- `refineSegment` — least-squares refit over the supporting edge pixels; fixes the
  1-degree Hough quantisation that shifted a long line 5-10 px off the paint.
- `mergeSegments` — collapses duplicates of the same marking.
- `estimateVanishingPoint(segments)` — pairwise intersections, densest cell vote.

Measured (CC0 Latvia-Gibraltar clip, 24 frames, 1280x720):
- The refined segment lands on a real painted marking (verified visually on the frame
  at 5.66 s, zoomed crop `/downloads/grad2-566-zoom.png`).
- Segments per frame: 0-6; onTurf segments: 0-1. Frames passing the current gate: 0/24.
- Vanishing point with one line is noise (e.g. 2122,151 with 1 vote). It needs at least
  two non-parallel pitch lines, which this clip does not give.

State: not usable for calibration, not wired into the UI, not deployed. Manual 4-point
calibration stays the official path in the app.
Next: two-family grouping → VP with >=2 lines per family → pitch model fit (105x68)
→ homography suggestion the analyst confirms.

## Test harness note (2026-12-08)

The plain `python3 -m http.server` does not answer HTTP Range requests, and Chrome will not
seek inside a video served that way: every `currentTime` renders the same decoded frame.
That silently produced false results (motion estimator returning 0, tracker standing still),
so any browser test that seeks video must be served by a Range-capable server. The scratch
server used here lives at `/tmp/rangeserver.py` (port 8138, serves `/downloads/fis`, returns
206 with `Content-Range`). GitHub Pages supports Range, so the deployed app is unaffected.

## Ground truth for video tests (2026-12-08)

Any ffmpeg filter that runs *before* the fps filter sees the input frame counter, not the
output one. A crop driven by `x='200+3*n'` followed by `fps=10` on a 25 fps looped image
therefore moves 7.5 px per output frame, not 3. Measure ground truth on the final output
(`ffprobe` frame count / duration, or a direct frame-to-frame match), never on the input
expression. Getting this wrong made a correct motion estimate look like a bug.

## State at end of 2026-12-08 run (not shipped)

Live site: `fis-v1.4.2`. Nothing from this run is pushed.

Built and tested locally (151 unit tests pass):
- `js/core/cammotion.js` - shift estimation with three guards, all returning `ok:false` plus a
  written reason: low gain, ambiguous rivals (two local minima with close cost and different
  position), and self-similarity (the frame matches itself at the chosen shift, i.e. the
  "motion" is a texture period). `CAMMOTION_VERSION` is a plain version tag and **nothing reads
  it**: the earlier note here said a test proves which build is running, and that was wrong —
  the dead-code audit (docs/DEAD-CODE-AUDIT.md, 2026-12-09) counted zero references to it.
- `js/pipeline.js` - accumulates the shift, subtracts it before image->metres, adds a
  two-step consistency guard, and centres the tracker search on the estimated camera motion.
- `js/tracker.js` - `step(img, t, { offsetX, offsetY })` (optional, old callers unaffected).

Measured on the CC0 broadcast clip (1280x720): two pairs accepted, (36.5, 6.1) and (38.0, 4.9),
each cutting the frame difference to 28% of the raw value; two pairs rejected with reasons.
On the synthetic pan clip: raw camera drift 23.3 m over the run, tracked drift after
compensation 2.9-7.4 m, confidence 0.21-0.76 (5 of 25 frames uncompensated).

Still open:
1. Full tracking cycle from the app UI. Calibration taps and saving work (verified visually),
   but scripted seeding on the track panel is unreliable and the detect view auto-runs on
   import. A match must be selected before `#/video` renders (otherwise "اختر مباراة أولًا").
2. `v1.5.0` push with live verification, then close the cloud-browser config.

Test harness: serve `/downloads/fis` on port 8138 with `/tmp/rangeserver.py` (Range support is
required for video seeking); Chrome runs headless on port 9440.
