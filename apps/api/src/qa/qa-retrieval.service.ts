import { Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma, QuestionScope } from '@prisma/client';
import { AiGateway } from '../ai/ai-gateway';
import { API_CONFIG, ApiConfig } from '../config';
import { PrismaService } from '../database/prisma.service';
import { FieldDescriptor, FieldSchema } from '../document-types/document-types';
import { safeTimezone } from '../obligations/schedule';
import { queryEmbeddingInput } from '../search/chunk-embed';
import { LruCache } from '../search/search-rank';
import { likePattern } from '../search/search-text';
import { vectorLiteral } from '../organize/organize-text';
import {
  ChunkRow, DocumentExtras, NEIGHBOR_SOURCES, NeighborRow, QA_KEYWORD_CHUNKS, QA_KEYWORD_DOCUMENTS, QA_SEMANTIC_CHUNKS, QA_SEMANTIC_DOCUMENTS,
  QA_UPCOMING_DOCUMENTS, attachNeighbors, fuseChunkIds, selectSources,
} from './qa-rank';
import { QaRerankService, applyRerank, rerankPassage } from './qa-rerank';
import { QaSource, UNFILED_FOLDER, andTsQuery, collapse, isDeadlineQuestion, orTsQuery, qaQueryTerms } from './qa-text';

const QUERY_CACHE_SIZE = 200;
const QUERY_CACHE_MS = 5 * 60_000;
const FOLDER_LIST_LIMIT = 10;

export interface QaScope {
  scope: QuestionScope;
  documentId: string | null;
  docType: string | null;
  folderId: string | null;
}

export interface Retrieval {
  mode: 'hybrid' | 'keyword';
  sources: QaSource[];
  reranked?: boolean;
}

interface Ranked { chunkId: string; documentId: string; similarity?: number }
interface Candidates { keyword: Ranked[]; keywordDocs: string[]; semantic: Ranked[]; semanticDocs: string[]; semanticUsed: boolean }

export function interleave(lists: readonly (readonly string[])[]): string[] {
  const result: string[] = [];
  const longest = Math.max(0, ...lists.map((list) => list.length));
  for (let index = 0; index < longest; index++) {
    for (const list of lists) if (index < list.length && !result.includes(list[index])) result.push(list[index]);
  }
  return result;
}
interface FolderNode { id: string; name: string; parentId: string | null }

function fieldsText(raw: unknown, schema: unknown): string | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const fields = schema && typeof schema === 'object' && Array.isArray((schema as Partial<FieldSchema>).fields)
    ? (schema as FieldSchema).fields as FieldDescriptor[] : [];
  const label = new Map(fields.map((field) => [field.key, field.label]));
  const lines = Object.entries(raw as Record<string, unknown>).flatMap(([key, value]) => {
    if (value === null || value === undefined || value === '') return [];
    const text = Array.isArray(value) ? value.map(String).join(', ') : typeof value === 'object' ? JSON.stringify(value) : String(value);
    return text.trim() ? [`${label.get(key) ?? key}: ${collapse(text)}`] : [];
  });
  return lines.length ? lines.join('\n') : null;
}

function collectStrings(raw: unknown): string[] {
  if (typeof raw === 'string') return raw.trim() ? [raw.trim()] : [];
  if (Array.isArray(raw)) return raw.flatMap(collectStrings);
  if (raw && typeof raw === 'object') return Object.values(raw).flatMap(collectStrings);
  return [];
}

export function folderPathOf(folderId: string | null, folders: ReadonlyMap<string, Pick<FolderNode, 'name' | 'parentId'>>): string {
  if (!folderId) return UNFILED_FOLDER;
  const names: string[] = [];
  const seen = new Set<string>();
  let current: string | null = folderId;
  while (current && !seen.has(current)) {
    seen.add(current);
    const node = folders.get(current);
    if (!node) break;
    names.unshift(node.name);
    current = node.parentId;
  }
  return names.length ? names.join(' › ') : UNFILED_FOLDER;
}

function formatDay(date: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: safeTimezone(timezone), day: '2-digit', month: '2-digit', year: 'numeric',
  }).formatToParts(date);
  const pick = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  return `${pick('day')}/${pick('month')}/${pick('year')}`;
}

const PIN_FALLBACK_CHUNKS = 3;

const pinScope = (documentId: string): QaScope => ({ scope: 'DOCUMENT', documentId, docType: null, folderId: null });

@Injectable()
export class QaRetrievalService {
  private readonly logger = new Logger(QaRetrievalService.name);
  private readonly vectors = new LruCache<number[]>(QUERY_CACHE_SIZE, QUERY_CACHE_MS);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(AiGateway) private readonly ai: AiGateway,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
    @Inject(QaRerankService) private readonly reranker?: QaRerankService,
  ) {}

  private base(userId: string, scope: QaScope): Prisma.Sql {
    const where: Prisma.Sql[] = [Prisma.sql`d."userId" = ${userId}::uuid`, Prisma.sql`d."deletedAt" IS NULL`, Prisma.sql`d."purgedAt" IS NULL`];
    if (scope.scope === 'DOCUMENT') where.push(Prisma.sql`d."id" = ${scope.documentId}::uuid`);
    if (scope.scope === 'DOC_TYPE') where.push(Prisma.sql`d."typeCode" = ${scope.docType}`);
    if (scope.scope === 'FOLDER') {
      where.push(Prisma.sql`d."folderId" IN (
        WITH RECURSIVE tree AS (
          SELECT f."id" FROM "Folder" f WHERE f."id" = ${scope.folderId}::uuid AND f."userId" = ${userId}::uuid AND f."deletedAt" IS NULL
          UNION ALL
          SELECT f."id" FROM "Folder" f JOIN tree ON f."parentId" = tree."id" WHERE f."userId" = ${userId}::uuid AND f."deletedAt" IS NULL
        ) SELECT tree."id" FROM tree)`);
    }
    return Prisma.sql`
      SELECT d."id", v."id" AS "versionId"
      FROM "Document" d
      JOIN LATERAL (SELECT w."id" FROM "DocumentVersion" w WHERE w."documentId" = d."id" ORDER BY w."number" DESC LIMIT 1) v ON true
      WHERE ${Prisma.join(where, ' AND ')}`;
  }

  async retrieve(userId: string, scope: QaScope, query: string, subQueries: readonly string[] = [], pinned: readonly string[] = []): Promise<Retrieval> {
    const queries = [query, ...subQueries];
    const model = this.ai.embedModel;
    const pins = scope.scope === 'DOCUMENT' ? [] : [...new Set(pinned)];
    const focused = pins.length > 0;
    const [lists, upcomingDocs, pinnedLists] = await Promise.all([
      focused ? Promise.resolve([]) : Promise.all(queries.map((text) => this.candidates(userId, scope, text, model))),
      !focused && queries.some(isDeadlineQuestion) ? this.upcomingDocuments(userId, scope) : Promise.resolve([]),
      Promise.all(pins.map((documentId) => this.candidates(userId, pinScope(documentId), query, model))),
    ]);
    const mode: Retrieval['mode'] = [...lists, ...pinnedLists].some((list) => list.semanticUsed) ? 'hybrid' : 'keyword';
    const keywordDocs = interleave(lists.map((list) => list.keywordDocs));
    const semanticDocs = interleave(lists.map((list) => list.semanticDocs));
    let order = fuseChunkIds(...lists.flatMap((list) => [list.keyword.map((row) => row.chunkId), list.semantic.map((row) => row.chunkId)]));
    if (pinnedLists.length) {
      const perPin = await Promise.all(pinnedLists.map(async (list, index) => {
        const hits = fuseChunkIds(list.keyword.map((row) => row.chunkId), list.semantic.map((row) => row.chunkId));
        return hits.length ? hits : this.leadingChunks(userId, pinScope(pins[index]), PIN_FALLBACK_CHUNKS);
      }));
      const pinnedOrder = interleave(perPin);
      order = [...pinnedOrder, ...order.filter((id) => !pinnedOrder.includes(id))];
    }
    const singleDocument = scope.scope === 'DOCUMENT';
    let documentTruncated = false;
    if (singleDocument) {
      const whole = await this.wholeDocument(userId, scope, order);
      order = whole.order;
      documentTruncated = whole.truncated;
    }
    const chunks = await this.chunkRows(userId, order);
    const ranked = order.flatMap((id) => (chunks.has(id) ? [chunks.get(id)!] : []));
    const folderDocs = scope.scope === 'FOLDER' && !ranked.length && !keywordDocs.length && !semanticDocs.length
      ? await this.folderDocuments(userId, scope) : [];
    const docList = [...new Set([
      ...(singleDocument && scope.documentId ? [scope.documentId] : []),
      ...pins,
      ...upcomingDocs,
      ...keywordDocs,
      ...semanticDocs,
      ...folderDocs,
    ])];
    const documentIds = [...new Set([...ranked.map((chunk) => chunk.documentId), ...docList])];
    const extras = await this.extras(userId, documentIds);
    const { topChunks, contextMaxChars: maxChars } = this.config.qa;
    let selected = selectSources(ranked, docList, extras, { singleDocument, documentTruncated, topChunks, maxChars });
    let reranked = false;
    if (this.reranker?.enabled && !(singleDocument && !documentTruncated)) {
      const { candidates, minScore } = this.reranker.settings;
      const pool = selectSources(ranked, docList, extras, {
        singleDocument, documentTruncated, topChunks: Math.max(topChunks, Math.ceil(candidates * 0.6)), maxChars: maxChars * 4,
      }).slice(0, candidates);
      const scores = pool.length > 1 ? await this.reranker.score(query, pool.map(rerankPassage)) : null;
      if (scores) {
        selected = applyRerank(pool, scores, { maxChunks: topChunks, maxChars, minScore, keepDocuments: pins });
        reranked = true;
      }
    }
    const sources = attachNeighbors(selected, await this.neighbors(userId, selected), maxChars);
    return { mode, sources, reranked };
  }

  private async candidates(userId: string, scope: QaScope, query: string, model: string | null): Promise<Candidates> {
    const terms = qaQueryTerms(query);
    const [keyword, keywordDocs, vector] = await Promise.all([
      this.keywordChunks(userId, scope, terms),
      this.keywordDocuments(userId, scope, terms),
      model ? this.queryVector(model, query) : Promise.resolve(null),
    ]);
    if (!model || !vector) return { keyword, keywordDocs, semantic: [], semanticDocs: [], semanticUsed: false };
    try {
      const [semantic, semanticDocs] = await Promise.all([
        this.semanticChunks(userId, scope, model, vector),
        this.semanticDocuments(userId, scope, model, vector),
      ]);
      return { keyword, keywordDocs, semantic, semanticDocs, semanticUsed: true };
    } catch {
      this.logger.warn('Truy vấn vector cho hỏi đáp thất bại; chỉ dùng từ khóa.');
      return { keyword, keywordDocs, semantic: [], semanticDocs: [], semanticUsed: false };
    }
  }

  private async neighbors(userId: string, sources: readonly QaSource[]): Promise<NeighborRow[]> {
    const ids = sources.flatMap((source) => (source.kind === 'chunk' && source.chunkId ? [source.chunkId] : [])).slice(0, NEIGHBOR_SOURCES);
    if (!ids.length) return [];
    const rows = await this.prisma.$queryRaw<{ baseId: string; offset: number; chunkId: string; content: string; pageFrom: number | null; pageTo: number | null }[]>`
      SELECT c."id" AS "baseId", (n."ordinal" - c."ordinal")::int AS "offset", n."id" AS "chunkId", n."content", n."pageFrom", n."pageTo"
      FROM "DocumentChunk" c
      JOIN "DocumentChunk" n ON n."versionId" = c."versionId" AND n."documentId" = c."documentId" AND n."userId" = c."userId"
        AND n."ordinal" IN (c."ordinal" - 1, c."ordinal" + 1)
      JOIN "Document" d ON d."id" = c."documentId" AND d."userId" = c."userId" AND d."deletedAt" IS NULL AND d."purgedAt" IS NULL
      WHERE c."userId" = ${userId}::uuid AND c."id" = ANY(${ids}::uuid[])`;
    return rows.flatMap((row) => (row.offset === -1 || row.offset === 1 ? [{ ...row, offset: row.offset as -1 | 1 }] : []));
  }

  private async leadingChunks(userId: string, scope: QaScope, limit: number): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<{ id: string }[]>`
      WITH b AS (${this.base(userId, scope)})
      SELECT c."id"
      FROM b JOIN "DocumentChunk" c ON c."versionId" = b."versionId" AND c."documentId" = b."id" AND c."userId" = ${userId}::uuid
      ORDER BY c."ordinal"
      LIMIT ${limit}`;
    return rows.map((row) => row.id);
  }

  private async wholeDocument(userId: string, scope: QaScope, order: string[]): Promise<{ order: string[]; truncated: boolean }> {
    const rows = await this.prisma.$queryRaw<{ id: string; total: bigint }[]>`
      WITH b AS (${this.base(userId, scope)})
      SELECT c."id", count(*) OVER () AS "total"
      FROM b JOIN "DocumentChunk" c ON c."versionId" = b."versionId" AND c."documentId" = b."id" AND c."userId" = ${userId}::uuid
      ORDER BY c."ordinal"
      LIMIT ${this.config.qa.topChunks + 1}`;
    if (!rows.length) return { order, truncated: false };
    if (rows.length > this.config.qa.topChunks) return { order, truncated: true };
    const all = rows.map((row) => row.id);
    return { order: [...order.filter((id) => all.includes(id)), ...all.filter((id) => !order.includes(id))], truncated: false };
  }

  private async keywordChunks(userId: string, scope: QaScope, terms: string[]): Promise<Ranked[]> {
    const text = orTsQuery(terms);
    if (!text) return [];
    return this.prisma.$queryRaw<Ranked[]>`
      WITH b AS MATERIALIZED (${this.base(userId, scope)}),
      q AS (SELECT to_tsquery('simple', ${text}) AS tsq)
      SELECT c."id" AS "chunkId", c."documentId"
      FROM b JOIN "DocumentChunk" c ON c."versionId" = b."versionId" AND c."documentId" = b."id" AND c."userId" = ${userId}::uuid
      CROSS JOIN q
      WHERE c."searchVector" @@ q.tsq
      ORDER BY ts_rank_cd(c."searchVector", q.tsq, 32) DESC, c."ordinal", c."id"
      LIMIT ${QA_KEYWORD_CHUNKS}`;
  }

  private async keywordDocuments(userId: string, scope: QaScope, terms: string[]): Promise<string[]> {
    const orText = orTsQuery(terms);
    const andText = andTsQuery(terms);
    if (!orText || !andText) return [];
    const pattern = likePattern(terms.join(' '));
    const rows = await this.prisma.$queryRaw<{ documentId: string; score: number }[]>`
      WITH b AS MATERIALIZED (${this.base(userId, scope)}),
      q AS (SELECT to_tsquery('simple', ${orText}) AS ort, to_tsquery('simple', ${andText}) AS andt)
      SELECT b."id" AS "documentId",
        (CASE WHEN coalesce(ds."foldedTitle", docflow_fold(d."title")) LIKE ${pattern} THEN 4 ELSE 0 END
          + CASE WHEN f."id" IS NOT NULL AND docflow_fold(f."name") LIKE ${pattern} THEN 3 ELSE 0 END
          + CASE WHEN coalesce(ds."searchVector" @@ q.andt, false) THEN 2.5 ELSE 0 END
          + CASE WHEN f."id" IS NOT NULL AND to_tsvector('simple', docflow_fold(f."name")) @@ q.andt THEN 2 ELSE 0 END
          + CASE WHEN coalesce(ds."searchVector" @@ q.ort, false) THEN ts_rank_cd(ds."searchVector", q.ort, 32) * 2 ELSE 0 END
          + CASE WHEN f."id" IS NOT NULL AND to_tsvector('simple', docflow_fold(f."name")) @@ q.ort THEN 0.5 ELSE 0 END
          + CASE WHEN coalesce(ds."foldedMeta", '') LIKE ${pattern} THEN 1 ELSE 0 END)::float8 AS "score"
      FROM b
      JOIN "Document" d ON d."id" = b."id"
      LEFT JOIN "DocumentSearch" ds ON ds."documentId" = b."id" AND ds."userId" = ${userId}::uuid
      LEFT JOIN "Folder" f ON f."id" = d."folderId" AND f."userId" = ${userId}::uuid AND f."deletedAt" IS NULL
      CROSS JOIN q
      WHERE coalesce(ds."searchVector" @@ q.ort, false)
        OR coalesce(ds."foldedTitle", docflow_fold(d."title")) LIKE ${pattern}
        OR coalesce(ds."foldedMeta", '') LIKE ${pattern}
        OR (f."id" IS NOT NULL AND (docflow_fold(f."name") LIKE ${pattern} OR to_tsvector('simple', docflow_fold(f."name")) @@ q.ort))
      ORDER BY "score" DESC, d."updatedAt" DESC, b."id"
      LIMIT ${QA_KEYWORD_DOCUMENTS}`;
    const strong = rows.filter((row) => Number(row.score) >= 1);
    return (strong.length ? strong : rows.slice(0, 3)).map((row) => row.documentId);
  }

  private async upcomingDocuments(userId: string, scope: QaScope): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<{ documentId: string }[]>`
      WITH b AS MATERIALIZED (${this.base(userId, scope)})
      SELECT b."id" AS "documentId"
      FROM b
      JOIN "Obligation" o ON o."documentId" = b."id" AND o."userId" = ${userId}::uuid AND o."status" = 'ACTIVE'
      JOIN "Action" a ON a."obligationId" = o."id" AND a."userId" = ${userId}::uuid AND a."status" = 'ACTIVE'
      JOIN "Event" e ON e."actionId" = a."id" AND e."userId" = ${userId}::uuid AND e."status" = 'UPCOMING'
      GROUP BY b."id"
      ORDER BY min(coalesce(e."dueDate", e."dueAt"::date)) ASC, b."id"
      LIMIT ${QA_UPCOMING_DOCUMENTS}`;
    return rows.map((row) => row.documentId);
  }

  private async folderDocuments(userId: string, scope: QaScope): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<{ documentId: string }[]>`
      WITH b AS MATERIALIZED (${this.base(userId, scope)})
      SELECT b."id" AS "documentId"
      FROM b JOIN "Document" d ON d."id" = b."id"
      ORDER BY d."updatedAt" DESC, b."id"
      LIMIT ${FOLDER_LIST_LIMIT}`;
    return rows.map((row) => row.documentId);
  }

  private async semanticChunks(userId: string, scope: QaScope, model: string, vector: number[]): Promise<Ranked[]> {
    const rows = await this.prisma.$queryRaw<Ranked[]>`
      WITH b AS MATERIALIZED (${this.base(userId, scope)}),
      q AS (SELECT ${vectorLiteral(vector)}::vector AS v)
      SELECT e."chunkId", e."documentId", (1 - (e."embedding" <=> q.v))::float8 AS "similarity"
      FROM b JOIN "ChunkEmbedding" e ON e."documentId" = b."id" AND e."versionId" = b."versionId"
      CROSS JOIN q
      WHERE e."userId" = ${userId}::uuid AND e."model" = ${model} AND vector_dims(e."embedding") = ${vector.length}
      ORDER BY e."embedding" <=> q.v, e."chunkId"
      LIMIT ${QA_SEMANTIC_CHUNKS}`;
    return rows.filter((row) => Number.isFinite(row.similarity) && row.similarity! >= this.config.qa.semanticMin);
  }

  private async semanticDocuments(userId: string, scope: QaScope, model: string, vector: number[]): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<{ documentId: string; similarity: number }[]>`
      WITH b AS MATERIALIZED (${this.base(userId, scope)}),
      q AS (SELECT ${vectorLiteral(vector)}::vector AS v)
      SELECT e."documentId", (1 - (e."embedding" <=> q.v))::float8 AS "similarity"
      FROM b JOIN "DocumentEmbedding" e ON e."documentId" = b."id" AND e."versionId" = b."versionId"
      CROSS JOIN q
      WHERE e."userId" = ${userId}::uuid AND e."model" = ${model} AND vector_dims(e."embedding") = ${vector.length}
        AND EXISTS (SELECT 1 FROM "Summary" s WHERE s."versionId" = b."versionId" AND s."status" = 'READY')
      ORDER BY e."embedding" <=> q.v, e."documentId"
      LIMIT ${QA_SEMANTIC_DOCUMENTS}`;
    return rows.filter((row) => Number.isFinite(row.similarity) && row.similarity >= this.config.qa.semanticMin).map((row) => row.documentId);
  }

  private async queryVector(model: string, query: string): Promise<number[] | null> {
    const input = queryEmbeddingInput(query);
    const key = `${model}\n${input}`;
    const cached = this.vectors.get(key);
    if (cached) return cached;
    try {
      const [vector] = await this.ai.embed([input], AbortSignal.timeout(this.config.qa.embedTimeoutMs));
      if (!vector?.length || !vector.some((value) => value !== 0)) return null;
      this.vectors.set(key, vector);
      return vector;
    } catch {
      this.logger.warn('Chưa tạo được vector cho câu hỏi; chỉ dùng từ khóa.');
      return null;
    }
  }

  private async chunkRows(userId: string, ids: string[]): Promise<Map<string, ChunkRow>> {
    if (!ids.length) return new Map();
    const rows = await this.prisma.documentChunk.findMany({
      where: { userId, id: { in: ids } },
      select: { id: true, documentId: true, ordinal: true, content: true, pageFrom: true, pageTo: true },
    });
    return new Map(rows.map((row) => [row.id, {
      chunkId: row.id, documentId: row.documentId, ordinal: row.ordinal, content: row.content, pageFrom: row.pageFrom, pageTo: row.pageTo,
    }]));
  }

  private async extras(userId: string, documentIds: string[]): Promise<Map<string, DocumentExtras>> {
    if (!documentIds.length) return new Map();
    const [documents, folders, summaries, metadata, events] = await Promise.all([
      this.prisma.document.findMany({
        where: { userId, id: { in: documentIds }, deletedAt: null, purgedAt: null },
        select: { id: true, title: true, folderId: true, versions: { orderBy: { number: 'desc' }, take: 1, select: { id: true } } },
      }),
      this.prisma.folder?.findMany
        ? this.prisma.folder.findMany({ where: { userId, deletedAt: null, purgedAt: null }, select: { id: true, name: true, parentId: true } })
        : Promise.resolve([]),
      this.prisma.summary.findMany({
        where: { userId, documentId: { in: documentIds }, status: 'READY' },
        select: { versionId: true, text: true, keyPoints: true, details: true },
      }),
      this.prisma.extractedMetadata.findMany({
        where: { userId, documentId: { in: documentIds }, status: 'CONFIRMED' },
        select: { documentId: true, confirmedFields: true, type: { select: { fieldSchema: true } } },
      }),
      this.prisma.event?.findMany
        ? this.prisma.event.findMany({
          where: { userId, status: 'UPCOMING', action: { status: 'ACTIVE', obligation: { status: 'ACTIVE', documentId: { in: documentIds } } } },
          orderBy: [{ dueDate: 'asc' }, { dueAt: 'asc' }], take: 30,
          select: {
            dueDate: true, dueAt: true,
            action: { select: { title: true, amount: true, currency: true, timezone: true, obligation: { select: { documentId: true } } } },
          },
        })
        : Promise.resolve([]),
    ]);
    const folderMap = new Map(folders.map((folder) => [folder.id, folder]));
    const upcomingByDoc = new Map<string, string[]>();
    for (const event of events) {
      const docId = event.action.obligation.documentId;
      const list = upcomingByDoc.get(docId) ?? [];
      if (list.length >= 4) continue;
      const day = event.dueDate ? formatDay(event.dueDate, 'UTC') : event.dueAt ? formatDay(event.dueAt, event.action.timezone) : null;
      if (!day) continue;
      const money = event.action.amount !== null && event.action.currency ? ` · ${Number(event.action.amount).toLocaleString('vi-VN')} ${event.action.currency}` : '';
      list.push(`Lịch nhắc sắp tới: ${collapse(event.action.title)} · hạn ${day}${money}`);
      upcomingByDoc.set(docId, list);
    }
    return new Map(documents.map((document) => {
      const summary = summaries.find((row) => row.versionId === document.versions[0]?.id);
      const points = summary ? [...new Set([...collectStrings(summary.keyPoints), ...collectStrings(summary.details)])] : [];
      const summaryText = summary ? [summary.text ?? '', ...points.map((point) => `- ${point}`)].filter(Boolean).join('\n') : '';
      const fields = metadata.find((row) => row.documentId === document.id);
      const upcoming = upcomingByDoc.get(document.id)?.join('\n') ?? null;
      return [document.id, {
        title: document.title,
        folderPath: folderPathOf(document.folderId ?? null, folderMap),
        summary: summaryText || null,
        fields: fields ? fieldsText(fields.confirmedFields, fields.type?.fieldSchema) : null,
        upcoming,
      }];
    }));
  }
}
