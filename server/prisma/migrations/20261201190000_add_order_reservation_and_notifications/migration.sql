-- AlterTable
ALTER TABLE "Order"
ADD COLUMN "stockReserved" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "expiresAt" TIMESTAMP(3);

-- Orders created by the previous code did not reserve inventory when they
-- were created. Do not deduct stock during migration. Expire unpaid pending
-- orders so they cannot be confirmed without a reservation; later captured
-- payments are recorded for recovery/refund by the new application.
UPDATE "Order"
SET "status" = 'CANCELLED',
    "expiresAt" = COALESCE("expiresAt", "createdAt")
WHERE "status" = 'PENDING'
  AND "paymentStatus" <> 'PAID'
  AND "stockReserved" = false;

CREATE INDEX "Order_status_paymentStatus_stockReserved_expiresAt_idx"
ON "Order"("status", "paymentStatus", "stockReserved", "expiresAt");

-- CreateTable
CREATE TABLE "PaymentNotification" (
    "id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "orderId" INTEGER NOT NULL,
    "email" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "amount" INTEGER NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "leaseUntil" TIMESTAMP(3),
    "claimToken" TEXT,
    "lastError" TEXT,
    "failedAt" TIMESTAMP(3),
    "providerMessageId" TEXT,
    "sentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PaymentNotification_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PaymentNotification_key_key" ON "PaymentNotification"("key");
CREATE INDEX "PaymentNotification_sentAt_idx" ON "PaymentNotification"("sentAt");
CREATE INDEX "PaymentNotification_createdAt_idx" ON "PaymentNotification"("createdAt");
CREATE INDEX "PaymentNotification_status_nextAttemptAt_leaseUntil_idx"
ON "PaymentNotification"("status", "nextAttemptAt", "leaseUntil");

ALTER TABLE "OrderItem"
ADD COLUMN "returnedQuantity" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "RazorpayRefundEvent" (
    "id" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "orderId" INTEGER,
    "amount" DECIMAL(12,2) NOT NULL,
    "status" TEXT NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "RazorpayRefundEvent_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "RazorpayRefundEvent_orderId_idx" ON "RazorpayRefundEvent"("orderId");
CREATE INDEX "RazorpayRefundEvent_paymentId_idx" ON "RazorpayRefundEvent"("paymentId");

-- CreateTable
CREATE TABLE "PaymentRecovery" (
    "paymentId" TEXT NOT NULL,
    "orderId" INTEGER,
    "razorpayOrderId" TEXT NOT NULL,
    "amountPaise" INTEGER NOT NULL,
    "currency" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'NEEDS_REVIEW',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "leaseUntil" TIMESTAMP(3),
    "claimToken" TEXT,
    "refundRequestStartedAt" TIMESTAMP(3),
    "providerRefundId" TEXT,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "PaymentRecovery_pkey" PRIMARY KEY ("paymentId")
);

CREATE INDEX "PaymentRecovery_status_nextAttemptAt_leaseUntil_idx"
ON "PaymentRecovery"("status", "nextAttemptAt", "leaseUntil");
CREATE INDEX "PaymentRecovery_orderId_idx" ON "PaymentRecovery"("orderId");

-- A legacy paid order in PENDING state has no trustworthy reservation record.
-- Do not restore or deduct stock automatically; retain a manual reconciliation
-- record rather than allowing later payment finalization to treat it as safe.
INSERT INTO "PaymentRecovery" (
    "paymentId",
    "orderId",
    "razorpayOrderId",
    "amountPaise",
    "currency",
    "reason",
    "status",
    "createdAt",
    "updatedAt"
)
SELECT
    COALESCE("razorpayPaymentId", 'legacy-payment-' || "id"::TEXT),
    "id",
    COALESCE("razorpayOrderId", 'legacy-order-' || "id"::TEXT),
    "total" * 100,
    'INR',
    'LEGACY_PAID_WITHOUT_RESERVATION',
    'NEEDS_REVIEW',
    CURRENT_TIMESTAMP,
    CURRENT_TIMESTAMP
FROM "Order"
WHERE "status" = 'PENDING'
  AND "paymentStatus" = 'PAID'
  AND "stockReserved" = false
ON CONFLICT ("paymentId") DO NOTHING;

UPDATE "Order"
SET "status" = 'CANCELLED'
WHERE "status" = 'PENDING'
  AND "paymentStatus" = 'PAID'
  AND "stockReserved" = false;

CREATE TABLE "OrderInventoryReturn" (
    "id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "orderId" INTEGER NOT NULL,
    "orderItemId" INTEGER NOT NULL,
    "quantity" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "OrderInventoryReturn_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "OrderInventoryReturn_key_key" ON "OrderInventoryReturn"("key");
CREATE INDEX "OrderInventoryReturn_orderId_idx" ON "OrderInventoryReturn"("orderId");
CREATE INDEX "OrderInventoryReturn_orderItemId_idx" ON "OrderInventoryReturn"("orderItemId");
