DELETE FROM "TrashItem" WHERE "kind" = 'ORIGINAL';

ALTER TABLE "TrashItem" DROP CONSTRAINT "TrashItem_target_check";
DROP INDEX "TrashItem_document_kind_key";

CREATE TYPE "TrashKind_new" AS ENUM ('DOCUMENT', 'FOLDER');

ALTER TABLE "TrashItem"
  ALTER COLUMN "kind" TYPE "TrashKind_new" USING ("kind"::text::"TrashKind_new");

DROP TYPE "TrashKind";
ALTER TYPE "TrashKind_new" RENAME TO "TrashKind";

ALTER TABLE "TrashItem"
  ADD CONSTRAINT "TrashItem_target_check" CHECK (
    ("kind" = 'FOLDER' AND "folderId" IS NOT NULL AND "documentId" IS NULL)
    OR ("kind" = 'DOCUMENT' AND "documentId" IS NOT NULL AND "folderId" IS NULL)
  );

CREATE UNIQUE INDEX "TrashItem_document_key"
  ON "TrashItem" ("documentId") WHERE "documentId" IS NOT NULL;

ALTER TABLE "Document" DROP COLUMN "originalTrashedAt";
