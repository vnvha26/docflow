ALTER TABLE "Integration"
  ADD CONSTRAINT "Integration_target_check" CHECK (
    "target" IS NULL
    OR ("kind" = 'TELEGRAM' AND "target" ~ '^[0-9]{1,32}$')
    OR ("kind" = 'EMAIL' AND "target" = lower(btrim("target")) AND position('@' IN "target") > 1)
  ),
  ADD CONSTRAINT "Integration_verified_check" CHECK (
    ("verifiedAt" IS NULL OR "target" IS NOT NULL)
    AND (NOT "enabled" OR "verifiedAt" IS NOT NULL)
  ),
  ADD CONSTRAINT "Integration_code_check" CHECK (
    ("verificationCodeHash" IS NULL AND "verificationExpiresAt" IS NULL)
    OR ("verificationCodeHash" IS NOT NULL AND "verificationCodeHash" ~ '^[0-9a-f]{64}$' AND "verificationExpiresAt" IS NOT NULL)
  );

CREATE UNIQUE INDEX "Integration_verified_target_key"
  ON "Integration" ("kind", "target")
  WHERE "verifiedAt" IS NOT NULL AND "target" IS NOT NULL;

CREATE INDEX "Reminder_effective_due_idx"
  ON "Reminder" (COALESCE("snoozedUntil", "scheduledAt"))
  WHERE "status" = 'PENDING';

ALTER TABLE "Notification"
  ADD CONSTRAINT "Notification_counters_check" CHECK ("attempts" >= 0 AND "deliveryGeneration" >= 1),
  ADD CONSTRAINT "Notification_sent_check" CHECK (("status" = 'SENT') = ("sentAt" IS NOT NULL));
