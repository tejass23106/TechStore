import { Prisma } from "@prisma/client";
import prisma from "./prisma.js";

let expirationJobRunning = false;

async function claimAndReleaseReservation(
  tx: Prisma.TransactionClient,
  orderId: number,
  now: Date,
  expiredOnly: boolean
) {
  const claimed = await tx.order.updateMany({
    where: {
      id: orderId,
      status: "PENDING",
      paymentStatus: "PENDING",
      stockReserved: true,
      ...(expiredOnly
        ? { expiresAt: { lte: now } }
        : {}),
    },
    data: {
      status: "CANCELLED",
      stockReserved: false,
      expiresAt: null,
    },
  });

  if (claimed.count !== 1) {
    return false;
  }

  const items = await tx.orderItem.findMany({
    where: {
      orderId,
    },
    select: {
      productId: true,
      quantity: true,
    },
  });

  for (const item of items) {
    await tx.product.update({
      where: {
        id: item.productId,
      },
      data: {
        stock: {
          increment: item.quantity,
        },
      },
    });
  }

  return true;
}

export async function cancelPendingReservedOrder(
  tx: Prisma.TransactionClient,
  orderId: number,
  now = new Date()
) {
  return claimAndReleaseReservation(tx, orderId, now, false);
}

export async function releaseExpiredReservation(
  tx: Prisma.TransactionClient,
  orderId: number,
  now: Date
) {
  return claimAndReleaseReservation(tx, orderId, now, true);
}

export async function expirePendingOrderReservations(
  now = new Date()
) {
  if (expirationJobRunning) {
    return;
  }

  expirationJobRunning = true;
  try {
    const expiredOrders = await prisma.order.findMany({
      where: {
        status: "PENDING",
        paymentStatus: "PENDING",
        stockReserved: true,
        expiresAt: {
          lte: now,
        },
      },
      select: {
        id: true,
      },
      orderBy: {
        expiresAt: "asc",
      },
      take: 100,
    });

    for (const order of expiredOrders) {
      await prisma.$transaction((tx) =>
        releaseExpiredReservation(tx, order.id, now)
      );
    }
  } finally {
    expirationJobRunning = false;
  }
}
