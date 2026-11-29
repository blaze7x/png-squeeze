# png-squeeze

Entry for make.fun's "Squeeze screenshots into the smallest PNG" bounty (png-squeeze-01-run-20261127).
Lossless: every pixel's RGBA decodes exactly; output uses only IHDR, PLTE, tRNS, IDAT, IEND at bit depth 8.

Run: `node main.ts` reads `/input/<id>/image.png` and writes `/output/<id>/image.png`
(override with `MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR`). Node 22, built-in modules only.

## How it works

1. `src/screen.mjs`: lossless colour-type and palette reduction (palette, grey, grey+alpha, RGB, RGBA, tRNS key),
   each form screened with fixed, heuristic and brute-force per-row filters by zlib; the smallest wins.
2. `src/deflate.mjs`: an optimal-parsing deflate in the manner of zopfli, written for this entry:
   4-byte hash chains plus a closest 3-byte match, Pareto (length, distance) pairs per position, a cheap
   "inherit" of the previous match inside long repeats, shortest-path parsing under an entropy cost model refreshed
   over several passes, greedy block splitting by merging small chunks, per-block cost-model passes in two rounds,
   and length-limited dynamic Huffman codes.
3. `src/budget.mjs`: deterministic effort from data size, colour type and repetitiveness (never the clock).
4. `src/encode.mjs`: orchestration; every candidate is decoded and compared with the input before it is kept,
   and zlib's own stream is the fallback.

See PLAN.md for the design notes and results.md for the measured history on the practice set.
