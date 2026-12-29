# SEATVISION release-assurance record

**Decision: HOLD — not production approved (29 December 2026).**

This is a public portfolio prototype. A GitHub Pages deployment of commit `d63ed5810a955b28498f5607e52b67b8a91fd725` was reported successful on 29 December 2026. A successful deployment only proves that publication completed; it does **not** mean the app, physical-device performance, public claims, or asset rights passed acceptance. No later deployment may be inferred from this document.

## Immediate containment

- [ ] **Owner/account admin:** unpublish the existing Pages deployment in the repository's **Settings → Pages**. A code change on this branch does not unpublish the already deployed site.
- [x] **Proposed on this branch:** remove automatic deployment on push and require an explicit, evidenced release approval plus complete browser QA before future deployment.
- [ ] **Owner/account admin:** add appropriate required PR checks and, if available on the plan, required review/environment approvals. The present `Protect main` ruleset guards against branch deletion and force-pushes only.
- [ ] Confirm the public profile and repository do not describe an unaccepted build as release-ready or its seat/price illustrations as verified inventory.

## Acceptance matrix

| Gate | Evidence needed for this exact release commit | Current disposition |
|---|---|---|
| A. Build and integrity | Commit SHA recorded; no missing runtime files; repeatable manifest/file checks; no untracked generated assets | Not independently signed off |
| B. Automated regression | Main Playwright suite: 22 checks in each of 2 profiles; match-clock: 192; price range: 75. Retain results, versions, failed checks and screenshots. A blocked test is not a pass. | Defined, **passing run not verified** |
| C. Physical iPhone | Cold first usable seat view **under 3 seconds**, 15 minutes without crash, rotation and memory, visible score, accurate taps, sound/silent-mode handling, reduced motion and navigation. Record device, iOS, network, commit, timestamps and video/diagnostics. | **Not verified** |
| D. Accessibility and usability | Keyboard and VoiceOver paths, focus/contrast/touch targets, non-audio alternatives, 10 first-time users with at least 9 successful core tasks, evidence of price/illustration comprehension. | **Not verified** |
| E. Product and venue accuracy | Correct court/gangway/row relationships, obstructions and map orientation; price basis and date; explicit limitations for illustrative data and sample ticket; official link only. | **Not verified** |
| F. Asset redistribution and media rights | Inspect each shipped source against the original author's/licensor's record; record author, source URL, licence version, date, asset hash, modification and any attribution conditions. Check model/voice redistribution, trademarks and venue imagery separately. | **Not verified** |
| G. Final release decision | Named owner signs the evidence register and records the exact approved commit; all material exceptions explicitly accepted. | **HOLD** |

### Material rights gaps to resolve

- `app/audio/court/index.json` identifies Freesound author, clip page, CC0 licence and hashes. **Seven referenced Freesound source pages (including birdsong) display CC0 in the current source review**; see [MEDIA-RIGHTS-REVIEW.md](MEDIA-RIGHTS-REVIEW.md). The connection to the redistributed binaries and underlying rights is **not yet independently verified**.
- `app/audio/umpire/index.json` identifies a voice (`bf_isabella`) and broadly says “open-source text-to-speech model; weights Apache-2.0,” but **does not state the exact model name, version, source URL or proof that the resulting voice files may be redistributed on these terms**.
- `app/materials-f74/manifest.json` identifies CC0 sources, links and hashes, but original package identity is partly asserted from filenames. Independently reconcile source snapshots/hashes and derived files.
- `app/people.js`, visitor assets and animation references require individual provenance/reuse review, including any incompatible material buried inside third-party packs.
- `CREDITS.md` is a useful starting register, not evidence of independent rights clearance. An MIT licence for code does not cover third-party assets or trademarks.

## Release workflow

1. Collect evidence against one exact candidate commit. Do not write 'PASS' when results are missing, blocked or inconclusive.
2. Run `Browser checks` on the candidate PR. Any failed check keeps the gate closed. GitHub's GPU-less runner may fail the 3-second timing check; that **must not** be silently waived as a device pass.
3. Record signed owner approval, physical-iPhone acceptance, media-rights verification and product/UX acceptance.
4. Only after all are complete, use the manual `Publish to GitHub Pages (release approval required)` workflow; its required inputs are owner attestations, **not** independent verification.
5. Independently verify the deployed commit and actual live experience after publication.

## Cost and scope

Use existing free tooling and original or clearly reusable assets only. No paid API, assets, new subscription, or commercial release is authorised by this document. This document and workflow proposal do not alter the live app, cancel its prior deployment or close the outstanding acceptance gates.
