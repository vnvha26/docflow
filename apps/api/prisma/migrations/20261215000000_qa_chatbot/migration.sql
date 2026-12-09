ALTER TYPE "JobKind" ADD VALUE IF NOT EXISTS 'ANSWER';

CREATE TYPE "QuestionStatus" AS ENUM ('PENDING', 'ANSWERED', 'NOT_FOUND', 'FAILED');
CREATE TYPE "QuestionScope" AS ENUM ('ALL', 'DOCUMENT', 'DOC_TYPE', 'FOLDER');

CREATE TABLE "Conversation" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "userId" UUID NOT NULL,
    "title" VARCHAR(120) NOT NULL,
    "scope" "QuestionScope" NOT NULL DEFAULT 'ALL',
    "documentId" UUID,
    "docType" VARCHAR(64),
    "folderId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
    CONSTRAINT "Conversation_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "Conversation_title_check" CHECK (btrim("title") <> ''),
    CONSTRAINT "Conversation_docType_check" CHECK ("docType" IS NULL OR "docType" ~ '^[A-Z][A-Z0-9_]{1,63}$'),
    CONSTRAINT "Conversation_scope_check" CHECK (
      ("scope" = 'ALL' AND "documentId" IS NULL AND "docType" IS NULL AND "folderId" IS NULL)
      OR ("scope" = 'DOCUMENT' AND "documentId" IS NOT NULL AND "docType" IS NULL AND "folderId" IS NULL)
      OR ("scope" = 'DOC_TYPE' AND "docType" IS NOT NULL AND "documentId" IS NULL AND "folderId" IS NULL)
      OR ("scope" = 'FOLDER' AND "folderId" IS NOT NULL AND "documentId" IS NULL AND "docType" IS NULL)
    )
);

CREATE UNIQUE INDEX "Conversation_id_userId_key" ON "Conversation" ("id", "userId");
CREATE INDEX "Conversation_userId_updatedAt_id_idx" ON "Conversation" ("userId", "updatedAt" DESC, "id" DESC);
CREATE INDEX "Conversation_userId_documentId_updatedAt_idx" ON "Conversation" ("userId", "documentId", "updatedAt" DESC) WHERE "documentId" IS NOT NULL;
CREATE INDEX "Conversation_folderId_idx" ON "Conversation" ("folderId") WHERE "folderId" IS NOT NULL;

ALTER TABLE "Conversation"
  ADD CONSTRAINT "Conversation_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "Conversation_documentId_userId_fkey" FOREIGN KEY ("documentId", "userId") REFERENCES "Document"("id", "userId") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "Conversation_folderId_userId_fkey" FOREIGN KEY ("folderId", "userId") REFERENCES "Folder"("id", "userId") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "Question" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "conversationId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "turnNumber" INTEGER NOT NULL,
    "question" TEXT NOT NULL,
    "rewrittenQuery" TEXT,
    "status" "QuestionStatus" NOT NULL DEFAULT 'PENDING',
    "answer" TEXT,
    "citations" JSONB NOT NULL DEFAULT '[]'::jsonb,
    "citedDocumentIds" UUID[] NOT NULL DEFAULT '{}',
    "retrievalMode" VARCHAR(16),
    "model" VARCHAR(128),
    "promptVersion" VARCHAR(32),
    "errorCode" VARCHAR(64),
    "latencyMs" INTEGER,
    "promptTokens" INTEGER,
    "outputTokens" INTEGER,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
    "answeredAt" TIMESTAMPTZ(3),
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
    CONSTRAINT "Question_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "Question_turnNumber_check" CHECK ("turnNumber" >= 1),
    CONSTRAINT "Question_question_check" CHECK (char_length(btrim("question")) BETWEEN 2 AND 1000),
    CONSTRAINT "Question_retrievalMode_check" CHECK ("retrievalMode" IS NULL OR "retrievalMode" IN ('hybrid', 'keyword')),
    CONSTRAINT "Question_citations_check" CHECK (jsonb_typeof("citations") = 'array'),
    CONSTRAINT "Question_metrics_check" CHECK (
      ("latencyMs" IS NULL OR "latencyMs" >= 0) AND ("promptTokens" IS NULL OR "promptTokens" >= 0) AND ("outputTokens" IS NULL OR "outputTokens" >= 0)
    ),
    CONSTRAINT "Question_status_check" CHECK (
      ("status" = 'PENDING' AND "answer" IS NULL AND "errorCode" IS NULL AND "answeredAt" IS NULL)
      OR ("status" = 'ANSWERED' AND "answer" IS NOT NULL AND btrim("answer") <> '' AND jsonb_array_length("citations") >= 1
        AND cardinality("citedDocumentIds") >= 1 AND "answeredAt" IS NOT NULL AND "errorCode" IS NULL)
      OR ("status" = 'NOT_FOUND' AND "answer" IS NOT NULL AND jsonb_array_length("citations") = 0
        AND cardinality("citedDocumentIds") = 0 AND "answeredAt" IS NOT NULL AND "errorCode" IS NULL)
      OR ("status" = 'FAILED' AND "errorCode" IS NOT NULL AND "answer" IS NULL)
    )
);

CREATE UNIQUE INDEX "Question_conversationId_turnNumber_key" ON "Question" ("conversationId", "turnNumber");
CREATE UNIQUE INDEX "Question_one_pending_per_conversation_idx" ON "Question" ("conversationId") WHERE "status" = 'PENDING';
CREATE INDEX "Question_userId_createdAt_id_idx" ON "Question" ("userId", "createdAt" DESC, "id" DESC);
CREATE INDEX "Question_citedDocumentIds_idx" ON "Question" USING GIN ("citedDocumentIds");
CREATE INDEX "AIJob_userId_kind_createdAt_idx" ON "AIJob" ("userId", "kind", "createdAt" DESC);

ALTER TABLE "Question"
  ADD CONSTRAINT "Question_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "Question_conversationId_userId_fkey" FOREIGN KEY ("conversationId", "userId") REFERENCES "Conversation"("id", "userId") ON DELETE CASCADE ON UPDATE CASCADE;
