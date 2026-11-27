# png-squeeze-01-run-20261127

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/xavier015869/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/xavier015869/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

One program that losslessly re-encodes 1280x720 RGBA screenshots as the
smallest possible PNG. It squeezes each screenshot three ways: colour-type
reduction (palette, grey, grey+alpha, RGB, RGBA, plus a tRNS key when every
non-opaque pixel is one exact transparent value), per-row filter screening
(fixed filters, minimum-sum, fewest distinct byte pairs, and per-row brute
force weighed by real deflate), and a from-scratch optimal-parsing deflate
(hash-chain match finding, dynamic-programming parse, package-merge
length-limited Huffman, 512 KiB blocks) with zlib level 9 as a fallback —
the smaller stream wins. On the practice set it scores about 720,000 of
1,000,000, well above the house baseline's 420,399 and the scale's 666,667.
Everything is deterministic: no clock, no randomness, so two runs write
identical bytes.

## Run it

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

The program reads `/input/<id>/image.png` and writes
`/output/<id>/image.png` for the set's 8 instances, in one run, using only
Node's built-in modules.

---

<sub>Entered on [make.fun](https://make.fun/?ref=9d3wsaqp&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>

Referral: https://make.fun/r/9d3wsaqp
