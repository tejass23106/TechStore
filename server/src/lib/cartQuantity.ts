import type { Prisma } from "@prisma/client";

export const MAX_CART_QUANTITY = 99;

export class CartQuantityLimitError extends Error {
  constructor(maxQuantity: number) {
    super(
      maxQuantity === 0
        ? "This product is out of stock."
        : `Only ${maxQuantity} item(s) can be kept in the cart.`
    );
    this.name = "CartQuantityLimitError";
  }
}

export async function addCartQuantity(
  tx: Prisma.TransactionClient,
  userId: number,
  productId: number,
  quantity: number,
  availableStock: number
) {
  const cart = await tx.cart.upsert({
    where: { userId },
    create: { userId },
    update: {},
  });

  const item = await tx.cartItem.upsert({
    where: {
      cartId_productId: {
        cartId: cart.id,
        productId,
      },
    },
    create: {
      cartId: cart.id,
      productId,
      quantity,
    },
    update: {
      quantity: { increment: quantity },
    },
    select: {
      quantity: true,
    },
  });

  const maxQuantity = Math.min(
    MAX_CART_QUANTITY,
    availableStock
  );

  if (item.quantity > maxQuantity) {
    throw new CartQuantityLimitError(maxQuantity);
  }

  return item.quantity;
}
