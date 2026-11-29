// Orchestration for one image: screen, recompress the best candidate, verify, keep the smallest valid file.
import { deflateSync } from 'node:zlib';
import { decodePng } from './png.mjs';
import { screen, pngOfForm } from './screen.mjs';
import { zdeflate } from './deflate.mjs';
import { deflateParams } from './budget.mjs';

/** True when `png` decodes to exactly `rgba`. */
function exact(png, rgba, width, height) {
  const r = decodePng(png, { width, height });
  if (!r.ok || r.rgba.length !== rgba.length) return false;
  for (let i = 0; i < rgba.length; i++) if (r.rgba[i] !== rgba[i]) return false;
  return true;
}

export function encodeImage(rgba, width, height) {
  const best = screen(rgba, width, height, { brute: true });
  let bestPng = pngOfForm(width, height, best.form, best.zlib);
  const tryStream = (z) => {
    const png = pngOfForm(width, height, best.form, z);
    if (png.length < bestPng.length && exact(png, rgba, width, height)) bestPng = png;
  };
  const z9 = deflateSync(best.data, { level: 9, memLevel: 9 });
  tryStream(new Uint8Array(z9.buffer, z9.byteOffset, z9.length));
  try {
    tryStream(zdeflate(best.data, deflateParams(best.data.length, best.form.bpp)));
  } catch (e) {
    process.stderr.write(`deflate failed, keeping zlib: ${e?.message ?? e}\n`);
  }
  return bestPng;
}
