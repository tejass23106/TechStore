import assert from "node:assert/strict";
import { test } from "node:test";
import {
  addCartQuantity,
  CartQuantityLimitError,
} from "../src/lib/cartQuantity.ts";

function createTransaction(initialQuantity = 0) {
  let quantity = initialQuantity;

  return {
    cart: {
      upsert: async () => ({ id: 1 }),
    },
    cartItem: {
      upsert: async ({ create, update }) => {
        quantity = update
          ? quantity + update.quantity.increment
          : create.quantity;
        return { quantity };
      },
    },
  };
}

test("adds quantities atomically up to the available limit", async () => {
  const tx = createTransaction(98);

  const quantity = await addCartQuantity(
    tx,
    1,
    42,
    1,
    100
  );

  assert.equal(quantity, 99);
});

test("rejects a combined cart quantity above stock or the cart cap", async () => {
  const tx = createTransaction(98);

  await assert.rejects(
    addCartQuantity(tx, 1, 42, 2, 100),
    CartQuantityLimitError
  );
});
