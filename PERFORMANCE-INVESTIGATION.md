# Static runtime footprint and iPhone performance investigation

**Status: diagnostic only, not an iPhone performance result.** Source: `app/F8361-welcome-runtime-manifest.json` from the public SEATVISION commit `d63ed5810a955b28498f5607e52b67b8a91fd725`, checked on 29 December 2026. All measurements below are the manifest's stored *file sizes*, before any additional HTTP transfer encoding; image and audio formats may already be compressed. These are **not** measured transfer bytes or first-load bytes.

## Source-backed asset inventory

- **155 runtime-manifest entries**, totalling **29,003,370 bytes (27.66 MiB)**.
- Approximate categories: visitor packs **10.98 MiB**; core and other files **8.51 MiB**; textures **3.78 MiB**; materials **2.07 MiB**; umpire audio **1.57 MiB**; court audio **0.75 MiB**. Categories sum to the manifest total, subject to rounding.

| Largest entry | Manifest size |
|---|---:|
| `people.js` | 5.29 MiB |
| `visitor-packs/harper.bin` | 3.91 MiB |
| `visitor-packs/maya.bin` | 3.65 MiB |
| `visitor-packs/sam.bin` | 3.42 MiB |
| `textures-f834/court.webp` | 2.89 MiB |
| `experience.js` | 1.47 MiB |
| `textures-f834/site.webp` | 0.78 MiB |
| `hero-hosted.jpg` | 0.56 MiB |

## Risks and safe optimisation order

1. **Profile the real initial request waterfall** on iPhone/Safari (cold cache), recording which of these files load before the first usable seat. Do not equate total asset size with first-load transfer. Check gzip/Brotli and actual response sizes.
2. **Prioritise delayed loads:** confirm whether all three visitor packs are requested/parsed before the first seat view. Defer grounds visitors and nonessential media until after interaction if the app architecture allows.
3. **Investigate spectator rendering:** `people.js` is 5.29 MiB on disk; measure parse cost, CPU time, draw calls, textures, shader compilation and frame time. Do not simplify crowds without checking visual quality.
4. **Profile texture upload cost:** the court WebP image is 2.89 MiB at 1024×2048; encoded file size alone does not determine GPU memory allocation or upload latency.
5. **Record actual cold and warm timings:** navigation start, first meaningful welcome UI, first usable seat view, JS errors, dropped frames, memory warnings and WebGL context loss over 15 minutes, with device model, iOS version, connection, commit and timestamp.

## Acceptance and nonclaims

- **Gate:** first usable seat view **under 3.0 seconds on a physical iPhone** and **15 minutes without crash** under the agreed test protocol; compare with a measured baseline.
- GitHub's no-GPU runner can produce a software-rendering start-up failure. It cannot substitute for a physical iOS/Safari pass.
- No controlled hardware test, network waterfall, video, Lighthouse trace or deployed build measurement was performed for this static inventory. No code, media or deployment was changed in this assessment.
- Keep the release on HOLD until the baseline, optimisation changes and real-device repeat test are evidenced.
