ALTER TABLE "Question"
  ADD COLUMN "pinnedDocumentIds" UUID[] NOT NULL DEFAULT '{}',
  ADD COLUMN "draftAnswer" TEXT;

ALTER TABLE "Question"
  ADD CONSTRAINT "Question_pinnedDocumentIds_check" CHECK (
    cardinality("pinnedDocumentIds") <= 3 AND array_position("pinnedDocumentIds", NULL) IS NULL),
  ADD CONSTRAINT "Question_draftAnswer_check" CHECK (
    "draftAnswer" IS NULL OR ("status" = 'PENDING' AND char_length("draftAnswer") <= 8000));

CREATE INDEX "Question_pinnedDocumentIds_idx" ON "Question" USING GIN ("pinnedDocumentIds");
