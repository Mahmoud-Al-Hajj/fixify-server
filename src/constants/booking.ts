// A job's length when nobody estimated it: the slot search's default and the
// first visit's length at quote acceptance (COALESCE(estimated_duration, 60)).
export const DEFAULT_VISIT_MINUTES = 60;

// A pending request whose requested start passed this long ago is cancelled
// by the server (request_expired). Counted from requested_start, not from
// either party's last action. The sweep runs on start and then every
// EXPIRY_SWEEP_MINUTES, at most EXPIRY_BATCH_SIZE requests per run.
export const PENDING_EXPIRY_HOURS = 24;
export const EXPIRY_SWEEP_MINUTES = 15;
export const EXPIRY_BATCH_SIZE = 100;

// The box a request's map pin must fall in (inclusive), the same box the
// mobile map picker keeps the pin inside. Checked at the edge only.
export const PIN_BOUNDS = {
  west: 35.05,
  south: 33.0,
  east: 36.7,
  north: 34.75,
} as const;

// REQUEST_AUTO_REJECTED payload.reason: the provider quoted another request
// at an overlapping time.
// Also a request's rejectReason, read back from that event.
export const AUTO_REJECT_REASON = { SLOT_TAKEN: "SLOT_TAKEN" } as const;

export type AutoRejectReason =
  (typeof AUTO_REJECT_REASON)[keyof typeof AUTO_REJECT_REASON];

// REQUEST_CREATED payload.source for a booking from an intake session; a
// search booking's event carries no payload.
export const BOOKING_SOURCE = { INTAKE: "intake" } as const;

// How long before a visit's scheduled start the provider may start it. A late
// start is always allowed.
export const EARLY_START_LIMIT_HOURS = 24;

// A scheduled job cannot be cancelled, except with reason other and a note
// (a late cancel), from this long before its earliest open visit starts until
// that visit's scheduled end. Before the window, and after a missed visit's
// end, the cancel is free.
export const CANCEL_CUTOFF_HOURS = 3;

// A booking with the same provider, in the same category, within this long
// after the customer's last job with them was completed may be sent as a
// return visit (a free or cheaper visit to fix that job).
export const RETURN_VISIT_WINDOW_HOURS = 24;
