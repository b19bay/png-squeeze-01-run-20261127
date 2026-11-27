// Squeeze screenshots into the smallest PNG: one program answers every
// instance of a set in one run. It reads each screenshot's stored PNG,
// re-encodes it losslessly in the smallest form it can find (palette,
// grey, RGB or RGBA, with a per-row filter screen), and writes the PNG.
// Node 22, standard library only; no network, no clock reads, no
// environment-dependent values — the same input bytes always produce the
// same output bytes.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodePng } from './png.mjs';
import { squeezeImage } from './squeeze.mjs';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (!image.ok) throw new Error(`${id}/image.png: ${image.why}`);
  const out = squeezeImage(image.rgba, image.width, image.height);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), out.png);
}
