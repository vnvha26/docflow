import { RRF_K } from '../search/search-rank';
import { Neighbor, QaSource, UNFILED_FOLDER } from './qa-text';

export const QA_KEYWORD_CHUNKS = 20;
export const QA_KEYWORD_DOCUMENTS = 8;
export const QA_SEMANTIC_CHUNKS = 20;
export const QA_SEMANTIC_DOCUMENTS = 5;
export const QA_UPCOMING_DOCUMENTS = 6;
export const QA_PER_DOCUMENT = 3;
export const SOURCE_MAX_CHARS = 2_400;
export const NEIGHBOR_SOURCES = 3;
export const NEIGHBOR_CHARS = 300;
const MAX_OVERLAP = 800;

export interface ChunkRow {
  chunkId: string;
  documentId: string;
  ordinal: number;
  content: string;
  pageFrom: number | null;
  pageTo: number | null;
}

export interface DocumentExtras {
  title: string;
  folderPath: string;
  summary: string | null;
  fields: string | null;
  upcoming?: string | null;
}

export interface SelectOptions {
  singleDocument: boolean;
  documentTruncated?: boolean;
  topChunks: number;
  maxChars: number;
}

export function fuseChunkIds(...lists: readonly (readonly string[])[]): string[] {
  const score = new Map<string, number>();
  const best = new Map<string, number>();
  const add = (ids: readonly string[]) => ids.forEach((id, index) => {
    score.set(id, (score.get(id) ?? 0) + 1 / (RRF_K + index + 1));
    best.set(id, Math.min(best.get(id) ?? Infinity, index));
  });
  for (const list of lists) add([...new Set(list)]);
  return [...score.keys()].sort((a, b) => score.get(b)! - score.get(a)! || best.get(a)! - best.get(b)! || a.localeCompare(b));
}

function clip(text: string): string {
  const clean = text.trim();
  return clean.length <= SOURCE_MAX_CHARS ? clean : `${clean.slice(0, SOURCE_MAX_CHARS)}…`;
}

export function selectSources(
  rankedChunks: readonly ChunkRow[],
  semanticDocuments: readonly string[],
  extras: ReadonlyMap<string, DocumentExtras>,
  options: SelectOptions,
): QaSource[] {
  const chosen: ChunkRow[] = [];
  const perDocument = new Map<string, number>();
  for (const chunk of rankedChunks) {
    if (chosen.length >= options.topChunks) break;
    if (!extras.has(chunk.documentId)) continue;
    const used = perDocument.get(chunk.documentId) ?? 0;
    if (!options.singleDocument && used >= QA_PER_DOCUMENT) continue;
    chosen.push(chunk);
    perDocument.set(chunk.documentId, used + 1);
  }
  const documentOrder = [...new Set([...chosen.map((chunk) => chunk.documentId), ...semanticDocuments.filter((id) => extras.has(id))])];
  const sources: Omit<QaSource, 'id'>[] = [];
  let total = 0;
  const push = (source: Omit<QaSource, 'id'>): boolean => {
    if (!source.text.trim()) return true;
    if (total + source.text.length > options.maxChars) return false;
    total += source.text.length;
    sources.push(source);
    return true;
  };
  for (const chunk of chosen) {
    const extra = extras.get(chunk.documentId)!;
    if (!push({
      kind: 'chunk', documentId: chunk.documentId, documentTitle: extra.title, folderPath: extra.folderPath || UNFILED_FOLDER,
      chunkId: chunk.chunkId, pageFrom: chunk.pageFrom, pageTo: chunk.pageTo, text: clip(chunk.content),
    })) break;
  }
  for (const documentId of documentOrder) {
    const extra = extras.get(documentId)!;
    const folderPath = extra.folderPath || UNFILED_FOLDER;
    const structured = [extra.fields, extra.upcoming].filter(Boolean).join('\n');
    const needSummary = Boolean(extra.summary) && (!perDocument.has(documentId) || (options.singleDocument && Boolean(options.documentTruncated)));
    if (structured) {
      push({ kind: 'fields', documentId, documentTitle: extra.title, folderPath, chunkId: null, pageFrom: null, pageTo: null, text: clip(structured) });
    }
    if (needSummary) {
      push({ kind: 'summary', documentId, documentTitle: extra.title, folderPath, chunkId: null, pageFrom: null, pageTo: null, text: clip(extra.summary!) });
    }
    if (!perDocument.has(documentId) && !structured && !extra.summary) {
      push({
        kind: 'fields', documentId, documentTitle: extra.title, folderPath, chunkId: null, pageFrom: null, pageTo: null,
        text: `Tài liệu "${extra.title}" · Thư mục: ${folderPath}.`,
      });
    }
  }
  return sources.map((source, index) => ({ id: `S${index + 1}`, ...source }));
}

export interface NeighborRow {
  baseId: string;
  offset: -1 | 1;
  chunkId: string;
  content: string;
  pageFrom: number | null;
  pageTo: number | null;
}

function overlapLength(left: string, right: string): number {
  const limit = Math.min(left.length, right.length, MAX_OVERLAP);
  for (let size = limit; size >= 20; size--) {
    if (left.endsWith(right.slice(0, size))) return size;
  }
  return 0;
}

export function tailOf(previous: string, current: string, max = NEIGHBOR_CHARS): string {
  const text = previous.slice(0, previous.length - overlapLength(previous, current)).trimEnd();
  if (text.length <= max) return text.trim();
  const cut = text.indexOf(' ', text.length - max);
  return text.slice(cut > 0 && cut < text.length - max / 2 ? cut + 1 : text.length - max).trim();
}

export function headOf(next: string, current: string, max = NEIGHBOR_CHARS): string {
  const text = next.slice(overlapLength(current, next)).trimStart();
  if (text.length <= max) return text.trim();
  const cut = text.lastIndexOf(' ', max);
  return text.slice(0, cut > max / 2 ? cut : max).trim();
}

export function attachNeighbors(sources: readonly QaSource[], rows: readonly NeighborRow[], maxChars: number): QaSource[] {
  const taken = new Set(sources.flatMap((source) => (source.chunkId ? [source.chunkId] : [])));
  let total = sources.reduce((sum, source) => sum + source.text.length, 0);
  let expanded = 0;
  return sources.map((source) => {
    if (source.kind !== 'chunk' || !source.chunkId || expanded >= NEIGHBOR_SOURCES) return source;
    expanded++;
    const pick = (offset: -1 | 1): Neighbor | null => {
      const row = rows.find((item) => item.baseId === source.chunkId && item.offset === offset);
      if (!row || taken.has(row.chunkId)) return null;
      const text = offset === -1 ? tailOf(row.content, source.text) : headOf(row.content, source.text);
      if (text.length < 2 || total + text.length > maxChars) return null;
      total += text.length;
      return { chunkId: row.chunkId, pageFrom: row.pageFrom, pageTo: row.pageTo, text };
    };
    const before = pick(-1);
    const after = pick(1);
    return before || after ? { ...source, before, after } : source;
  });
}
