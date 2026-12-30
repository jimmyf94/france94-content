import { renderCaption } from '@fr94/reel-caption';
import { fontUrl } from '@fr94/reel-font-catalog';
import type { TimelineOverlay } from '@fr94/reel-timeline';

const fonts = new Map<string,Promise<Uint8Array>>();
async function read(url: string | URL) {
  const res = await fetch(url,{ credentials:'same-origin', signal:AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error('Unable to load this font. Reopen Studio or choose another font.');
  return new Uint8Array(await res.arrayBuffer());
}
function fontBytes(url: string) {
  const cached = fonts.get(url);
  if (cached) return cached;
  const bytes = read(url).catch(e => { fonts.delete(url); throw e; });
  if (fonts.size >= 12) fonts.delete(fonts.keys().next().value!);
  fonts.set(url,bytes);
  return bytes;
}
const wasm = () => read(new URL('@resvg/resvg-wasm/index_bg.wasm',import.meta.url));

self.onmessage = async (e: MessageEvent<{key:string;cue:TimelineOverlay}>) => {
  const { key, cue } = e.data;
  try {
    const bytes = await fontBytes(fontUrl(cue.font ?? 'sans', cue.weight, cue.italic));
    const {png,top,height,boxTop,boxHeight} = await renderCaption(cue,bytes,wasm);
    const image = new Blob([Uint8Array.from(png)],{type:'image/png'});
    self.postMessage({key,image,top,height,boxTop,boxHeight});
  } catch(error) {
    self.postMessage({key,error:error instanceof Error ? error.message : 'Could not render the title.'});
  }
};
