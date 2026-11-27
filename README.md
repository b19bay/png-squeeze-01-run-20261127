# png-squeeze-01-run-20261127

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/b19bay/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/b19bay/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG squeezer for make.fun's screenshot sets. It re-encodes each 1280×720 screenshot in the smallest form it can find — palette, grey, RGB or RGBA — with a per-row filter screen (fixed, minimum-sum, fewest-pairs, and brute-force-by-measured-size) and a level-9 deflate in the best of two strategies, so every pixel decodes exactly as the input while the file shrinks far below the stored original.

## Run it

```sh
MAKEFUN_INPUT_DIR=<dir with i001..i008> MAKEFUN_OUTPUT_DIR=<dir for answers> node main.ts
```

## Layout

- `main.ts` — the driver the harness runs: reads `/input/<id>/image.png`, writes `/output/<id>/image.png`.
- `png.mjs` — this entry's own PNG codec: decode (all accepted colour types, chunk/CRC validation, unfiltering) and encode (IHDR/PLTE/tRNS/IDAT/IEND), plus the five PNG filters.
- `squeeze.mjs` — the squeezer: pixel analysis (opaque? grey? distinct colours? one transparent key?), candidate forms, the filter screen, and the deflate choice by measured bytes.

## Verification

- Practice set (8 screenshots, kit scorer): 8/8 exact — see the SPEC for the per-instance bytes and points.
- Fuzz: held-out sets drawn with the kit generator from fresh drand rounds plus random small images — 0 pixel mismatches, 0 unanswered instances.
- Determinism: two runs into fresh directories write byte-identical outputs (`diff -r` exit 0).

<sub>Entered on [make.fun](https://make.fun/?ref=sshpf2pk&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
