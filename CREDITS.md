# Credits and licences

SEATVISION's own code is released under the [MIT licence](LICENSE). The assets below keep their own licences. Every source is recorded next to the asset, so anyone can check it.

| What | Source and licence | Recorded in |
|---|---|---|
| 3D engine | [three.js](https://threejs.org), MIT, © 2010–2021 three.js authors; its licence header is kept in the bundled code, and its full licence text is at the end of this file | `app/experience.js` |
| Court sounds: hits, bounces, applause, crowd | Recordings from [Freesound](https://freesound.org), CC0 1.0 (public domain) | `app/audio/court/index.json` (each source and author) |
| Rally loop | Mixed by this project from the CC0 court clips above and nothing else: serves, groundstrokes, a volley, bounces, applause and the crowd murmur | `app/Rally-audio.m4a`, `app/fallback-audio.mp3` (the same mix in two formats) |
| Umpire calls | Synthesised speech from an open-source text-to-speech model with Apache-2.0 weights; the player names in the calls are invented | `app/audio/umpire/index.json` (voice settings and processing) |
| Grass, paving, brick, sky and birdsong | [ambientCG](https://ambientcg.com), [Poly Haven](https://polyhaven.com) and Freesound, CC0 1.0 | `app/materials-f74/manifest.json` |
| Spectators | [Innerscene](https://www.innerscene.com), CC0 1.0; the models are built with MakeHuman assets, CC0 | `app/people.js` (each model's link) |
| Ball kids' movement | Sampled from the Quaternius Universal Animation Library, CC0 1.0 | `app/experience.js` |
| Walking visitors, court equipment and net | Innerscene, CC0 1.0 | Inside each asset (`asset.copyright`) |
| Court and site textures | Generated procedurally by this project | `app/textures-f834/texture-report.json` |
| Welcome picture and the still shown before the 3D view | Rendered by this app | `app/hero-hosted.jpg`, `app/still-hosted.jpg` |

## Names and trademarks

SEATVISION is an independent portfolio concept. It is not affiliated with, endorsed by or connected to Wimbledon, The Championships or the All England Lawn Tennis Club (AELTC). Names of venues and events are used only to describe the place the demo models, and belong to their owners. The MIT licence covers this project's code only and grants no right to use any trademark.

The 3D views are illustrative: positions, distances and obstructions are approximate. Prices are shown as an indicative range. Tickets are sold only through the official ticket site, which the app links to.

## three.js licence

three.js is bundled in `app/experience.js` under this licence:

    The MIT License

    Copyright © 2010-2021 three.js authors

    Permission is hereby granted, free of charge, to any person obtaining a copy
    of this software and associated documentation files (the "Software"), to deal
    in the Software without restriction, including without limitation the rights
    to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
    copies of the Software, and to permit persons to whom the Software is
    furnished to do so, subject to the following conditions:

    The above copyright notice and this permission notice shall be included in
    all copies or substantial portions of the Software.

    THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
    IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
    FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
    AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
    LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
    OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
    THE SOFTWARE.
