# Browser checks

The checks drive the real app in a browser with Playwright. Nothing is mocked: the 3D view, the sound engine and the match clock all run as they do for a visitor.

Serve `app/` on port 4173 first, from the repository root:

```bash
python3 -m http.server 4173 --bind 127.0.0.1 --directory app
```

Results are written to `qa-results/`: a summary, a JSON report and screenshots.

| Script | What it checks | How to run it |
|---|---|---|
| `run.cjs` | The main suite: 22 checks in each of two profiles, an iPhone-size WebKit viewport and desktop Chromium. It covers the landing page and viewport, the analogue clock, runtime integrity, start-up within 3 s, a non-blank WebGL canvas, page errors and missing files, rotation, tap targets, automated accessibility on the seat view, memory and DOM growth, zoom, drag, seat changes and the map, the booking journey, the sound and pause controls, the official ticket link, three seat views, the clock in normal motion and the live rally | `npm --prefix qa run qa` (also the "Browser checks" workflow) |
| `m1-clock.cjs` | The match clock, event timeline, court sounds and umpire timing on Centre Court (192 checks) | `BASE=http://127.0.0.1:4173 node qa/m1-clock.cjs` |
| `price-range-a1.cjs` | Centre Court prices appear as the day's indicative range, and the seat card, sample ticket and recommender agree (75 checks) | `BASE=http://127.0.0.1:4173 COMMIT=$(git rev-parse HEAD) node qa/price-range-a1.cjs` |
| `render-profile.cjs` | A start-up profile in a cold browser: what is sent to the GPU, and when. A diagnostic, not a pass or fail check | Loaded by `run.cjs` |
| `stamp.cjs` | Writes `VERSION` and the checked-out commit into `app/build-info.js` | Before the suite, and before each deployment |

Install the dependencies once with `cd qa && npm install && npx playwright install chromium webkit`. `package-lock.json` pins Playwright 1.63.0, pngjs 7.0.0 and axe-core 4.10.3.

## Reading the results

- The summary counts PASS, FAIL, BLOCKED and missing checks separately, and says READY only when every expected check passed. A profile whose browser could not start is BLOCKED, never a pass.
- `report.json` records what was tested: the commit, the tool and browser versions and the folder served.
- Screenshots are diagnostic captures, not approved reference images.
- WebKit on Linux runs in an iPhone 16-size touch viewport. It does not reproduce iOS graphics, audio, memory or Safari exactly, so these checks do not replace testing on a real phone.
- The 3 s start-up limit is an engineering check against a local server, not a real network measurement. Without a GPU, as on GitHub's hosted runners and in most containers, the browser draws in software and this check fails: in the project's own runs, start-up took 3.3 to 4.5 s in a container and 11 to 28 s on hosted runners. So the "Browser checks" job can end in failure while every other check passes; the summary lists each check. Judge start-up on a real device.
- Heap growth is measured where the browser exposes it; DOM growth is a proxy. Accessibility is an automated axe subset, not a full conformance audit.

## Inside the main suite

- **Booking journey:** seat 108, then the sample ticket, saved and reopened; the first recommendation lands on its stated gangway and row; then No.1 Court and back to Centre Court.
- **Clock, reduced motion** (the default profile): the second hand is hidden by design, the hour and minute hands match local time, and the digital time advances.
- **Clock, normal motion** (its own browser context, New York time zone, a fake clock): the second hand moves, midnight rolls over, "Wimbledon time" shows London time, and nothing moves while the tab is hidden.
- **Live rally** (its own context, sound on): sampled until two points complete. The point total never jumps or goes back, the score changes exactly when a point ends, and Web Audio sources start. Three deliberately broken sequences built from the recorded samples must be rejected, which tests the checker itself, and a paused rally must stay still for 12 s.
- Checks that run in their own context collect their own page errors and failed requests, and fail on any.
