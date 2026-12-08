import { parseMoney } from './field-schema';

export interface EvidenceChunk {
  id: string;
  ordinal: number;
  content: string;
  charStart: number;
  charEnd: number;
  pageFrom: number | null;
  pageTo: number | null;
}

export interface Evidence {
  grounded: boolean;
  quote: string | null;
  chunkId: string | null;
  chunkOrdinal: number | null;
  pageFrom: number | null;
  pageTo: number | null;
  charStart: number | null;
  charEnd: number | null;
}

export const UNGROUNDED: Evidence = {
  grounded: false, quote: null, chunkId: null, chunkOrdinal: null, pageFrom: null, pageTo: null, charStart: null, charEnd: null,
};

export function placeChunks(chunks: readonly EvidenceChunk[]): string {
  let text = '';
  for (const chunk of [...chunks].sort((a, b) => a.ordinal - b.ordinal)) {
    if (chunk.charStart > text.length) text += '\n'.repeat(chunk.charStart - text.length);
    if (chunk.charEnd > text.length) text += chunk.content.slice(text.length - chunk.charStart);
  }
  return text;
}

function isSpace(char: string): boolean {
  return /\s/u.test(char);
}

function folded(text: string): { text: string; map: number[] } {
  let out = '';
  const map: number[] = [];
  let index = 0;
  let pendingSpace = -1;
  for (const char of text) {
    const at = index;
    index += char.length;
    if (isSpace(char) || /\p{Cc}/u.test(char)) {
      if (out && pendingSpace < 0) pendingSpace = at;
      continue;
    }
    if (pendingSpace >= 0) { out += ' '; map.push(pendingSpace); pendingSpace = -1; }
    const normalized = char.normalize('NFD').toLowerCase();
    for (let offset = 0; offset < normalized.length; offset++) { out += normalized[offset]; map.push(at); }
  }
  map.push(index);
  return { text: out, map };
}

function locate(full: string, quote: string): [number, number] | null {
  const exact = full.indexOf(quote);
  if (exact >= 0) return [exact, exact + quote.length];
  const haystack = folded(full);
  const needle = folded(quote).text;
  if (!needle) return null;
  let at = haystack.text.indexOf(needle);
  while (at >= 0) {
    const next = haystack.text[at + needle.length];
    if (!next || !/\p{M}/u.test(next)) break;
    at = haystack.text.indexOf(needle, at + 1);
  }
  if (at < 0) return null;
  const start = haystack.map[at];
  const last = haystack.map[at + needle.length - 1];
  let end = last + 1;
  while (end < full.length && (/\p{M}/u.test(full[end]) || (full.charCodeAt(end) & 0xfc00) === 0xdc00)) end++;
  return [start, end];
}

export function resolveQuote(chunks: readonly EvidenceChunk[], full: string, quote: string | null): Evidence {
  const trimmed = quote?.trim();
  if (!trimmed) return UNGROUNDED;
  const span = locate(full, trimmed);
  if (!span) return UNGROUNDED;
  const [charStart, charEnd] = span;
  const ordered = [...chunks].sort((a, b) => a.ordinal - b.ordinal);
  const whole = ordered.find((chunk) => chunk.charStart <= charStart && charEnd <= chunk.charEnd);
  const first = whole ?? ordered.find((chunk) => chunk.charStart <= charStart && charStart < chunk.charEnd);
  const last = whole ?? ordered.find((chunk) => chunk.charStart < charEnd && charEnd <= chunk.charEnd) ?? first;
  if (!first) return UNGROUNDED;
  return {
    grounded: true, quote: full.slice(charStart, charEnd), chunkId: first.id, chunkOrdinal: first.ordinal,
    pageFrom: first.pageFrom, pageTo: last?.pageTo ?? first.pageTo, charStart, charEnd,
  };
}

const MONEY_UNITS: Record<string, number> = {
  tỷ: 1e9, tỉ: 1e9, triệu: 1e6, tr: 1e6, nghìn: 1e3, ngàn: 1e3, k: 1e3,
};
const MONEY_TOKENS = /(\d{1,3}(?:[ \u00a0]\d{3})+(?:[.,]\d{1,2})?|\d(?:[\d.,]*\d)?)(?:\s*(tỷ|tỉ|triệu|tr|nghìn|ngàn|k)(?!\p{L}))?/giu;

function moneyCandidates(quote: string): number[] {
  const found: number[] = [];
  for (const match of quote.matchAll(MONEY_TOKENS)) {
    const base = parseMoney(match[1]);
    if (base === null) continue;
    const factor = match[2] ? MONEY_UNITS[match[2].toLowerCase()] ?? 1 : 1;
    found.push(base * factor);
  }
  return found;
}

export function quoteSupports(kind: string, value: string | number, quote: string): boolean {
  if (kind === 'money') {
    return moneyCandidates(quote).some((amount) => Math.abs(amount - Number(value)) < 0.01);
  }
  if (kind === 'date' && typeof value === 'string') {
    const [year, month, day] = value.split('-').map(Number);
    const numbers = (quote.match(/\d+/g) ?? []).map(Number);
    return numbers.includes(day) && numbers.includes(month) && (numbers.includes(year) || numbers.includes(year % 100));
  }
  return true;
}
