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
