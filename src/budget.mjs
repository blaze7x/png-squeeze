// Deterministic work budget: effort derived from the data only (never the clock), tuned so a set of 8 stays well
// inside the 60 s wall on one CPU. With run-aware hash chains the match search is cheap; the parser passes are what
// cost time, so their number shrinks with the data size. Block-local passes run in 2 rounds (split, refine, split
// again, refine), which beats one longer round.
export function deflateParams(bytes, bpp) {
  const small = bytes < 1.5e6;
  return {
    iterations: small ? 8 : 5,
    rounds: 2,
    blockIterations: small ? 10 : 8,
    maxChain: 1024,
    inherit: 64,
    inheritChain: 32,
    period: bpp,
    polish: true, // block-layout polish on the fixed symbol stream (recursive split + boundary re-placement)
    chunks: [256, 512, 1024], // finer starting chunks: more, better-fitted blocks (loss attribution vs zopfli, results.md row 14)
  };
}
