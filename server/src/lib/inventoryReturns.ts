import { Prisma } from "@prisma/client";

type ReturnLine = {
  orderItemId: number;
  quantity: number;
};

export async function recordReceivedInventory(
  tx: Prisma.TransactionClient,
  orderId: number,
  idempotencyKey: string,
  items: ReturnLine[]
) {
  const order = await tx.order.findUnique({
    where: {
      id: orderId,
    },
    select: {
      status: true,
      paymentStatus: true,
    },
  });

  if (
    !order ||
    !["SHIPPED", "DELIVERED"].includes(order.status) ||
    !["PAID", "REFUNDED"].includes(order.paymentStatus)
  ) {
    throw new Error("ORDER_NOT_RETURNABLE");
  }

  for (const requestedItem of items) {
    const item = await tx.orderItem.findFirst({
      where: {
        id: requestedItem.orderItemId,
        orderId,
      },
    });
    if (!item) {
      throw new Error("RETURN_ITEM_NOT_FOUND");
    }

    const key = `${idempotencyKey}:${orderId}:${item.id}`;
    const previousReturn =
      await tx.orderInventoryReturn.findUnique({
        where: {
          key,
        },
      });

    if (previousReturn) {
      if (
        previousReturn.orderItemId !== item.id ||
        previousReturn.quantity !== requestedItem.quantity
      ) {
        throw new Error("RETURN_KEY_REUSED");
      }
      continue;
    }

    const updated = await tx.orderItem.updateMany({
      where: {
        id: item.id,
        orderId,
        quantity: {
          gte: requestedItem.quantity,
        },
        returnedQuantity: {
          lte: item.quantity - requestedItem.quantity,
        },
      },
      data: {
        returnedQuantity: {
          increment: requestedItem.quantity,
        },
      },
    });

    if (updated.count !== 1) {
      throw new Error("RETURN_QUANTITY_EXCEEDED");
    }

    await tx.orderInventoryReturn.create({
      data: {
        key,
        orderId,
        orderItemId: item.id,
        quantity: requestedItem.quantity,
      },
    });
    await tx.product.update({
      where: {
        id: item.productId,
      },
      data: {
        stock: {
          increment: requestedItem.quantity,
        },
      },
    });
  }

  return {
    receivedItems: items.length,
  };
}
