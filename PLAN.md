# png-squeeze plan

Entry for make.fun `png-squeeze-01-run-20261127`. Lossless re-encode of 8 RGBA screenshots (1280x720) into the
smallest PNG the checker reads, in one 60 s run on 1 CPU / 512 MB, deterministic, repo <= 1 MiB, Node 22 built-ins only.

## Scoring facts that drive the plan

- Per instance: `1000 * (2S - bytes) / (1.5 S)` where S = make.fun's scale size (zlib level 6 after a cheap screen).
  So every 1 % of S saved is worth ~6.7 points per instance; all instances weigh the same regardless of size.
- The scale (zlib -6) earns 667, the reference (brute filter screen + zopfli-like deflate) about 760-790.
  oxipng `-o max -Z --nb` only beats the reference by ~3 % of bytes. Top 50 on the practice board is ~807k.
- Hard format rules: bit depth 8, no interlace, only IHDR/PLTE/tRNS/IDAT/IEND, one zlib stream, transparent pixels keep
  their colour (so no alpha "cleaning" tricks such as oxipng's `-a`).

## What the mature tools do (and what fits here)

| Tool | Key techniques | Strength | Weakness for us | Take |
|---|---|---|---|---|
| oxipng | colour-type / palette reduction, palette sorting (luma, frequency, mzeng), filter strategies 0-4, MinSum, Entropy, Bigrams, BigEnt, Brute; libdeflate or zopfli backend; tries many and keeps smallest | breadth of cheap trials | bit-depth reduction (forbidden), alpha cleaning (forbidden), zopfli is slow | reduction + several filter heuristics screened by a fast deflate |
| zopflipng | 5 fixed filters + MinSum + entropy + predefined + brute, each through zopfli (15 iters) | strongest single deflate | very slow (every trial gets full zopfli) | screen cheaply, run the expensive deflate only on the winner |
| ECT | zopfli fork: better block splitting, faster match finder, multiple filter strategies incl. incremental/genetic | best deflate per second | C-level speed we do not have in JS | optimal parsing with iterated cost model, bounded match search |
| pingo | very fast heuristics, strong palette sort, "brute" on small images | speed | closed source | cost-bounded heuristics, palette ordering variants |

Shared lesson: the expensive part (optimal deflate) only pays off on the final candidate; the cheap part (form and
filter choice) is best done by screening many options with a fast compressor.

## Chosen techniques, ranked by expected gain per minute of work

1. Screen forms x filters with zlib (kit's `scale.mjs` screen, MIT), including brute-force per-row filter choice.
2. Re-deflate the winner with zlib level 9 / memLevel 9 / strategies; keep smallest (cheap, safe).
3. Own zopfli-style deflate in JS: hash-chain match finder giving best distance per length, shortest-path optimal
   parsing over a cost model, 2-N iterations refreshing the cost model from the previous parse, dynamic Huffman
   blocks with length-limited codes, simple block splitting. Biggest single expected gain (~5-8 % vs zlib -9).
4. Feed the top 2 screened candidates (not just 1) to the strong deflate when budget allows.
5. More palette orderings (frequency, luminance, first-occurrence) and filter heuristics (entropy) in the screen.

## Module layout (`src/`)

- `png.mjs`: the kit checker's codec (MIT, unchanged): decode, CRC, chunk writer, filters.
- `forms.mjs`: colour analysis and lossless forms (palette / grey / RGB / alpha / tRNS key).
- `filters.mjs`: per-row filter strategies (fixed, minsum, pairs, entropy, brute).
- `deflate.mjs`: own optimal-parsing deflate (match finder, parser, Huffman, bit writer).
- `budget.mjs`: deterministic work budget (iterations from data size, never the clock).
- `main.ts`: orchestration: decode -> screen -> strong deflate -> verify -> write; fallback to best found so far.

## Time budget strategy

- Grader: 60 s wall for 8 images on 1 CPU. Target <= 35 s locally (this VM is ~1.5 CPU), leaving a safe margin.
- Work is bounded by counts (iterations, chain length) derived from data size only, so two runs write the same bytes.
- Each image always has a valid answer early (zlib result); the strong deflate only replaces it when smaller and
  verified by decoding.

## Risks and checks

- Timeout -> whole entry scores nothing: measure runtime each run, keep margin, bound chain lengths.
- Non-determinism: no Date/clock, no Map-order dependence on anything but data, no randomness.
- Broken stream from own deflate: every output is decoded with the checker codec and compared to the input; on any
  mismatch fall back to the zlib stream.
- Memory 512 MB: typed arrays only, about 4 MB data + match tables; avoid per-position objects.
- Palette edge cases: <=256 colours incl. transparent ones (tRNS entries first), grey images also try type 0/4.
- Transparent images: tRNS key form only when exact; never change colours of alpha-0 pixels.
