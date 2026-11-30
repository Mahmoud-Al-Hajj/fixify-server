// Why a provider turns down a return visit: request_rejected payload.reason.
// Required on a return visit only; other needs a note (REASON_NOTE_MAX). No
// column: the reason lives in the event.
export const REJECT_REASON = {
  NOT_RELATED_TO_MY_WORK: "not_related_to_my_work",
  CANNOT_COME: "cannot_come",
  OTHER: "other",
} as const;

export type RejectReason = (typeof REJECT_REASON)[keyof typeof REJECT_REASON];
