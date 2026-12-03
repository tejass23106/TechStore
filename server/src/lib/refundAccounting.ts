import { Prisma } from "@prisma/client";

export async function accountProcessedRefund(
  tx: Prisma.TransactionClient,
  {
    refundId,
    paymentId,
    amountPaise,
  }: {
    refundId: string;
    paymentId: string;
    amountPaise: number;
  }
) {
  const existingRefund =
    await tx.razorpayRefundEvent.findUnique({
      where: {
        id: refundId,
      },
    });

  if (existingRefund) {
    return "DUPLICATE";
  }

  if (!Number.isInteger(amountPaise) || amountPaise <= 0) {
    throw new Error("INVALID_REFUND_AMOUNT");
  }

  const recovery =
    await tx.paymentRecovery.findUnique({
      where: {
        paymentId,
      },
    });
  let order = await tx.order.findFirst({
    where: {
      razorpayPaymentId: paymentId,
    },
  });

  if (!order && recovery?.orderId) {
    order = await tx.order.findUnique({
      where: {
        id: recovery.orderId,
      },
    });
  }

  const capturedAmount = recovery
    ? new Prisma.Decimal(recovery.amountPaise).div(100)
    : order
      ? new Prisma.Decimal(order.total)
      : null;
  const refundAmount = new Prisma.Decimal(amountPaise).div(100);
  const alreadyRefunded = order
    ? new Prisma.Decimal(order.refundedAmount)
    : (
        await tx.razorpayRefundEvent.aggregate({
          where: {
            paymentId,
          },
          _sum: {
            amount: true,
          },
        })
      )._sum.amount ?? new Prisma.Decimal(0);

  if (!capturedAmount) {
    await tx.razorpayRefundEvent.create({
      data: {
        id: refundId,
        paymentId,
        orderId: null,
        amount: refundAmount,
        status: "processed",
      },
    });
    return "UNMATCHED";
  }

  const nextRefunded = alreadyRefunded.plus(refundAmount);
  if (nextRefunded.gt(capturedAmount)) {
    throw new Error("REFUND_EXCEEDS_CAPTURED_AMOUNT");
  }

  const fullyRefunded = nextRefunded.equals(capturedAmount);
  if (order) {
    await tx.order.update({
      where: {
        id: order.id,
      },
      data: {
        refundedAmount: nextRefunded,
        ...(order.razorpayPaymentId
          ? {}
          : { razorpayPaymentId: paymentId }),
        ...(fullyRefunded
          ? {
              paymentStatus: "REFUNDED",
            }
          : recovery?.reason === "RESERVATION_EXPIRED" ||
              recovery?.reason === "RESERVATION_MISSING" ||
              recovery?.reason === "ORDER_NOT_PAYABLE"
            ? {
                paymentStatus: "PAID",
              }
            : {}),
      },
    });
  }

  await tx.razorpayRefundEvent.create({
    data: {
      id: refundId,
      paymentId,
      orderId: order?.id ?? recovery?.orderId ?? null,
      amount: refundAmount,
      status: "processed",
    },
  });

  if (recovery) {
    await tx.paymentRecovery.updateMany({
      where: {
        paymentId,
      },
      data: {
        status: fullyRefunded
          ? "REFUNDED"
          : "REFUND_INITIATED",
        providerRefundId: refundId,
        leaseUntil: null,
        claimToken: null,
        lastError: null,
      },
    });
  }

  return "APPLIED";
}
