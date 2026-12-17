export type ComparisonRefs = { instagram: string[]; epidemic: string[] };

// A comparison link contains catalogue IDs only. A replacement cut gets a fresh search.
export function comparisonRefs(search: string, attempts: number): ComparisonRefs | undefined {
  const params = new URLSearchParams(search);
  if (params.get('music') !== 'compare' || params.get('v') !== String(attempts)) return;
  const ids = (key: string, pattern: RegExp) => Array.from(new Set(
    params.get(key)?.split(',').filter(id => pattern.test(id))
  )).slice(0, 3);
  const instagram = ids('ig', /^[1-9]\d{0,19}$/);
  const epidemic = ids('es', /^[a-zA-Z0-9_-]{1,64}$/);
  if (instagram.length || epidemic.length) return { instagram, epidemic };
}
