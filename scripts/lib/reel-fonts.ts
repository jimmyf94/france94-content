import { unzlibSync } from 'fflate';
// @ts-expect-error This OpenType build has no bundled TypeScript declarations.
import { parse } from '@shuding/opentype.js';

export * from './reel-font-catalog.js';

type ShapeOptions = { letterSpacing: number; features: { liga: boolean; rlig: boolean } };
type OpenTypeFace = {
  unitsPerEm: number;
  numGlyphs: number;
  charToGlyphIndex: (c: string) => number;
  getAdvanceWidth: (text: string, size: number, options?: ShapeOptions) => number;
  getPath: (text: string, x: number, y: number, size: number, options?: ShapeOptions) => {
    toPathData: (precision: number) => string;
  };
};

function check(condition: boolean) {
  if (!condition) throw new Error('Unsupported or damaged font.');
}

// The parser expands format 4 and 12 mappings into a character lookup table.
// Check the ranges before expansion, including those in compressed WOFFs.
function checkCmap(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tables = view.getUint16(2);
  check(tables > 0 && tables <= 64);
  const seen = new Set<number>();
  for (let i = 0; i < tables; i++) {
    const at = view.getUint32(8 + i * 8);
    if (seen.has(at)) continue;
    seen.add(at);
    const format = view.getUint16(at);
    if (format !== 4 && format !== 12) continue;
    const count = format === 12 ? view.getUint32(at + 12) : view.getUint16(at + 6) / 2;
    check(count <= 65536 && Number.isInteger(count));
    let previous = -1;
    for (let j = 0; j < count; j++) {
      const first = format === 12 ? view.getUint32(at+16+j*12) : view.getUint16(at+16+count*2+j*2);
      const last = format === 12 ? view.getUint32(at+20+j*12) : view.getUint16(at+14+j*2);
      check(first > previous && first <= last && last <= 0x10ffff);
      previous = last;
    }
  }
}

function inspectTables(bytes: Uint8Array) {
  check(bytes.length >= 12 && bytes.length <= 3 * 1024 * 1024);
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const signature = v.getUint32(0);
  const woff = signature === 0x774f4646;
  check(woff || signature === 0x00010000 || signature === 0x4f54544f || signature === 0x74727565);
  if (woff) check(v.getUint32(8) === bytes.length && v.getUint32(16) <= 16 * 1024 * 1024);
  const count = v.getUint16(woff ? 12 : 4);
  const header = woff ? 44 : 12, entry = woff ? 20 : 16;
  check(count > 0 && count <= 128);
  const tags = new Set<string>();
  let total = 0;
  for (let i = 0; i < count; i++) {
    const p = header + i * entry;
    const tag = String.fromCharCode(...bytes.subarray(p,p+4));
    const offset = v.getUint32(p+(woff ? 4 : 8));
    const stored = v.getUint32(p+(woff ? 8 : 12));
    const size = v.getUint32(p+12);
    total += size;
    check(!tags.has(tag) && offset >= header + entry * count && stored <= size &&
      stored + offset <= bytes.length && total <= 16 * 1024 * 1024);
    tags.add(tag);
    if (tag === 'cmap') {
      const data = bytes.subarray(offset,offset+stored);
      check(size <= 1024 * 1024);
      checkCmap(stored === size ? data : unzlibSync(data,new Uint8Array(size)));
    }
  }
  check(['cmap','head','hhea','hmtx','maxp'].every(tag => tags.has(tag)));
  check(tags.has('glyf') && tags.has('loca') || tags.has('CFF '));
}

const parsed = new WeakMap<Uint8Array, OpenTypeFace>();
export function parseFont(bytes: Uint8Array) {
  const previous = parsed.get(bytes);
  if (previous) return previous;
  inspectTables(bytes);
  const face: OpenTypeFace = parse(Uint8Array.from(bytes).buffer);
  check(face.unitsPerEm >= 16 && face.unitsPerEm <= 16384 && face.numGlyphs > 1);
  parsed.set(bytes,face);
  return face;
}

export function validateFontBytes(bytes: Uint8Array) {
  const font = parseFont(bytes);
  const test = 'France94';
  check(font.getAdvanceWidth(test,64) > 0 && font.getPath(test,0,0,64).toPathData(1).length > 0);
}
