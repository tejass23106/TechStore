import { randomUUID } from "node:crypto";
import {
  EmailProviderError,
  sendPaymentConfirmationEmail,
} from "./email.js";
import prisma from "./prisma.js";

const MAX_ATTEMPTS = 10;
const CLAIM_LEASE_MS = 2 * 60 * 1000;

export type NotificationCandidate = {
  id: string;
};

export type ClaimedNotification = {
  id: string;
  orderId: number;
  email: string;
  paymentId: string;
  amount: number;
  attempts: number;
};

export interface NotificationOutboxStore {
  findCandidates(now: Date, limit: number): Promise<NotificationCandidate[]>;
  claim(
    id: string,
    token: string,
    now: Date,
    leaseUntil: Date
  ): Promise<ClaimedNotification | null>;
  markSent(
    id: string,
    token: string,
    providerMessageId: string,
    now: Date
  ): Promise<boolean>;
  markFailed(
    id: string,
    token: string,
    nextAttemptAt: Date,
    failureCode: string,
    failedAt: Date | null
  ): Promise<boolean>;
}

class PrismaNotificationOutboxStore
  implements NotificationOutboxStore
{
  async findCandidates(now: Date, limit: number) {
    return prisma.paymentNotification.findMany({
      where: {
        OR: [
          {
            status: "PENDING",
            attempts: {
              lt: MAX_ATTEMPTS,
            },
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
        ],
      },
      select: {
        id: true,
      },
      orderBy: {
        nextAttemptAt: "asc",
      },
      take: limit,
    });
  }

  async claim(id: string, token: string, now: Date, leaseUntil: Date) {
    const claimed = await prisma.paymentNotification.updateMany({
      where: {
        id,
        OR: [
          {
            status: "PENDING",
            attempts: {
              lt: MAX_ATTEMPTS,
            },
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
        ],
      },
      data: {
        status: "PROCESSING",
        claimToken: token,
        leaseUntil,
        attempts: {
          increment: 1,
        },
      },
    });

    if (claimed.count !== 1) {
      return null;
    }

    return prisma.paymentNotification.findFirst({
      where: {
        id,
        claimToken: token,
      },
      select: {
        id: true,
        orderId: true,
        email: true,
        paymentId: true,
        amount: true,
        attempts: true,
      },
    });
  }

  async markSent(
    id: string,
    token: string,
    providerMessageId: string,
    now: Date
  ) {
    const updated = await prisma.paymentNotification.updateMany({
      where: {
        id,
        status: "PROCESSING",
        claimToken: token,
      },
      data: {
        status: "SENT",
        sentAt: now,
        providerMessageId,
        leaseUntil: null,
        claimToken: null,
        lastError: null,
      },
    });
    return updated.count === 1;
  }

  async markFailed(
    id: string,
    token: string,
    nextAttemptAt: Date,
    failureCode: string,
    failedAt: Date | null
  ) {
    const updated = await prisma.paymentNotification.updateMany({
      where: {
        id,
        status: "PROCESSING",
        claimToken: token,
      },
      data: {
        status: failedAt ? "DEAD" : "PENDING",
        nextAttemptAt,
        leaseUntil: null,
        claimToken: null,
        lastError: failureCode,
        ...(failedAt ? { failedAt } : {}),
      },
    });
    return updated.count === 1;
  }
}

export function notificationRetryDelayMs(attempts: number) {
  return Math.min(30_000 * 2 ** Math.max(attempts - 1, 0), 6 * 60 * 60 * 1000);
}

function safeFailureCode(error: unknown) {
  if (error instanceof EmailProviderError) {
    return `PROVIDER_REJECTED_${error.statusCode ?? "UNKNOWN"}`;
  }
  return "DISPATCH_FAILED";
}

export async function dispatchOutboxBatch(
  store: NotificationOutboxStore,
  send: (notification: ClaimedNotification) => Promise<string>,
  now: () => Date = () => new Date()
) {
  const startedAt = now();
  const candidates = await store.findCandidates(startedAt, 20);

  for (const candidate of candidates) {
    const claimAt = now();
    const token = randomUUID();
    const notification = await store.claim(
      candidate.id,
      token,
      claimAt,
      new Date(claimAt.getTime() + CLAIM_LEASE_MS)
    );

    if (!notification) {
      continue;
    }

    if (notification.attempts > MAX_ATTEMPTS) {
      await store.markFailed(
        notification.id,
        token,
        now(),
        "WORKER_RETRY_LIMIT_EXCEEDED",
        now()
      );
      continue;
    }

    try {
      const providerMessageId = await send(notification);
      await store.markSent(
        notification.id,
        token,
        providerMessageId,
        now()
      );
    } catch (error) {
      const failedAt = now();
      const terminal = notification.attempts >= MAX_ATTEMPTS;
      await store.markFailed(
        notification.id,
        token,
        new Date(
          failedAt.getTime() +
            notificationRetryDelayMs(notification.attempts)
        ),
        safeFailureCode(error),
        terminal ? failedAt : null
      );
      console.error("Payment notification dispatch failed");
    }
  }
}

let dispatchRunning = false;

export async function dispatchPendingPaymentNotifications() {
  if (dispatchRunning) {
    return;
  }

  dispatchRunning = true;
  try {
    await dispatchOutboxBatch(
      new PrismaNotificationOutboxStore(),
      (notification) =>
        sendPaymentConfirmationEmail({
          email: notification.email,
          orderId: notification.orderId,
          paymentId: notification.paymentId,
          amount: notification.amount,
        })
    );
  } finally {
    dispatchRunning = false;
  }
}
