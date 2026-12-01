import multer from "multer";
import type { Request, Response, NextFunction } from "express";
import { ValidationError } from "../constants/errors";
import type { Photo, VoiceNote } from "../libraries/photo-files";
import { readM4aSeconds } from "../libraries/m4a";

export const MAX_PHOTOS = 5;
export const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
export const MAX_VOICE_NOTE_SECONDS = 60;
export const MAX_VOICE_NOTE_BYTES = 1024 * 1024;
// A recording stopped at exactly 60 s measures slightly longer (AAC
// encoder padding), so up to a second over is accepted and stored as 60.
const VOICE_NOTE_TOLERANCE_SECONDS = 1;
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export type PhotoLocals = { photos: Photo[] };
export type IntakeTurnLocals = PhotoLocals & { voiceNote: VoiceNote | null };

const parse = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_PHOTO_BYTES, files: MAX_PHOTOS, fields: 1 },
}).array("photos", MAX_PHOTOS);

const parseIntakeTurn = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_PHOTO_BYTES, files: MAX_PHOTOS + 1, fields: 1 },
}).fields([
  { name: "photos", maxCount: MAX_PHOTOS },
  { name: "audio", maxCount: 1 },
]);

// Parses a multipart body: text fields go to req.body (validated next by
// validateBody), photos to res.locals.photos. A photo's type is decided by its
// first bytes, never by the client's filename or content type.
export function uploadPhotos(
  req: Request,
  res: Response<unknown, PhotoLocals>,
  next: NextFunction
): void {
  parse(req, res, (err: unknown) => {
    if (err) {
      next(multipartError(err));
      return;
    }
    const photos = sniffPhotos(Array.isArray(req.files) ? req.files : []);
    if (photos === null) {
      next(new ValidationError("Only JPEG and PNG photos are accepted"));
      return;
    }
    res.locals.photos = photos;
    next();
  });
}

// An intake turn: uploadPhotos plus at most one voice note (field "audio")
// in res.locals.voiceNote. The voice note's format and length are read from
// its bytes; the client sends no duration.
export function uploadIntakeTurn(
  req: Request,
  res: Response<unknown, IntakeTurnLocals>,
  next: NextFunction
): void {
  parseIntakeTurn(req, res, (err: unknown) => {
    if (err) {
      next(multipartError(err));
      return;
    }
    const files = req.files && !Array.isArray(req.files) ? req.files : {};
    const photos = sniffPhotos(files.photos ?? []);
    if (photos === null) {
      next(new ValidationError("Only JPEG and PNG photos are accepted"));
      return;
    }
    const audio = files.audio?.[0];
    let voiceNote: VoiceNote | null = null;
    if (audio) {
      if (audio.size > MAX_VOICE_NOTE_BYTES) {
        next(tooLarge(new Error("Voice note too large")));
        return;
      }
      const seconds = readM4aSeconds(audio.buffer);
      if (
        seconds === null ||
        seconds <= 0 ||
        seconds > MAX_VOICE_NOTE_SECONDS + VOICE_NOTE_TOLERANCE_SECONDS
      ) {
        next(
          new ValidationError(
            `A voice note must be AAC audio in an .m4a file, at most ${MAX_VOICE_NOTE_SECONDS} seconds`
          )
        );
        return;
      }
      voiceNote = {
        buffer: audio.buffer,
        seconds: Math.min(
          MAX_VOICE_NOTE_SECONDS,
          Math.max(1, Math.round(seconds))
        ),
      };
    }
    res.locals.photos = photos;
    res.locals.voiceNote = voiceNote;
    next();
  });
}

// A file over multer's size limit answers 413 like an oversized JSON body;
// any other multipart problem is a 400.
function multipartError(err: unknown): Error {
  if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") {
    return tooLarge(err);
  }
  return new ValidationError(
    err instanceof Error ? err.message : "Malformed multipart body"
  );
}

function tooLarge(err: Error): Error {
  return Object.assign(err, { status: 413, type: "entity.too.large" });
}

// null when any file is not a JPEG or PNG by its first bytes.
function sniffPhotos(files: readonly Express.Multer.File[]): Photo[] | null {
  const photos: Photo[] = [];
  for (const { buffer } of files) {
    if (buffer.subarray(0, 3).equals(JPEG_MAGIC)) {
      photos.push({ buffer, extension: "jpg" });
    } else if (buffer.subarray(0, 8).equals(PNG_MAGIC)) {
      photos.push({ buffer, extension: "png" });
    } else {
      return null;
    }
  }
  return photos;
}
