import { randomUUID } from "node:crypto";
import type { PoolConnection } from "mysql2/promise";
import { withTransaction } from "../../db/pool";
import {
  updateQuoteState,
  updateRevisedQuote,
  findAutoRejectCandidates,
  rejectIfUnquoted,
  findRequestById,
  type Request,
} from "../requests/requests.model";
import { lockProviderForUpdate } from "../providers/providers.model";
import { insertVisit } from "../visits/visits.model";
import {
  AUTO_REJECT_REASON,
  DEFAULT_VISIT_MINUTES,
} from "../../constants/booking";
import { insertJobEvent } from "../job-events/job-events.model";
import { wallClockToDate, beirutNow } from "../../lib/format-datetime";
import { JOB_EVENT_TYPE } from "../../constants/job-event-type";
import { PRICE_STATUS, type PriceStatus } from "../../constants/price-status";
import {
  REQUEST_STATUS,
  REQUEST_ACTOR_ROLE,
  type RequestActorRole,
} from "../../constants/request-status";
import {
  ConflictError,
  ForbiddenError,
  ValidationError,
  ERROR_CODE,
} from "../../constants/errors";
import { assertRequestTransition } from "../requests/request-state-machine";
import {
  assertQuoteMove,
  assertQuotePrice,
  quoteHoldWindow,
} from "./quote-rules";
import {
  assertProviderTimeFree,
  reserveSlot,
  slotHeld,
} from "../visits/slot-reservation";
import {
  loadRequestForActor,
  rereadRequest,
  CHANGED_CONCURRENTLY_MESSAGE,
} from "../requests/request-access";

// Quotes, in two modes that share these three endpoints (propose, accept,
// decline). Quote state lives in requests.price_status, never in the job
// status.
//
// - Before the job (pending): the provider proposes a price, which holds the
//   request's time and rejects the provider's overlapping requests that have
//   no quote out; the customer accepts it, which schedules the job and books
//   its first visit (reserveSlot), or declines it, which releases the time.
// - During the job (in_progress): the provider proposes a revised price with
//   a reason. It waits in revised_price while price keeps the agreed amount.
//   Accepting copies it into price; declining drops it. Either way
//   price_status returns to accepted.
//
// The allowed moves are quote-rules.ts; the job's own transitions are
// request-state-machine.ts.

// Loads the request and checks the move before anything is written. role is
// who may take the action at all, checked first so a wrong role is always a
// 403. targetFor gives the price_status the action moves to; while the job is
// in progress, answering a revision moves back to accepted whether the
// customer accepted or declined it.
async function loadForQuoteAction(
  requestId: string,
  actorUserId: string,
  role: RequestActorRole,
  targetFor: (request: Request) => PriceStatus
): Promise<{ request: Request; actorRole: RequestActorRole }> {
  const { request, actorRole } = await loadRequestForActor(
    requestId,
    actorUserId
  );
  const targetPriceStatus = targetFor(request);
  const move = `quote from '${request.priceStatus}' to '${targetPriceStatus}'`;
  if (actorRole !== role) {
    throw new ForbiddenError(`A ${actorRole} may not move a ${move}`);
  }
  if (
    request.status === REQUEST_STATUS.IN_PROGRESS &&
    targetPriceStatus === PRICE_STATUS.ACCEPTED &&
    request.revisedPrice === null
  ) {
    throw new ConflictError("No revised quote is waiting.");
  }
  assertQuoteMove(request.priceStatus, targetPriceStatus, request.status);
  return { request, actorRole };
}

async function applyQuoteState(
  conn: PoolConnection,
  request: Request,
  change: {
    toStatus: Request["status"];
    toPriceStatus: PriceStatus;
    newPrice: string | null;
    markResponded: boolean;
  }
): Promise<void> {
  const updated = await updateQuoteState(conn, {
    id: request.id,
    fromStatus: request.status,
    fromPriceStatus: request.priceStatus,
    fromPrice: request.price,
    ...change,
  });
  if (!updated) {
    throw new ConflictError(CHANGED_CONCURRENTLY_MESSAGE);
  }
}

async function applyRevision(
  conn: PoolConnection,
  request: Request,
  change: {
    toPriceStatus: PriceStatus;
    newRevisedPrice: string | null;
    copyRevisionToPrice: boolean;
  }
): Promise<void> {
  const updated = await updateRevisedQuote(conn, {
    id: request.id,
    status: request.status,
    fromPriceStatus: request.priceStatus,
    fromRevisedPrice: request.revisedPrice,
    ...change,
  });
  if (!updated) {
    throw new ConflictError(CHANGED_CONCURRENTLY_MESSAGE);
  }
}

// A first quote takes the request's time: every other pending request of
// this provider overlapping it with no quote out is rejected, each with its
// own event (actor: the provider). Runs under the provider lock, after the
// quote is saved, one row at a time in id order.
async function rejectUnquotedOverlaps(
  conn: PoolConnection,
  request: Request,
  hold: { start: Date; end: Date },
  actorUserId: string
): Promise<void> {
  const ids = await findAutoRejectCandidates(
    conn,
    request.providerId,
    hold.start,
    hold.end,
    request.id
  );
  for (const id of ids) {
    if (!(await rejectIfUnquoted(conn, id))) continue;
    await insertJobEvent(conn, {
      id: randomUUID(),
      requestId: id,
      actorUserId,
      eventType: JOB_EVENT_TYPE.REQUEST_AUTO_REJECTED,
      payload: {
        reason: AUTO_REJECT_REASON.SLOT_TAKEN,
        byRequestId: request.id,
      },
    });
  }
}

// A proposal while in progress is a revision: it needs a reason and waits in
// revised_price, leaving the agreed price in place.
function pendingRevision(request: Request): string {
  if (request.revisedPrice === null) {
    throw new Error("A proposed revision has no revised price");
  }
  return request.revisedPrice;
}

// A return visit's cap: its original job's final price, which never changes
// once that job is completed, so it is read without a lock. The link is
// permanent, so the cap applies whenever the return visit is quoted.
async function returnVisitCap(request: Request): Promise<string | null> {
  if (request.returnOfRequestId === null) return null;
  const original = await findRequestById(request.returnOfRequestId);
  if (original === null || original.price === null) {
    throw new Error("A return visit's original has no price");
  }
  return original.price;
}

export async function proposeQuote(
  requestId: string,
  actorUserId: string,
  price: string,
  reason: string | null
): Promise<Request> {
  const { request } = await loadForQuoteAction(
    requestId,
    actorUserId,
    REQUEST_ACTOR_ROLE.PROVIDER,
    () => PRICE_STATUS.PROPOSED
  );
  const revising = request.status === REQUEST_STATUS.IN_PROGRESS;
  if (revising !== (reason !== null)) {
    throw new ValidationError(
      revising
        ? "A revised quote needs a reason"
        : "A reason is only given for a revised quote"
    );
  }
  assertQuotePrice(price, await returnVisitCap(request));
  // A revision holds no time: the job already has its visit.
  const hold = revising
    ? null
    : quoteHoldWindow(
        {
          requestedStart:
            request.requestedStart === null
              ? null
              : wallClockToDate(request.requestedStart),
          estimatedDurationMinutes: request.estimatedDurationMinutes,
        },
        beirutNow()
      );

  await withTransaction(async (conn) => {
    if (reason === null) {
      // The provider lock before any plain read, then the request row.
      if (hold !== null) {
        await lockProviderForUpdate(conn, request.providerId);
        await assertProviderTimeFree(
          conn,
          {
            providerId: request.providerId,
            start: hold.start,
            end: hold.end,
            excludeVisitId: null,
            excludeRequestId: request.id,
          },
          slotHeld
        );
      }
      await applyQuoteState(conn, request, {
        toStatus: request.status,
        toPriceStatus: PRICE_STATUS.PROPOSED,
        newPrice: price,
        markResponded: true,
      });
      if (hold !== null) {
        await rejectUnquotedOverlaps(conn, request, hold, actorUserId);
      }
    } else {
      await applyRevision(conn, request, {
        toPriceStatus: PRICE_STATUS.PROPOSED,
        newRevisedPrice: price,
        copyRevisionToPrice: false,
      });
    }
    await insertJobEvent(conn, {
      id: randomUUID(),
      requestId: request.id,
      actorUserId,
      eventType: JOB_EVENT_TYPE.QUOTE_PROPOSED,
      payload: reason === null ? { price } : { revisedPrice: price, reason },
    });
  });

  return rereadRequest(request.id);
}

export async function declineQuote(
  requestId: string,
  actorUserId: string
): Promise<Request> {
  // Declining a revision keeps the agreed price: back to accepted.
  const { request } = await loadForQuoteAction(
    requestId,
    actorUserId,
    REQUEST_ACTOR_ROLE.CUSTOMER,
    (r) =>
      r.status === REQUEST_STATUS.IN_PROGRESS
        ? PRICE_STATUS.ACCEPTED
        : PRICE_STATUS.DECLINED
  );
  const declinedRevision =
    request.status === REQUEST_STATUS.IN_PROGRESS
      ? pendingRevision(request)
      : null;

  await withTransaction(async (conn) => {
    if (declinedRevision === null) {
      await applyQuoteState(conn, request, {
        toStatus: request.status,
        toPriceStatus: PRICE_STATUS.DECLINED,
        newPrice: null,
        markResponded: false,
      });
    } else {
      await applyRevision(conn, request, {
        toPriceStatus: PRICE_STATUS.ACCEPTED,
        newRevisedPrice: null,
        copyRevisionToPrice: false,
      });
    }
    await insertJobEvent(conn, {
      id: randomUUID(),
      requestId: request.id,
      actorUserId,
      eventType: JOB_EVENT_TYPE.QUOTE_DECLINED,
      payload:
        declinedRevision === null ? null : { declinedPrice: declinedRevision },
    });
  });

  return rereadRequest(request.id);
}

export async function acceptQuote(
  requestId: string,
  actorUserId: string
): Promise<Request> {
  const { request, actorRole } = await loadForQuoteAction(
    requestId,
    actorUserId,
    REQUEST_ACTOR_ROLE.CUSTOMER,
    () => PRICE_STATUS.ACCEPTED
  );
  if (request.status === REQUEST_STATUS.IN_PROGRESS) {
    const revisedPrice = pendingRevision(request);
    await withTransaction(async (conn) => {
      await applyRevision(conn, request, {
        toPriceStatus: PRICE_STATUS.ACCEPTED,
        newRevisedPrice: null,
        copyRevisionToPrice: true,
      });
      await insertJobEvent(conn, {
        id: randomUUID(),
        requestId: request.id,
        actorUserId,
        eventType: JOB_EVENT_TYPE.QUOTE_ACCEPTED,
        payload: { price: revisedPrice },
      });
    });
    return rereadRequest(request.id);
  }
  // Checked against the caller's actual role, not an assumed one: the request
  // state machine stays authoritative even if the quote rules change.
  assertRequestTransition(request.status, REQUEST_STATUS.SCHEDULED, actorRole);

  if (request.requestedStart === null) {
    throw new ConflictError(
      "requestedStart must be set on the request before a quote can be accepted"
    );
  }
  const price = request.price;
  if (price === null) {
    throw new Error("A proposed quote has no price");
  }

  const scheduledStart = wallClockToDate(request.requestedStart);
  if (scheduledStart <= beirutNow()) {
    throw new ConflictError(
      "The requested start time has passed; change the requested start and accept again",
      ERROR_CODE.REQUESTED_START_PASSED
    );
  }
  // COALESCE(estimated_duration_minutes, 60): a job nobody estimated gets the
  // default visit length.
  const visitMinutes =
    request.estimatedDurationMinutes ?? DEFAULT_VISIT_MINUTES;
  const scheduledEnd = new Date(
    scheduledStart.getTime() + visitMinutes * 60_000
  );

  await withTransaction(async (conn) => {
    await reserveSlot(conn, {
      providerId: request.providerId,
      start: scheduledStart,
      end: scheduledEnd,
      excludeVisitId: null,
      excludeRequestId: request.id,
    });
    await applyQuoteState(conn, request, {
      toStatus: REQUEST_STATUS.SCHEDULED,
      toPriceStatus: PRICE_STATUS.ACCEPTED,
      newPrice: null,
      markResponded: false,
    });
    await insertVisit(conn, {
      id: randomUUID(),
      requestId: request.id,
      providerId: request.providerId,
      scheduledStart,
      scheduledEnd,
    });
    await insertJobEvent(conn, {
      id: randomUUID(),
      requestId: request.id,
      actorUserId,
      eventType: JOB_EVENT_TYPE.QUOTE_ACCEPTED,
      payload: { price },
    });
  });

  return rereadRequest(request.id);
}
