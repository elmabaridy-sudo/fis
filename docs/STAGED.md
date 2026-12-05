# Staged work — what is ready to deploy and why

Status: **tested locally, not deployed.** Deploy is blocked because the GitHub session for
`elmabaridy-sudo` expired and password sign-in is disabled on that account. The live site
(`https://elmabaridy-sudo.github.io/fis/`) is therefore running an older build.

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
