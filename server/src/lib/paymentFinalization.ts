import { Prisma } from "@prisma/client";

type Capture = {
  orderId: number | null;
  userId?: number;
  razorpayOrderId: string;
  paymentId: string;
  signature?: string;
  amountPaise: number;
  currency: string;
  providerOrderAmountPaise?: number;
  providerOrderCurrency?: string;
  now?: Date;
};

export async function finalizeCapturedPayment(
  tx: Prisma.TransactionClient,
  capture: Capture
): Promise<"PAID" | "RECOVERY_REQUIRED"> {
  const now = capture.now ?? new Date();
  const order =
    capture.orderId === null
      ? null
      : await tx.order.findFirst({
          where: {
            id: capture.orderId,
            ...(capture.userId === undefined
              ? {}
              : { userId: capture.userId }),
          },
          include: {
            user: {
              select: {
                email: true,
              },
            },
          },
        });

  const validCapturedAmount =
    order !== null &&
    Number.isSafeInteger(capture.amountPaise) &&
    Number.isSafeInteger(order.total * 100) &&
    capture.amountPaise === order.total * 100 &&
    capture.currency === "INR" &&
    (capture.providerOrderAmountPaise === undefined ||
      capture.providerOrderAmountPaise === order.total * 100) &&
    (capture.providerOrderCurrency === undefined ||
      capture.providerOrderCurrency === "INR");

  if (
    order &&
    order.razorpayOrderId === capture.razorpayOrderId &&
    validCapturedAmount
  ) {
    const claimed = await tx.order.updateMany({
      where: {
        id: order.id,
        ...(capture.userId === undefined
          ? {}
          : { userId: capture.userId }),
        status: "PENDING",
        paymentStatus: "PENDING",
        stockReserved: true,
        expiresAt: {
          gt: now,
        },
      },
      data: {
        status: "CONFIRMED",
        paymentStatus: "PAID",
        stockReserved: false,
        expiresAt: null,
        razorpayPaymentId: capture.paymentId,
        ...(capture.signature
          ? { razorpaySignature: capture.signature }
          : {}),
      },
    });

    if (claimed.count === 1) {
      await tx.paymentNotification.upsert({
        where: {
          key: `payment-confirmation:${capture.paymentId}`,
        },
        update: {},
        create: {
          key: `payment-confirmation:${capture.paymentId}`,
          orderId: order.id,
          email: order.user.email,
          paymentId: capture.paymentId,
          amount: order.total,
        },
      });

      await tx.cartItem.deleteMany({
        where: {
          cart: {
            userId: order.userId,
          },
        },
      });

      return "PAID";
    }

    const paidOrder = await tx.order.findFirst({
      where: {
        id: order.id,
        paymentStatus: "PAID",
        razorpayPaymentId: capture.paymentId,
      },
    });

    if (paidOrder) {
      return "PAID";
    }
  }

  const recoveryOrder = order
    ? await tx.order.findUnique({
        where: {
          id: order.id,
        },
        select: {
          id: true,
          status: true,
          paymentStatus: true,
          stockReserved: true,
          expiresAt: true,
          razorpayOrderId: true,
        },
      })
    : null;

  const reservationExpired =
    recoveryOrder?.expiresAt !== null &&
    recoveryOrder?.expiresAt !== undefined &&
    recoveryOrder.expiresAt <= now;
  const reservationMissing =
    recoveryOrder?.stockReserved !== true;
  const matchesKnownOrder =
    recoveryOrder !== null &&
    recoveryOrder.razorpayOrderId === capture.razorpayOrderId &&
    validCapturedAmount;
  const canSafelyRefund =
    matchesKnownOrder &&
    (reservationExpired ||
      reservationMissing ||
      recoveryOrder.status !== "PENDING" ||
      recoveryOrder.paymentStatus !== "PENDING");

  await tx.paymentRecovery.upsert({
    where: {
      paymentId: capture.paymentId,
    },
    update: {},
    create: {
      paymentId: capture.paymentId,
      orderId: recoveryOrder?.id ?? order?.id ?? null,
      razorpayOrderId: capture.razorpayOrderId,
      amountPaise: capture.amountPaise,
      currency: capture.currency,
      reason: !recoveryOrder
        ? "ORDER_NOT_FOUND"
        : !matchesKnownOrder
          ? "AMOUNT_OR_ORDER_MISMATCH"
          : reservationExpired
            ? "RESERVATION_EXPIRED"
            : reservationMissing
              ? "RESERVATION_MISSING"
              : "ORDER_NOT_PAYABLE",
      status: canSafelyRefund
        ? "REFUND_PENDING"
        : "NEEDS_REVIEW",
    },
  });

  return "RECOVERY_REQUIRED";
}
