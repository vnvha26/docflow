ALTER TABLE "Obligation"
  ADD CONSTRAINT "Obligation_revision_check" CHECK ("revision" >= 1),
  ADD CONSTRAINT "Obligation_sourceKey_check" CHECK ("sourceKey" ~ '^[a-z0-9][a-z0-9_.:-]*$'),
  ADD CONSTRAINT "Obligation_title_check" CHECK (btrim("title") <> ''),
  ADD CONSTRAINT "Obligation_dates_check" CHECK ("startDate" IS NULL OR "endDate" IS NULL OR "endDate" >= "startDate"),
  ADD CONSTRAINT "Obligation_noticePeriodDays_check" CHECK ("noticePeriodDays" IS NULL OR "noticePeriodDays" BETWEEN 0 AND 3650);

ALTER TABLE "Action"
  ADD CONSTRAINT "Action_revision_check" CHECK ("revision" >= 1),
  ADD CONSTRAINT "Action_title_check" CHECK (btrim("title") <> ''),
  ADD CONSTRAINT "Action_money_check"
    CHECK (("amount" IS NULL) = ("currency" IS NULL) AND ("amount" IS NULL OR "amount" >= 0)
           AND ("currency" IS NULL OR "currency" ~ '^[A-Z]{3}$')),
  ADD CONSTRAINT "Action_recurrence_check"
    CHECK ("recurrence" IS NULL OR "recurrence" ~ '^FREQ=(MONTHLY|YEARLY)(;INTERVAL=[1-9][0-9]?)?(;BYMONTHDAY=([1-9]|[12][0-9]|3[01]))?$'),
  ADD CONSTRAINT "Action_schedule_check"
    CHECK ("anchorDate" IS NOT NULL AND ("untilDate" IS NULL OR "untilDate" >= "anchorDate")),
  ADD CONSTRAINT "Action_timezone_format_check" CHECK ("timezone" ~ '^[A-Za-z][A-Za-z0-9_+-]*(/[A-Za-z0-9_+-]+)*$'),
  ADD CONSTRAINT "Action_leadMinutes_check"
    CHECK (cardinality("leadMinutes") <= 10 AND 0 <= ALL ("leadMinutes") AND 525600 >= ALL ("leadMinutes"));

ALTER TABLE "Event"
  ADD CONSTRAINT "Event_revision_check" CHECK ("revision" >= 1),
  ADD CONSTRAINT "Event_due_check" CHECK (("dueDate" IS NULL) <> ("dueAt" IS NULL)),
  ADD CONSTRAINT "Event_completed_check" CHECK (("status" = 'DONE') = ("completedAt" IS NOT NULL)),
  ADD CONSTRAINT "Event_occurrenceKey_check" CHECK ("occurrenceKey" ~ '^[0-9A-Za-z][0-9A-Za-z_.:-]*$');

ALTER TABLE "Integration"
  ADD CONSTRAINT "Integration_revision_check" CHECK ("revision" >= 1);

ALTER TABLE "Reminder"
  ADD CONSTRAINT "Reminder_revision_check" CHECK ("revision" >= 1),
  ADD CONSTRAINT "Reminder_leadMinutes_check" CHECK ("leadMinutes" BETWEEN 0 AND 525600),
  ADD CONSTRAINT "Reminder_counters_check" CHECK ("attempts" >= 0 AND "deliveryGeneration" >= 1),
  ADD CONSTRAINT "Reminder_lease_check" CHECK (("leaseOwner" IS NULL) = ("leaseUntil" IS NULL)),
  ADD CONSTRAINT "Reminder_sent_check" CHECK (("status" = 'SENT') = ("sentAt" IS NOT NULL));

CREATE INDEX "Reminder_due_idx" ON "Reminder" ("scheduledAt") WHERE "status" = 'PENDING';
CREATE INDEX "ExtractedMetadata_review_idx" ON "ExtractedMetadata" ("userId", "createdAt" DESC, "id" DESC) WHERE "status" = 'PENDING';
