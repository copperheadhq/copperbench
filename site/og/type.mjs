// Type for the Open Graph card: font faces resvg can load, and enough of
// their metrics to wrap a line and to space a row, which resvg cannot do.
//
// resvg renders a variable font at its default weight only, and loads fonts
// from files (its in-memory fontBuffers option registers a face under a name
// it then fails to match, falling back to a serif), so each Fontsource woff2
// face is decoded to a TTF in a temporary folder for the render. The same TTF
// bytes give the advance widths: cmap maps a code point to a glyph, hmtx gives
// that glyph's advance. Kerning is left out, which moves a measured width by
// a fraction of a pixel.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import decompress from 'wawoff2/decompress.js';

/** Reads a TTF's cmap (format 4) and hmtx into a code point -> advance (in em) function. */
function advances(ttf) {
  const dv = new DataView(ttf.buffer, ttf.byteOffset, ttf.byteLength);
  const u16 = (o) => dv.getUint16(o);
  const u32 = (o) => dv.getUint32(o);
  const tables = {};
  for (let i = 0; i < u16(4); i++) {
    const o = 12 + 16 * i;
    tables[String.fromCharCode(ttf[o], ttf[o + 1], ttf[o + 2], ttf[o + 3])] = u32(o + 8);
  }
  const unitsPerEm = u16(tables.head + 18);
  const metrics = u16(tables.hhea + 34);
  let cmap;
  for (let i = 0; i < u16(tables.cmap + 2) && cmap === undefined; i++) {
    const sub = tables.cmap + u32(tables.cmap + 8 + 8 * i);
    if (u16(sub) === 4) cmap = sub;
  }
  if (cmap === undefined) throw new Error('og: font has no format 4 cmap');
  const segX2 = u16(cmap + 6);
  const glyph = (cp) => {
    for (let s = 0; s < segX2; s += 2) {
      if (cp > u16(cmap + 14 + s)) continue;
      const start = u16(cmap + 16 + segX2 + s);
      if (cp < start) return 0;
      const delta = u16(cmap + 16 + 2 * segX2 + s);
      const rangeAt = cmap + 16 + 3 * segX2 + s;
      const range = u16(rangeAt);
      if (range === 0) return (cp + delta) & 0xffff;
      const g = u16(rangeAt + range + 2 * (cp - start));
      return g === 0 ? 0 : (g + delta) & 0xffff;
    }
    return 0;
  };
  return (cp) => {
    const g = glyph(cp);
    return g === 0 ? undefined : u16(tables.hmtx + 4 * Math.min(g, metrics - 1)) / unitsPerEm;
  };
}

/** Names the Fontsource woff2 faces to decode; `decode()` writes them out and reads their metrics. */
export function loadFaces(faces) {
  const dir = mkdtempSync(path.join(tmpdir(), 'copperbench-og-'));
  const loaded = Object.fromEntries(
    Object.entries(faces).map(([name, face]) => [name, { ...face, ttfFile: path.join(dir, `${name}.ttf`) }]),
  );
  return {
    faces: loaded,
    files: Object.values(loaded).map((face) => face.ttfFile),
    /** wawoff2 returns a view into its wasm heap that the next call reuses, so each face is written at once. */
    async decode() {
      for (const face of Object.values(loaded)) {
        const ttf = Buffer.from(await decompress(readFileSync(face.file)));
        writeFileSync(face.ttfFile, ttf);
        face.advance = advances(ttf);
      }
    },
    dispose() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Width of `text` in `face` at `size` px. */
export function measure(face, size, text) {
  let em = 0;
  for (const ch of text) em += face.advance(ch.codePointAt(0)) ?? 0.5;
  return em * size;
}

/** Breaks `text` at spaces into lines no wider than `width`. */
export function wrap(face, size, text, width) {
  const lines = [];
  for (const word of text.split(' ')) {
    const last = lines.at(-1);
    if (last !== undefined && measure(face, size, `${last} ${word}`) <= width) lines[lines.length - 1] = `${last} ${word}`;
    else lines.push(word);
  }
  return lines;
}

export const escape = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** A text element's font attributes. */
export function fontAttrs(face, size, fill) {
  return `font-family="${face.family}" font-weight="${face.weight}" font-size="${size}" fill="${fill}"`;
}
