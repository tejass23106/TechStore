export type WebhookEventLeaseStore = {
  create(input: {
    id: string;
    event: string;
    lockedUntil: Date;
    lockedBy: string;
  }): Promise<unknown>;
  find(id: string): Promise<{ processed: boolean } | null>;
  claim(input: {
    id: string;
    now: Date;
    lockedUntil: Date;
    lockedBy: string;
  }): Promise<number>;
};

function isUniqueConstraintError(error: unknown) {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "P2002"
  );
}

export async function acquireWebhookEventLease(
  store: WebhookEventLeaseStore,
  input: {
    id: string;
    event: string;
    now: Date;
    leaseUntil: Date;
    workerToken: string;
  }
): Promise<"ACQUIRED" | "PROCESSED" | "BUSY"> {
  try {
    await store.create({
      id: input.id,
      event: input.event,
      lockedUntil: input.leaseUntil,
      lockedBy: input.workerToken,
    });
    return "ACQUIRED";
  } catch (error) {
    if (!isUniqueConstraintError(error)) {
      throw error;
    }

    const existing = await store.find(input.id);
    if (!existing) {
      throw error;
    }
    if (existing.processed) {
      return "PROCESSED";
    }

    const claimed = await store.claim({
      id: input.id,
      now: input.now,
      lockedUntil: input.leaseUntil,
      lockedBy: input.workerToken,
    });

    return claimed === 1 ? "ACQUIRED" : "BUSY";
  }
}
