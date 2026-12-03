-- Add a lease so concurrent webhook deliveries cannot process one event twice.
ALTER TABLE "RazorpayWebhookEvent"
ADD COLUMN "lockedUntil" TIMESTAMP(3),
ADD COLUMN "lockedBy" TEXT;

CREATE INDEX "RazorpayWebhookEvent_lockedUntil_idx"
ON "RazorpayWebhookEvent"("lockedUntil");

CREATE INDEX "RazorpayWebhookEvent_lockedBy_idx"
ON "RazorpayWebhookEvent"("lockedBy");
