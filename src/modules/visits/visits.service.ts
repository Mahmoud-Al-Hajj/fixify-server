import { randomUUID } from "node:crypto";
import type { PoolConnection } from "mysql2/promise";
import { withTransaction } from "../../db/pool";
import {
  findVisitsForRequest,
  proposeVisitStart,
  moveVisitToProposedStart,
  clearVisitProposal,
  updateVisitStatus,
  insertVisit,
  type Visit,
} from "./visits.model";
import { listAvailability } from "../providers/providers.model";
import { insertJobEvent } from "../job-events/job-events.model";
import {
  beirutNow,
  formatWallClock,
  wallClockToDate,
} from "../../lib/format-datetime";
import {
  findCustomerTimeConflict,
  lockRequestForUpdate,
  type Request,
} from "../requests/requests.model";
import { lockUserForUpdate } from "../users/users.model";
import { JOB_EVENT_TYPE } from "../../constants/job-event-type";
import {
  REQUEST_ACTOR_ROLE,
  REQUEST_STATUS,
} from "../../constants/request-status";
import { VISIT_STATUS } from "../../constants/visit-status";
import {
  ConflictError,
  NotFoundError,
  ValidationError,
} from "../../constants/errors";
import {
  loadRequestForActor,
  CHANGED_CONCURRENTLY_MESSAGE,
} from "../requests/request-access";
import {
  getRequestForActor,
  type RequestDetails,
} from "../requests/request-reads";
import { fitsWorkingHours } from "../providers/slot-rules";
import { reserveSlot } from "./slot-reservation";
import {
  assertRescheduleAction,
  assertCanAddFollowUp,
  customerClashRefusal,
  RESCHEDULE_ACTION,
  type RescheduleAction,
} from "./visit-rules";

// A reschedule moves or clears a visit and inserts a job event: take the
// request row first, the same order as cancel (CLAUDE.md "Deadlocks").
async function lockRequestFirst(
  conn: PoolConnection,
  requestId: string
): Promise<void> {
  await lockRequestForUpdate(conn, requestId);
}

// The visit, reached only through a request the caller is a party to.
async function loadVisitForActor(
  requestId: string,
  visitId: string,
  actorUserId: string
) {
  const { request, actorRole } = await loadRequestForActor(
    requestId,
    actorUserId
  );
  const visit = (await findVisitsForRequest(request.id)).find(
    (candidate) => candidate.id === visitId
  );
  if (!visit) {
    throw new NotFoundError("Visit not found");
  }
  return { request, actorRole, visit };
}

function openProposal(visit: Visit): { start: Date; by: string } | null {
  return visit.proposedStart === null || visit.proposedBy === null
    ? null
    : { start: wallClockToDate(visit.proposedStart), by: visit.proposedBy };
}

// A rescheduled visit keeps its length.
function endAfterMove(visit: Visit, start: Date): Date {
  const length =
    wallClockToDate(visit.scheduledEnd).getTime() -
    wallClockToDate(visit.scheduledStart).getTime();
  return new Date(start.getTime() + length);
}

function checkAction(
  action: RescheduleAction,
  request: Request,
  visit: Visit,
  actorUserId: string,
  newStart: Date | null
): { start: Date; by: string } | null {
  const proposal = openProposal(visit);
  assertRescheduleAction({
    action,
    requestStatus: request.status,
    visitStatus: visit.status,
    proposal,
    actorUserId,
    now: beirutNow(),
    visit: {
      start: wallClockToDate(visit.scheduledStart),
      end: wallClockToDate(visit.scheduledEnd),
    },
    newStart,
  });
  return proposal;
}

// Either party proposes a new start; the visit keeps its length. A customer's
// time must fit the provider's working hours; the provider may choose any.
// A time on the customer's own other booking (any provider) is refused here,
// as advice with no lock; the provider's overlaps, and the customer's again,
// are checked at accept under the locks.
export async function proposeReschedule(
  requestId: string,
  visitId: string,
  actorUserId: string,
  start: Date
): Promise<RequestDetails> {
  const { request, actorRole, visit } = await loadVisitForActor(
    requestId,
    visitId,
    actorUserId
  );
  checkAction(RESCHEDULE_ACTION.PROPOSE, request, visit, actorUserId, start);
  const end = endAfterMove(visit, start);
  if (
    actorRole === REQUEST_ACTOR_ROLE.CUSTOMER &&
    !fitsWorkingHours(await listAvailability([request.providerId]), start, end)
  ) {
    throw new ValidationError(
      "That time is outside the provider's working hours"
    );
  }

  await withTransaction(async (conn) => {
    await lockRequestFirst(conn, request.id);
    const clash = await findCustomerTimeConflict(
      conn,
      request.customerId,
      start,
      end,
      request.id
    );
    if (clash !== null) {
      throw customerClashRefusal(actorRole, clash);
    }
    const proposed = await proposeVisitStart(conn, {
      id: visit.id,
      requestId: request.id,
      proposedStart: start,
      proposedBy: actorUserId,
    });
    if (!proposed) {
      throw new ConflictError(CHANGED_CONCURRENTLY_MESSAGE);
    }
    await insertJobEvent(conn, {
      id: randomUUID(),
      requestId: request.id,
      actorUserId,
      eventType: JOB_EVENT_TYPE.VISIT_RESCHEDULE_PROPOSED,
      payload: {
        visitId: visit.id,
        proposedStart: formatWallClock(start),
      },
    });
  });

  return getRequestForActor(request.id, actorUserId);
}

// The other party accepts: the visit moves under the same provider lock and
// overlap check as quote acceptance, keeping its length, and must not land on
// the customer's own other booking (a proposal can be older than it). Locks:
// the request row, the customer, then the provider (CLAUDE.md
// "Double-booking", lock order).
export async function acceptReschedule(
  requestId: string,
  visitId: string,
  actorUserId: string
): Promise<RequestDetails> {
  const { request, actorRole, visit } = await loadVisitForActor(
    requestId,
    visitId,
    actorUserId
  );
  const proposal = checkAction(
    RESCHEDULE_ACTION.ACCEPT,
    request,
    visit,
    actorUserId,
    null
  );
  if (proposal === null || visit.proposedStart === null) {
    throw new Error("A reschedule was accepted with no open proposal");
  }
  const to = visit.proposedStart;
  const end = endAfterMove(visit, proposal.start);

  await withTransaction(async (conn) => {
    await lockRequestFirst(conn, request.id);
    await lockUserForUpdate(conn, request.customerId);
    await reserveSlot(conn, {
      providerId: request.providerId,
      start: proposal.start,
      end,
      excludeVisitId: visit.id,
      excludeRequestId: null,
    });
    const clash = await findCustomerTimeConflict(
      conn,
      request.customerId,
      proposal.start,
      end,
      request.id
    );
    if (clash !== null) {
      throw customerClashRefusal(actorRole, clash);
    }
    const moved = await moveVisitToProposedStart(conn, {
      id: visit.id,
      scheduledEnd: end,
      proposedStart: proposal.start,
      proposedBy: proposal.by,
    });
    if (!moved) {
      throw new ConflictError(CHANGED_CONCURRENTLY_MESSAGE);
    }
    await insertJobEvent(conn, {
      id: randomUUID(),
      requestId: request.id,
      actorUserId,
      eventType: JOB_EVENT_TYPE.VISIT_RESCHEDULED,
      payload: { visitId: visit.id, from: visit.scheduledStart, to },
    });
  });

  return getRequestForActor(request.id, actorUserId);
}

// Declined by the other party or withdrawn by the proposer: one guarded
// UPDATE closes the proposal and the visit stays where it was. The action
// (from the endpoint) is checked against the actor; the event records which
// one it was.
export async function closeReschedule(
  action: typeof RESCHEDULE_ACTION.DECLINE | typeof RESCHEDULE_ACTION.WITHDRAW,
  requestId: string,
  visitId: string,
  actorUserId: string
): Promise<RequestDetails> {
  const { request, visit } = await loadVisitForActor(
    requestId,
    visitId,
    actorUserId
  );
  const proposal = checkAction(action, request, visit, actorUserId, null);
  if (proposal === null || visit.proposedStart === null) {
    throw new Error("A reschedule was answered with no open proposal");
  }
  const proposedStart = visit.proposedStart;

  await withTransaction(async (conn) => {
    await lockRequestFirst(conn, request.id);
    const cleared = await clearVisitProposal(conn, {
      id: visit.id,
      proposedStart: proposal.start,
      proposedBy: proposal.by,
    });
    if (!cleared) {
      throw new ConflictError(CHANGED_CONCURRENTLY_MESSAGE);
    }
    await insertJobEvent(conn, {
      id: randomUUID(),
      requestId: request.id,
      actorUserId,
      eventType:
        proposal.by === actorUserId
          ? JOB_EVENT_TYPE.VISIT_RESCHEDULE_WITHDRAWN
          : JOB_EVENT_TYPE.VISIT_RESCHEDULE_DECLINED,
      payload: { visitId: visit.id, proposedStart },
    });
  });

  return getRequestForActor(request.id, actorUserId);
}

// The provider adds a follow-up visit to a job under way (a part to fetch, a
// second day). In one transaction the visit in progress is finished and the
// new one is booked under the same reserveSlot as quote acceptance. The
// request row is locked first, the same order as cancel: the visit and event
// inserts check their foreign keys with shared locks on that row, so taking it
// later could deadlock against a cancel. Working hours are not checked.
export async function addFollowUpVisit(
  requestId: string,
  actorUserId: string,
  start: Date,
  durationMinutes: number
): Promise<RequestDetails> {
  const { request, actorRole } = await loadRequestForActor(
    requestId,
    actorUserId
  );
  const visits = await findVisitsForRequest(request.id);
  assertCanAddFollowUp({
    requestStatus: request.status,
    actorRole,
    visitStatuses: visits.map((visit) => visit.status),
    start,
    now: beirutNow(),
  });
  const current = visits.find(
    (visit) => visit.status === VISIT_STATUS.IN_PROGRESS
  );
  if (!current) {
    throw new Error("A follow-up passed its check with no visit in progress");
  }
  const end = new Date(start.getTime() + durationMinutes * 60_000);
  const visitId = randomUUID();

  await withTransaction(async (conn) => {
    const status = await lockRequestForUpdate(conn, request.id);
    if (status !== REQUEST_STATUS.IN_PROGRESS) {
      throw new ConflictError(CHANGED_CONCURRENTLY_MESSAGE);
    }
    await reserveSlot(conn, {
      providerId: request.providerId,
      start,
      end,
      excludeVisitId: null,
      excludeRequestId: null,
    });
    const finished = await updateVisitStatus(conn, {
      id: current.id,
      fromStatus: VISIT_STATUS.IN_PROGRESS,
      toStatus: VISIT_STATUS.DONE,
      markActualStart: false,
    });
    if (!finished) {
      throw new ConflictError(CHANGED_CONCURRENTLY_MESSAGE);
    }
    await insertVisit(conn, {
      id: visitId,
      requestId: request.id,
      providerId: request.providerId,
      scheduledStart: start,
      scheduledEnd: end,
    });
    await insertJobEvent(conn, {
      id: randomUUID(),
      requestId: request.id,
      actorUserId,
      eventType: JOB_EVENT_TYPE.VISIT_ADDED,
      payload: {
        visitId,
        scheduledStart: formatWallClock(start),
        finishedVisitId: current.id,
      },
    });
  });

  return getRequestForActor(request.id, actorUserId);
}
