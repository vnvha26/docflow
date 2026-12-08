export const RRF_K = 60;
export const KEYWORD_WEIGHT = 1;
export const SEMANTIC_WEIGHT = 1;
export const TITLE_BOOST = 0.005;
export const KEYWORD_CANDIDATES = 100;
export const SEMANTIC_CANDIDATES = 50;

export interface KeywordHit { id: string; score: number; chunkId: string | null; titleHit: boolean }
export interface SemanticHit { id: string; similarity: number; chunkId: string | null }

export interface FusedHit {
  id: string;
  score: number;
  keywordRank: number | null;
  semanticRank: number | null;
  keywordChunkId: string | null;
  semanticChunkId: string | null;
  similarity: number | null;
}

export function fuse(keyword: readonly KeywordHit[], semantic: readonly SemanticHit[]): FusedHit[] {
  const merged = new Map<string, FusedHit>();
  const entry = (id: string): FusedHit => {
    let found = merged.get(id);
    if (!found) {
      found = { id, score: 0, keywordRank: null, semanticRank: null, keywordChunkId: null, semanticChunkId: null, similarity: null };
      merged.set(id, found);
    }
    return found;
  };
  keyword.forEach((hit, index) => {
    if (merged.get(hit.id)?.keywordRank != null) return;
    const item = entry(hit.id);
    item.keywordRank = index + 1;
    item.keywordChunkId = hit.chunkId;
    item.score += KEYWORD_WEIGHT / (RRF_K + index + 1) + (hit.titleHit ? TITLE_BOOST : 0);
  });
  semantic.forEach((hit, index) => {
    if (merged.get(hit.id)?.semanticRank != null) return;
    const item = entry(hit.id);
    item.semanticRank = index + 1;
    item.semanticChunkId = hit.chunkId;
    item.similarity = hit.similarity;
    item.score += SEMANTIC_WEIGHT / (RRF_K + index + 1);
  });
  return [...merged.values()].sort((a, b) =>
    b.score - a.score
    || (a.keywordRank ?? Infinity) - (b.keywordRank ?? Infinity)
    || (a.semanticRank ?? Infinity) - (b.semanticRank ?? Infinity)
    || a.id.localeCompare(b.id));
}

export class LruCache<V> {
  private readonly entries = new Map<string, { value: V; expires: number }>();

  constructor(private readonly capacity: number, private readonly ttlMs: number, private readonly now: () => number = Date.now) {}

  get(key: string): V | undefined {
    const found = this.entries.get(key);
    if (!found) return undefined;
    this.entries.delete(key);
    if (found.expires <= this.now()) return undefined;
    this.entries.set(key, found);
    return found.value;
  }

  set(key: string, value: V): void {
    this.entries.delete(key);
    this.entries.set(key, { value, expires: this.now() + this.ttlMs });
    while (this.entries.size > this.capacity) this.entries.delete(this.entries.keys().next().value as string);
  }

  get size(): number {
    return this.entries.size;
  }
}
