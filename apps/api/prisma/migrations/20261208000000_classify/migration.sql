ALTER TABLE "DocumentType"
  ADD CONSTRAINT "DocumentType_code_check" CHECK ("code" ~ '^[A-Z][A-Z0-9_]{1,63}$'),
  ADD CONSTRAINT "DocumentType_name_check" CHECK (btrim("name") <> ''),
  ADD CONSTRAINT "DocumentType_json_check"
    CHECK (jsonb_typeof("fieldSchema") = 'object' AND jsonb_typeof("obligationRules") = 'array'),
  ADD CONSTRAINT "DocumentType_schemaVersion_check" CHECK ("schemaVersion" >= 1);

ALTER TABLE "ExtractedMetadata"
  ADD CONSTRAINT "ExtractedMetadata_revision_check" CHECK ("revision" >= 1),
  ADD CONSTRAINT "ExtractedMetadata_confidence_check" CHECK ("confidence" BETWEEN 0 AND 1),
  ADD CONSTRAINT "ExtractedMetadata_confirmed_check"
    CHECK ((("status" = 'CONFIRMED') = ("confirmedAt" IS NOT NULL))
           AND ("status" <> 'CONFIRMED' OR "confirmedFields" IS NOT NULL)),
  ADD CONSTRAINT "ExtractedMetadata_json_check"
    CHECK (jsonb_typeof("fields") = 'object' AND jsonb_typeof("evidence") = 'object'
           AND ("confirmedFields" IS NULL OR jsonb_typeof("confirmedFields") = 'object')),
  ADD CONSTRAINT "ExtractedMetadata_schemaVersion_check" CHECK ("schemaVersion" >= 1);

CREATE UNIQUE INDEX "ExtractedMetadata_one_pending_per_version_key" ON "ExtractedMetadata" ("versionId")
  WHERE "status" = 'PENDING';
CREATE UNIQUE INDEX "ExtractedMetadata_one_confirmed_per_document_key" ON "ExtractedMetadata" ("documentId")
  WHERE "status" = 'CONFIRMED';

CREATE INDEX "Document_classify_pending_idx" ON "Document" ("userId")
  WHERE "typeCode" IS NULL AND "deletedAt" IS NULL;
