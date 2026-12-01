// Each class sets the HTTP status (error-handler.ts) and a default code; a
// service may pass a more specific code for a refusal the client acts on,
// e.g. new ConflictError(message, "SESSION_ALREADY_BOOKED"). details: ids the
// client acts on, returned as error.details; only ever the caller's own.
export type ErrorDetails = Readonly<Record<string, string>>;

export abstract class DomainError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly details: ErrorDetails | null = null
  ) {
    super(message);
  }
}

export class UnauthorizedError extends DomainError {
  constructor(message: string, code = "UNAUTHORIZED") {
    super(message, code);
  }
}
export class NotFoundError extends DomainError {
  constructor(message: string, code = "NOT_FOUND") {
    super(message, code);
  }
}
export class ForbiddenError extends DomainError {
  constructor(message: string, code = "FORBIDDEN") {
    super(message, code);
  }
}
export class ConflictError extends DomainError {
  constructor(
    message: string,
    code = "CONFLICT",
    details: ErrorDetails | null = null
  ) {
    super(message, code, details);
  }
}
export class ValidationError extends DomainError {
  constructor(
    message: string,
    code = "VALIDATION_FAILED",
    details: ErrorDetails | null = null
  ) {
    super(message, code, details);
  }
}
export class InvalidTransitionError extends DomainError {
  constructor(message: string, code = "INVALID_TRANSITION") {
    super(message, code);
  }
}
export class TooManyRequestsError extends DomainError {
  constructor(message: string, code = "TOO_MANY_REQUESTS") {
    super(message, code);
  }
}
export class ServiceUnavailableError extends DomainError {
  constructor(message: string, code = "SERVICE_UNAVAILABLE") {
    super(message, code);
  }
}

// Specific codes for refusals the client acts on, and the two the error
// handler sets itself (error-handler.ts).
export const ERROR_CODE = {
  SESSION_ALREADY_BOOKED: "SESSION_ALREADY_BOOKED",
  ANALYSIS_PENDING: "ANALYSIS_PENDING",
  SESSION_PHOTO_CAP_REACHED: "SESSION_PHOTO_CAP_REACHED",
  SESSION_VOICE_CAP_REACHED: "SESSION_VOICE_CAP_REACHED",
  SESSION_HAS_NO_TEXT: "SESSION_HAS_NO_TEXT",
  SLOT_HELD: "SLOT_HELD",
  CUSTOMER_TIME_CONFLICT: "CUSTOMER_TIME_CONFLICT",
  REQUESTED_START_PASSED: "REQUESTED_START_PASSED",
  CANCEL_WINDOW_CLOSED: "CANCEL_WINDOW_CLOSED",
  RETURN_VISIT_PRICE: "RETURN_VISIT_PRICE",
  ANALYSIS_CAP_REACHED: "ANALYSIS_CAP_REACHED",
  ANALYSIS_RATE_LIMITED: "ANALYSIS_RATE_LIMITED",
  AI_NOT_CONFIGURED: "AI_NOT_CONFIGURED",
  RATE_LIMITED: "RATE_LIMITED",
  PAYLOAD_TOO_LARGE: "PAYLOAD_TOO_LARGE",
  INTERNAL_ERROR: "INTERNAL_ERROR",
} as const;
