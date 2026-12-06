-- Upload & auto-organize: embeddings (pgvector) and folder suggestions.
CREATE EXTENSION IF NOT EXISTS vector;

ALTER TYPE "JobKind" ADD VALUE IF NOT EXISTS 'ORGANIZE';

CREATE TYPE "OrganizeMode" AS ENUM ('AUTO', 'REVIEW');
CREATE TYPE "SuggestionStatus" AS ENUM ('PENDING', 'AUTO_APPLIED', 'ACCEPTED', 'REJECTED', 'UNDONE', 'STALE');

ALTER TABLE "Document" ADD COLUMN "organizeRequestedAt" TIMESTAMPTZ(3);
CREATE INDEX "Document_userId_organizeRequestedAt_idx" ON "Document"("userId") WHERE "organizeRequestedAt" IS NOT NULL;

CREATE TABLE "DocumentEmbedding" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "userId" UUID NOT NULL,
    "documentId" UUID NOT NULL,
    "versionId" UUID NOT NULL,
    "model" VARCHAR(128) NOT NULL,
    "inputHash" CHAR(64) NOT NULL,
    "embedding" vector NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DocumentEmbedding_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "DocumentEmbedding_input_hash_check" CHECK ("inputHash" ~ '^[0-9a-f]{64}$')
);

CREATE UNIQUE INDEX "DocumentEmbedding_versionId_key" ON "DocumentEmbedding"("versionId");
CREATE INDEX "DocumentEmbedding_documentId_idx" ON "DocumentEmbedding"("documentId");
CREATE INDEX "DocumentEmbedding_userId_idx" ON "DocumentEmbedding"("userId");

ALTER TABLE "DocumentEmbedding" ADD CONSTRAINT "DocumentEmbedding_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "DocumentEmbedding" ADD CONSTRAINT "DocumentEmbedding_documentId_userId_fkey" FOREIGN KEY ("documentId", "userId") REFERENCES "Document"("id", "userId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "DocumentEmbedding" ADD CONSTRAINT "DocumentEmbedding_versionId_documentId_fkey" FOREIGN KEY ("versionId", "documentId") REFERENCES "DocumentVersion"("id", "documentId") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "FolderEmbedding" (
    "folderId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "model" VARCHAR(128) NOT NULL,
    "inputHash" CHAR(64) NOT NULL,
    "embedding" vector NOT NULL,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FolderEmbedding_pkey" PRIMARY KEY ("folderId"),
    CONSTRAINT "FolderEmbedding_input_hash_check" CHECK ("inputHash" ~ '^[0-9a-f]{64}$')
);

CREATE INDEX "FolderEmbedding_userId_idx" ON "FolderEmbedding"("userId");

ALTER TABLE "FolderEmbedding" ADD CONSTRAINT "FolderEmbedding_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "FolderEmbedding" ADD CONSTRAINT "FolderEmbedding_folderId_userId_fkey" FOREIGN KEY ("folderId", "userId") REFERENCES "Folder"("id", "userId") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "FolderSuggestion" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "userId" UUID NOT NULL,
    "documentId" UUID NOT NULL,
    "folderId" UUID,
    "newFolderName" VARCHAR(100),
    "newParentId" UUID,
    "groupKey" VARCHAR(64) NOT NULL,
    "reason" VARCHAR(300),
    "score" DECIMAL(4,3) NOT NULL,
    "mode" "OrganizeMode" NOT NULL,
    "status" "SuggestionStatus" NOT NULL DEFAULT 'PENDING',
    "appliedAt" TIMESTAMPTZ(3),
    "decidedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FolderSuggestion_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "FolderSuggestion_target_check" CHECK (("folderId" IS NULL) <> ("newFolderName" IS NULL)),
    CONSTRAINT "FolderSuggestion_parent_check" CHECK ("newParentId" IS NULL OR "newFolderName" IS NOT NULL),
    CONSTRAINT "FolderSuggestion_name_check" CHECK ("newFolderName" IS NULL OR char_length(btrim("newFolderName")) BETWEEN 1 AND 100),
    CONSTRAINT "FolderSuggestion_score_check" CHECK ("score" BETWEEN -1 AND 1),
    CONSTRAINT "FolderSuggestion_applied_check" CHECK (("status" IN ('AUTO_APPLIED', 'UNDONE')) <= ("appliedAt" IS NOT NULL)),
    CONSTRAINT "FolderSuggestion_auto_check" CHECK (
        ("mode" = 'AUTO') = ("status" IN ('AUTO_APPLIED', 'UNDONE'))
        OR ("mode" = 'AUTO' AND "status" = 'STALE'))
);

CREATE UNIQUE INDEX "FolderSuggestion_open_key" ON "FolderSuggestion"("documentId") WHERE "status" = 'PENDING';
CREATE INDEX "FolderSuggestion_userId_status_idx" ON "FolderSuggestion"("userId", "status");
CREATE INDEX "FolderSuggestion_folderId_idx" ON "FolderSuggestion"("folderId");

ALTER TABLE "FolderSuggestion" ADD CONSTRAINT "FolderSuggestion_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "FolderSuggestion" ADD CONSTRAINT "FolderSuggestion_documentId_userId_fkey" FOREIGN KEY ("documentId", "userId") REFERENCES "Document"("id", "userId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "FolderSuggestion" ADD CONSTRAINT "FolderSuggestion_folderId_userId_fkey" FOREIGN KEY ("folderId", "userId") REFERENCES "Folder"("id", "userId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "FolderSuggestion" ADD CONSTRAINT "FolderSuggestion_newParentId_userId_fkey" FOREIGN KEY ("newParentId", "userId") REFERENCES "Folder"("id", "userId") ON DELETE CASCADE ON UPDATE CASCADE;
