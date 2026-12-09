import { RETURN_VISIT_WINDOW_HOURS } from "../../constants/booking";
import {
  REQUEST_STATUS,
  type RequestStatus,
} from "../../constants/request-status";
import { ValidationError } from "../../constants/errors";
import { wallClockToDate } from "../../lib/format-datetime";
import type { ReturnVisitJob } from "./requests.model";

export interface ReturnMatch {
  requestId: string;
  price: string;
  completedAt: string;
}

// A return visit that still counts: it blocks a second one for its original.
const OPEN_RETURN_STATUSES: readonly RequestStatus[] = [
  REQUEST_STATUS.PENDING,
  REQUEST_STATUS.SCHEDULED,
  REQUEST_STATUS.IN_PROGRESS,
];

// The job a new booking in this category may return to: the most recently
// completed one, completed less than RETURN_VISIT_WINDOW_HOURS before now
// (exactly 24 hours is too late). None when a return visit to that job is
// already open: there is no fallback to an older job. Cancelled and rejected
// jobs are never an original, and a cancelled or rejected return visit does
// not block. Times are wall-clock strings of one format, so they sort as text.
export function pickReturnMatch(
  jobs: readonly ReturnVisitJob[],
  categoryId: number,
  now: Date
): ReturnMatch | null {
  const since = now.getTime() - RETURN_VISIT_WINDOW_HOURS * 3_600_000;
  let original:
    (ReturnVisitJob & { price: string; completedAt: string }) | null = null;
  for (const job of jobs) {
    const { price, completedAt } = job;
    if (
      job.status !== REQUEST_STATUS.COMPLETED ||
      job.categoryId !== categoryId ||
      price === null ||
      completedAt === null ||
      wallClockToDate(completedAt).getTime() <= since
    ) {
      continue;
    }
    if (
      original === null ||
      completedAt > original.completedAt ||
      (completedAt === original.completedAt && job.id > original.id)
    ) {
      original = { ...job, price, completedAt };
    }
  }
  if (original === null) return null;
  const originalId = original.id;
  const openReturn = jobs.some(
    (job) =>
      job.returnOfRequestId === originalId &&
      OPEN_RETURN_STATUSES.includes(job.status)
  );
  return openReturn
    ? null
    : {
        requestId: original.id,
        price: original.price,
        completedAt: original.completedAt,
      };
}

// Turning down a return visit needs a reason; a normal request takes none.
export function assertRejectReasonFits(
  isReturnVisit: boolean,
  hasReason: boolean
): void {
  if (isReturnVisit && !hasReason) {
    throw new ValidationError(
      "A reason is required to turn down a return visit"
    );
  }
  if (!isReturnVisit && hasReason) {
    throw new ValidationError("A reason is only given for a return visit");
  }
}
