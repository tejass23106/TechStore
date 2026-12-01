import assert from "node:assert/strict";
import test from "node:test";
import { Prisma } from "@prisma/client";
import {
  ClaimedNotification,
  NotificationCandidate,
  NotificationOutboxStore,
  dispatchOutboxBatch,
  notificationRetryDelayMs,
} from "./paymentNotifications.js";
import { finalizeCapturedPayment } from "./paymentFinalization.js";
import {
  cancelPendingReservedOrder,
  releaseExpiredReservation,
} from "./orderReservations.js";
import { accountProcessedRefund } from "./refundAccounting.js";
import { recordReceivedInventory } from "./inventoryReturns.js";

type TestOrder = {
  id: number;
  userId: number;
  status: string;
  paymentStatus: string;
  stockReserved: boolean;
  expiresAt: Date | null;
  razorpayOrderId: string;
  razorpayPaymentId: string | null;
  total: number;
  refundedAmount: Prisma.Decimal;
  email: string;
};

function createTransaction(order: TestOrder | null) {
  const state = {
    order,
    restoredStock: 0,
    returnedQuantity: 0,
    recovery: null as Record<string, unknown> | null,
    notificationCount: 0,
    refundEvents: new Map<string, Record<string, unknown>>(),
    productUpdates: 0,
  };
  const tx = {
    order: {
      updateMany: async ({
        where,
        data,
      }: {
        where: Record<string, unknown>;
        data: Record<string, unknown>;
      }) => {
        if (!state.order || where.id !== state.order.id) {
          return { count: 0 };
        }
        if (
          where.status !== state.order.status ||
          where.paymentStatus !== state.order.paymentStatus ||
          where.stockReserved !== state.order.stockReserved
        ) {
          return { count: 0 };
        }
        const expiry = where.expiresAt as
          | { gt?: Date; lte?: Date }
          | undefined;
        if (
          (expiry?.gt && (!state.order.expiresAt ||
            state.order.expiresAt <= expiry.gt)) ||
          (expiry?.lte && (!state.order.expiresAt ||
            state.order.expiresAt > expiry.lte))
        ) {
          return { count: 0 };
        }
        Object.assign(state.order, data);
        return { count: 1 };
      },
      findFirst: async ({
        where,
      }: {
        where: Record<string, unknown>;
      }) => {
        if (!state.order) return null;
        if (
          where.paymentStatus === "PAID" &&
          (state.order.paymentStatus !== "PAID" ||
            state.order.razorpayPaymentId !==
              where.razorpayPaymentId)
        ) {
          return null;
        }
        return {
          ...state.order,
          user: {
            email: state.order.email,
          },
        };
      },
      findUnique: async () => state.order,
      update: async ({
        data,
      }: {
        data: Record<string, unknown>;
      }) => {
        if (!state.order) throw new Error("Missing test order");
        Object.assign(state.order, data);
        return state.order;
      },
    },
    orderItem: {
      findMany: async () => [
        { productId: 50, quantity: 2 },
      ],
      findFirst: async () => ({
        id: 70,
        orderId: 12,
        productId: 50,
        quantity: 4,
        returnedQuantity: state.returnedQuantity,
      }),
      updateMany: async ({
        where,
        data,
      }: {
        where: {
          returnedQuantity: { lte: number };
        };
        data: {
          returnedQuantity: { increment: number };
        };
      }) => {
        if (state.returnedQuantity > where.returnedQuantity.lte) {
          return { count: 0 };
        }
        state.returnedQuantity += data.returnedQuantity.increment;
        return { count: 1 };
      },
    },
    product: {
      update: async ({
        data,
      }: {
        data: { stock: { increment: number } };
      }) => {
        state.restoredStock += data.stock.increment;
        state.productUpdates += 1;
      },
    },
    paymentNotification: {
      upsert: async () => {
        state.notificationCount += 1;
      },
    },
    cartItem: {
      deleteMany: async () => undefined,
    },
    paymentRecovery: {
      findUnique: async () => state.recovery,
      upsert: async ({
        create,
      }: {
        create: Record<string, unknown>;
      }) => {
        state.recovery = create;
      },
      updateMany: async () => ({ count: 0 }),
    },
    razorpayRefundEvent: {
      findUnique: async ({
        where,
      }: {
        where: { id: string };
      }) => state.refundEvents.get(where.id) ?? null,
      create: async ({
        data,
      }: {
        data: Record<string, unknown>;
      }) => {
        state.refundEvents.set(data.id as string, data);
      },
      aggregate: async ({
        where,
      }: {
        where: { paymentId: string };
      }) => {
        const amounts = Array.from(state.refundEvents.values())
          .filter((event) => event.paymentId === where.paymentId)
          .map((event) => new Prisma.Decimal(event.amount as Prisma.Decimal));
        return {
          _sum: {
            amount: amounts.reduce(
              (sum, amount) => sum.plus(amount),
              new Prisma.Decimal(0)
            ),
          },
        };
      },
    },
    orderInventoryReturn: {
      findUnique: async ({
        where,
      }: {
        where: { key: string };
      }) => state.refundEvents.get(where.key) ?? null,
      create: async ({
        data,
      }: {
        data: Record<string, unknown>;
      }) => {
        state.refundEvents.set(data.key as string, data);
      },
    },
  };

  return {
    state,
    tx: tx as unknown as Prisma.TransactionClient,
  };
}

function makeOrder(overrides: Partial<TestOrder> = {}): TestOrder {
  return {
    id: 12,
    userId: 3,
    status: "PENDING",
    paymentStatus: "PENDING",
    stockReserved: true,
    expiresAt: new Date("2026-12-01T10:00:00.000Z"),
    razorpayOrderId: "order_test",
    razorpayPaymentId: null,
    total: 250,
    refundedAmount: new Prisma.Decimal(0),
    email: "customer@example.test",
    ...overrides,
  };
}

test("two workers release an expired reservation only once", async () => {
  const { state, tx } = createTransaction(makeOrder());
  const now = new Date("2026-12-01T11:00:00.000Z");
  const released = await Promise.all([
    releaseExpiredReservation(tx, 12, now),
    releaseExpiredReservation(tx, 12, now),
  ]);

  assert.equal(released.filter(Boolean).length, 1);
  assert.equal(state.restoredStock, 2);
  assert.equal(state.order?.status, "CANCELLED");
  assert.equal(state.order?.stockReserved, false);
});

test("capture racing expiry creates a durable recovery instead of confirming an expired order", async () => {
  const { state, tx } = createTransaction(makeOrder());
  const now = new Date("2026-12-01T11:00:00.000Z");

  const [released, capture] = await Promise.all([
    releaseExpiredReservation(tx, 12, now),
    finalizeCapturedPayment(tx, {
      orderId: 12,
      razorpayOrderId: "order_test",
      paymentId: "pay_captured",
      amountPaise: 25_000,
      currency: "INR",
      now,
    }),
  ]);

  assert.equal(released, true);
  assert.equal(capture, "RECOVERY_REQUIRED");
  assert.equal(state.order?.paymentStatus, "PENDING");
  assert.equal(state.recovery?.status, "REFUND_PENDING");
  assert.equal(state.restoredStock, 2);
});

test("a successful retry after a failed payment attempt finalizes the still-reserved order", async () => {
  const { state, tx } = createTransaction(
    makeOrder({
      expiresAt: new Date("2026-12-01T12:00:00.000Z"),
    })
  );
  const result = await finalizeCapturedPayment(tx, {
    orderId: 12,
    razorpayOrderId: "order_test",
    paymentId: "pay_retry",
    amountPaise: 25_000,
    currency: "INR",
    now: new Date("2026-12-01T11:00:00.000Z"),
  });

  assert.equal(result, "PAID");
  assert.equal(state.order?.paymentStatus, "PAID");
  assert.equal(state.order?.status, "CONFIRMED");
  assert.equal(state.notificationCount, 1);
});

test("admin cancellation racing capture either releases once or loses to the paid transition", async () => {
  const { state, tx } = createTransaction(
    makeOrder({
      expiresAt: new Date("2026-12-01T12:00:00.000Z"),
    })
  );
  const now = new Date("2026-12-01T11:00:00.000Z");
  const [cancelled, capture] = await Promise.all([
    cancelPendingReservedOrder(tx, 12, now),
    finalizeCapturedPayment(tx, {
      orderId: 12,
      razorpayOrderId: "order_test",
      paymentId: "pay_race",
      amountPaise: 25_000,
      currency: "INR",
      now,
    }),
  ]);

  if (cancelled) {
    assert.equal(capture, "RECOVERY_REQUIRED");
    assert.equal(state.order?.status, "CANCELLED");
    assert.equal(state.restoredStock, 2);
  } else {
    assert.equal(capture, "PAID");
    assert.equal(state.order?.paymentStatus, "PAID");
    assert.equal(state.restoredStock, 0);
  }
});

test("a successful payment after cancellation is queued for recovery", async () => {
  const { state, tx } = createTransaction(
    makeOrder({
      status: "CANCELLED",
      stockReserved: false,
      expiresAt: null,
    })
  );
  const result = await finalizeCapturedPayment(tx, {
    orderId: 12,
    razorpayOrderId: "order_test",
    paymentId: "pay_late",
    amountPaise: 25_000,
    currency: "INR",
  });

  assert.equal(result, "RECOVERY_REQUIRED");
  assert.equal(state.recovery?.status, "REFUND_PENDING");
  assert.equal(state.order?.paymentStatus, "PENDING");
});

test("legacy unreserved pending orders cannot be confirmed by a later capture", async () => {
  const { state, tx } = createTransaction(
    makeOrder({
      status: "CANCELLED",
      stockReserved: false,
      expiresAt: null,
    })
  );
  const result = await finalizeCapturedPayment(tx, {
    orderId: 12,
    razorpayOrderId: "order_test",
    paymentId: "pay_legacy",
    amountPaise: 25_000,
    currency: "INR",
  });

  assert.equal(result, "RECOVERY_REQUIRED");
  assert.equal(state.recovery?.reason, "RESERVATION_MISSING");
});

test("captured amount mismatches require manual review and are never marked paid", async () => {
  const { state, tx } = createTransaction(
    makeOrder({
      expiresAt: new Date("2026-12-01T12:00:00.000Z"),
    })
  );
  const result = await finalizeCapturedPayment(tx, {
    orderId: 12,
    razorpayOrderId: "order_test",
    paymentId: "pay_mismatch",
    amountPaise: 25_000,
    currency: "INR",
    providerOrderAmountPaise: 24_000,
    providerOrderCurrency: "INR",
    now: new Date("2026-12-01T11:00:00.000Z"),
  });

  assert.equal(result, "RECOVERY_REQUIRED");
  assert.equal(state.order?.paymentStatus, "PENDING");
  assert.equal(state.recovery?.status, "NEEDS_REVIEW");
  assert.equal(state.recovery?.reason, "AMOUNT_OR_ORDER_MISMATCH");
});

test("full and partial financial refunds never restore inventory", async () => {
  const order = makeOrder({
    status: "DELIVERED",
    paymentStatus: "PAID",
    stockReserved: false,
    razorpayPaymentId: "pay_refunded",
  });
  const { state, tx } = createTransaction(order);

  assert.equal(
    await accountProcessedRefund(tx, {
      refundId: "rf_partial",
      paymentId: "pay_refunded",
      amountPaise: 10_000,
    }),
    "APPLIED"
  );
  assert.equal(order.refundedAmount.toString(), "100");
  assert.equal(order.paymentStatus, "PAID");

  assert.equal(
    await accountProcessedRefund(tx, {
      refundId: "rf_final",
      paymentId: "pay_refunded",
      amountPaise: 15_000,
    }),
    "APPLIED"
  );
  assert.equal(order.refundedAmount.toString(), "250");
  assert.equal(order.paymentStatus, "REFUNDED");
  assert.equal(state.productUpdates, 0);
});

test("refund events are idempotent and cumulative refunds cannot exceed captured total", async () => {
  const order = makeOrder({
    paymentStatus: "PAID",
    razorpayPaymentId: "pay_refunded",
  });
  const { state, tx } = createTransaction(order);
  const refund = {
    refundId: "rf_once",
    paymentId: "pay_refunded",
    amountPaise: 10_000,
  };

  assert.equal(await accountProcessedRefund(tx, refund), "APPLIED");
  assert.equal(await accountProcessedRefund(tx, refund), "DUPLICATE");
  await assert.rejects(
    accountProcessedRefund(tx, {
      refundId: "rf_too_much",
      paymentId: "pay_refunded",
      amountPaise: 20_000,
    }),
    /REFUND_EXCEEDS_CAPTURED_AMOUNT/
  );
  assert.equal(order.refundedAmount.toString(), "100");
  assert.equal(state.productUpdates, 0);
});

class InMemoryNotificationStore implements NotificationOutboxStore {
  status = "PENDING";
  attempts = 0;
  leaseUntil: Date | null = null;
  token: string | null = null;
  sent = false;
  providerMessageId: string | null = null;
  sentAt: Date | null = null;
  failedAt: Date | null = null;
  nextAttemptAt = new Date("2026-12-01T10:00:00.000Z");

  async findCandidates(now: Date): Promise<NotificationCandidate[]> {
    if (
      this.status === "PENDING" &&
      this.nextAttemptAt <= now
    ) {
      return [{ id: "notification-1" }];
    }
    if (
      this.status === "PROCESSING" &&
      this.leaseUntil !== null &&
      this.leaseUntil <= now
    ) {
      return [{ id: "notification-1" }];
    }
    return [];
  }

  async claim(
    id: string,
    token: string,
    now: Date,
    leaseUntil: Date
  ): Promise<ClaimedNotification | null> {
    const available =
      this.status === "PENDING" &&
      this.nextAttemptAt <= now;
    const expired =
      this.status === "PROCESSING" &&
      this.leaseUntil !== null &&
      this.leaseUntil <= now;
    if (id !== "notification-1" || (!available && !expired)) {
      return null;
    }
    this.status = "PROCESSING";
    this.token = token;
    this.leaseUntil = leaseUntil;
    this.attempts += 1;
    return {
      id,
      orderId: 12,
      email: "customer@example.test",
      paymentId: "pay_1",
      amount: 250,
      attempts: this.attempts,
    };
  }

  async markSent(
    _id: string,
    token: string,
    providerMessageId: string,
    now: Date
  ) {
    if (token !== this.token) return false;
    this.status = "SENT";
    this.sent = true;
    this.providerMessageId = providerMessageId;
    this.sentAt = now;
    this.leaseUntil = null;
    this.token = null;
    return true;
  }

  async markFailed(
    _id: string,
    token: string,
    nextAttemptAt: Date,
    _failureCode: string,
    failedAt: Date | null
  ) {
    if (token !== this.token) return false;
    this.status = failedAt ? "DEAD" : "PENDING";
    this.nextAttemptAt = nextAttemptAt;
    this.failedAt = failedAt;
    this.leaseUntil = null;
    this.token = null;
    return true;
  }
}

test("multiple notification workers cannot claim the same active lease", async () => {
  const store = new InMemoryNotificationStore();
  let sends = 0;
  const send = async () => {
    sends += 1;
    return "resend-message-id";
  };
  const now = () => new Date("2026-12-01T11:00:00.000Z");

  await Promise.all([
    dispatchOutboxBatch(store, send, now),
    dispatchOutboxBatch(store, send, now),
  ]);

  assert.equal(sends, 1);
  assert.equal(store.sent, true);
  assert.equal(store.providerMessageId, "resend-message-id");
});

test("a crashed notification claim can be recovered after its lease expires", async () => {
  const store = new InMemoryNotificationStore();
  const claimed = await store.claim(
    "notification-1",
    "crashed-worker",
    new Date("2026-12-01T11:00:00.000Z"),
    new Date("2026-12-01T11:02:00.000Z")
  );
  assert.ok(claimed);

  let sends = 0;
  await dispatchOutboxBatch(
    store,
    async () => {
      sends += 1;
      return "resend-recovered-message";
    },
    () => new Date("2026-12-01T11:03:00.000Z")
  );

  assert.equal(sends, 1);
  assert.equal(store.sent, true);
  assert.equal(store.attempts, 2);
});

test("notification retries use capped exponential backoff", () => {
  assert.equal(notificationRetryDelayMs(1), 30_000);
  assert.equal(notificationRetryDelayMs(3), 120_000);
  assert.equal(notificationRetryDelayMs(20), 6 * 60 * 60 * 1000);
});

test("notifications enter a dead-letter state after the retry limit", async () => {
  const store = new InMemoryNotificationStore();
  store.attempts = 9;
  const originalError = console.error;
  console.error = () => undefined;
  try {
    await dispatchOutboxBatch(
      store,
      async () => {
        throw new Error("provider failed for private customer data");
      },
      () => new Date("2026-12-01T11:00:00.000Z")
    );
  } finally {
    console.error = originalError;
  }

  assert.equal(store.status, "DEAD");
  assert.ok(store.failedAt);
});

test("partial and repeated inventory returns restock only confirmed received quantities", async () => {
  const { state, tx } = createTransaction(
    makeOrder({
      status: "SHIPPED",
      paymentStatus: "PAID",
      stockReserved: false,
    })
  );
  const firstReturn = [
    { orderItemId: 70, quantity: 1 },
  ];

  await recordReceivedInventory(tx, 12, "return-batch-001", firstReturn);
  await recordReceivedInventory(tx, 12, "return-batch-001", firstReturn);
  await recordReceivedInventory(tx, 12, "return-batch-002", [
    { orderItemId: 70, quantity: 2 },
  ]);

  assert.equal(state.returnedQuantity, 3);
  assert.equal(state.restoredStock, 3);
  assert.equal(state.productUpdates, 2);
});

test("return quantity cannot exceed the remaining ordered quantity", async () => {
  const { tx } = createTransaction(
    makeOrder({
      status: "DELIVERED",
      paymentStatus: "PAID",
      stockReserved: false,
    })
  );

  await assert.rejects(
    recordReceivedInventory(tx, 12, "return-batch-003", [
      { orderItemId: 70, quantity: 5 },
    ]),
    /RETURN_QUANTITY_EXCEEDED/
  );
});
