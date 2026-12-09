import {
  REQUEST_STATUS,
  REQUEST_ACTOR_ROLE,
  type RequestActorRole,
  type RequestStatus,
} from "../../constants/request-status";
import {
  VISIT_STATUS,
  OPEN_VISIT_STATUSES,
  type VisitStatus,
} from "../../constants/visit-status";
import {
  ConflictError,
  ERROR_CODE,
  ForbiddenError,
  InvalidTransitionError,
  ValidationError,
} from "../../constants/errors";
import {
  CANCEL_CUTOFF_HOURS,
  EARLY_START_LIMIT_HOURS,
} from "../../constants/booking";
import {
  cancelWindowClosedError,
  cancelWindowOf,
  isWindowClosed,
} from "../requests/cancel-rules";

export const RESCHEDULE_ACTION = {
  PROPOSE: "propose",
  ACCEPT: "accept",
  DECLINE: "decline",
  WITHDRAW: "withdraw",
} as const;

export type RescheduleAction =
  (typeof RESCHEDULE_ACTION)[keyof typeof RESCHEDULE_ACTION];

// A visit can be moved while the job is still to happen or under way.
const RESCHEDULABLE_DURING: readonly RequestStatus[] = [
  REQUEST_STATUS.SCHEDULED,
  REQUEST_STATUS.IN_PROGRESS,
];

export interface RescheduleCheck {
  action: RescheduleAction;
  requestStatus: RequestStatus;
  visitStatus: VisitStatus;
  // The open proposal, if any: its start and the user who made it.
  proposal: { start: Date; by: string } | null;
  actorUserId: string;
  now: Date;
  // The visit's current times, for the cancel window.
  visit: { start: Date; end: Date };
  // The time being proposed; propose only.
  newStart: Date | null;
}

// Who may take a reschedule action, and when. Either party proposes; the
// other accepts or declines; the proposer withdraws. One open proposal per
// visit. A proposal whose time has passed can no longer be accepted, but can
// still be declined or withdrawn. Working hours are checked by the caller.
// On a scheduled job, no new time may be proposed inside the visit's cancel
// window (cancel-rules.ts): the time cannot be dodged by moving it. Answering
// an earlier proposal stays allowed, since both parties agree; a job in
// progress (a follow-up visit) cancels freely, so it has no window.
export function assertRescheduleAction(check: RescheduleCheck): void {
  if (!RESCHEDULABLE_DURING.includes(check.requestStatus)) {
    throw new InvalidTransitionError(
      `A visit cannot be rescheduled while the request is '${check.requestStatus}'`
    );
  }
  if (check.visitStatus !== VISIT_STATUS.SCHEDULED) {
    throw new InvalidTransitionError(
      `Only a scheduled visit can be rescheduled; this one is '${check.visitStatus}'`
    );
  }
  const { proposal } = check;
  if (check.action === RESCHEDULE_ACTION.PROPOSE) {
    const window = cancelWindowOf(check.visit);
    if (
      check.requestStatus === REQUEST_STATUS.SCHEDULED &&
      isWindowClosed(window, check.now)
    ) {
      throw cancelWindowClosedError(
        `The visit is less than ${CANCEL_CUTOFF_HOURS} hours away; a new time can no longer be proposed.`,
        window
      );
    }
    if (proposal !== null) {
      throw new ConflictError(
        "A new time is already proposed for this visit; it must be answered or withdrawn first"
      );
    }
    if (check.newStart === null || check.newStart <= check.now) {
      throw new ValidationError("The proposed start must be in the future");
    }
    return;
  }
  if (proposal === null) {
    throw new ConflictError("No new time is proposed for this visit");
  }
  const isProposer = proposal.by === check.actorUserId;
  if (check.action === RESCHEDULE_ACTION.WITHDRAW) {
    if (!isProposer) {
      throw new ForbiddenError(
        "Only whoever proposed the new time can withdraw it"
      );
    }
    return;
  }
  if (isProposer) {
    throw new ForbiddenError(
      "You proposed this time; the other party accepts or declines it"
    );
  }
  if (
    check.action === RESCHEDULE_ACTION.ACCEPT &&
    proposal.start <= check.now
  ) {
    throw new ConflictError(
      "The proposed time has passed; decline it or propose a new one"
    );
  }
}

export interface FollowUpCheck {
  requestStatus: RequestStatus;
  actorRole: RequestActorRole;
  visitStatuses: readonly VisitStatus[];
  start: Date;
  now: Date;
}

// The assigned provider adds a follow-up visit to a job under way: the one
// visit in progress is finished and the new one is scheduled, so a job never
// has more than one open visit.
export function assertCanAddFollowUp(check: FollowUpCheck): void {
  if (check.actorRole !== REQUEST_ACTOR_ROLE.PROVIDER) {
    throw new ForbiddenError("Only the provider can add a follow-up visit");
  }
  if (check.requestStatus !== REQUEST_STATUS.IN_PROGRESS) {
    throw new InvalidTransitionError(
      `A follow-up visit can only be added while the request is in progress, not '${check.requestStatus}'`
    );
  }
  const inProgress = check.visitStatuses.filter(
    (status) => status === VISIT_STATUS.IN_PROGRESS
  ).length;
  const open = check.visitStatuses.filter((status) =>
    OPEN_VISIT_STATUSES.includes(status)
  ).length;
  if (inProgress !== 1 || open !== 1) {
    throw new ConflictError(
      "A follow-up visit needs exactly one visit in progress and no other open visit"
    );
  }
  if (check.start <= check.now) {
    throw new ValidationError("The follow-up visit must start in the future");
  }
}

// A provider may start a visit late, but not more than EARLY_START_LIMIT_HOURS
// before it is booked: to start earlier, they propose a new time. Both times
// are Beirut wall clock, so the day is read from the UTC fields.
export function assertStartNotTooEarly(scheduledStart: Date, now: Date): void {
  const earliest =
    scheduledStart.getTime() - EARLY_START_LIMIT_HOURS * 3_600_000;
  if (now.getTime() < earliest) {
    const day = scheduledStart.toLocaleDateString("en-GB", {
      timeZone: "UTC",
      weekday: "long",
      day: "numeric",
      month: "long",
    });
    throw new ConflictError(
      `This visit is booked for ${day}; propose a new time to start earlier.`
    );
  }
}

// The 409 when a time lands on the customer's own other booking (pending
// request or open visit, any provider), for whoever is acting. The customer
// gets the clashing request's id to open it; the provider gets no id, since
// that request is the customer's business with someone else.
export function customerClashRefusal(
  actorRole: RequestActorRole,
  clashRequestId: string
): ConflictError {
  return actorRole === REQUEST_ACTOR_ROLE.CUSTOMER
    ? new ConflictError(
        "You already have a booking at an overlapping time. Please choose another time.",
        ERROR_CODE.CUSTOMER_TIME_CONFLICT,
        { requestId: clashRequestId }
      )
    : new ConflictError(
        "The customer has another booking at that time.",
        ERROR_CODE.CUSTOMER_TIME_CONFLICT
      );
}
