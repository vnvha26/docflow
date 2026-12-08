CREATE UNIQUE INDEX "DocumentChunk_id_versionId_key" ON "DocumentChunk" ("id", "versionId");

CREATE TABLE "ChunkEmbedding" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "userId" UUID NOT NULL,
    "documentId" UUID NOT NULL,
    "versionId" UUID NOT NULL,
    "chunkId" UUID NOT NULL,
    "model" VARCHAR(128) NOT NULL,
    "inputHash" CHAR(64) NOT NULL,
    "embedding" vector NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
    CONSTRAINT "ChunkEmbedding_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ChunkEmbedding_inputHash_check" CHECK ("inputHash" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "ChunkEmbedding_model_check" CHECK (btrim("model") <> ''),
    CONSTRAINT "ChunkEmbedding_dimensions_check" CHECK (vector_dims("embedding") BETWEEN 1 AND 4096)
);

CREATE UNIQUE INDEX "ChunkEmbedding_chunkId_key" ON "ChunkEmbedding" ("chunkId");
CREATE INDEX "ChunkEmbedding_userId_model_documentId_idx" ON "ChunkEmbedding" ("userId", "model", "documentId");
CREATE INDEX "ChunkEmbedding_versionId_idx" ON "ChunkEmbedding" ("versionId");

ALTER TABLE "ChunkEmbedding"
  ADD CONSTRAINT "ChunkEmbedding_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "ChunkEmbedding_documentId_userId_fkey" FOREIGN KEY ("documentId", "userId") REFERENCES "Document"("id", "userId") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "ChunkEmbedding_versionId_documentId_fkey" FOREIGN KEY ("versionId", "documentId") REFERENCES "DocumentVersion"("id", "documentId") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "ChunkEmbedding_chunkId_versionId_fkey" FOREIGN KEY ("chunkId", "versionId") REFERENCES "DocumentChunk"("id", "versionId") ON DELETE CASCADE ON UPDATE CASCADE;
