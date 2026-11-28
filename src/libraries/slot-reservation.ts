import type { PoolConnection } from "mysql2/promise";
import { hasOverlappingVisit } from "../models-db/visits";
import { findCustomerTimeConflict } from "../models-db/requests";
import { lockProviderForUpdate } from "../models-db/providers";
import { lockUserForUpdate } from "../models-db/users";
import { OPEN_VISIT_STATUSES } from "../constants/visit-status";
import { DEFAULT_VISIT_MINUTES } from "../constants/booking";
import { ConflictError, ERROR_CODE } from "../constants/errors";

const OVERLAP_MESSAGE =
  "That time overlaps another booking with this provider. Please choose another time.";
const CUSTOMER_OVERLAP_MESSAGE =
  "You already have a booking at an overlapping time. Please choose another time.";

// The double-booking check (CLAUDE.md "Double-booking"). The provider lock is
// the transaction's first statement, so the overlap read sees every visit a
// competing booking committed before we got the lock. excludeVisitId: a visit
// being moved, which must not count as overlapping itself. overlapCode: left
// out (CONFLICT) by quote accept, reschedule accept and follow-up, where the
// client reads it as "this time was just taken"; only assertRequestTimeFree
// passes TIME_OVERLAP. Taking the provider lock again in a transaction that
// already holds it (after lockBookingParties) changes nothing.
export async function reserveSlot(
  conn: PoolConnection,
  input: {
    providerId: string;
    start: Date;
    end: Date;
    excludeVisitId: string | null;
  },
  overlapCode?: string
): Promise<void> {
  await lockProviderForUpdate(conn, input.providerId);
  if (
    await hasOverlappingVisit(
      conn,
      input.providerId,
      input.start,
      input.end,
      OPEN_VISIT_STATUSES,
      input.excludeVisitId
    )
  ) {
    throw new ConflictError(OVERLAP_MESSAGE, overlapCode);
  }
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
// clashing request's id so the client can open it), then the provider's open
// visits (TIME_OVERLAP). A request with no estimate counts as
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
  await reserveSlot(
    conn,
    { providerId: input.providerId, start, end, excludeVisitId: null },
    ERROR_CODE.TIME_OVERLAP
  );
}
