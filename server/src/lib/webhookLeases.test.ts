import assert from "node:assert/strict";
import test from "node:test";
import {
  acquireWebhookEventLease,
  type WebhookEventLeaseStore,
} from "./webhookLeases.js";

type EventRecord = {
  id: string;
  event: string;
  processed: boolean;
  lockedUntil: Date | null;
  lockedBy: string | null;
};

class InMemoryWebhookLeaseStore implements WebhookEventLeaseStore {
  readonly events = new Map<string, EventRecord>();

  async create(input: {
    id: string;
    event: string;
    lockedUntil: Date;
    lockedBy: string;
  }) {
    if (this.events.has(input.id)) {
      throw Object.assign(new Error("Unique constraint"), {
        code: "P2002",
      });
    }
    this.events.set(input.id, {
      ...input,
      processed: false,
    });
  }

  async find(id: string) {
    const event = this.events.get(id);
    return event ? { processed: event.processed } : null;
  }

  async claim(input: {
    id: string;
    now: Date;
    lockedUntil: Date;
    lockedBy: string;
  }) {
    const event = this.events.get(input.id);
    if (
      !event ||
      event.processed ||
      (event.lockedUntil && event.lockedUntil > input.now)
    ) {
      return 0;
    }
    event.lockedUntil = input.lockedUntil;
    event.lockedBy = input.lockedBy;
    return 1;
  }
}

test("only one concurrent delivery acquires a webhook event lease", async () => {
  const store = new InMemoryWebhookLeaseStore();
  const now = new Date("2026-12-03T10:00:00.000Z");
  const acquire = (workerToken: string) =>
    acquireWebhookEventLease(store, {
      id: "evt_concurrent",
      event: "payment.captured",
      now,
      leaseUntil: new Date(now.getTime() + 60_000),
      workerToken,
    });

  const results = await Promise.all([
    acquire("worker-a"),
    acquire("worker-b"),
  ]);

  assert.equal(results.filter((result) => result === "ACQUIRED").length, 1);
  assert.equal(results.filter((result) => result === "BUSY").length, 1);
});

test("a failed webhook can be retried after its lease expires", async () => {
  const store = new InMemoryWebhookLeaseStore();
  const now = new Date("2026-12-03T10:00:00.000Z");
  const first = await acquireWebhookEventLease(store, {
    id: "evt_retry",
    event: "payment.captured",
    now,
    leaseUntil: new Date(now.getTime() + 60_000),
    workerToken: "first-worker",
  });
  const retried = await acquireWebhookEventLease(store, {
    id: "evt_retry",
    event: "payment.captured",
    now: new Date(now.getTime() + 60_001),
    leaseUntil: new Date(now.getTime() + 120_001),
    workerToken: "retry-worker",
  });

  assert.equal(first, "ACQUIRED");
  assert.equal(retried, "ACQUIRED");
  assert.equal(store.events.get("evt_retry")?.lockedBy, "retry-worker");
});

test("a completed webhook is never reacquired", async () => {
  const store = new InMemoryWebhookLeaseStore();
  const now = new Date("2026-12-03T10:00:00.000Z");
  store.events.set("evt_done", {
    id: "evt_done",
    event: "payment.captured",
    processed: true,
    lockedUntil: null,
    lockedBy: null,
  });

  const result = await acquireWebhookEventLease(store, {
    id: "evt_done",
    event: "payment.captured",
    now,
    leaseUntil: new Date(now.getTime() + 60_000),
    workerToken: "retry-worker",
  });

  assert.equal(result, "PROCESSED");
});
