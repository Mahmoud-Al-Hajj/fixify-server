import type { Request, Response, NextFunction } from "express";
import * as intakeService from "../libraries/intake";
import { startAnalysis } from "../libraries/intake-analysis";
import { requireUser } from "../middlewares/authenticate";
import { NotFoundError } from "../constants/errors";
import type { IntakeTurnLocals } from "../middlewares/upload";
import type { ParamsLocals } from "../middlewares/validate";
import type { IntakeMessage } from "../models-db/intake";
import type {
  CustomerTurnBody,
  SessionIdParams,
  SessionMessageParams,
  SessionPhotoParams,
} from "../routes/intake.schema";

export async function createIntakeSessionHandler(
  req: Request,
  res: Response<unknown, IntakeTurnLocals>
): Promise<void> {
  const customer = requireUser(req);
  const { body } = req.body as CustomerTurnBody;
  const { id, aiStatus, createdAt } = await intakeService.createIntakeSession(
    customer.id,
    {
      body: body ?? null,
      photos: res.locals.photos,
      voiceNote: res.locals.voiceNote,
    }
  );
  res.status(201).json({ session: { id, aiStatus, createdAt } });
}

// Photos and the voice note are exposed as the authenticated routes that
// serve them, never as the storage path.
export function toMessageView(sessionId: string, message: IntakeMessage) {
  return {
    ...message,
    audio:
      message.audio === null
        ? null
        : {
            url: `/intake-sessions/${sessionId}/messages/${message.id}/audio`,
            seconds: message.audio.seconds,
          },
    photos: message.photos.map((photo) => ({
      id: photo.id,
      url: `/intake-sessions/${sessionId}/photos/${photo.id}`,
    })),
  };
}

export async function addCustomerMessageHandler(
  req: Request,
  res: Response<unknown, IntakeTurnLocals & ParamsLocals<SessionIdParams>>
): Promise<void> {
  const customer = requireUser(req);
  const { body } = req.body as CustomerTurnBody;
  const sessionId = res.locals.params.id;
  const message = await intakeService.addCustomerMessage(
    sessionId,
    customer.id,
    {
      body: body ?? null,
      photos: res.locals.photos,
      voiceNote: res.locals.voiceNote,
    }
  );
  res.status(201).json({ message: toMessageView(sessionId, message) });
}

export async function getIntakeSessionHandler(
  req: Request,
  res: Response<unknown, ParamsLocals<SessionIdParams>>
): Promise<void> {
  const customer = requireUser(req);
  const { session, messages, diagnosis } = await intakeService.getOwnSession(
    res.locals.params.id,
    customer.id
  );
  res.status(200).json({
    session: {
      id: session.id,
      aiStatus: session.aiStatus,
      diagnosis,
      requestId: session.requestId,
      createdAt: session.createdAt,
      messages: messages.map((message) => toMessageView(session.id, message)),
    },
  });
}

// 202: the diagnosis runs in the background; the client polls the session.
export async function startAnalysisHandler(
  req: Request,
  res: Response<unknown, ParamsLocals<SessionIdParams>>
): Promise<void> {
  const customer = requireUser(req);
  const aiStatus = await startAnalysis(res.locals.params.id, customer.id);
  res.status(202).json({ aiStatus });
}

export async function getIntakePhotoHandler(
  req: Request,
  res: Response<unknown, ParamsLocals<SessionPhotoParams>>,
  next: NextFunction
): Promise<void> {
  const user = requireUser(req);
  const { id, photoId } = res.locals.params;
  const filePath = await intakeService.getIntakePhotoPath(id, photoId, user.id);
  res.sendFile(filePath, (err) => {
    if (err && !res.headersSent) {
      next(new NotFoundError("Photo not found"));
    }
  });
}

// sendFile sets audio/mp4 from the .m4a extension and answers Range
// requests, so players can seek.
export async function getIntakeAudioHandler(
  req: Request,
  res: Response<unknown, ParamsLocals<SessionMessageParams>>,
  next: NextFunction
): Promise<void> {
  const user = requireUser(req);
  const { id, messageId } = res.locals.params;
  const filePath = await intakeService.getIntakeAudioPath(
    id,
    messageId,
    user.id
  );
  res.sendFile(filePath, (err) => {
    if (err && !res.headersSent) {
      next(new NotFoundError("Voice note not found"));
    }
  });
}
