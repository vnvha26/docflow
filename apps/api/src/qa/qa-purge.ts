import { Prisma } from '@prisma/client';

type Db = Prisma.TransactionClient;

async function removeEmptyConversations(db: Db, userId: string): Promise<number> {
  return db.$executeRaw`
    DELETE FROM "Conversation" c
    WHERE c."userId" = ${userId}::uuid AND NOT EXISTS (SELECT 1 FROM "Question" q WHERE q."conversationId" = c."id")`;
}

export async function purgeQuestionsForDocuments(db: Db, userId: string, documentIds: readonly string[]): Promise<number> {
  if (!documentIds.length) return 0;
  const ids = [...documentIds];
  const conversations = await db.$executeRaw`
    DELETE FROM "Conversation" WHERE "userId" = ${userId}::uuid AND "documentId" = ANY(${ids}::uuid[])`;
  const questions = await db.$executeRaw`
    DELETE FROM "Question" WHERE "userId" = ${userId}::uuid AND "citedDocumentIds" && ${ids}::uuid[]`;
  await db.$executeRaw`
    UPDATE "Question" SET "pinnedDocumentIds" = ARRAY(SELECT p FROM unnest("pinnedDocumentIds") p WHERE p <> ALL(${ids}::uuid[]))
    WHERE "userId" = ${userId}::uuid AND "pinnedDocumentIds" && ${ids}::uuid[]`;
  return conversations + questions + (questions ? await removeEmptyConversations(db, userId) : 0);
}

export async function purgeQuestionsForFolders(db: Db, userId: string, folderIds: readonly string[]): Promise<number> {
  if (!folderIds.length) return 0;
  return db.$executeRaw`
    DELETE FROM "Conversation" WHERE "userId" = ${userId}::uuid AND "folderId" = ANY(${[...folderIds]}::uuid[])`;
}

export async function purgeQuestionsForPurged(db: Db, userId: string): Promise<number> {
  const conversations = await db.$executeRaw`
    DELETE FROM "Conversation" c
    WHERE c."userId" = ${userId}::uuid AND (
      EXISTS (SELECT 1 FROM "Document" d WHERE d."id" = c."documentId" AND d."purgedAt" IS NOT NULL)
      OR EXISTS (SELECT 1 FROM "Folder" f WHERE f."id" = c."folderId" AND f."purgedAt" IS NOT NULL))`;
  const questions = await db.$executeRaw`
    DELETE FROM "Question" q
    WHERE q."userId" = ${userId}::uuid AND EXISTS (
      SELECT 1 FROM "Document" d WHERE d."userId" = ${userId}::uuid AND d."purgedAt" IS NOT NULL AND d."id" = ANY(q."citedDocumentIds"))`;
  await db.$executeRaw`
    UPDATE "Question" q SET "pinnedDocumentIds" = ARRAY(
      SELECT p FROM unnest(q."pinnedDocumentIds") p
      WHERE NOT EXISTS (SELECT 1 FROM "Document" d WHERE d."id" = p AND d."userId" = ${userId}::uuid AND d."purgedAt" IS NOT NULL))
    WHERE q."userId" = ${userId}::uuid AND cardinality(q."pinnedDocumentIds") > 0 AND EXISTS (
      SELECT 1 FROM "Document" d WHERE d."userId" = ${userId}::uuid AND d."purgedAt" IS NOT NULL AND d."id" = ANY(q."pinnedDocumentIds"))`;
  return conversations + questions + (questions ? await removeEmptyConversations(db, userId) : 0);
}
