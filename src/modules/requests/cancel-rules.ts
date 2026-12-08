import { CANCEL_CUTOFF_HOURS } from "../../constants/booking";
import {
  CANCEL_REASON,
  CANCEL_REASONS_BY_ROLE,
  type CancelReason,
} from "../../constants/cancel-reason";
import {
  ConflictError,
  ERROR_CODE,
  ValidationError,
} from "../../constants/errors";
import {
  REQUEST_STATUS,
  type RequestActorRole,
  type RequestStatus,
} from "../../constants/request-status";
import { formatWallClock, wallClockToDate } from "../../lib/format-datetime";

// The cancel window of one visit, as Beirut wall-clock Dates: closed from
// CANCEL_CUTOFF_HOURS before its start until its scheduled end.
export interface CancelWindow {
  closesAt: Date;
  reopensAt: Date;
}

export function cancelWindowOf(visit: {
  start: Date;
  end: Date;
}): CancelWindow {
  return {
    closesAt: new Date(visit.start.getTime() - CANCEL_CUTOFF_HOURS * 3_600_000),
    reopensAt: visit.end,
  };
}

// Exactly at closesAt the window is closed; at reopensAt it is open again.
export function isWindowClosed(window: CancelWindow, now: Date): boolean {
  return now >= window.closesAt && now < window.reopensAt;
}

// The 409 for an action the window forbids, with its two times.
export function cancelWindowClosedError(
  message: string,
  window: CancelWindow
): ConflictError {
  return new ConflictError(message, ERROR_CODE.CANCEL_WINDOW_CLOSED, {
    closesAt: formatWallClock(window.closesAt),
    reopensAt: formatWallClock(window.reopensAt),
  });
}

// What a read shows (GET /requests, GET /requests/:id): the window of a
// scheduled job's earliest open visit, so the client compares times and never
// does hour arithmetic; null on any other job.
export function cancelWindowView(
  status: RequestStatus,
  earliestOpenVisit: { scheduledStart: string; scheduledEnd: string } | null
): { closesAt: string; reopensAt: string } | null {
  if (status !== REQUEST_STATUS.SCHEDULED || earliestOpenVisit === null) {
    return null;
  }
  const window = cancelWindowOf({
    start: wallClockToDate(earliestOpenVisit.scheduledStart),
    end: wallClockToDate(earliestOpenVisit.scheduledEnd),
  });
  return {
    closesAt: formatWallClock(window.closesAt),
    reopensAt: formatWallClock(window.reopensAt),
  };
}

export function assertCancelReasonForRole(
  role: RequestActorRole,
  reason: CancelReason
): void {
  if (!CANCEL_REASONS_BY_ROLE[role].includes(reason)) {
    throw new ValidationError(
      `A ${role} cannot cancel with reason '${reason}'`
    );
  }
}

export interface CancelCheck {
  status: RequestStatus;
  // The earliest open visit (by scheduled start), or null when none is open.
  visit: { start: Date; end: Date } | null;
  reason: CancelReason;
  now: Date;
}

// Whether a cancel may go ahead, and whether it is a late one. Only a
// scheduled job has a window; pending and in-progress jobs cancel freely.
// Inside the window only reason other (its note is required by the route
// schema) gets through, as a late cancel.
export function assertCancelAllowed(check: CancelCheck): { late: boolean } {
  if (check.status !== REQUEST_STATUS.SCHEDULED || check.visit === null) {
    return { late: false };
  }
  const window = cancelWindowOf(check.visit);
  if (!isWindowClosed(window, check.now)) {
    return { late: false };
  }
  if (check.reason === CANCEL_REASON.OTHER) {
    return { late: true };
  }
  throw cancelWindowClosedError(
    `The visit is less than ${CANCEL_CUTOFF_HOURS} hours away; cancel with reason other and a note, or call the other party.`,
    window
  );
}
