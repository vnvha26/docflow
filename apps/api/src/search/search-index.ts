import { Prisma } from '@prisma/client';
import { DOCUMENT_TYPES } from '../document-types/document-types';

type Db = Prisma.TransactionClient;

export const META_LIMIT = 40_000;
export const PARTY_KEYS = ['providerName', 'landlordName', 'sellerName'] as const;
export const MONEY_KEYS = [...new Set(DOCUMENT_TYPES.flatMap((type) => type.fieldSchema.fields.filter((field) => field.kind === 'money').map((field) => field.key)))];

function upsert(scope: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`
    INSERT INTO "DocumentSearch" (
      "documentId", "userId", "foldedTitle", "foldedMeta", "counterparty", "foldedCounterparty", "businessDates", "minAmount", "maxAmount", "currency", "updatedAt")
    SELECT d."id", d."userId", docflow_fold(d."title"),
      left(docflow_fold(concat_ws(' ', fp."words", t."name", ff."words", dd."words", su."text", kp."words", dt."words")), ${META_LIMIT}::int),
      pa."party", docflow_fold(pa."party"), coalesce(dd."dates", '{}'::date[]),
      am."low", am."high", CASE WHEN am."low" IS NULL THEN NULL ELSE am."currency" END, clock_timestamp()
    FROM "Document" d
    LEFT JOIN LATERAL (
      SELECT concat_ws(' ', f5."name", f4."name", f3."name", f2."name", f1."name") AS "words"
      FROM "Folder" f1
      LEFT JOIN "Folder" f2 ON f2."id" = f1."parentId" AND f2."userId" = f1."userId"
      LEFT JOIN "Folder" f3 ON f3."id" = f2."parentId" AND f3."userId" = f1."userId"
      LEFT JOIN "Folder" f4 ON f4."id" = f3."parentId" AND f4."userId" = f1."userId"
      LEFT JOIN "Folder" f5 ON f5."id" = f4."parentId" AND f5."userId" = f1."userId"
      WHERE f1."id" = d."folderId" AND f1."userId" = d."userId"
    ) fp ON true
    LEFT JOIN LATERAL (
      SELECT m."typeCode", m."confirmedFields" AS "cf" FROM "ExtractedMetadata" m
      WHERE m."documentId" = d."id" AND m."userId" = d."userId" AND m."status" = 'CONFIRMED'
      ORDER BY m."confirmedAt" DESC NULLS LAST LIMIT 1
    ) me ON true
    LEFT JOIN "DocumentType" t ON t."code" = me."typeCode"
    LEFT JOIN LATERAL (
      SELECT string_agg(e."value", ' ') AS "words" FROM jsonb_each_text(coalesce(me."cf", '{}'::jsonb)) e
      WHERE jsonb_typeof(me."cf" -> e."key") = 'string' AND e."value" !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
    ) ff ON true
    LEFT JOIN LATERAL (
      SELECT array_agg(DISTINCT e."value"::date) AS "dates", string_agg(to_char(e."value"::date, 'DD/MM/YYYY'), ' ') AS "words"
      FROM jsonb_each_text(coalesce(me."cf", '{}'::jsonb)) e
      WHERE jsonb_typeof(me."cf" -> e."key") = 'string' AND e."value" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
    ) dd ON true
    LEFT JOIN LATERAL (
      SELECT left(btrim(coalesce(me."cf" ->> k, '')), 200) AS "party" FROM unnest(${[...PARTY_KEYS]}::text[]) WITH ORDINALITY AS p(k, n)
      WHERE jsonb_typeof(me."cf" -> k) = 'string' AND btrim(me."cf" ->> k) <> '' ORDER BY n LIMIT 1
    ) pa ON true
    LEFT JOIN LATERAL (
      SELECT round(min((me."cf" ->> k)::numeric), 4) AS "low", round(max((me."cf" ->> k)::numeric), 4) AS "high",
        CASE WHEN coalesce(me."cf" ->> 'currency', '') ~ '^[A-Z]{3}$' THEN me."cf" ->> 'currency' ELSE 'VND' END AS "currency"
      FROM unnest(${MONEY_KEYS}::text[]) AS k WHERE jsonb_typeof(me."cf" -> k) = 'number' AND (me."cf" ->> k)::numeric >= 0
    ) am ON true
    LEFT JOIN LATERAL (
      SELECT s."text", s."keyPoints", s."details" FROM "Summary" s JOIN "DocumentVersion" v ON v."id" = s."versionId"
      WHERE s."documentId" = d."id" AND s."userId" = d."userId" AND s."status" = 'READY'
      ORDER BY v."number" DESC LIMIT 1
    ) su ON true
    LEFT JOIN LATERAL (
      SELECT string_agg(x, ' ') AS "words" FROM jsonb_array_elements_text(
        CASE WHEN jsonb_typeof(su."keyPoints") = 'array' THEN su."keyPoints" ELSE '[]'::jsonb END) AS x
    ) kp ON true
    LEFT JOIN LATERAL (
      SELECT string_agg(x #>> '{}', ' ') AS "words"
      FROM jsonb_path_query(coalesce(su."details", '{}'::jsonb), 'strict $.** ? (@.type() == "string")') AS x
    ) dt ON true
    WHERE d."purgedAt" IS NULL AND ${scope}
    ON CONFLICT ("documentId") DO UPDATE SET
      "foldedTitle" = EXCLUDED."foldedTitle", "foldedMeta" = EXCLUDED."foldedMeta", "counterparty" = EXCLUDED."counterparty",
      "foldedCounterparty" = EXCLUDED."foldedCounterparty", "businessDates" = EXCLUDED."businessDates", "minAmount" = EXCLUDED."minAmount",
      "maxAmount" = EXCLUDED."maxAmount", "currency" = EXCLUDED."currency", "updatedAt" = EXCLUDED."updatedAt"`;
}

export function refreshSearch(db: Db, userId: string, documentIds: readonly string[]): Promise<number> {
  if (!documentIds.length) return Promise.resolve(0);
  return db.$executeRaw(upsert(Prisma.sql`d."userId" = ${userId}::uuid AND d."id" = ANY(${[...documentIds]}::uuid[])`));
}

export function refreshSearchInFolders(db: Db, userId: string, folderIds: readonly string[]): Promise<number> {
  if (!folderIds.length) return Promise.resolve(0);
  return db.$executeRaw(upsert(Prisma.sql`d."userId" = ${userId}::uuid AND d."folderId" IN (
    WITH RECURSIVE tree AS (
      SELECT f."id" FROM "Folder" f WHERE f."userId" = ${userId}::uuid AND f."id" = ANY(${[...folderIds]}::uuid[])
      UNION
      SELECT f."id" FROM "Folder" f JOIN tree ON f."parentId" = tree."id" WHERE f."userId" = ${userId}::uuid
    ) SELECT tree."id" FROM tree)`));
}

export function staleSearchDocuments(db: Db, limit: number): Promise<{ id: string; userId: string }[]> {
  return db.$queryRaw<{ id: string; userId: string }[]>`
    SELECT d."id", d."userId" FROM "Document" d
    WHERE d."deletedAt" IS NULL AND d."purgedAt" IS NULL AND NOT EXISTS (
      SELECT 1 FROM "DocumentSearch" ds WHERE ds."documentId" = d."id" AND ds."updatedAt" >= greatest(
        d."updatedAt",
        (SELECT max(s."updatedAt") FROM "Summary" s WHERE s."documentId" = d."id"),
        (SELECT max(m."updatedAt") FROM "ExtractedMetadata" m WHERE m."documentId" = d."id")))
    ORDER BY d."createdAt" LIMIT ${limit}`;
}
