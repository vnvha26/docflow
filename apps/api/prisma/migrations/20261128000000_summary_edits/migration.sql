-- Users can edit a summary: an edited summary is READY, records when it was edited, and needs no model.
ALTER TABLE "Summary" ADD COLUMN "editedAt" TIMESTAMPTZ(3);

ALTER TABLE "Summary"
  DROP CONSTRAINT "Summary_ready_has_model_check",
  ADD CONSTRAINT "Summary_ready_has_model_check" CHECK ("status" <> 'READY' OR "editedAt" IS NOT NULL OR ("modelId" IS NOT NULL AND "promptVersion" IS NOT NULL)),
  ADD CONSTRAINT "Summary_edited_is_ready_check" CHECK ("editedAt" IS NULL OR "status" = 'READY');
