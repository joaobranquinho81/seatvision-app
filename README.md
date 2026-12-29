<div align="center">

# SEATVISION

**See the view from your seat before you buy the ticket.**

[**▶ Try the live demo**](https://joaobranquinho81.github.io/seatvision-app/) · [Features](#features) · [Run it locally](#run-it-locally) · [Tests](#tests) · [Credits](CREDITS.md)

<a href="https://joaobranquinho81.github.io/seatvision-app/"><img src="docs/images/seat-view.jpg" alt="Centre Court seen from a Level 3 seat, with spectators in front and the players on court, rendered in the browser by SEATVISION" width="100%"></a>

</div>

SEATVISION is a seat explorer for Centre Court that runs in the browser. Choose a level, gangway and row, and the app puts you in that seat in 3D: the court, the crowd around you, and the sound of a live rally heard from where you sit. Switch seats to compare, see the day's indicative price range, then follow the link to the official ticket site.

> **Independent portfolio concept.** Not affiliated with, endorsed by or connected to Wimbledon, The Championships or the All England Lawn Tennis Club. The 3D views are illustrative: positions, distances and obstructions are approximate. Prices are an indicative range, not live availability.

<p align="center">
  <img src="docs/images/phone-welcome.jpg" alt="The welcome page on a phone" width="30%">&nbsp;
  <img src="docs/images/phone-seat.jpg" alt="A seat view on a phone, with the seat card" width="30%">&nbsp;
  <img src="docs/images/phone-map.jpg" alt="Choosing a seat on the court plan on a phone" width="30%">
</p>

## Features

- **The view from your seat, in 3D.** Pick a level, gangway and row on Centre Court and look around from that seat. Drag to look around, and zoom with the + and − buttons. Built with three.js and WebGL.
- **Sound from where you sit.** Court sounds recorded at real tennis are placed by their distance from your seat, under a crowd bed and applause. An umpire calls the score once the applause dies away.
- **A live match.** One match clock drives the rally, the score, the scoreboard and the umpire, so what you see and hear stays in step.
- **Plan the visit.** A seat card with the day's indicative price range, a court plan, a sample ticket you can save and reopen, and seat recommendations.
- **More than one court.** Visit No.1 Court, or walk the grounds outside.
- **Made for phones.** Touch controls, 44 px tap targets on the primary controls, respect for the reduced-motion setting, and a hint for iPhones in silent mode, where web audio is muted.
- **Private by design.** No accounts, no analytics and no server: the app is static files. A saved sample ticket stays in your browser.

## Run it locally

SEATVISION is a static site with no build step. Serve the `app/` folder with any static file server:

```bash
python3 -m http.server 4173 --directory app
```

Then open <http://127.0.0.1:4173/index.html>.

## Tests

The browser checks drive the real app with [Playwright](https://playwright.dev) in desktop Chromium and an iPhone-size WebKit viewport, with nothing mocked:

```bash
cd qa && npm install && npx playwright install chromium webkit && cd ..
python3 -m http.server 4173 --bind 127.0.0.1 --directory app &
npm --prefix qa run qa                                   # main suite: 22 checks per browser
BASE=http://127.0.0.1:4173 node qa/m1-clock.cjs          # match clock, court sounds and umpire timing
BASE=http://127.0.0.1:4173 COMMIT=$(git rev-parse HEAD) node qa/price-range-a1.cjs   # price range
kill %1                                                  # stop the local server
```

They cover start-up time, a non-blank 3D canvas, page errors and missing files, runtime integrity, tap targets, automated accessibility, memory growth, seat changes, the booking journey, the sound controls and the live rally. [`qa/README.md`](qa/README.md) explains each check and what the results do and do not prove. Automated checks do not replace testing on a real phone.

The same suite can be started from the **Actions** tab ("Browser checks"). GitHub's runners have no GPU, so expect the start-up check to fail there. Every push to `main` deploys `app/` to GitHub Pages.

## Project layout

| Path | What it holds |
|---|---|
| `app/index.html` | The page: welcome, seat card, court plan, dialogs |
| `app/experience.js` | The 3D experience, the sound engine and the match clock, with three.js r128 bundled |
| `app/people.js` | The seated spectator models |
| `app/audio/` | Court recordings and umpire calls, each with an `index.json` describing its sources |
| `app/materials-f74/`, `app/textures-f834/` | Surface materials and the procedurally generated court and site textures |
| `app/visitor-packs/` | The visitors who walk the grounds |
| `app/F8361-welcome-runtime-manifest.json` | Size and SHA-256 of each runtime file except the generated `build-info.js`; the integrity check compares the files in `app/` with it |
| `qa/` | The browser checks |

`app/experience.js` is a built file. Parts of it were machine-shortened by an earlier build step, so some names (such as `_0x59f756`) carry no meaning. Please open an issue before a large change to it.

## Contributing

Ideas, bug reports and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Licence

The code is released under the [MIT licence](LICENSE). Recordings, models, materials and other assets keep their own licences, mostly CC0; each source is listed in [CREDITS.md](CREDITS.md). The licence grants no right to use any trademark.
