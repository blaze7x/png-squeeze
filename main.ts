// png-squeeze entry: re-encodes each screenshot losslessly into the smallest PNG it finds.
// Pipeline per image: decode -> screen lossless forms x filters with zlib -> strong deflate of the winner -> verify.
// All work is bounded by data size, never by the clock, so two runs write the same bytes.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodePng } from './src/png.mjs';
import { encodeImage } from './src/encode.mjs';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const src = new Uint8Array(readFileSync(join(I, id, 'image.png')));
  mkdirSync(join(O, id), { recursive: true });
  let out = src; // safe fallback: the input itself is a valid answer
  try {
    const image = decodePng(src);
    if (image.ok) out = encodeImage(image.rgba, image.width, image.height);
  } catch (e) {
    process.stderr.write(`${id}: ${e?.stack ?? e}\n`);
  }
  writeFileSync(join(O, id, 'image.png'), out);
}
