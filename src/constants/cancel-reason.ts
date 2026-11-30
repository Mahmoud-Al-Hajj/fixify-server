import { REQUEST_ACTOR_ROLE, type RequestActorRole } from "./request-status";

// Why a party cancelled a job: request_cancelled payload.reason. No column;
// the reason lives in the event.
export const CANCEL_REASON = {
  CHANGED_PLANS: "changed_plans",
  FOUND_SOMEONE_ELSE: "found_someone_else",
  PROVIDER_NO_SHOW: "provider_no_show",
  CANNOT_MAKE_IT: "cannot_make_it",
  CUSTOMER_NO_SHOW: "customer_no_show",
  JOB_NOT_SUITABLE: "job_not_suitable",
  OTHER: "other",
} as const;

export type CancelReason = (typeof CANCEL_REASON)[keyof typeof CANCEL_REASON];

// The reasons each party may give; other needs a note.
export const CANCEL_REASONS_BY_ROLE: Record<
  RequestActorRole,
  readonly CancelReason[]
> = {
  [REQUEST_ACTOR_ROLE.CUSTOMER]: [
    CANCEL_REASON.CHANGED_PLANS,
    CANCEL_REASON.FOUND_SOMEONE_ELSE,
    CANCEL_REASON.PROVIDER_NO_SHOW,
    CANCEL_REASON.OTHER,
  ],
  [REQUEST_ACTOR_ROLE.PROVIDER]: [
    CANCEL_REASON.CANNOT_MAKE_IT,
    CANCEL_REASON.CUSTOMER_NO_SHOW,
    CANCEL_REASON.JOB_NOT_SUITABLE,
    CANCEL_REASON.OTHER,
  ],
};

// The longest note a reason may carry, after trimming.
export const REASON_NOTE_MAX = 300;
