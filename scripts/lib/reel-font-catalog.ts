// Both the Studio picker and the worker resolve every style to a versioned,
// local file. Keep the four original IDs so existing saved edits stay valid.
function face(id: string, name: string, group: string, normal: number[], italics: number[] = [], directory = id) {
  const weights = normal.length === 1 ? [400, 700] : normal;
  return { id, name, group, directory, normal, italics, weights,
    defaultWeight: normal.includes(700) ? 700 : 400 };
}

export const FONT_CATALOG = [
  face('poppins', 'Poppins', 'France94', [300, 400, 500, 600, 700, 800, 900], [300, 400, 500, 600, 700, 800, 900]),
  face('outfit', 'Outfit', 'France94', [400, 500, 600, 700, 800, 900]),
  face('anton', 'Anton', 'Sport', [400]),
  face('bebas-neue', 'Bebas Neue', 'Sport', [400]),
  face('oswald', 'Oswald', 'Sport', [300, 400, 500, 600, 700]),
  face('teko', 'Teko', 'Sport', [400, 500, 600, 700]),
  face('barlow-condensed', 'Barlow Condensed', 'Sport', [400, 600, 700, 800, 900], [400, 700, 900]),
  face('archivo-black', 'Archivo Black', 'Sport', [400]),
  face('montserrat', 'Montserrat', 'Modern', [300, 400, 500, 600, 700, 800, 900], [400, 700, 900]),
  face('manrope', 'Manrope', 'Modern', [300, 400, 500, 600, 700, 800]),
  face('space-grotesk', 'Space Grotesk', 'Modern', [400, 500, 600, 700]),
  face('dm-sans', 'DM Sans', 'Modern', [400, 500, 600, 700, 800], [400, 700]),
  face('inter', 'Inter', 'Modern', [300, 400, 500, 600, 700, 800, 900], [400, 700]),
  face('barlow', 'Barlow', 'Modern', [400, 500, 600, 700, 800, 900], [400, 700]),
  face('playfair-display', 'Playfair Display', 'Editorial', [400, 500, 600, 700, 800, 900], [400, 700]),
  face('bodoni-moda', 'Bodoni Moda', 'Editorial', [400, 500, 600, 700, 800, 900], [400, 700]),
  face('dm-serif-display', 'DM Serif Display', 'Editorial', [400], [400]),
  face('lora', 'Lora', 'Editorial', [400, 500, 600, 700], [400, 700]),
  face('caveat', 'Caveat', 'Handwriting', [400, 500, 600, 700]),
  face('permanent-marker', 'Permanent Marker', 'Handwriting', [400]),
  face('kalam', 'Kalam', 'Handwriting', [300, 400, 700]),
  face('ibm-plex-mono', 'IBM Plex Mono', 'Technical', [400, 500, 600, 700], [400, 700]),
  face('space-mono', 'Space Mono', 'Technical', [400, 700], [400, 700]),
  face('roboto-slab', 'Roboto Slab', 'Technical', [400, 500, 600, 700, 800, 900]),
  face('sans', 'Arimo', 'Classic', [400, 700], [400, 700], 'arimo'),
  face('serif', 'Tinos', 'Classic', [400, 700], [400, 700], 'tinos'),
  face('mono', 'Cousine', 'Classic', [400, 700], [400, 700], 'cousine'),
  face('condensed', 'Arimo Condensed', 'Classic', [400, 700], [400, 700], 'arimo'),
] as const;

export const isCustomFont = (id: string) =>
  /^custom-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id);
const families = new Map(FONT_CATALOG.map(f => [f.id, f]));
export const isFont = (id: string) => families.has(id) || isCustomFont(id);
export const defaultFontWeight = (id: string) => families.get(id)?.defaultWeight ?? 400;

export function resolveFont(id: string, weight = defaultFontWeight(id), italic = false) {
  const family = families.get(id);
  if (!family && !isCustomFont(id)) throw new Error('Unknown font.');
  const available = family?.normal ?? [400];
  const nearest = available.reduce((a,b) => Math.abs(b-weight) < Math.abs(a-weight) ? b : a);
  const nativeItalic = italic && family?.italics.includes(nearest);
  return {
    url: family
      ? '/reel-fonts/' + family.directory + '/' + nearest + (nativeItalic ? 'i' : '') + '.woff'
      : '/api/content-review/fonts/' + id,
    slant: italic && !nativeItalic,
    bold: available.length === 1 && weight >= 600,
    squeeze: id === 'condensed' ? 0.75 : 1,
  };
}

export const fontUrl = (id: string, weight?: number, italic?: boolean) => resolveFont(id,weight,italic).url;
