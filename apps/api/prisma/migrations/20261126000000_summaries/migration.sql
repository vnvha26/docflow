-- Document summaries (C7): one row per document version, written by the SUMMARIZE job.
CREATE TYPE "SummaryStatus" AS ENUM ('PENDING', 'READY', 'FAILED');

CREATE TABLE "Summary" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "userId" UUID NOT NULL,
    "documentId" UUID NOT NULL,
    "versionId" UUID NOT NULL,
    "status" "SummaryStatus" NOT NULL DEFAULT 'PENDING',
    "text" TEXT,
    "keyPoints" JSONB NOT NULL DEFAULT '[]',
    "partial" BOOLEAN NOT NULL DEFAULT false,
    "errorCode" VARCHAR(64),
    "modelId" VARCHAR(128),
    "promptVersion" VARCHAR(32),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Summary_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "Summary_ready_has_text_check" CHECK (("status" = 'READY') = ("text" IS NOT NULL)),
    CONSTRAINT "Summary_ready_has_model_check" CHECK ("status" <> 'READY' OR ("modelId" IS NOT NULL AND "promptVersion" IS NOT NULL)),
    CONSTRAINT "Summary_failed_has_code_check" CHECK (("status" = 'FAILED') = ("errorCode" IS NOT NULL)),
    CONSTRAINT "Summary_text_length_check" CHECK ("text" IS NULL OR char_length("text") BETWEEN 1 AND 4000),
    CONSTRAINT "Summary_key_points_check" CHECK (jsonb_typeof("keyPoints") = 'array' AND jsonb_array_length("keyPoints") <= 10)
);

CREATE UNIQUE INDEX "Summary_versionId_key" ON "Summary"("versionId");
CREATE INDEX "Summary_documentId_idx" ON "Summary"("documentId");

ALTER TABLE "Summary" ADD CONSTRAINT "Summary_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Summary" ADD CONSTRAINT "Summary_documentId_userId_fkey" FOREIGN KEY ("documentId", "userId") REFERENCES "Document"("id", "userId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Summary" ADD CONSTRAINT "Summary_versionId_documentId_fkey" FOREIGN KEY ("versionId", "documentId") REFERENCES "DocumentVersion"("id", "documentId") ON DELETE CASCADE ON UPDATE CASCADE;
