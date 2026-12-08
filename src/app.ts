import express from "express";
import helmet from "helmet";
import cors from "cors";
import { env } from "./config/env";
import { requestId } from "./middlewares/request-id";
import { notFoundHandler } from "./middlewares/not-found";
import { errorHandler } from "./middlewares/error-handler";
import { categoriesRouter } from "./modules/categories/categories.routes";
import { districtsRouter } from "./modules/districts/districts.routes";
import { authRouter } from "./modules/auth/auth.routes";
import { requestsRouter } from "./modules/requests/requests.routes";
import { providersRouter } from "./modules/providers/providers.routes";
import { usersRouter } from "./modules/users/users.routes";
import { intakeRouter } from "./modules/intake/intake.routes";
import { notificationsRouter } from "./modules/notifications/notifications.routes";
import { docsRouter } from "./openapi/docs.routes";

export const app = express();

// Caddy on the same host proxies to 127.0.0.1:3000; trust only that hop so
// req.ip is the client's address from X-Forwarded-For, not 127.0.0.1.
app.set("trust proxy", "loopback");

app.use(helmet());

app.use(
  cors({
    origin: env.corsOrigins,
    credentials: true,
  })
);

app.use(requestId);

app.use(express.json({ limit: "100kb" }));

// Liveness probe — no DB, no auth
app.get("/health", (_req, res) => {
  res.status(200).json({ status: "ok" });
});

app.use("/categories", categoriesRouter);
app.use("/districts", districtsRouter);
app.use("/auth", authRouter);
app.use("/requests", requestsRouter);
app.use("/providers", providersRouter);
app.use("/users", usersRouter);
app.use("/intake-sessions", intakeRouter);
app.use("/notifications", notificationsRouter);

app.use("/docs", docsRouter);

// Unmatched route → 404 in the standard error shape
app.use(notFoundHandler);

// Central error handler — MUST be last, and MUST take four arguments
app.use(errorHandler);
