import { inputHash } from '../organize/organize-text';

export const EMBED_CHUNK_BATCH = 16;
export const EMBED_MAX_CHUNKS = 200;
export const CHUNK_INPUT_CHARS = 2_000;
export const CHUNK_SCOPE = 'chunks';
export const QUERY_INSTRUCTION = 'Instruct: Given a search query in Vietnamese, retrieve passages from personal documents that answer or match it\nQuery: ';

export interface ChunkSource { id: string; content: string }
export interface StoredChunkVector { chunkId: string; model: string; inputHash: string }
export interface ChunkWork { chunkId: string; text: string; hash: string }

export function chunkEmbeddingInput(title: string, content: string): string {
  const name = title.replace(/_+/g, ' ').replace(/\s+/g, ' ').trim();
  const body = content.replace(/\s+/g, ' ').trim().slice(0, CHUNK_INPUT_CHARS);
  return `Tên: ${name}\n${body}`;
}

export function queryEmbeddingInput(query: string): string {
  return `${QUERY_INSTRUCTION}${query.replace(/\s+/g, ' ').trim()}`;
}

export function pendingChunks(model: string, title: string, chunks: readonly ChunkSource[], stored: readonly StoredChunkVector[]): ChunkWork[] {
  const known = new Map(stored.map((row) => [row.chunkId, row]));
  return chunks.slice(0, EMBED_MAX_CHUNKS).flatMap((chunk) => {
    const text = chunkEmbeddingInput(title, chunk.content);
    const hash = inputHash(model, text);
    const existing = known.get(chunk.id);
    return existing && existing.model === model && existing.inputHash === hash ? [] : [{ chunkId: chunk.id, text, hash }];
  });
}

export function batches<T>(items: readonly T[], size = EMBED_CHUNK_BATCH): T[][] {
  const out: T[][] = [];
  for (let at = 0; at < items.length; at += size) out.push(items.slice(at, at + size));
  return out;
}

export function isChunkOnly(payload: unknown): boolean {
  return !!payload && typeof payload === 'object' && !Array.isArray(payload) && (payload as { scope?: unknown }).scope === CHUNK_SCOPE;
}
