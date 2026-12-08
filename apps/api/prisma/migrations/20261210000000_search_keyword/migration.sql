CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE FUNCTION docflow_fold(value text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT regexp_replace(translate(lower(normalize(value, NFD)), 'Đđ', 'dd'), '[\u0300-\u036f]', '', 'g')
$$;

CREATE TABLE "DocumentSearch" (
    "documentId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "foldedTitle" TEXT NOT NULL,
    "foldedMeta" TEXT NOT NULL DEFAULT '',
    "searchVector" TSVECTOR GENERATED ALWAYS AS (
      setweight(to_tsvector('simple', "foldedTitle"), 'A') || setweight(to_tsvector('simple', "foldedMeta"), 'B')
    ) STORED,
    "counterparty" VARCHAR(200),
    "foldedCounterparty" TEXT,
    "businessDates" DATE[] NOT NULL DEFAULT '{}',
    "minAmount" DECIMAL(19,4),
    "maxAmount" DECIMAL(19,4),
    "currency" CHAR(3),
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
    CONSTRAINT "DocumentSearch_pkey" PRIMARY KEY ("documentId"),
    CONSTRAINT "DocumentSearch_amount_check" CHECK (
      ("minAmount" IS NULL) = ("maxAmount" IS NULL) AND ("minAmount" IS NULL) = ("currency" IS NULL)
      AND ("minAmount" IS NULL OR (0 <= "minAmount" AND "minAmount" <= "maxAmount"))
      AND ("currency" IS NULL OR "currency" ~ '^[A-Z]{3}$')),
    CONSTRAINT "DocumentSearch_counterparty_check" CHECK (("counterparty" IS NULL) = ("foldedCounterparty" IS NULL)),
    CONSTRAINT "DocumentSearch_meta_check" CHECK (length("foldedMeta") <= 40000)
);

ALTER TABLE "DocumentSearch"
  ADD CONSTRAINT "DocumentSearch_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "DocumentSearch_documentId_userId_fkey" FOREIGN KEY ("documentId", "userId") REFERENCES "Document"("id", "userId") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE INDEX "DocumentSearch_userId_idx" ON "DocumentSearch" ("userId");
CREATE INDEX "DocumentSearch_search_gin_idx" ON "DocumentSearch" USING GIN ("searchVector");
CREATE INDEX "DocumentSearch_title_trgm_idx" ON "DocumentSearch" USING GIN ("foldedTitle" gin_trgm_ops);
CREATE INDEX "DocumentSearch_meta_trgm_idx" ON "DocumentSearch" USING GIN ("foldedMeta" gin_trgm_ops);
CREATE INDEX "DocumentSearch_counterparty_trgm_idx" ON "DocumentSearch" USING GIN ("foldedCounterparty" gin_trgm_ops);
CREATE INDEX "DocumentSearch_dates_gin_idx" ON "DocumentSearch" USING GIN ("businessDates");
CREATE INDEX "DocumentSearch_amount_idx" ON "DocumentSearch" ("userId", "minAmount", "maxAmount");

ALTER TABLE "DocumentChunk"
  ADD COLUMN "searchVector" TSVECTOR GENERATED ALWAYS AS (to_tsvector('simple', docflow_fold("content"))) STORED;
CREATE INDEX "DocumentChunk_search_gin_idx" ON "DocumentChunk" USING GIN ("searchVector");
