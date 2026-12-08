export type Range = [number, number];

const MARKS = /[̀-ͯ]/g;
const MAX_TERMS = 12;

export function foldVietnamese(value: string): string {
  return value.normalize('NFD').toLowerCase().replace(/đ/g, 'd').replace(MARKS, '');
}

export function foldWithMap(value: string): { folded: string; origin: number[] } {
  let folded = '';
  const origin: number[] = [];
  let index = 0;
  for (const char of value) {
    const part = foldVietnamese(char);
    for (let i = 0; i < part.length; i++) origin.push(index);
    folded += part;
    index += char.length;
  }
  origin.push(index);
  return { folded, origin };
}

export function queryTerms(query: string): string[] {
  const terms = foldVietnamese(query).split(/[^a-z0-9]+/).filter(Boolean);
  return [...new Set(terms)].slice(0, MAX_TERMS);
}

export function tsQuery(terms: readonly string[]): string | null {
  if (!terms.length) return null;
  return terms.map((term, index) => (index === terms.length - 1 ? `${term}:*` : term)).join(' & ');
}

export function likePattern(value: string): string {
  return `%${value.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

const isWordChar = (char: string | undefined): boolean => !!char && /[a-z0-9]/.test(char);

export function findHighlights(text: string, terms: readonly string[]): Range[] {
  if (!text || !terms.length) return [];
  const { folded, origin } = foldWithMap(text);
  const ranges: Range[] = [];
  for (const term of terms) {
    let from = 0;
    for (;;) {
      const at = folded.indexOf(term, from);
      if (at < 0) break;
      from = at + 1;
      if (isWordChar(folded[at - 1])) continue;
      let end = at + term.length;
      while (isWordChar(folded[end])) end++;
      ranges.push([origin[at], origin[end]]);
    }
  }
  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged: Range[] = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else merged.push([range[0], range[1]]);
  }
  return merged;
}

export interface Snippet { snippet: string; highlights: Range[] }

export function extractSnippet(text: string, terms: readonly string[], size = 240): Snippet | null {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  const all = findHighlights(clean, terms);
  if (!all.length) return null;
  let best = 0;
  let bestScore = -1;
  for (let i = 0; i < all.length; i++) {
    const window = all.filter((range) => range[0] >= all[i][0] && range[1] <= all[i][0] + size);
    const distinct = new Set(window.map((range) => foldVietnamese(clean.slice(range[0], range[1])))).size;
    const score = distinct * 100 + window.length;
    if (score > bestScore) {
      bestScore = score;
      best = i;
    }
  }
  let start = Math.max(0, all[best][0] - Math.floor(size / 4));
  if (start > 0) {
    const space = clean.indexOf(' ', start);
    if (space >= 0 && space < all[best][0]) start = space + 1;
  }
  let end = Math.min(clean.length, start + size);
  if (end < clean.length) {
    const space = clean.lastIndexOf(' ', end);
    if (space > all[best][1]) end = space;
  }
  const prefix = start > 0 ? '…' : '';
  const suffix = end < clean.length ? '…' : '';
  const highlights = all
    .filter((range) => range[0] >= start && range[1] <= end)
    .map((range): Range => [range[0] - start + prefix.length, range[1] - start + prefix.length]);
  return { snippet: `${prefix}${clean.slice(start, end)}${suffix}`, highlights };
}
