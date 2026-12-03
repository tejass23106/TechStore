import { Resend } from "resend";

type ResendClient = Pick<Resend, "emails">;
type ResendClientFactory = (apiKey: string) => ResendClient;

type EmailContent = {
  to: string;
  subject: string;
  html: string;
};

export class EmailConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmailConfigurationError";
  }
}

export class EmailProviderError extends Error {
  constructor(
    readonly statusCode: number | null,
    readonly providerMessage: string
  ) {
    super("Resend rejected the email request");
    this.name = "EmailProviderError";
  }
}

function getAppUrl() {
  const configuredUrl = process.env.APP_URL?.trim();
  if (!configuredUrl && process.env.NODE_ENV !== "development") {
    throw new EmailConfigurationError(
      "APP_URL is required to send email links outside local development"
    );
  }

  const appUrl = configuredUrl || "http://localhost:5173";
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(appUrl);
  } catch {
    throw new EmailConfigurationError(
      "APP_URL must be a valid absolute URL"
    );
  }

  if (!["http:", "https:"].includes(parsedUrl.protocol)) {
    throw new EmailConfigurationError(
      "APP_URL must use HTTP or HTTPS"
    );
  }

  if (
    process.env.NODE_ENV !== "development" &&
    parsedUrl.protocol !== "https:"
  ) {
    throw new EmailConfigurationError(
      "APP_URL must use HTTPS outside local development"
    );
  }

  return appUrl.replace(/\/+$/, "");
}

function getEmailConfiguration() {
  const apiKey = process.env.RESEND_API_KEY?.trim();
  const fromEmail = process.env.FROM_EMAIL?.trim();

  if (!apiKey) {
    throw new EmailConfigurationError(
      "RESEND_API_KEY is required to send email"
    );
  }

  if (!fromEmail) {
    throw new EmailConfigurationError(
      "FROM_EMAIL is required to send email"
    );
  }

  const address = fromEmail.match(/<([^<>]+)>$/)?.[1] ?? fromEmail;
  if (
    !/^[^\s<>@]+@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/i.test(
      address
    ) ||
    address.toLowerCase().endsWith("@resend.dev")
  ) {
    throw new EmailConfigurationError(
      "FROM_EMAIL must be a valid address on your verified domain"
    );
  }

  return { apiKey, fromEmail };
}

function sanitizeProviderMessage(message: string) {
  return message
    .replace(
      /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi,
      "[email redacted]"
    )
    .replace(/\bre_[A-Za-z0-9_-]+\b/g, "[credential redacted]")
    .slice(0, 500);
}

export function createEmailSender(
  createClient: ResendClientFactory = (apiKey) =>
    new Resend(apiKey)
) {
  return async function sendEmail({
    to,
    subject,
    html,
  }: EmailContent) {
    const { apiKey, fromEmail } = getEmailConfiguration();
    const resend = createClient(apiKey);
    const { data, error } = await resend.emails.send({
      from: fromEmail,
      to,
      subject,
      html,
    });

    if (error) {
      throw new EmailProviderError(
        error.statusCode,
        sanitizeProviderMessage(error.message)
      );
    }

    if (!data?.id) {
      throw new Error("Resend returned no email ID");
    }

    return data.id;
  };
}

const sendEmail = createEmailSender();

/* =========================================================
   PASSWORD RESET
   ========================================================= */

export async function sendPasswordResetEmail(
  email: string,
  resetToken: string
) {
  const resetUrl =
    `${getAppUrl()}/reset-password?token=${encodeURIComponent(
      resetToken
    )}`;

  return sendEmail({
    to: email,
    subject: "Reset your TechStore password",
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto; color: #111;">
        <h2>Reset your TechStore password</h2>

        <p>
          We received a request to reset your TechStore password.
        </p>

        <p>
          Click the button below to create a new password:
        </p>

        <p>
          <a
            href="${resetUrl}"
            style="
              display: inline-block;
              padding: 12px 20px;
              background: #000;
              color: #fff;
              text-decoration: none;
              border-radius: 999px;
              font-weight: 600;
            "
          >
            Reset Password
          </a>
        </p>

        <p>
          This link will expire in 30 minutes and can only be used once.
        </p>

        <p>
          If you did not request a password reset, you can safely ignore this email.
        </p>

        <p>
          — TechStore
        </p>
      </div>
    `,
  });
}

/* =========================================================
   EMAIL VERIFICATION
   ========================================================= */

export async function sendEmailVerificationEmail(
  email: string,
  verificationToken: string
) {
  const verificationUrl =
    `${getAppUrl()}/verify-email?token=${encodeURIComponent(
      verificationToken
    )}`;

  return sendEmail({
    to: email,
    subject: "Verify your TechStore email",
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto; color: #111;">
        <h2>Verify your TechStore email</h2>

        <p>
          Welcome to TechStore.
        </p>

        <p>
          Please verify your email address by clicking the button below:
        </p>

        <p>
          <a
            href="${verificationUrl}"
            style="
              display: inline-block;
              padding: 12px 20px;
              background: #000;
              color: #fff;
              text-decoration: none;
              border-radius: 999px;
              font-weight: 600;
            "
          >
            Verify Email
          </a>
        </p>

        <p>
          If you did not create a TechStore account, you can safely ignore this email.
        </p>

        <p>
          — TechStore
        </p>
      </div>
    `,
  });
}

/* =========================================================
   ORDER CONFIRMATION
   ========================================================= */

export async function sendOrderCreatedEmail({
  email,
  orderId,
  total,
}: {
  email: string;
  orderId: number | string;
  total: number | string;
}) {
  return sendEmail({
    to: email,
    subject: `TechStore order #${orderId} created — payment pending`,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto; color: #111;">
        <h2>Order created</h2>

        <p>
          Thank you for shopping with TechStore.
        </p>

        <p>
          Your order is awaiting payment. It will be confirmed once payment is received.
        </p>

        <div
          style="
            background: #f5f5f5;
            padding: 20px;
            border-radius: 12px;
            margin: 20px 0;
          "
        >
          <p style="margin: 0 0 8px;">
            <strong>Order ID:</strong> #${orderId}
          </p>

          <p style="margin: 0;">
            <strong>Total:</strong> ₹${total}
          </p>
        </div>

        <p>
          You can view your order from your TechStore account.
        </p>

        <p>
          — TechStore
        </p>
      </div>
    `,
  });
}

/* =========================================================
   PAYMENT CONFIRMATION
   ========================================================= */

export async function sendPaymentConfirmationEmail({
  email,
  orderId,
  paymentId,
  amount,
}: {
  email: string;
  orderId: number | string;
  paymentId: string;
  amount: number | string;
}) {
  return sendEmail({
    to: email,
    subject: `Payment received for TechStore order #${orderId}`,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto; color: #111;">
        <h2>Payment successful</h2>

        <p>
          We have successfully received your payment for your TechStore order.
        </p>

        <div
          style="
            background: #f5f5f5;
            padding: 20px;
            border-radius: 12px;
            margin: 20px 0;
          "
        >
          <p style="margin: 0 0 8px;">
            <strong>Order ID:</strong> #${orderId}
          </p>

          <p style="margin: 0 0 8px;">
            <strong>Amount:</strong> ₹${amount}
          </p>

          <p style="margin: 0;">
            <strong>Payment ID:</strong> ${paymentId}
          </p>
        </div>

        <p>
          Thank you for your purchase.
        </p>

        <p>
          — TechStore
        </p>
      </div>
    `,
  });
}

/* =========================================================
   PRO SUBSCRIPTION
   ========================================================= */

export async function sendProSubscriptionEmail({
  email,
  subscriptionId,
  amount = 199,
}: {
  email: string;
  subscriptionId: string;
  amount?: number | string;
}) {
  return sendEmail({
    to: email,
    subject: "Welcome to TechStore Pro",
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto; color: #111;">
        <h2>Welcome to TechStore Pro 👑</h2>

        <p>
          Your TechStore Pro subscription is now active.
        </p>

        <div
          style="
            background: #f5f5f5;
            padding: 20px;
            border-radius: 12px;
            margin: 20px 0;
          "
        >
          <p style="margin: 0 0 8px;">
            <strong>Plan:</strong> TechStore Pro
          </p>

          <p style="margin: 0 0 8px;">
            <strong>Amount:</strong> ₹${amount}/month
          </p>

          <p style="margin: 0;">
            <strong>Subscription ID:</strong> ${subscriptionId}
          </p>
        </div>

        <p>
          You now have access to your TechStore Pro features.
        </p>

        <p>
          — TechStore
        </p>
      </div>
    `,
  });
}

/* =========================================================
   PRO RENEWAL
   ========================================================= */

export async function sendProRenewalEmail({
  email,
  subscriptionId,
  amount = 199,
}: {
  email: string;
  subscriptionId: string;
  amount?: number | string;
}) {
  return sendEmail({
    to: email,
    subject: "Your TechStore Pro subscription was renewed",
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto; color: #111;">
        <h2>TechStore Pro renewed</h2>

        <p>
          Your TechStore Pro subscription has been successfully renewed.
        </p>

        <div
          style="
            background: #f5f5f5;
            padding: 20px;
            border-radius: 12px;
            margin: 20px 0;
          "
        >
          <p style="margin: 0 0 8px;">
            <strong>Plan:</strong> TechStore Pro
          </p>

          <p style="margin: 0 0 8px;">
            <strong>Amount:</strong> ₹${amount}
          </p>

          <p style="margin: 0;">
            <strong>Subscription ID:</strong> ${subscriptionId}
          </p>
        </div>

        <p>
          Your Pro membership remains active.
        </p>

        <p>
          — TechStore
        </p>
      </div>
    `,
  });
}

/* =========================================================
   PRO EXPIRATION / CANCELLATION
   ========================================================= */

export async function sendProSubscriptionEndedEmail({
  email,
  subscriptionId,
  reason,
}: {
  email: string;
  subscriptionId: string;
  reason: "expired" | "cancelled";
}) {
  const title =
    reason === "cancelled"
      ? "TechStore Pro subscription cancelled"
      : "TechStore Pro subscription expired";

  const message =
    reason === "cancelled"
      ? "Your TechStore Pro subscription has been cancelled."
      : "Your TechStore Pro subscription has expired.";

  return sendEmail({
    to: email,
    subject: title,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto; color: #111;">
        <h2>${title}</h2>

        <p>
          ${message}
        </p>

        <div
          style="
            background: #f5f5f5;
            padding: 20px;
            border-radius: 12px;
            margin: 20px 0;
          "
        >
          <p style="margin: 0;">
            <strong>Subscription ID:</strong> ${subscriptionId}
          </p>
        </div>

        <p>
          You can upgrade to TechStore Pro again from your account whenever you want.
        </p>

        <p>
          — TechStore
        </p>
      </div>
    `,
  });
}

