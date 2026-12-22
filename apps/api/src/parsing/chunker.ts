export const CHUNKER_VERSION = 'c2';

export interface TextChunk {
  ordinal: number;
  content: string;
  charStart: number;
  charEnd: number;
  pageFrom: number | null;
  pageTo: number | null;
}

export interface ChunkOptions {
  target?: number;
  overlap?: number;
}

const WHITESPACE = /\s/;
const HEADING = /^(?:#{1,6}\s|(?:Điều|ĐIỀU|Chương|CHƯƠNG|Mục|MỤC|Phần|PHẦN|Phụ lục|PHỤ LỤC|Article|Section)\s+[0-9IVXLCDM]+\b|[IVXLCDM]+\.\s+\p{Lu}|\d{1,2}\.\s+\p{Lu})/u;
const TABLE_ROW = /^\s*\|/;
const HEADING_FLOOR = 0.25;
const TABLE_FLOOR = 0.3;

interface Break { index: number; clean: boolean }
const JOINED = /[\p{M}\u200C\u200D\uFE00-\uFE0F]/u;

function isHigh(code: number): boolean {
  return code >= 0xD800 && code <= 0xDBFF;
}

function isLow(code: number): boolean {
  return code >= 0xDC00 && code <= 0xDFFF;
}

function safeBoundary(text: string, index: number, floor: number): number {
  let boundary = index;
  while (boundary > floor + 1 && boundary < text.length) {
    const splitsPair = isLow(text.charCodeAt(boundary)) && isHigh(text.charCodeAt(boundary - 1));
    const splitsCluster = JOINED.test(String.fromCodePoint(text.codePointAt(boundary)!)) || text.charCodeAt(boundary - 1) === 0x200D;
    if (!splitsPair && !splitsCluster) break;
    boundary--;
  }
  if (boundary < text.length && isLow(text.charCodeAt(boundary)) && isHigh(text.charCodeAt(boundary - 1))) boundary++;
  return boundary;
}

function lineStart(text: string, index: number): number {
  return text.lastIndexOf('\n', index - 1) + 1;
}

function lineAt(text: string, start: number): string {
  const end = text.indexOf('\n', start);
  return text.slice(start, end < 0 ? text.length : end);
}

function headingBreak(text: string, start: number, limit: number): number {
  const floor = start + Math.floor((limit - start) * HEADING_FLOOR);
  let found = -1;
  let index = text.indexOf('\n', floor);
  while (index >= 0 && index + 1 <= limit) {
    if (HEADING.test(lineAt(text, index + 1))) found = index + 1;
    index = text.indexOf('\n', index + 1);
  }
  return found;
}

function tableStartAt(text: string, limit: number): number {
  let row = lineStart(text, limit);
  if (!TABLE_ROW.test(lineAt(text, row))) return -1;
  while (row > 0) {
    const previous = lineStart(text, row - 1);
    if (!TABLE_ROW.test(lineAt(text, previous))) break;
    row = previous;
  }
  return row;
}

export function structuredBreak(text: string, start: number, limit: number): Break | null {
  if (limit >= text.length) return null;
  const heading = headingBreak(text, start, limit);
  if (heading > start) return { index: heading, clean: true };
  const table = tableStartAt(text, limit);
  if (table > start + Math.floor((limit - start) * TABLE_FLOOR)) return { index: table, clean: true };
  return null;
}

function breakPoint(text: string, start: number, limit: number): number {
  if (limit >= text.length) return text.length;
  const floor = start + Math.floor((limit - start) * 0.6);
  const window = text.slice(floor, limit);
  for (const pattern of [/\n\n/g, /\n/g, /[.!?…;:](?=\s)/g, /\s/g]) {
    let last = -1;
    for (const match of window.matchAll(pattern)) last = match.index! + match[0].length;
    if (last > 0) return floor + last;
  }
  return safeBoundary(text, limit, start);
}

function pageOf(pageStarts: readonly number[] | null, offset: number): number | null {
  if (!pageStarts?.length) return null;
  let low = 0;
  let high = pageStarts.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (pageStarts[middle] <= offset) low = middle;
    else high = middle - 1;
  }
  return low + 1;
}

export function chunkText(text: string, pageStarts: readonly number[] | null, options: ChunkOptions = {}): TextChunk[] {
  const target = options.target ?? 1_200;
  const overlap = Math.min(options.overlap ?? 150, Math.floor(target / 3));
  const chunks: TextChunk[] = [];
  let position = 0;
  while (position < text.length) {
    while (position < text.length && WHITESPACE.test(text[position])) position++;
    if (position >= text.length) break;
    const structured = structuredBreak(text, position, position + target);
    const end = structured?.index ?? breakPoint(text, position, position + target);
    let charEnd = end;
    while (charEnd > position && WHITESPACE.test(text[charEnd - 1])) charEnd--;
    chunks.push({
      ordinal: chunks.length,
      content: text.slice(position, charEnd),
      charStart: position,
      charEnd,
      pageFrom: pageOf(pageStarts, position),
      pageTo: pageOf(pageStarts, charEnd - 1),
    });
    if (end >= text.length) break;
    if (structured?.clean) {
      position = end;
      continue;
    }
    let next = Math.max(end - overlap, position + 1);
    while (next < end && !WHITESPACE.test(text[next - 1])) next++;
    position = next;
  }
  return chunks;
}
