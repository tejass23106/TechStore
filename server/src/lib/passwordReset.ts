import crypto from "crypto";
import type { Prisma } from "@prisma/client";

export const PASSWORD_RESET_REQUEST_MESSAGE =
  "If an account exists with this email, follow any reset instructions that arrive. Email delivery is not confirmed by this request.";

const RESET_TOKEN_LIFETIME_MS = 30 * 60 * 1000;

function hashResetToken(token: string) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

type ResetUser = {
  id: number;
  email: string;
};

type ResetTokenRecord = {
  id: number;
};

export type PasswordResetRequestDependencies = {
  findUserByEmail(email: string): Promise<ResetUser | null>;
  createResetToken(input: {
    userId: number;
    tokenHash: string;
    expiresAt: Date;
  }): Promise<ResetTokenRecord>;
  sendResetEmail(email: string, token: string): Promise<string>;
  deleteResetToken(id: number): Promise<unknown>;
  deleteSupersededTokens(userId: number, beforeId: number): Promise<unknown>;
};

export class PasswordResetDeliveryError extends Error {
  constructor(readonly providerError: unknown) {
    super("Password reset email could not be submitted");
    this.name = "PasswordResetDeliveryError";
  }
}

export function createPasswordResetRequester(
  dependencies: PasswordResetRequestDependencies
) {
  return async function requestPasswordReset(inputEmail: string) {
    const email = inputEmail.trim().toLowerCase();
    const user = await dependencies.findUserByEmail(email);

    if (!user) {
      return { status: "unknown" as const };
    }

    const token = crypto.randomBytes(32).toString("hex");
    const tokenRecord = await dependencies.createResetToken({
      userId: user.id,
      tokenHash: hashResetToken(token),
      expiresAt: new Date(Date.now() + RESET_TOKEN_LIFETIME_MS),
    });

    let emailId: string;
    try {
      emailId = await dependencies.sendResetEmail(user.email, token);
      if (!emailId) {
        throw new Error("Resend returned no email ID");
      }
    } catch (error) {
      await dependencies.deleteResetToken(tokenRecord.id);
      throw new PasswordResetDeliveryError(error);
    }

    // Keep newer in-flight requests so concurrent sends resolve deterministically.
    await dependencies.deleteSupersededTokens(user.id, tokenRecord.id);

    return { status: "accepted" as const, emailId };
  };
}

type ResetTokenLookup = {
  expiresAt: Date;
  usedAt: Date | null;
  user: ResetUser;
};

export type ResetTokenVerification =
  | { valid: true; user: ResetUser }
  | { valid: false; reason: "invalid" | "expired" | "used" };

export async function verifyPasswordResetToken(
  token: string,
  findToken: (tokenHash: string) => Promise<ResetTokenLookup | null>
): Promise<ResetTokenVerification> {
  const record = await findToken(hashResetToken(token));

  if (!record) {
    return { valid: false, reason: "invalid" };
  }

  if (record.expiresAt <= new Date()) {
    return { valid: false, reason: "expired" };
  }

  if (record.usedAt) {
    return { valid: false, reason: "used" };
  }

  return { valid: true, user: record.user };
}

type PasswordResetResult =
  | { success: true }
  | { success: false; reason: "invalid" | "expired" | "used" };

type PasswordResetTransaction = (
  callback: (transaction: Prisma.TransactionClient) => Promise<PasswordResetResult>
) => Promise<PasswordResetResult>;

export async function completePasswordReset(
  token: string,
  password: string,
  transaction: PasswordResetTransaction,
  hashPassword: (password: string) => Promise<string>
): Promise<PasswordResetResult> {
  const tokenHash = hashResetToken(token);
  const passwordHash = await hashPassword(password);

  return transaction(async (tx) => {
    const tokenRecord =
      await tx.passwordResetToken.findUnique({
        where: { tokenHash },
        select: {
          id: true,
          userId: true,
          expiresAt: true,
          usedAt: true,
        },
      });

    if (!tokenRecord) {
      return { success: false, reason: "invalid" };
    }

    if (tokenRecord.expiresAt <= new Date()) {
      return { success: false, reason: "expired" };
    }

    if (tokenRecord.usedAt) {
      return { success: false, reason: "used" };
    }

    const consumed = await tx.passwordResetToken.updateMany({
      where: {
        id: tokenRecord.id,
        usedAt: null,
        expiresAt: { gt: new Date() },
      },
      data: { usedAt: new Date() },
    });

    if (consumed.count !== 1) {
      return { success: false, reason: "used" };
    }

    await tx.user.update({
      where: { id: tokenRecord.userId },
      data: { passwordHash },
    });

    await tx.passwordResetToken.deleteMany({
      where: {
        userId: tokenRecord.userId,
        id: { not: tokenRecord.id },
        usedAt: null,
      },
    });

    await tx.session.deleteMany({
      where: { userId: tokenRecord.userId },
    });

    return { success: true };
  });
}
