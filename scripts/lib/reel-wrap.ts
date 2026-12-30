// French punctuation and nonbreaking spaces stay with their word. Normalize
// the space glyph only after deciding where a line break is allowed.
const close = /^[?!:;,\u2026.%)\]»”€]/u;
const open = /[«“(\[]$/u;
const spaces = (s: string) => s.replace(/[\u00a0\u202f]/gu, ' ');

function words(line: string) {
  const result: string[] = [];
  for (const raw of line.split(/ +/u)) {
    const word = spaces(raw);
    if (!word) continue;
    const last = result.at(-1);
    if (last && (close.test(word) || open.test(last) || (/\d$/.test(last) && /^\d{3}(?!\d)/.test(word)))) {
      result[result.length-1] += ' ' + word;
    } else result.push(word);
  }
  return result;
}

// Break an overwide word only as a last resort. Keep marks, closing
// punctuation and their spaces attached even with a very narrow text box.
function fragments(word: string) {
  const result: string[] = [];
  for (const c of word) {
    const last = result.at(-1);
    if (last && (c === ' ' || last.endsWith(' ') || close.test(c) || open.test(last) || /\p{M}/u.test(c))) {
      result[result.length-1] += c;
    } else result.push(c);
  }
  return result;
}

export function wrapCaption(text: string, width: number, measure: (line: string) => number) {
  const rows: string[] = [];
  for (const paragraph of text.split('\n')) {
    let row = '';
    for (const word of words(paragraph)) {
      const next = row ? row + ' ' + word : word;
      if (measure(next) <= width) {
        row = next;
        continue;
      }
      if (row) rows.push(row);
      if (measure(word) <= width) {
        row = word;
        continue;
      }
      row = '';
      for (const part of fragments(word)) {
        if (row && measure(row + part) > width) {
          rows.push(row);
          row = '';
        }
        row += part;
      }
    }
    rows.push(row);
  }
  return rows;
}
