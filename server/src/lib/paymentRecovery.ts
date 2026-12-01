import { randomUUID } from "node:crypto";
import Razorpay from "razorpay";
import prisma from "./prisma.js";

const CLAIM_LEASE_MS = 2 * 60 * 1000;
const MAX_ATTEMPTS = 10;

function retryDelayMs(attempts: number) {
  return Math.min(
    30_000 * 2 ** Math.max(attempts - 1, 0),
    6 * 60 * 60 * 1000
  );
}

function getRazorpayClient() {
  const keyId = process.env.RAZORPAY_KEY_ID;
  const keySecret = process.env.RAZORPAY_KEY_SECRET;
  return keyId && keySecret
    ? new Razorpay({ key_id: keyId, key_secret: keySecret })
    : null;
}

async function updateClaimedRecovery(
  paymentId: string,
  claimToken: string,
  data: {
    status: string;
    providerRefundId?: string;
    lastError?: string | null;
    nextAttemptAt?: Date;
    leaseUntil?: Date | null;
    claimToken?: string | null;
    refundRequestStartedAt?: Date | null;
  }
) {
  await prisma.paymentRecovery.updateMany({
    where: {
      paymentId,
      status: "PROCESSING",
      claimToken,
    },
    data: {
      ...data,
      leaseUntil: data.leaseUntil ?? null,
      claimToken: data.claimToken ?? null,
    },
  });
}

export async function dispatchPendingPaymentRecoveries(
  now = new Date()
) {
  const razorpay = getRazorpayClient();
  if (!razorpay) {
    return;
  }

  const candidates = await prisma.paymentRecovery.findMany({
    where: {
      OR: [
        {
          status: "REFUND_PENDING",
          nextAttemptAt: {
            lte: now,
          },
        },
        {
          status: "PROCESSING",
          leaseUntil: {
            lte: now,
          },
        },
        {
          status: "NEEDS_REVIEW",
          refundRequestStartedAt: {
            not: null,
          },
          attempts: {
            lt: MAX_ATTEMPTS,
          },
          nextAttemptAt: {
            lte: now,
          },
        },
      ],
    },
    select: {
      paymentId: true,
    },
    orderBy: {
      nextAttemptAt: "asc",
    },
    take: 20,
  });

  for (const candidate of candidates) {
    const claimToken = randomUUID();
    const claimAt = new Date();
    const claim = await prisma.paymentRecovery.updateMany({
      where: {
        paymentId: candidate.paymentId,
        OR: [
          {
            status: "REFUND_PENDING",
            nextAttemptAt: {
              lte: claimAt,
            },
          },
          {
            status: "PROCESSING",
            leaseUntil: {
              lte: claimAt,
            },
          },
          {
            status: "NEEDS_REVIEW",
            refundRequestStartedAt: {
              not: null,
            },
            attempts: {
              lt: MAX_ATTEMPTS,
            },
            nextAttemptAt: {
              lte: claimAt,
            },
          },
        ],
      },
      data: {
        status: "PROCESSING",
        claimToken,
        leaseUntil: new Date(claimAt.getTime() + CLAIM_LEASE_MS),
        attempts: {
          increment: 1,
        },
      },
    });

    if (claim.count !== 1) {
      continue;
    }

    const recovery = await prisma.paymentRecovery.findFirst({
      where: {
        paymentId: candidate.paymentId,
        claimToken,
      },
    });
    if (!recovery) {
      continue;
    }

    if (recovery.attempts > MAX_ATTEMPTS) {
      await updateClaimedRecovery(
        recovery.paymentId,
        claimToken,
        {
          status: "NEEDS_REVIEW",
          lastError: "RECOVERY_RETRY_LIMIT_EXCEEDED",
        }
      );
      continue;
    }

    try {
      const refunds = await razorpay.payments.fetchMultipleRefund(
        recovery.paymentId,
        { count: 100 }
      );
      const matchingRefund = refunds.items.find(
        (refund) =>
          refund.notes?.techstoreRecoveryPaymentId ===
          recovery.paymentId
      );

      if (matchingRefund) {
        await updateClaimedRecovery(
          recovery.paymentId,
          claimToken,
          {
            status:
              matchingRefund.status === "processed"
                ? "REFUNDED"
                : matchingRefund.status === "failed"
                  ? "NEEDS_REVIEW"
                  : "REFUND_INITIATED",
            providerRefundId: matchingRefund.id,
            nextAttemptAt:
              matchingRefund.status === "pending"
                ? new Date(
                    Date.now() +
                      retryDelayMs(recovery.attempts)
                  )
                : matchingRefund.status === "failed"
                  ? new Date(
                      Date.now() +
                        retryDelayMs(recovery.attempts)
                    )
                  : undefined,
            lastError:
              matchingRefund.status === "failed"
                ? "PROVIDER_REFUND_FAILED"
                : null,
          }
        );
        continue;
      }

      if (refunds.items.length > 0) {
        await updateClaimedRecovery(
          recovery.paymentId,
          claimToken,
          {
            status: "NEEDS_REVIEW",
            lastError: "EXISTING_PROVIDER_REFUND_REQUIRES_REVIEW",
            nextAttemptAt: new Date(
              Date.now() + retryDelayMs(recovery.attempts)
            ),
          }
        );
        continue;
      }

      if (recovery.refundRequestStartedAt) {
        await updateClaimedRecovery(
          recovery.paymentId,
          claimToken,
          {
            status: "NEEDS_REVIEW",
            lastError: "REFUND_REQUEST_NOT_CONFIRMED",
            nextAttemptAt: new Date(
              Date.now() + retryDelayMs(recovery.attempts)
            ),
          }
        );
        continue;
      }

      const requestStartedAt = new Date();
      const started = await prisma.paymentRecovery.updateMany({
        where: {
          paymentId: recovery.paymentId,
          status: "PROCESSING",
          claimToken,
          refundRequestStartedAt: null,
        },
        data: {
          refundRequestStartedAt: requestStartedAt,
        },
      });

      if (started.count !== 1) {
        continue;
      }

      try {
        const refund = await razorpay.payments.refund(
          recovery.paymentId,
          {
            amount: recovery.amountPaise,
            receipt: `recovery-${recovery.paymentId}`,
            notes: {
              techstoreRecoveryPaymentId:
                recovery.paymentId,
            },
          }
        );
        await updateClaimedRecovery(
          recovery.paymentId,
          claimToken,
          {
            status:
              refund.status === "processed"
                ? "REFUNDED"
                : refund.status === "failed"
                  ? "NEEDS_REVIEW"
                  : "REFUND_INITIATED",
            providerRefundId: refund.id,
            lastError:
              refund.status === "failed"
                ? "PROVIDER_REFUND_FAILED"
                : null,
          }
        );
      } catch {
        await updateClaimedRecovery(
          recovery.paymentId,
          claimToken,
          {
            status: "NEEDS_REVIEW",
            lastError: "REFUND_REQUEST_UNCERTAIN",
            nextAttemptAt: new Date(
              Date.now() + retryDelayMs(recovery.attempts)
            ),
          }
        );
      }
    } catch {
      const retryAt = new Date(
        Date.now() + retryDelayMs(recovery.attempts)
      );
      await updateClaimedRecovery(
        recovery.paymentId,
        claimToken,
        {
          status:
            recovery.attempts >= MAX_ATTEMPTS
              ? "NEEDS_REVIEW"
              : "REFUND_PENDING",
          nextAttemptAt: retryAt,
          lastError: "PROVIDER_RECONCILIATION_FAILED",
        }
      );
    }
  }
}
