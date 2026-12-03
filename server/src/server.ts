import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import cookieParser from "cookie-parser";
import helmet from "helmet";
import type { NextFunction, Request, Response } from "express";
import productsRouter from "./routes/products.js";
import authRouter from "./routes/auth.js";
import cartRouter from "./routes/cart.js";
import ordersRouter from "./routes/orders.js";
import paymentsRouter from "./routes/payments.js";
import wishlistRouter from "./routes/wishlist.js";
import reviewsRouter from "./routes/reviews.js";
import adminRouter from "./routes/admin.js";
import razorpayWebhookRouter from "./routes/razorpayWebhook.js";
import chatbotRouter from "./routes/chatbot.js";
import subscriptionRouter from "./routes/subscription.js";
import proFeaturesRouter from "./routes/proFeatures.js";
import { apiRateLimiter } from "./Middleware/rateLimit.js";
import { dispatchPendingPaymentNotifications } from "./lib/paymentNotifications.js";
import { expirePendingOrderReservations } from "./lib/orderReservations.js";
import { dispatchPendingPaymentRecoveries } from "./lib/paymentRecovery.js";

dotenv.config();

const app = express();
app.set("trust proxy", 1);

app.use(helmet());

const PORT = process.env.PORT || 5000;

function getFrontendUrl() {
  const configuredUrl = process.env.FRONTEND_URL?.trim();
  if (!configuredUrl && process.env.NODE_ENV !== "development") {
    throw new Error(
      "FRONTEND_URL is required outside local development"
    );
  }

  const frontendUrl = configuredUrl || "http://localhost:5173";
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(frontendUrl);
  } catch {
    throw new Error("FRONTEND_URL must be a valid absolute URL");
  }

  if (
    parsedUrl.origin !== frontendUrl ||
    (process.env.NODE_ENV !== "development" &&
      parsedUrl.protocol !== "https:")
  ) {
    throw new Error(
      "FRONTEND_URL must be an origin without a trailing slash and use HTTPS outside local development"
    );
  }

  return frontendUrl;
}

const FRONTEND_URL = getFrontendUrl();

app.use(
  cors({
    origin: FRONTEND_URL,
    credentials: true,
  })
);

app.use(
  "/api/payments/webhook",
  express.raw({
    type: "application/json",
    limit: "1mb",
  }),
  razorpayWebhookRouter
);
// CSRF/origin protection for browser state-changing requests.
// Razorpay webhook is excluded because it uses signature verification.
app.use((req, res, next) => {
  const stateChangingMethod = ["POST", "PUT", "PATCH", "DELETE"].includes(
    req.method
  );

  if (!stateChangingMethod) {
    return next();
  }

  const requestOrigin = req.get("origin");

  if (!requestOrigin || requestOrigin !== FRONTEND_URL) {
    return res.status(403).json({
      message: "Request origin is not allowed",
    });
  }

  return next();
});

app.use(apiRateLimiter);

app.use(express.json());

app.use(cookieParser());

app.get("/", (_req, res) => {
  res.json({
    message: "TechStore API is running",
  });
});

app.get("/api/health", (_req, res) => {
  res.json({
    status: "ok",
  });
});

app.use("/api/products", productsRouter);
app.use("/api/auth", authRouter);
app.use("/api/cart", cartRouter);
app.use("/api/orders", ordersRouter);
app.use("/api/payments", paymentsRouter);
app.use("/api/subscription", subscriptionRouter);
app.use("/api/wishlist", wishlistRouter);
app.use("/api/reviews", reviewsRouter);
app.use("/api/admin", adminRouter);
app.use("/api/chatbot", chatbotRouter);
app.use("/api/pro", proFeaturesRouter);

// Handle unknown routes with a clean JSON response
app.use((_req: Request, res: Response) => {
  return res.status(404).json({
    message: "Route not found",
  });
});

// Global error handler
app.use(
  (
    err: unknown,
    _req: Request,
    res: Response,
    _next: NextFunction
  ) => {
    void _next;
    if (
      err &&
      typeof err === "object" &&
      "type" in err &&
      err.type === "entity.parse.failed"
    ) {
      return res.status(400).json({
        message: "Invalid JSON request body",
      });
    }

    console.error("Unhandled server error:", err);

    return res.status(500).json({
      message: "Internal server error",
    });

  }
);

app.listen(PORT, () => {
  console.log(
    `TechStore server running on http://localhost:${PORT}`
  );
  const runBackgroundJobs = () => {
    void Promise.all([
      dispatchPendingPaymentNotifications(),
      expirePendingOrderReservations(),
      dispatchPendingPaymentRecoveries(),
    ]).catch(() => {
      console.error("A background job failed; it will be retried");
    });
  };

  runBackgroundJobs();
  setInterval(() => {
    runBackgroundJobs();
  }, 30_000).unref();
});
