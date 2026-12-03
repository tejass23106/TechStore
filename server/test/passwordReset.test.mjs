import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";
import {
  completePasswordReset,
  createPasswordResetRequester,
  PASSWORD_RESET_REQUEST_MESSAGE,
  verifyPasswordResetToken,
} from "../src/lib/passwordReset.ts";

function createRequestHarness({
  users = [],
  sendResetEmail = async () => "email_accepted_123",
  firstTokenId = 1,
} = {}) {
  const userByEmail = new Map(users.map((user) => [user.email, user]));
  const tokens = new Map();
  const sentEmails = [];
  let nextId = firstTokenId;
  const request = createPasswordResetRequester({
    findUserByEmail: async (email) => userByEmail.get(email) ?? null,
    createResetToken: async (record) => {
      const created = { id: nextId++, ...record, usedAt: null };
      tokens.set(created.id, created);
      return { id: created.id };
    },
    sendResetEmail: async (email, token) => {
      sentEmails.push({ email, token });
      return sendResetEmail(email, token);
    },
    deleteResetToken: async (id) => {
      tokens.delete(id);
    },
    deleteSupersededTokens: async (userId, beforeId) => {
      for (const [id, token] of tokens) {
        if (token.userId === userId && id < beforeId && !token.usedAt) {
          tokens.delete(id);
        }
      }
    },
  });

  return { request, tokens, sentEmails };
}

function createResetState(token, overrides = {}) {
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  const tokenRecord = {
    id: 1,
    userId: 7,
    tokenHash,
    expiresAt: new Date(Date.now() + 60_000),
    usedAt: null,
    ...overrides,
  };
  const state = {
    tokenRecord,
    passwordHash: "old-hash",
    sessions: [{ id: "session-a" }, { id: "session-b" }],
  };
  const tx = {
    passwordResetToken: {
      findUnique: async ({ where }) =>
        where.tokenHash === state.tokenRecord.tokenHash
          ? state.tokenRecord
          : null,
      updateMany: async ({ where, data }) => {
        if (
          where.id !== state.tokenRecord.id ||
          state.tokenRecord.usedAt ||
          state.tokenRecord.expiresAt <= where.expiresAt.gt
        ) {
          return { count: 0 };
        }
        state.tokenRecord.usedAt = data.usedAt;
        return { count: 1 };
      },
      deleteMany: async () => ({ count: 0 }),
    },
    user: {
      update: async ({ data }) => {
        state.passwordHash = data.passwordHash;
      },
    },
    session: {
      deleteMany: async () => {
        state.sessions = [];
      },
    },
  };

  return { state, transaction: (callback) => callback(tx) };
}

test("administrator and ordinary registered accounts receive independent reset requests", async () => {
  const users = [
    { id: 1, email: "admin@example.com", role: "ADMIN" },
    { id: 2, email: "user-one@example.com", role: "USER" },
    { id: 3, email: "user-two@example.com", role: "USER" },
  ];
  const harness = createRequestHarness({ users });

  for (const user of users) {
    const result = await harness.request(user.email);
    assert.equal(result.status, "accepted");
    assert.equal(result.emailId, "email_accepted_123");
  }

  assert.deepEqual(
    harness.sentEmails.map(({ email }) => email),
    users.map(({ email }) => email)
  );
  assert.equal(harness.tokens.size, 3);
  for (const tokenRecord of harness.tokens.values()) {
    assert.match(tokenRecord.tokenHash, /^[a-f0-9]{64}$/);
    assert.ok(
      Math.abs(
        tokenRecord.expiresAt.getTime() - Date.now() - 30 * 60 * 1000
      ) < 1000
    );
  }
});

test("normalizes whitespace and case before account lookup and sending", async () => {
  const harness = createRequestHarness({
    users: [{ id: 2, email: "person@example.com" }],
  });

  const result = await harness.request("  PERSON@EXAMPLE.COM \t");

  assert.equal(result.status, "accepted");
  assert.equal(harness.sentEmails[0].email, "person@example.com");
});

test("unknown addresses get a neutral result without sending", async () => {
  const harness = createRequestHarness();

  assert.deepEqual(await harness.request("missing@example.com"), {
    status: "unknown",
  });
  assert.equal(harness.sentEmails.length, 0);
  assert.match(PASSWORD_RESET_REQUEST_MESSAGE, /If an account exists/);
  assert.doesNotMatch(PASSWORD_RESET_REQUEST_MESSAGE, /has been sent/i);
});

test("provider rejection removes only the new token and preserves an existing link", async () => {
  const harness = createRequestHarness({
    users: [{ id: 2, email: "person@example.com" }],
    firstTokenId: 51,
    sendResetEmail: async () => {
      throw Object.assign(new Error("domain is not verified"), {
        statusCode: 403,
      });
    },
  });
  const existing = {
    id: 50,
    userId: 2,
    tokenHash: "previous-working-token-hash",
    expiresAt: new Date(Date.now() + 60_000),
    usedAt: null,
  };
  harness.tokens.set(existing.id, existing);

  await assert.rejects(harness.request("person@example.com"));

  assert.deepEqual([...harness.tokens.values()], [existing]);
});

test("concurrent reset requests leave one usable active token", async () => {
  let releaseSends;
  const sendsFinished = new Promise((resolve) => {
    releaseSends = resolve;
  });
  let sendCount = 0;
  const harness = createRequestHarness({
    users: [{ id: 2, email: "person@example.com" }],
    sendResetEmail: async () => {
      sendCount += 1;
      if (sendCount === 2) releaseSends();
      await sendsFinished;
      return `email_${sendCount}`;
    },
  });

  await Promise.all([
    harness.request("person@example.com"),
    harness.request("person@example.com"),
  ]);

  assert.equal(harness.tokens.size, 1);
  assert.equal(harness.sentEmails.length, 2);
  const activeToken = harness.tokens.values().next().value;
  assert.ok(
    harness.sentEmails.some(
      ({ token }) =>
        crypto.createHash("sha256").update(token).digest("hex") ===
        activeToken.tokenHash
    )
  );
});

test("verification rejects incorrect, expired, and consumed tokens", async () => {
  const token = "reset-token";
  const user = { id: 7, email: "person@example.com" };
  const validRecord = {
    expiresAt: new Date(Date.now() + 60_000),
    usedAt: null,
    user,
  };
  let lookedUpHash;

  const invalid = await verifyPasswordResetToken(token, async (hash) => {
    lookedUpHash = hash;
    return null;
  });
  assert.deepEqual(invalid, { valid: false, reason: "invalid" });
  assert.notEqual(lookedUpHash, token);

  const expired = await verifyPasswordResetToken(token, async () => ({
    ...validRecord,
    expiresAt: new Date(Date.now() - 1),
  }));
  assert.deepEqual(expired, { valid: false, reason: "expired" });

  const used = await verifyPasswordResetToken(token, async () => ({
    ...validRecord,
    usedAt: new Date(),
  }));
  assert.deepEqual(used, { valid: false, reason: "used" });

  assert.deepEqual(
    await verifyPasswordResetToken(token, async () => validRecord),
    { valid: true, user }
  );
});

test("successful reset hashes the new password and invalidates sessions", async () => {
  const token = "working-reset-token";
  const { state, transaction } = createResetState(token);

  const result = await completePasswordReset(
    token,
    "new-password",
    transaction,
    async (password) => `bcrypt:${password}`
  );

  assert.deepEqual(result, { success: true });
  assert.equal(state.passwordHash, "bcrypt:new-password");
  assert.ok(state.tokenRecord.usedAt instanceof Date);
  assert.deepEqual(state.sessions, []);

  const reused = await completePasswordReset(
    token,
    "another-password",
    transaction,
    async () => "should-not-be-saved"
  );
  assert.deepEqual(reused, { success: false, reason: "used" });
  assert.equal(state.passwordHash, "bcrypt:new-password");
});

test("expired and reused reset tokens cannot change passwords", async () => {
  const invalid = createResetState("expected-token");
  const invalidResult = await completePasswordReset(
    "incorrect-token",
    "new-password",
    invalid.transaction,
    async () => "should-not-be-saved"
  );
  assert.deepEqual(invalidResult, { success: false, reason: "invalid" });

  const expired = createResetState("expired-token", {
    expiresAt: new Date(Date.now() - 1),
  });
  const expiredResult = await completePasswordReset(
    "expired-token",
    "new-password",
    expired.transaction,
    async () => "should-not-be-saved"
  );
  assert.deepEqual(expiredResult, { success: false, reason: "expired" });
  assert.equal(expired.state.passwordHash, "old-hash");

  const used = createResetState("used-token", {
    usedAt: new Date(),
  });
  const usedResult = await completePasswordReset(
    "used-token",
    "new-password",
    used.transaction,
    async () => "should-not-be-saved"
  );
  assert.deepEqual(usedResult, { success: false, reason: "used" });
});

test("only one of two concurrent uses of a reset token succeeds", async () => {
  const { state, transaction } = createResetState("one-time-token");
  const reset = () =>
    completePasswordReset(
      "one-time-token",
      "new-password",
      transaction,
      async (password) => `bcrypt:${password}`
    );

  const results = await Promise.all([reset(), reset()]);

  assert.equal(results.filter((result) => result.success).length, 1);
  assert.deepEqual(state.sessions, []);
});
