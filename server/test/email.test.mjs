import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import {
  createEmailSender,
  EmailConfigurationError,
  EmailProviderError,
  sendPasswordResetEmail,
} from "../src/lib/email.ts";

const originalApiKey = process.env.RESEND_API_KEY;
const originalFromEmail = process.env.FROM_EMAIL;
const originalAppUrl = process.env.APP_URL;
const originalNodeEnv = process.env.NODE_ENV;

afterEach(() => {
  if (originalApiKey === undefined) {
    delete process.env.RESEND_API_KEY;
  } else {
    process.env.RESEND_API_KEY = originalApiKey;
  }

  if (originalFromEmail === undefined) {
    delete process.env.FROM_EMAIL;
  } else {
    process.env.FROM_EMAIL = originalFromEmail;
  }

  if (originalAppUrl === undefined) {
    delete process.env.APP_URL;
  } else {
    process.env.APP_URL = originalAppUrl;
  }

  if (originalNodeEnv === undefined) {
    delete process.env.NODE_ENV;
  } else {
    process.env.NODE_ENV = originalNodeEnv;
  }
});

test("requires a configured verified sender before sending", async () => {
  process.env.RESEND_API_KEY = "re_test";
  delete process.env.FROM_EMAIL;
  let called = false;
  const send = createEmailSender(() => {
    called = true;
    return { emails: { send: async () => ({ data: {}, error: null }) } };
  });

  await assert.rejects(
    send({ to: "user@example.com", subject: "Reset", html: "<p>Reset</p>" }),
    EmailConfigurationError
  );
  assert.equal(called, false);
});

test("rejects sender placeholders without a public domain", async () => {
  process.env.RESEND_API_KEY = "re_test";
  process.env.FROM_EMAIL = "TechStore <no-reply@MY-VERIFIED-DOMAIN>";
  let called = false;
  const send = createEmailSender(() => {
    called = true;
    return { emails: { send: async () => ({ data: { id: "email_1" }, error: null }) } };
  });

  await assert.rejects(
    send({ to: "user@example.com", subject: "Reset", html: "<p>Reset</p>" }),
    EmailConfigurationError
  );
  assert.equal(called, false);
});

test("requires an API key before constructing the Resend client", async () => {
  delete process.env.RESEND_API_KEY;
  process.env.FROM_EMAIL = "TechStore <no-reply@example.com>";
  let called = false;
  const send = createEmailSender(() => {
    called = true;
    return { emails: { send: async () => ({ data: { id: "email_1" }, error: null }) } };
  });

  await assert.rejects(
    send({ to: "user@example.com", subject: "Reset", html: "<p>Reset</p>" }),
    EmailConfigurationError
  );
  assert.equal(called, false);
});

test("rejects Resend's testing sender", async () => {
  process.env.RESEND_API_KEY = "re_test";
  process.env.FROM_EMAIL = "onboarding@resend.dev";
  let called = false;
  const send = createEmailSender(() => {
    called = true;
    return { emails: { send: async () => ({ data: {}, error: null }) } };
  });

  await assert.rejects(
    send({ to: "user@example.com", subject: "Reset", html: "<p>Reset</p>" }),
    EmailConfigurationError
  );
  assert.equal(called, false);
});

test("requires a configured HTTPS reset-link URL outside local development", async () => {
  process.env.NODE_ENV = "production";
  process.env.RESEND_API_KEY = "re_test";
  process.env.FROM_EMAIL = "TechStore <no-reply@example.com>";
  delete process.env.APP_URL;

  await assert.rejects(
    sendPasswordResetEmail("user@example.com", "reset-token"),
    EmailConfigurationError
  );

  process.env.APP_URL = "http://techstore.example";
  await assert.rejects(
    sendPasswordResetEmail("user@example.com", "reset-token"),
    EmailConfigurationError
  );
});

test("returns the provider email ID when Resend accepts a message", async () => {
  process.env.RESEND_API_KEY = "re_test";
  process.env.FROM_EMAIL = "TechStore <no-reply@example.com>";
  const send = createEmailSender(() => ({
    emails: {
      send: async () => ({
        data: { id: "email_accepted_123" },
        error: null,
      }),
    },
  }));

  const emailId = await send({
    to: "user@example.com",
    subject: "Reset",
    html: "<p>Reset</p>",
  });

  assert.equal(emailId, "email_accepted_123");
});

test("reports an unverified sender-domain rejection", async () => {
  process.env.RESEND_API_KEY = "re_test";
  process.env.FROM_EMAIL = "TechStore <no-reply@example.com>";
  const send = createEmailSender(() => ({
    emails: {
      send: async () => ({
        data: null,
        error: {
          name: "validation_error",
          message: "The example.com domain is not verified",
          statusCode: 403,
        },
      }),
    },
  }));

  await assert.rejects(
    send({ to: "user@example.net", subject: "Reset", html: "<p>Reset</p>" }),
    (error) => {
      assert.ok(error instanceof EmailProviderError);
      assert.equal(error.statusCode, 403);
      assert.match(error.providerMessage, /domain is not verified/);
      return true;
    }
  );
});

test("surfaces the exact Resend testing-domain 403 as a sanitized failure", async () => {
  process.env.RESEND_API_KEY = "re_test";
  process.env.FROM_EMAIL = "TechStore <no-reply@example.com>";
  const providerMessage =
    "Testing domain restriction: The resend.dev domain is for testing and can only send to your own email address. To send to other recipients, verify a domain and update the from address to use it.";
  let attemptedFrom;
  const send = createEmailSender(() => ({
    emails: {
      send: async ({ from }) => {
        attemptedFrom = from;
        return {
          data: null,
          error: {
            name: "validation_error",
            message: `${providerMessage} Recipient: ordinary-user@example.com key: re_do_not_log`,
            statusCode: 403,
          },
        };
      },
    },
  }));

  await assert.rejects(
    send({ to: "ordinary-user@example.com", subject: "Reset", html: "<p>Reset</p>" }),
    (error) => {
      assert.ok(error instanceof EmailProviderError);
      assert.equal(error.statusCode, 403);
      assert.equal(
        error.providerMessage,
        `${providerMessage} Recipient: [email redacted] key: [credential redacted]`
      );
      assert.equal(error.message, "Resend rejected the email request");
      return true;
    }
  );
  assert.equal(attemptedFrom, "TechStore <no-reply@example.com>");
});
