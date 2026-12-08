import { Router } from "express";
import { authenticate } from "../../middlewares/authenticate";
import { uploadIntakeTurn } from "../../middlewares/upload";
import { analysisRateLimiter } from "../../middlewares/rate-limit";
import { validateBody, validate } from "../../middlewares/validate";
import {
  customerTurnSchema,
  sessionIdParamsSchema,
  sessionMessageParamsSchema,
  sessionPhotoParamsSchema,
} from "./intake.schema";
import {
  createIntakeSessionHandler,
  addCustomerMessageHandler,
  getIntakeSessionHandler,
  getIntakePhotoHandler,
  getIntakeAudioHandler,
  startAnalysisHandler,
} from "./intake.controller";

export const intakeRouter = Router();

intakeRouter.use(authenticate);

intakeRouter.post(
  "/",
  uploadIntakeTurn,
  validateBody(customerTurnSchema),
  createIntakeSessionHandler
);

intakeRouter.post(
  "/:id/messages",
  validate("params", sessionIdParamsSchema),
  uploadIntakeTurn,
  validateBody(customerTurnSchema),
  addCustomerMessageHandler
);

intakeRouter.post(
  "/:id/analysis",
  analysisRateLimiter,
  validate("params", sessionIdParamsSchema),
  startAnalysisHandler
);

intakeRouter.get(
  "/:id",
  validate("params", sessionIdParamsSchema),
  getIntakeSessionHandler
);

intakeRouter.get(
  "/:id/photos/:photoId",
  validate("params", sessionPhotoParamsSchema),
  getIntakePhotoHandler
);

intakeRouter.get(
  "/:id/messages/:messageId/audio",
  validate("params", sessionMessageParamsSchema),
  getIntakeAudioHandler
);
