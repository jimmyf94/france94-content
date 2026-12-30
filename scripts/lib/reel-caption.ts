import { initWasm, Resvg } from '@resvg/resvg-wasm';
import { parseFont, resolveFont } from './reel-fonts.js';
import type { TimelineOverlay } from './reel-timeline.js';

export type CaptionImage = { png: Uint8Array; top: number; height: number };
let ready: Promise<void> | undefined;

// The preview worker and the video worker run the same WASM build. Only paths
// assembled from numeric glyph coordinates reach the rasterizer. There are no
// <text> nodes, system-font lookups or URLs in the SVG.
export async function renderCaption(
  cue: TimelineOverlay, fontBytes: Uint8Array, wasm: () => Promise<Uint8Array>,
): Promise<CaptionImage> {
  const font = parseFont(fontBytes);
  const { squeeze, slant, bold } = resolveFont(cue.font ?? 'sans', cue.weight, cue.italic);
  const tracking = cue.letterSpacing ?? 0;
  const options = { letterSpacing: tracking / cue.size / squeeze,
    features: { liga: tracking === 0, rlig: true } };
  const rows = cue.text.normalize('NFC').replace(/[\t\u00a0\u202f]/g, ' ').split('\n');
  for (const row of rows) {
    for (const c of row) {
      if (c !== ' ' && !font.charToGlyphIndex(c)) {
        throw new Error('The selected font has no “' + c + '” character. Try a different font.');
      }
    }
  }
  const advances = rows.map(row => row ? font.getAdvanceWidth(row,cue.size,options) * squeeze - tracking : 0);
  const extra = (slant ? 0.22 * cue.size : 0) + (bold ? 0.04 * cue.size : 0);
  const widest = Math.max(1,...advances) + extra;
  const fit = Math.min(1,920/widest);
  const size = cue.size * fit;
  const step = size * (cue.lineHeight ?? 1.16);
  const boxWidth = widest * fit + 52;
  const boxHeight = Math.max(size,step) + (rows.length-1) * step + 28;
  const outline = cue.outline ? cue.outlineWidth ?? 4 : 0;
  const embolden = bold ? size * 0.034 : 0;
  const half = Math.max(boxHeight/2, step*(rows.length-1)/2+size*1.35) + outline + 24;
  const top = Math.max(0, Math.floor((cue.y-half)/2)*2);
  const height = Math.min(1920, Math.ceil((cue.y+half)/2)*2) - top;
  const centre = cue.y - top;
  const paths = rows.map((row,i) => {
    if (!row) return '';
    const x = -advances[i]! * fit / (2*squeeze);
    const y = centre + (i - (rows.length-1)/2) * step + size * 0.34;
    const d = font.getPath(row,x,0,size,options).toPathData(2);
    const transform = 'translate(540 ' + y + ') scale(' + squeeze + ' 1)' +
      (slant ? ' translate(' + (-size * 0.07) + ' 0) skewX(-12)' : '');
    return '<path transform="' + transform + '" d="' + d + '"/>';
  }).join('');
  if (!Number.isFinite(widest) || paths.length > 3_000_000) throw new Error('This title is too complex.');
  const backdrop = cue.background
    ? '<rect x="' + (540-boxWidth/2) + '" y="' + (centre-boxHeight/2) + '" width="' + boxWidth +
      '" height="' + boxHeight + '" rx="14" fill="' + cue.background + '" fill-opacity="' +
      (cue.backgroundOpacity ?? 0.8) + '"/>' : '';
  const border = outline ? '<g fill="' + cue.outline + '" stroke="' + cue.outline +
    '" stroke-width="' + (outline*2+embolden) + '">' + paths + '</g>' : '';
  const fill = '<g fill="' + cue.color + '" stroke="' + cue.color + '" stroke-width="' + embolden + '">' + paths + '</g>';
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="' + height + '" stroke-linejoin="round">' +
    '<defs><filter id="shadow" filterUnits="userSpaceOnUse" x="0" y="0" width="1080" height="' + height + '">' +
    '<feGaussianBlur stdDeviation="5"/></filter></defs>' + backdrop +
    '<g transform="translate(0 4)" opacity="0.85" filter="url(#shadow)" fill="black" stroke="black" stroke-width="' +
    (outline*2+embolden) + '">' + paths + '</g>' + border + fill + '</svg>';
  ready ??= wasm().then(bytes => initWasm(Uint8Array.from(bytes))).catch(e => { ready = undefined; throw e; });
  await ready;
  const source = new Resvg(svg);
  try {
    const rendered = source.render();
    try { return { png: rendered.asPng(), top, height }; }
    finally { rendered.free(); }
  } finally { source.free(); }
}
