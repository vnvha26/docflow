import { Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { fieldError } from '../common/field-error';
import { PrismaService } from '../database/prisma.service';
import { SUMMARY_SELECT, TYPE_MIME, toSummary } from '../documents/documents.service';
import { DocumentSummary, UNCLASSIFIED, UNFILED } from '../documents/documents.types';
import { parseDate } from '../extraction/field-schema';
import { safeTimezone } from '../obligations/schedule';
import { Range, extractSnippet, findHighlights, foldVietnamese, likePattern, queryTerms, tsQuery } from './search-text';
import { SearchQuery } from './search.dto';

export const RANKED_WINDOW = 200;
const DEFAULT_LIMIT = 20;
const FALLBACK_SNIPPET = 240;
const INVALID_CURSOR = 'Con trỏ phân trang không hợp lệ.';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type MatchSource = 'chunk' | 'summary' | 'fields';

export interface SearchMatch {
  source: MatchSource;
  chunkId: string | null;
  pageFrom: number | null;
  pageTo: number | null;
  snippet: string;
  highlights: Range[];
}

export interface SearchItem {
  document: DocumentSummary;
  score: number | null;
  matchedBy: ('keyword' | 'semantic')[];
  titleHighlights: Range[];
  match: SearchMatch | null;
}

export interface SearchResult {
  mode: 'keyword' | 'hybrid';
  semanticDegraded: boolean;
  totalHint: number | null;
  items: SearchItem[];
  nextCursor: string | null;
}

interface Hit { id: string; score: number; chunkId: string | null; total: number }
type Cursor = { kind: 'time'; at: Date; id: string } | { kind: 'rank'; offset: number; hash: string };

function encode(cursor: Cursor): string {
  const raw = cursor.kind === 'time' ? `t|${cursor.at.toISOString()}|${cursor.id}` : `r|${cursor.offset}|${cursor.hash}`;
  return Buffer.from(raw, 'utf8').toString('base64url');
}

function decode(value: string): Cursor {
  const [kind, first, second, extra] = Buffer.from(value, 'base64url').toString('utf8').split('|');
  if (extra === undefined) {
    if (kind === 't' && UUID.test(second ?? '')) {
      const at = new Date(first);
      if (!Number.isNaN(at.getTime()) && at.toISOString() === first) return { kind: 'time', at, id: second };
    }
    if (kind === 'r' && /^\d{1,3}$/.test(first) && /^[0-9a-f]{16}$/.test(second ?? '')) {
      const offset = Number(first);
      if (offset > 0 && offset < RANKED_WINDOW) return { kind: 'rank', offset, hash: second };
    }
  }
  throw fieldError('cursor', INVALID_CURSOR);
}

function paramsHash(userId: string, query: SearchQuery): string {
  const { cursor: _cursor, limit: _limit, ...rest } = query;
  const stable = Object.entries(rest).filter(([, value]) => value !== undefined && value !== '').sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${String(value)}`).join('&');
  return createHash('sha256').update(`${userId}|${stable}`).digest('hex').slice(0, 16);
}

function stringValues(raw: unknown): string[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  return Object.values(raw).filter((value): value is string => typeof value === 'string' && value.trim() !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(value));
}

function collectStrings(raw: unknown): string[] {
  if (typeof raw === 'string') return raw.trim() ? [raw.trim()] : [];
  if (Array.isArray(raw)) return raw.flatMap(collectStrings);
  if (raw && typeof raw === 'object') return Object.values(raw).flatMap(collectStrings);
  return [];
}

@Injectable()
export class SearchService {
  private readonly logger = new Logger(SearchService.name);

  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async search(userId: string, query: SearchQuery): Promise<SearchResult> {
    const started = Date.now();
    this.validate(query);
    const limit = query.limit ?? DEFAULT_LIMIT;
    const cursor = query.cursor ? decode(query.cursor) : null;
    const filters = await this.filters(userId, query);
    const folded = foldVietnamese(query.q ?? '').replace(/\s+/g, ' ').trim();
    const terms = queryTerms(query.q ?? '');
    const result = folded
      ? await this.ranked(userId, query, filters, folded, terms, limit, cursor)
      : await this.latest(userId, filters, limit, cursor);
    this.logger.debug(`Tìm kiếm user ${userId.slice(0, 8)}: ${query.q?.length ?? 0} ký tự, ${result.items.length} kết quả, ${Date.now() - started} ms.`);
    return result;
  }

  private validate(query: SearchQuery): void {
    if (query.dateFrom && !parseDate(query.dateFrom)) throw fieldError('dateFrom', 'Ngày bắt đầu không hợp lệ.');
    if (query.dateTo && !parseDate(query.dateTo)) throw fieldError('dateTo', 'Ngày kết thúc không hợp lệ.');
    if (query.dateFrom && query.dateTo && query.dateFrom > query.dateTo) throw fieldError('dateTo', 'Ngày kết thúc phải sau hoặc bằng ngày bắt đầu.');
    if (query.amountMin !== undefined && query.amountMax !== undefined && query.amountMin > query.amountMax) {
      throw fieldError('amountMax', 'Số tiền tối đa phải lớn hơn hoặc bằng số tiền tối thiểu.');
    }
  }

  private async filters(userId: string, query: SearchQuery): Promise<Prisma.Sql[]> {
    const where: Prisma.Sql[] = [Prisma.sql`d."userId" = ${userId}::uuid`, Prisma.sql`d."deletedAt" IS NULL`, Prisma.sql`d."purgedAt" IS NULL`];
    if (query.docType) where.push(query.docType === UNCLASSIFIED ? Prisma.sql`d."typeCode" IS NULL` : Prisma.sql`d."typeCode" = ${query.docType}`);
    if (query.fileType) where.push(Prisma.sql`v."mimeType" = ANY(${[...TYPE_MIME[query.fileType]]}::text[])`);
    if (query.folderId === UNFILED) where.push(Prisma.sql`d."folderId" IS NULL`);
    else if (query.folderId) {
      where.push(Prisma.sql`d."folderId" IN (
        WITH RECURSIVE tree AS (
          SELECT f."id" FROM "Folder" f WHERE f."id" = ${query.folderId}::uuid AND f."userId" = ${userId}::uuid AND f."deletedAt" IS NULL
          UNION ALL
          SELECT f."id" FROM "Folder" f JOIN tree ON f."parentId" = tree."id" WHERE f."userId" = ${userId}::uuid AND f."deletedAt" IS NULL
        ) SELECT tree."id" FROM tree)`);
    }
    if (query.dateFrom || query.dateTo) {
      if (query.dateScope === 'uploaded') {
        const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { timezone: true } });
        const day = Prisma.sql`(d."createdAt" AT TIME ZONE ${safeTimezone(user?.timezone ?? '')})::date`;
        if (query.dateFrom) where.push(Prisma.sql`${day} >= ${query.dateFrom}::date`);
        if (query.dateTo) where.push(Prisma.sql`${day} <= ${query.dateTo}::date`);
      } else {
        const low = query.dateFrom ? Prisma.sql`x >= ${query.dateFrom}::date` : Prisma.sql`true`;
        const high = query.dateTo ? Prisma.sql`x <= ${query.dateTo}::date` : Prisma.sql`true`;
        where.push(Prisma.sql`EXISTS (SELECT 1 FROM unnest(ds."businessDates") AS x WHERE ${low} AND ${high})`);
      }
    }
    if (query.amountMin !== undefined) where.push(Prisma.sql`ds."maxAmount" >= ${query.amountMin}::numeric`);
    if (query.amountMax !== undefined) where.push(Prisma.sql`ds."minAmount" <= ${query.amountMax}::numeric`);
    if (query.currency) where.push(Prisma.sql`ds."currency" = ${query.currency}`);
    if (query.counterparty) {
      const party = foldVietnamese(query.counterparty).replace(/\s+/g, ' ').trim();
      if (party) where.push(Prisma.sql`ds."foldedCounterparty" LIKE ${likePattern(party)}`);
    }
    return where;
  }

  private base(filters: Prisma.Sql[]): Prisma.Sql {
    return Prisma.sql`
      SELECT d."id", d."createdAt", d."originalTrashedAt", v."id" AS "versionId",
        coalesce(ds."foldedTitle", docflow_fold(d."title")) AS "foldedTitle", coalesce(ds."foldedMeta", '') AS "foldedMeta",
        ds."foldedCounterparty", ds."searchVector"
      FROM "Document" d
      JOIN LATERAL (
        SELECT w."id", w."mimeType" FROM "DocumentVersion" w WHERE w."documentId" = d."id" ORDER BY w."number" DESC LIMIT 1
      ) v ON true
      LEFT JOIN "DocumentSearch" ds ON ds."documentId" = d."id" AND ds."userId" = d."userId"
      WHERE ${Prisma.join(filters, ' AND ')}`;
  }

  private async latest(userId: string, filters: Prisma.Sql[], limit: number, cursor: Cursor | null): Promise<SearchResult> {
    if (cursor && cursor.kind !== 'time') throw fieldError('cursor', INVALID_CURSOR);
    const after = cursor ? Prisma.sql`WHERE (b."createdAt", b."id") < (${cursor.at}::timestamptz, ${cursor.id}::uuid)` : Prisma.empty;
    const rows = await this.prisma.$queryRaw<{ id: string; createdAt: Date }[]>`
      SELECT b."id", b."createdAt" FROM (${this.base(filters)}) b ${after}
      ORDER BY b."createdAt" DESC, b."id" DESC LIMIT ${limit + 1}`;
    const page = rows.slice(0, limit);
    const documents = await this.documents(userId, page.map((row) => row.id));
    const last = page[page.length - 1];
    return {
      mode: 'keyword', semanticDegraded: false, totalHint: null,
      items: page.flatMap((row) => {
        const document = documents.get(row.id);
        return document ? [{ document, score: null, matchedBy: [], titleHighlights: [], match: null }] : [];
      }),
      nextCursor: rows.length > limit && last ? encode({ kind: 'time', at: last.createdAt, id: last.id }) : null,
    };
  }

  private async ranked(
    userId: string, query: SearchQuery, filters: Prisma.Sql[], folded: string, terms: string[], limit: number, cursor: Cursor | null,
  ): Promise<SearchResult> {
    const hash = paramsHash(userId, query);
    if (cursor && (cursor.kind !== 'rank' || cursor.hash !== hash)) throw fieldError('cursor', INVALID_CURSOR);
    const offset = cursor?.kind === 'rank' ? cursor.offset : 0;
    const take = Math.min(limit, RANKED_WINDOW - offset);
    const pattern = likePattern(folded);
    const text = tsQuery(terms);
    const tsq = text ? Prisma.sql`to_tsquery('simple', ${text})` : Prisma.sql`NULL::tsquery`;
    const rows = await this.prisma.$queryRaw<{ id: string; score: number; chunkId: string | null; total: bigint }[]>`
      WITH b AS MATERIALIZED (${this.base(filters)}),
      q AS (SELECT ${tsq} AS tsq),
      ch AS (
        SELECT DISTINCT ON (c."documentId") c."documentId", c."id" AS "chunkId", ts_rank_cd(c."searchVector", q.tsq, 32) AS "rank"
        FROM b JOIN "DocumentChunk" c ON c."versionId" = b."versionId" AND c."documentId" = b."id" AND c."userId" = ${userId}::uuid
        CROSS JOIN q
        WHERE b."originalTrashedAt" IS NULL AND q.tsq IS NOT NULL AND c."searchVector" @@ q.tsq
        ORDER BY c."documentId", "rank" DESC, c."ordinal"
      ),
      scored AS (
        SELECT b."id", b."createdAt", ch."chunkId",
          (CASE WHEN b."foldedTitle" LIKE ${pattern} THEN 2 ELSE 0 END
            + CASE WHEN b."searchVector" @@ q.tsq THEN ts_rank_cd(b."searchVector", q.tsq, 32) ELSE 0 END
            + CASE WHEN b."foldedMeta" LIKE ${pattern} OR b."foldedCounterparty" LIKE ${pattern} THEN 0.3 ELSE 0 END
            + coalesce(ch."rank", 0))::float8 AS "score"
        FROM b CROSS JOIN q LEFT JOIN ch ON ch."documentId" = b."id"
        WHERE coalesce(b."searchVector" @@ q.tsq, false) OR b."foldedTitle" LIKE ${pattern} OR b."foldedMeta" LIKE ${pattern}
          OR coalesce(b."foldedCounterparty" LIKE ${pattern}, false) OR ch."chunkId" IS NOT NULL
      )
      SELECT "id", "score", "chunkId", count(*) OVER () AS "total" FROM scored
      ORDER BY "score" DESC, "createdAt" DESC, "id" DESC
      LIMIT ${take} OFFSET ${offset}`;
    const hits: Hit[] = rows.map((row) => ({ id: row.id, score: Number(row.score), chunkId: row.chunkId, total: Number(row.total) }));
    const total = hits[0]?.total ?? (offset ? null : 0);
    const items = await this.items(userId, hits, terms);
    const next = offset + take;
    return {
      mode: 'keyword', semanticDegraded: false, totalHint: total,
      items,
      nextCursor: total !== null && next < Math.min(total, RANKED_WINDOW) && hits.length === take ? encode({ kind: 'rank', offset: next, hash }) : null,
    };
  }

  private async documents(userId: string, ids: string[]): Promise<Map<string, DocumentSummary>> {
    if (!ids.length) return new Map();
    const rows = await this.prisma.document.findMany({ where: { userId, id: { in: ids }, deletedAt: null }, select: SUMMARY_SELECT });
    return new Map(rows.filter((row) => row.versions.length).map((row) => [row.id, toSummary(row)]));
  }

  private async items(userId: string, hits: Hit[], terms: string[]): Promise<SearchItem[]> {
    const ids = hits.map((hit) => hit.id);
    const chunkIds = hits.flatMap((hit) => (hit.chunkId ? [hit.chunkId] : []));
    const [documents, chunks, summaries, metadata] = await Promise.all([
      this.documents(userId, ids),
      chunkIds.length
        ? this.prisma.documentChunk.findMany({ where: { userId, id: { in: chunkIds } }, select: { id: true, content: true, pageFrom: true, pageTo: true } })
        : [],
      ids.length
        ? this.prisma.summary.findMany({
          where: { userId, documentId: { in: ids }, status: 'READY' },
          select: { documentId: true, text: true, keyPoints: true, details: true, version: { select: { number: true } } },
        })
        : [],
      ids.length
        ? this.prisma.extractedMetadata.findMany({ where: { userId, documentId: { in: ids }, status: 'CONFIRMED' }, select: { documentId: true, confirmedFields: true } })
        : [],
    ]);
    return hits.flatMap((hit) => {
      const document = documents.get(hit.id);
      if (!document) return [];
      const chunk = chunks.find((row) => row.id === hit.chunkId);
      let match: SearchMatch | null = null;
      if (chunk) {
        const found = extractSnippet(chunk.content, terms);
        match = {
          source: 'chunk', chunkId: chunk.id, pageFrom: chunk.pageFrom, pageTo: chunk.pageTo,
          ...(found ?? { snippet: chunk.content.replace(/\s+/g, ' ').trim().slice(0, FALLBACK_SNIPPET), highlights: [] }),
        };
      }
      if (!match) {
        const summary = summaries.filter((row) => row.documentId === hit.id).sort((a, b) => b.version.number - a.version.number)[0];
        const parts = summary ? [summary.text ?? '', ...collectStrings(summary.keyPoints), ...collectStrings(summary.details)].filter(Boolean) : [];
        const found = parts.length ? extractSnippet(parts.join(' · '), terms) : null;
        if (found) match = { source: 'summary', chunkId: null, pageFrom: null, pageTo: null, ...found };
      }
      if (!match) {
        const fields = metadata.find((row) => row.documentId === hit.id);
        const found = fields ? extractSnippet(stringValues(fields.confirmedFields).join(' · '), terms) : null;
        if (found) match = { source: 'fields', chunkId: null, pageFrom: null, pageTo: null, ...found };
      }
      return [{
        document, score: Math.round(hit.score * 10_000) / 10_000, matchedBy: ['keyword' as const],
        titleHighlights: findHighlights(document.title, terms), match,
      }];
    });
  }
}
