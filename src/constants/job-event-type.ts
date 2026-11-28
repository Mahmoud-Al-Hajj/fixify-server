export const JOB_EVENT_TYPE = {
  REQUEST_CREATED: "request_created",
  REQUEST_REJECTED: "request_rejected",
  // Written when the provider quotes another request at an overlapping time:
  // this one had no quote out, so it is rejected (actor: the provider). The
  // payload's byRequestId is the winning request, never made public.
  REQUEST_AUTO_REJECTED: "request_auto_rejected",
  REQUEST_CANCELLED: "request_cancelled",
  // Written by the server, with no actor and no payload: a pending request
  // whose requested start passed PENDING_EXPIRY_HOURS ago is cancelled.
  REQUEST_EXPIRED: "request_expired",
  REQUEST_STARTED: "request_started",
  REQUEST_COMPLETED: "request_completed",
  REQUEST_PAID: "request_paid",
  REQUESTED_START_CHANGED: "requested_start_changed",
  QUOTE_PROPOSED: "quote_proposed",
  QUOTE_ACCEPTED: "quote_accepted",
  QUOTE_DECLINED: "quote_declined",
  REVIEW_CREATED: "review_created",
  REQUEST_ITEMS_UPDATED: "request_items_updated",
  VISIT_RESCHEDULE_PROPOSED: "visit_reschedule_proposed",
  VISIT_RESCHEDULED: "visit_rescheduled",
  VISIT_RESCHEDULE_DECLINED: "visit_reschedule_declined",
  VISIT_RESCHEDULE_WITHDRAWN: "visit_reschedule_withdrawn",
  VISIT_ADDED: "visit_added",
  PHOTOS_ADDED: "photos_added",
} as const;

export type JobEventType = (typeof JOB_EVENT_TYPE)[keyof typeof JOB_EVENT_TYPE];
