import type { PoolConnection } from "mysql2/promise";
import { hasOverlappingVisit } from "../models-db/visits";
import {
  findCustomerTimeConflict,
  hasOverlappingQuotedRequest,
} from "../models-db/requests";
import { lockProviderForUpdate } from "../models-db/providers";
import { lockUserForUpdate } from "../models-db/users";
import { OPEN_VISIT_STATUSES } from "../constants/visit-status";
import { DEFAULT_VISIT_MINUTES } from "../constants/booking";
import { ConflictError, ERROR_CODE } from "../constants/errors";

const OVERLAP_MESSAGE =
  "That time overlaps another booking with this provider. Please choose another time.";

// SLOT_HELD: the provider's time is held by an open visit or another quote.
export const slotHeld = () =>
  new ConflictError(
    "That time is held by another booking or quote with this provider. Please choose another time.",
    ERROR_CODE.SLOT_HELD
  );
const CUSTOMER_OVERLAP_MESSAGE =
  "You already have a booking at an overlapping time. Please choose another time.";

// What holds a provider's time (CLAUDE.md "Double-booking"): an open visit,
// or a pending request with a quote out. Plain reads: the caller holds the
// provider lock, so no booking or quote with this provider commits in
// between. exclude: the visit being moved, the request being quoted or
// accepted (its own quote does not hold time against itself). refusal: the
// 409 for the caller's client.
export async function assertProviderTimeFree(
  conn: PoolConnection,
  input: {
    providerId: string;
    start: Date;
    end: Date;
    excludeVisitId: string | null;
    excludeRequestId: string | null;
  },
  refusal: () => ConflictError
): Promise<void> {
  const held =
    (await hasOverlappingVisit(
      conn,
      input.providerId,
      input.start,
      input.end,
      OPEN_VISIT_STATUSES,
      input.excludeVisitId
    )) ||
    (await hasOverlappingQuotedRequest(
      conn,
      input.providerId,
      input.start,
      input.end,
      input.excludeRequestId
    ));
  if (held) {
    throw refusal();
  }
}

// The double-booking check for a visit: quote accept, reschedule accept and
// follow-up. The provider lock comes before the overlap reads, so they see
// every visit and quote a competing transaction committed before we got the
// lock. CONFLICT: the client reads it as "this time was just taken".
export async function reserveSlot(
  conn: PoolConnection,
  input: {
    providerId: string;
    start: Date;
    end: Date;
    excludeVisitId: string | null;
    excludeRequestId: string | null;
  }
): Promise<void> {
  await lockProviderForUpdate(conn, input.providerId);
  await assertProviderTimeFree(
    conn,
    input,
    () => new ConflictError(OVERLAP_MESSAGE)
  );
}

// The locks a customer's booking takes, in this order: the customer's user
// row, then the provider (CLAUDE.md "Double-booking", R7). The customer lock
// serializes one customer's bookings with different providers; the provider
// lock serializes every booking with that provider. Take them before the
// transaction's first plain read, then call assertRequestTimeFree.
export async function lockBookingParties(
  conn: PoolConnection,
  customerId: string,
  providerId: string
): Promise<void> {
  await lockUserForUpdate(conn, customerId);
  await lockProviderForUpdate(conn, providerId);
}

// The guard for a time a customer proposes for a pending request (creation and
// change of requested start), run after lockBookingParties. First the
// customer's own bookings with any provider (CUSTOMER_TIME_CONFLICT, with the
// clashing request's id so the client can open it), then what holds the
// provider's time: an open visit or another customer's quote (SLOT_HELD).
// Another customer's request with no quote out holds nothing. A request with no estimate counts as
// DEFAULT_VISIT_MINUTES; one booked before requestedStart was required has no
// time to check. excludeRequestId: the request being moved.
export async function assertRequestTimeFree(
  conn: PoolConnection,
  input: {
    customerId: string;
    providerId: string;
    requestedStart: Date | null;
    estimatedDurationMinutes: number | null;
    excludeRequestId: string | null;
  }
): Promise<void> {
  const start = input.requestedStart;
  if (start === null) return;
  const minutes = input.estimatedDurationMinutes ?? DEFAULT_VISIT_MINUTES;
  const end = new Date(start.getTime() + minutes * 60_000);
  const clash = await findCustomerTimeConflict(
    conn,
    input.customerId,
    start,
    end,
    input.excludeRequestId
  );
  if (clash !== null) {
    throw new ConflictError(
      CUSTOMER_OVERLAP_MESSAGE,
      ERROR_CODE.CUSTOMER_TIME_CONFLICT,
      { requestId: clash }
    );
  }
  await assertProviderTimeFree(
    conn,
    {
      providerId: input.providerId,
      start,
      end,
      excludeVisitId: null,
      excludeRequestId: input.excludeRequestId,
    },
    slotHeld
  );
}
