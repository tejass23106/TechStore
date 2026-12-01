import assert from "node:assert/strict";
import test from "node:test";
import { isAllowedOrderTransition } from "./orderStateMachine.js";

test("allows only the forward fulfillment path", () => {
  assert.equal(
    isAllowedOrderTransition("CONFIRMED", "PROCESSING", "PAID"),
    true
  );
  assert.equal(
    isAllowedOrderTransition("PROCESSING", "SHIPPED", "PAID"),
    true
  );
  assert.equal(
    isAllowedOrderTransition("SHIPPED", "DELIVERED", "PAID"),
    true
  );
});

test("rejects every backward or terminal-state transition", () => {
  const statuses = [
    "PENDING",
    "CONFIRMED",
    "PROCESSING",
    "SHIPPED",
    "DELIVERED",
    "CANCELLED",
  ] as const;
  const allowed = new Set([
    "PENDING>CANCELLED",
    "CONFIRMED>PROCESSING",
    "PROCESSING>SHIPPED",
    "SHIPPED>DELIVERED",
  ]);

  for (const from of statuses) {
    for (const to of statuses) {
      if (from === to || allowed.has(`${from}>${to}`)) {
        continue;
      }
      assert.equal(
        isAllowedOrderTransition(from, to, "PAID"),
        false,
        `${from} must not transition to ${to}`
      );
    }
  }
});

test("only unpaid pending orders can be cancelled", () => {
  assert.equal(
    isAllowedOrderTransition("PENDING", "CANCELLED", "PENDING"),
    true
  );
  assert.equal(
    isAllowedOrderTransition("PENDING", "CANCELLED", "PAID"),
    false
  );
});
