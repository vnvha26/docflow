-- Photo descriptions: a summary of an ordinary photo keeps the filled template (place, people, weather...) as JSON.
ALTER TABLE "Summary"
  ADD COLUMN "details" JSONB,
  ADD CONSTRAINT "Summary_details_check" CHECK ("details" IS NULL OR (jsonb_typeof("details") = 'object' AND "status" = 'READY'));
