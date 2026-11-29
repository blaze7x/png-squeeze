# Results (practice set, local, this VM ~1.5 CPU)

| # | change | score | runtime |
|---|---|---|---|
| 0 | kit starter (copy input) | 0 | <1 s |
| 1 | screen forms x filters incl. brute (kit scale.mjs) + zlib -9 re-deflate of winner | 703,457 | 11.4 s |
| 2 | own optimal-parsing deflate (chain 512, long 258, 5 iters, chunk-merge blocks) on screen winner | 745,054 | 34.7 s |
| 3 | budget by size: 8-25 iterations, chain 128-256, chunk 1024 | 737,789 | 31.1 s (worse: rejected) |
| 4 | try split chunk sizes 1024/2048/4096; small data chain 1024 x15 iters, large chain 256 x10 | 754,683 | 39.3 s |
| 5 | block-local cost-model passes (zopfli-style per-block squeeze), fix Huffman length limiting | 762,373 | 50.6 s (too slow) |
| 6 | chain by colour type (palette 2048, other small 384, large 256) | 760,009 | 40.6 s |
| 7 | 4-byte hash chains + closest 3-byte match (same speed, slightly smaller) | (unit tests only) | - |
| 8 | inherit the previous match (short chain inside long matches) -> afford chain 2048-4096 on repetitive data | 767,989 | 46.6 s (too slow) |
| 9 | large repetitive data chain 1024 (was 2048) for time margin | 767,101 | 39.0 s |
| 10 | block-local passes in 2 rounds (re-split between) | 767,979 | 41.0 s |
| 11 | drop screen choices that never win (fixed Sub, minsum) | 767,979 | 40.1 s |
| 12 | run-aware hash chains (key includes periodic run length, period = pixel size) + free distance-1/period matches; chain 1024 everywhere | 775,070 | 29.6 s |
| 13 | more parser passes (small 8+2x10, large 5+2x8) | 775,930 | 36.2 s |
| 14 | loss attribution vs zopfli (all of the gap is match bits; zopfli uses more blocks) -> finer starting chunks 256/512/1024 | 777,462 | 37.0 s |
| 15 | block-layout polish on the fixed symbol stream (recursive best split + boundary re-placement/merge, 48-point grid) | 778,567 | 41.4 s |
| 16 | same with a 24-point grid (not kept) | 778,308 | 39.3 s |
