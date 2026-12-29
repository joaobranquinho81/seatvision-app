# Contributing

Thank you for your interest in SEATVISION. Ideas, bug reports and pull requests are welcome.

## Run it

```bash
python3 -m http.server 4173 --directory app
```

Then open <http://127.0.0.1:4173/index.html>. There is no build step. Add `?hud=1` to the address to show the frame-timing panel, or `?test=1` to show the test tools.

## Before you open a pull request

1. Keep each change small and focused on one thing.
2. Run the checks in [`qa/`](qa/README.md). Say in the pull request which checks you ran and what they reported.
3. For a visible change, add a before and after screenshot at phone size.
4. If you change a file in `app/`, update its entry in `app/F8361-welcome-runtime-manifest.json` (size and SHA-256). The runtime integrity check compares every listed file against it; `build-info.js` is generated and not listed. `app/experience.js` is a built file with some machine-shortened names, so please open an issue before a large change to it.
5. New assets must be CC0 or under another licence that allows reuse. Record the source next to the asset and add it to [CREDITS.md](CREDITS.md).

## Reporting a bug

Please include the device, browser, the address you opened (including anything after `?`), and what you expected to see.

## Scope

SEATVISION is an independent concept and must stay clearly labelled as one. Please don't add official logos, crests or other protected artwork.
