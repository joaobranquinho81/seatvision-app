# Media rights — external source-page spot-check (29 December 2026)

**Scope:** seven externally listed Freesound sources cited by the public repository. This review checks **the source pages' displayed rights statements**, not whether the shipped binaries match downloads, whether the uploader owned all rights, or whether every other asset in the app is clear.

## Sound source pages inspected

| Source ID | Source and author | Original page's displayed licence | Evidence status |
|---|---|---|---|
| 662263 | [Tennis Forehand 2 — jamesdrake89](https://freesound.org/people/jamesdrake89/sounds/662263/) | Creative Commons 0 | Source-page licence checked |
| 662266 | [Tennis Serves 3 — jamesdrake89](https://freesound.org/people/jamesdrake89/sounds/662266/) | Creative Commons 0 | Source-page licence checked |
| 338122 | [Tennis Ball being hit — jacklilley](https://freesound.org/people/jacklilley/sounds/338122/) | Creative Commons 0 | Source-page licence checked |
| 662258 | [Tennis Bounce Ball on Grass — jamesdrake89](https://freesound.org/people/jamesdrake89/sounds/662258/) | Creative Commons 0 | Source-page licence checked |
| 114052 | [tennis match.wav — huubjeroen](https://freesound.org/people/huubjeroen/sounds/114052/) | Creative Commons 0 | Source-page licence checked; see special note below |
| 360699 | [Large_crowd_from_above_stereo.wav — eguobyte](https://freesound.org/people/eguobyte/sounds/360699/) | Creative Commons 0 | Source-page licence checked |
| 573023 | [UK Spring/Summer birdsong — richwise](https://freesound.org/people/richwise/sounds/573023/) | Creative Commons 0 | Source-page licence checked |

**Remaining checks:** verify the original file-to-source hash chain, edited derivatives and any other rights (including event recordings or underlying third-party content). A rights label on a user-uploaded source page is not an independent guarantee of ownership.

**Additional concern, source 114052:** the uploader describes the audio as mixed from a professional ATP tennis tournament in Rotterdam. Although the Freesound page lists CC0, independently assess rights in the underlying event audio and recording; prefer a clearly original, unencumbered alternative if the necessary rights cannot be established. Do not certify this source solely from the CC0 badge.

## Umpire speech model

The public `app/audio/umpire/index.json` lists voice ID `bf_isabella`, an unnamed open-source text-to-speech model, and Apache-2.0 weights. That voice ID **also exists in Kokoro-82M**, whose model card identifies an Apache-2.0 model/weights:
- [Kokoro model card](https://huggingface.co/geneing/Kokoro)
- [Kokoro onnx-community voice list](https://huggingface.co/onnx-community/Kokoro-82M-ONNX)

**Inference only:** this suggests a possible Kokoro source; it **does not prove** which model, version, voicepack or inference implementation generated these 105 files, nor prove the complete output rights chain. Require the original generation evidence and exact package/model identifiers before sign-off. Record relevant notices if distributed software/models require them.

## Other asset classes not independently cleared

- [ ] Innerscene/MakeHuman figure assets: identify each actual downloaded item and inspect its specific licence and embedded textures.
- [ ] Quaternius animation source package: exact source file, version and applicable licence.
- [ ] ambientCG, Poly Haven and other materials: reconcile source snapshots, derived-file hashes and source declarations.
- [ ] Rendered stills and venue elements: ensure no unlicensed trademarks, official venue artwork or misleading seat/price fidelity.
- [ ] Every runtime media item: reconcile licences/attributions against its shipping manifest and report omissions.

**Overall assessment: PARTIAL SOURCE LICENCE CHECK, NOT MEDIA SIGN-OFF.** The cost of this review was £0 additional expenditure. No content was replaced, republished or newly licensed by this review.
