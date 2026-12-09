import type {
  Pool,
  PoolConnection,
  ResultSetHeader,
  RowDataPacket,
} from "mysql2/promise";
import { pool, isDbError } from "../../db/pool";
import { formatMysqlDateTime } from "../../lib/format-datetime";
import {
  REQUEST_ACTOR_ROLE,
  REQUEST_STATUS,
  type RequestActorRole,
  type RequestStatus,
} from "../../constants/request-status";
import {
  AUTO_REJECT_REASON,
  DEFAULT_VISIT_MINUTES,
  type AutoRejectReason,
} from "../../constants/booking";
import { JOB_EVENT_TYPE } from "../../constants/job-event-type";
import { OPEN_VISIT_STATUSES } from "../../constants/visit-status";
import { ConflictError, ERROR_CODE } from "../../constants/errors";
import type { ServiceType } from "../../constants/service-type";
import { PRICE_STATUS, type PriceStatus } from "../../constants/price-status";

// Beirut wall-clock, no offset. See pool.ts for the schema-wide convention.
// No phone number lives here: the base Request is passed around by writes and
// bare responses. The other party's phone is part of RequestNames.
export interface Request {
  id: string;
  customerId: string;
  providerId: string;
  categoryId: number;
  intakeSessionId: string | null;
  // A return visit's original job (migration 013); null on a normal request.
  returnOfRequestId: string | null;
  serviceType: ServiceType | null;
  description: string;
  addressText: string;
  // The customer's map pin, both or neither. DECIMAL(9,6) read as a number:
  // unlike money it is never computed with, and six decimals round-trip
  // exactly through a double.
  latitude: number | null;
  longitude: number | null;
  addressDetails: string | null;
  requestedStart: string | null;
  estimatedDurationMinutes: number | null;
  isUrgent: boolean;
  status: RequestStatus;
  // DECIMAL comes back as a string from mysql2 (decimalNumbers is not set
  // in pool.ts) — deliberately not converted to number, since money must
  // never become a float. Format for display at the edge.
  price: string | null;
  // A revised quote awaiting the customer while the job is in progress.
  revisedPrice: string | null;
  priceStatus: PriceStatus;
  // SLOT_TAKEN when the provider's quote on another request rejected this one
  // (a request_auto_rejected event exists); null otherwise.
  rejectReason: AutoRejectReason | null;
  paidAt: string | null;
  createdAt: string;
  respondedAt: string | null;
  completedAt: string | null;
}

interface RequestRow extends RowDataPacket {
  id: string;
  customer_id: string;
  provider_id: string;
  category_id: number;
  intake_session_id: string | null;
  return_of_request_id: string | null;
  service_type: string | null;
  description: string;
  address_text: string;
  latitude: string | null;
  longitude: string | null;
  address_details: string | null;
  requested_start: string | null;
  estimated_duration_minutes: number | null;
  is_urgent: number;
  status: string;
  price: string | null;
  revised_price: string | null;
  price_status: string;
  auto_rejected: number;
  paid_at: string | null;
  created_at: string;
  responded_at: string | null;
  completed_at: string | null;
}

// auto_rejected takes the first parameter of every query that uses these
// columns (REQUEST_COLUMNS_PARAMS); served by idx_events_request_time.
// Qualified, so the reads can join a return visit's original (RETURN_OF_JOIN).
const REQUEST_COLUMNS = `
  requests.id, requests.customer_id, requests.provider_id,
  EXISTS (SELECT 1 FROM job_events e
          WHERE e.request_id = requests.id AND e.event_type = ?) AS auto_rejected,
  requests.category_id, requests.intake_session_id, requests.return_of_request_id,
  requests.service_type, requests.description, requests.address_text,
  requests.latitude, requests.longitude, requests.address_details,
  requests.requested_start, requests.estimated_duration_minutes,
  requests.is_urgent, requests.status, requests.price, requests.revised_price,
  requests.price_status, requests.paid_at, requests.created_at,
  requests.responded_at, requests.completed_at
`;

const REQUEST_COLUMNS_PARAMS = [JOB_EVENT_TYPE.REQUEST_AUTO_REJECTED];

function mapRow(row: RequestRow): Request {
  return {
    id: row.id,
    customerId: row.customer_id,
    providerId: row.provider_id,
    categoryId: row.category_id,
    intakeSessionId: row.intake_session_id,
    returnOfRequestId: row.return_of_request_id,
    serviceType: row.service_type as ServiceType | null,
    description: row.description,
    addressText: row.address_text,
    latitude: row.latitude === null ? null : Number(row.latitude),
    longitude: row.longitude === null ? null : Number(row.longitude),
    addressDetails: row.address_details,
    requestedStart: formatMysqlDateTime(row.requested_start),
    estimatedDurationMinutes: row.estimated_duration_minutes,
    isUrgent: Boolean(row.is_urgent),
    status: row.status as RequestStatus,
    price: row.price,
    revisedPrice: row.revised_price,
    priceStatus: row.price_status as PriceStatus,
    rejectReason: row.auto_rejected ? AUTO_REJECT_REASON.SLOT_TAKEN : null,
    paidAt: formatMysqlDateTime(row.paid_at),
    createdAt: formatMysqlDateTime(row.created_at),
    respondedAt: formatMysqlDateTime(row.responded_at),
    completedAt: formatMysqlDateTime(row.completed_at),
  };
}

// What the reads show a party about the request: the category's name and the
// other party's full name, the same values as the notification feed, and the
// other party's phone so the viewer's app can call them. No other contact
// detail. Plus, on a return visit, its original job: that job's final price
// and when it was completed (both parties see it).
export interface RequestNames {
  categoryName: string;
  otherPartyName: string;
  otherPartyPhone: string;
  returnOf: { requestId: string; price: string; completedAt: string } | null;
}

export type NamedRequest = Request & RequestNames;

interface RequestNamesRow extends RowDataPacket {
  category_name: string;
  other_name: string;
  other_phone: string;
  return_of_id: string | null;
  return_of_price: string | null;
  return_of_completed_at: string | null;
}

// A return visit's original, by primary key; NULL columns on a normal request.
const RETURN_OF_JOIN =
  "LEFT JOIN requests orig ON orig.id = requests.return_of_request_id";

// The other party's column for each viewer: the only strings put into the
// names SQL.
const OTHER_PARTY_COLUMN = {
  [REQUEST_ACTOR_ROLE.CUSTOMER]: "provider_id",
  [REQUEST_ACTOR_ROLE.PROVIDER]: "customer_id",
} as const;

// Both are looked up by primary key for each row.
const nameColumns = (viewer: RequestActorRole) => `
  (SELECT name FROM categories WHERE categories.id = requests.category_id) AS category_name,
  (SELECT full_name FROM users WHERE users.id = requests.${OTHER_PARTY_COLUMN[viewer]}) AS other_name,
  (SELECT phone FROM users WHERE users.id = requests.${OTHER_PARTY_COLUMN[viewer]}) AS other_phone,
  orig.id AS return_of_id, orig.price AS return_of_price,
  orig.completed_at AS return_of_completed_at
`;

function mapNames(row: RequestNamesRow): RequestNames {
  return {
    categoryName: row.category_name,
    otherPartyName: row.other_name,
    otherPartyPhone: row.other_phone,
    returnOf: mapReturnOf(row),
  };
}

// An original is always a completed job, which has a price.
function mapReturnOf(row: RequestNamesRow): RequestNames["returnOf"] {
  if (row.return_of_id === null) return null;
  if (row.return_of_price === null || row.return_of_completed_at === null) {
    throw new Error("A return visit's original has no price or completion");
  }
  return {
    requestId: row.return_of_id,
    price: row.return_of_price,
    completedAt: formatMysqlDateTime(row.return_of_completed_at),
  };
}

export interface InsertRequestInput {
  id: string;
  customerId: string;
  providerId: string;
  categoryId: number;
  intakeSessionId: string | null;
  returnOfRequestId: string | null;
  serviceType: ServiceType | null;
  description: string;
  addressText: string;
  latitude: number | null;
  longitude: number | null;
  addressDetails: string | null;
  // requestedStart is written through mysql2's write path, which is
  // unaffected by dateStrings and encodes using the Date's UTC getters
  // (timezone: "Z"). Build it with Date.UTC(...) so the stored digits are
  // the intended Beirut wall-clock time. A Date built from local
  // components will be shifted by the offset.
  requestedStart: Date | null;
  estimatedDurationMinutes: number | null;
  isUrgent: boolean;
}

const ONE_REQUEST_PER_SESSION_KEY = "uq_req_intake_session";

// The unique key backs the booking's under-lock check: a session becomes at
// most one request.
export async function insertRequest(
  conn: PoolConnection,
  input: InsertRequestInput
): Promise<void> {
  try {
    await conn.query(
      `INSERT INTO requests (
         id, customer_id, provider_id, category_id, intake_session_id,
         return_of_request_id, service_type, description, address_text,
         latitude, longitude, address_details, requested_start,
         estimated_duration_minutes, is_urgent
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.id,
        input.customerId,
        input.providerId,
        input.categoryId,
        input.intakeSessionId,
        input.returnOfRequestId,
        input.serviceType,
        input.description,
        input.addressText,
        input.latitude,
        input.longitude,
        input.addressDetails,
        input.requestedStart,
        input.estimatedDurationMinutes,
        input.isUrgent,
      ]
    );
  } catch (err) {
    if (isDbError(err, "ER_DUP_ENTRY", ONE_REQUEST_PER_SESSION_KEY)) {
      throw new ConflictError(
        "This problem has already been booked; describe a new one in a new session",
        ERROR_CODE.SESSION_ALREADY_BOOKED
      );
    }
    throw err;
  }
}

const UPDATE_STATUS_SQL = `UPDATE requests
   SET status = ?,
       responded_at = IF(?, COALESCE(responded_at, CURRENT_TIMESTAMP(3)), responded_at),
       completed_at = IF(?, CURRENT_TIMESTAMP(3), completed_at)
   WHERE id = ? AND status = ?
     -- requireNoRevision: only completion sets it, so a job never closes over an unanswered revised quote
     AND (? = 0 OR revised_price IS NULL)`;

export interface UpdateRequestStatusInput {
  id: string;
  fromStatus: RequestStatus;
  toStatus: RequestStatus;
  // Sets responded_at only if it is still NULL — it records the provider's
  // first response, so a later response never overwrites it.
  markResponded: boolean;
  markCompleted: boolean;
  requireNoRevision: boolean;
}

// Locks the request row for the rest of the transaction and returns its
// current status. Must be the transaction's first read (see "Double-booking"
// in CLAUDE.md for why).
export async function lockRequestForUpdate(
  conn: PoolConnection,
  id: string
): Promise<RequestStatus | null> {
  const [rows] = await conn.query<RequestRow[]>(
    `SELECT status FROM requests WHERE id = ? FOR UPDATE`,
    [id]
  );
  const row = rows[0];
  return row ? (row.status as RequestStatus) : null;
}

// Pending requests whose requested start is before the cutoff, oldest first.
// A request with no requested start (booked before it was required) never
// matches. No index serves it: it runs only in the expiry sweep, every few
// minutes and off any request path, so a scan of requests is accepted.
export async function findExpiredPendingRequestIds(
  cutoff: Date,
  limit: number
): Promise<string[]> {
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT id FROM requests
     WHERE status = ? AND requested_start < ?
     ORDER BY requested_start, id
     LIMIT ?`,
    [REQUEST_STATUS.PENDING, cutoff, limit]
  );
  return rows.map((row) => String(row.id));
}

// Locks the request row if it is still pending with its requested start
// before the cutoff; false when it no longer is (the customer moved the time,
// or another action moved the request). A locking read, so it sees the latest
// committed row and serialises with changeRequestedStart's guarded UPDATE.
export async function lockExpiredPendingRequest(
  conn: PoolConnection,
  id: string,
  cutoff: Date
): Promise<boolean> {
  const [rows] = await conn.query<RowDataPacket[]>(
    `SELECT id FROM requests
     WHERE id = ? AND status = ? AND requested_start < ?
     FOR UPDATE`,
    [id, REQUEST_STATUS.PENDING, cutoff]
  );
  return rows.length === 1;
}

// Optimistic concurrency: the row changes only if it is still in the status
// the caller validated against. Returns false when another writer moved it
// first, so the caller can fail instead of overwriting that transition.
export async function updateRequestStatus(
  conn: PoolConnection,
  input: UpdateRequestStatusInput
): Promise<boolean> {
  const [result] = await conn.query<ResultSetHeader>(UPDATE_STATUS_SQL, [
    input.toStatus,
    input.markResponded,
    input.markCompleted,
    input.id,
    input.fromStatus,
    input.requireNoRevision,
  ]);
  return result.affectedRows === 1;
}

// One guarded statement: it applies only if the request is still in the
// required status and not yet paid, so a concurrent mark-paid can't write
// paid_at twice. Returns false when the guard no longer matches.
export async function markRequestPaid(
  conn: PoolConnection,
  id: string,
  requiredStatus: RequestStatus
): Promise<boolean> {
  const [result] = await conn.query<ResultSetHeader>(
    `UPDATE requests SET paid_at = CURRENT_TIMESTAMP(3)
     WHERE id = ? AND status = ? AND paid_at IS NULL`,
    [id, requiredStatus]
  );
  return result.affectedRows === 1;
}

const UPDATE_QUOTE_STATE_SQL = `UPDATE requests
   SET status = ?,
       price_status = ?,
       price = COALESCE(?, price),
       responded_at = IF(?, COALESCE(responded_at, CURRENT_TIMESTAMP(3)), responded_at)
   WHERE id = ? AND status = ? AND price_status = ? AND price <=> ?`;

export interface UpdateQuoteStateInput {
  id: string;
  fromStatus: RequestStatus;
  toStatus: RequestStatus;
  fromPriceStatus: PriceStatus;
  toPriceStatus: PriceStatus;
  // The price the caller validated against. Part of the guard because
  // price_status alone can come back to the same value (proposed -> declined
  // -> proposed at a new price) between the caller's read and this write.
  fromPrice: string | null;
  // DECIMAL(10,2) as a string; null leaves the stored price unchanged.
  newPrice: string | null;
  markResponded: boolean;
}

// Same optimistic-concurrency contract as updateRequestStatus: returns false
// when the row no longer matches what the caller validated against.
export async function updateQuoteState(
  conn: PoolConnection,
  input: UpdateQuoteStateInput
): Promise<boolean> {
  const [result] = await conn.query<ResultSetHeader>(UPDATE_QUOTE_STATE_SQL, [
    input.toStatus,
    input.toPriceStatus,
    input.newPrice,
    input.markResponded,
    input.id,
    input.fromStatus,
    input.fromPriceStatus,
    input.fromPrice,
  ]);
  return result.affectedRows === 1;
}

// A revision move on an in-progress job. copyRevisionToPrice copies
// revised_price into price (the customer accepted it) before revised_price is
// overwritten; single-table SET assignments run left to right. Same
// optimistic guard as updateQuoteState: false when the row no longer matches.
export async function updateRevisedQuote(
  conn: PoolConnection,
  input: {
    id: string;
    status: RequestStatus;
    fromPriceStatus: PriceStatus;
    toPriceStatus: PriceStatus;
    fromRevisedPrice: string | null;
    newRevisedPrice: string | null;
    copyRevisionToPrice: boolean;
  }
): Promise<boolean> {
  const [result] = await conn.query<ResultSetHeader>(
    `UPDATE requests
     SET price_status = ?, price = IF(?, revised_price, price), revised_price = ?
     WHERE id = ? AND status = ? AND price_status = ? AND revised_price <=> ?`,
    [
      input.toPriceStatus,
      input.copyRevisionToPrice,
      input.newRevisedPrice,
      input.id,
      input.status,
      input.fromPriceStatus,
      input.fromRevisedPrice,
    ]
  );
  return result.affectedRows === 1;
}

// Drops a revised quote still waiting for the customer; the agreed price
// stays. A no-op when none is waiting. Runs before the status UPDATE that
// closes the job, because chk_req_revision is checked per statement.
export async function withdrawPendingRevision(
  conn: PoolConnection,
  id: string
): Promise<void> {
  await conn.query(
    `UPDATE requests SET price_status = ?, revised_price = NULL
     WHERE id = ? AND price_status = ? AND revised_price IS NOT NULL`,
    [PRICE_STATUS.ACCEPTED, id, PRICE_STATUS.PROPOSED]
  );
}

// The customer's new time for a job not yet scheduled, with the quote state
// it leaves (the caller resets a proposed quote). Same optimistic contract as
// updateRequestStatus: false when the request left the status, or its time or
// quote changed since the caller read it.
export async function updateRequestedStart(
  conn: PoolConnection,
  input: {
    id: string;
    status: RequestStatus;
    fromRequestedStart: Date | null;
    fromPriceStatus: PriceStatus;
    fromPrice: string | null;
    requestedStart: Date;
    priceStatus: PriceStatus;
    price: string | null;
  }
): Promise<boolean> {
  const [result] = await conn.query<ResultSetHeader>(
    `UPDATE requests SET requested_start = ?, price_status = ?, price = ?
     WHERE id = ? AND status = ? AND requested_start <=> ?
       AND price_status = ? AND price <=> ?`,
    [
      input.requestedStart,
      input.priceStatus,
      input.price,
      input.id,
      input.status,
      input.fromRequestedStart,
      input.fromPriceStatus,
      input.fromPrice,
    ]
  );
  return result.affectedRows === 1;
}

// The end of a pending request's time, [requested_start, end): a request
// nobody estimated counts DEFAULT_VISIT_MINUTES, as its visit would. Takes
// DEFAULT_VISIT_MINUTES as its one parameter. A request with no requested
// start has no time and never matches a comparison with it.
const REQUEST_END_SQL = `DATE_ADD(requested_start, INTERVAL COALESCE(estimated_duration_minutes, ?) MINUTE)`;

// One of this customer's own bookings, with any provider, whose time overlaps
// [start, end): a pending request, or an open visit of their request. Returns
// that request's id, or null. excludeRequestId is the request being moved.
// Run it after lockUserForUpdate on the customer. Served by
// idx_req_customer_status, then the fk_visits_request index for the visits.
export async function findCustomerTimeConflict(
  conn: PoolConnection,
  customerId: string,
  start: Date,
  end: Date,
  excludeRequestId: string | null
): Promise<string | null> {
  const [rows] = await conn.query<RowDataPacket[]>(
    `(SELECT id FROM requests
      WHERE customer_id = ? AND status = ?
        AND requested_start < ? AND ${REQUEST_END_SQL} > ?
        AND NOT (id <=> ?))
     UNION ALL
     (SELECT r.id FROM visits v JOIN requests r ON r.id = v.request_id
      WHERE r.customer_id = ? AND v.status IN (?)
        AND v.scheduled_start < ? AND v.scheduled_end > ?
        AND NOT (r.id <=> ?))
     LIMIT 1`,
    [
      customerId,
      REQUEST_STATUS.PENDING,
      end,
      DEFAULT_VISIT_MINUTES,
      start,
      excludeRequestId,
      customerId,
      OPEN_VISIT_STATUSES,
      end,
      start,
      excludeRequestId,
    ]
  );
  const row = rows[0];
  return row ? String(row.id) : null;
}

// Whether another pending request of this provider with a quote out
// (price_status proposed) overlaps [start, end): that quote holds the time.
// excludeRequestId: the request being quoted or accepted. Run it after
// lockProviderForUpdate. Served by idx_req_provider_status.
// The customer's own bookings, with any provider, whose time overlaps
// [from, to): pending requests and open visits, the same windows as
// findCustomerTimeConflict, so the slot marks and that 409 agree. A plain
// read with no lock: the marks are advisory, booking still runs the check.
// Beirut wall-clock strings. Served by idx_req_customer_status, then the
// fk_visits_request index for the visits.
export async function listCustomerBusyWindows(
  customerId: string,
  from: Date,
  to: Date
): Promise<Array<{ requestId: string; start: string; end: string }>> {
  const [rows] = await pool.query<RowDataPacket[]>(
    `(SELECT id AS request_id, requested_start AS start_at,
             ${REQUEST_END_SQL} AS end_at
      FROM requests
      WHERE customer_id = ? AND status = ?
        AND requested_start < ? AND ${REQUEST_END_SQL} > ?)
     UNION ALL
     (SELECT r.id, v.scheduled_start, v.scheduled_end
      FROM visits v JOIN requests r ON r.id = v.request_id
      WHERE r.customer_id = ? AND v.status IN (?)
        AND v.scheduled_start < ? AND v.scheduled_end > ?)`,
    [
      DEFAULT_VISIT_MINUTES,
      customerId,
      REQUEST_STATUS.PENDING,
      to,
      DEFAULT_VISIT_MINUTES,
      from,
      customerId,
      OPEN_VISIT_STATUSES,
      to,
      from,
    ]
  );
  return rows.map((row) => ({
    requestId: String(row.request_id),
    start: formatMysqlDateTime(String(row.start_at)),
    end: formatMysqlDateTime(String(row.end_at)),
  }));
}

export async function hasOverlappingQuotedRequest(
  conn: PoolConnection,
  providerId: string,
  start: Date,
  end: Date,
  excludeRequestId: string | null
): Promise<boolean> {
  const [rows] = await conn.query<RowDataPacket[]>(
    `SELECT 1 FROM requests
     WHERE provider_id = ? AND status = ? AND price_status = ?
       AND requested_start < ? AND ${REQUEST_END_SQL} > ?
       AND NOT (id <=> ?)
     LIMIT 1`,
    [
      providerId,
      REQUEST_STATUS.PENDING,
      PRICE_STATUS.PROPOSED,
      end,
      DEFAULT_VISIT_MINUTES,
      start,
      excludeRequestId,
    ]
  );
  return rows.length > 0;
}

// Quotes that never went out or were declined: the pending requests a new
// quote on an overlapping time rejects.
const UNQUOTED_PRICE_STATUSES = [PRICE_STATUS.NONE, PRICE_STATUS.DECLINED];

// This provider's pending requests with no quote out whose time overlaps
// [start, end), other than the request being quoted. A plain read: run it
// after lockProviderForUpdate, so no booking or quote with this provider can
// commit in between. Ordered by id, so concurrent writers lock rows in one
// order. Served by idx_req_provider_status.
export async function findAutoRejectCandidates(
  conn: PoolConnection,
  providerId: string,
  start: Date,
  end: Date,
  excludeRequestId: string
): Promise<string[]> {
  const [rows] = await conn.query<RowDataPacket[]>(
    `SELECT id FROM requests
     WHERE provider_id = ? AND status = ? AND price_status IN (?)
       AND requested_start < ? AND ${REQUEST_END_SQL} > ?
       AND id <> ?
     ORDER BY id`,
    [
      providerId,
      REQUEST_STATUS.PENDING,
      UNQUOTED_PRICE_STATUSES,
      end,
      DEFAULT_VISIT_MINUTES,
      start,
      excludeRequestId,
    ]
  );
  return rows.map((row) => String(row.id));
}

// Rejects one request by primary key if it is still pending with no quote
// out; one row per call, never a range UPDATE, so it locks no other row.
// false when it no longer qualifies (cancelled or expired meanwhile).
export async function rejectIfUnquoted(
  conn: PoolConnection,
  id: string
): Promise<boolean> {
  const [result] = await conn.query<ResultSetHeader>(
    `UPDATE requests
     SET status = ?, responded_at = COALESCE(responded_at, CURRENT_TIMESTAMP(3))
     WHERE id = ? AND status = ? AND price_status IN (?)`,
    [
      REQUEST_STATUS.REJECTED,
      id,
      REQUEST_STATUS.PENDING,
      UNQUOTED_PRICE_STATUSES,
    ]
  );
  return result.affectedRows === 1;
}

// The times held by these providers' quotes (pending, price_status proposed)
// that overlap [from, to), for the slot list. Beirut wall-clock strings.
// Served by idx_req_provider_status.
export async function listQuotedPendingForProviders(
  providerIds: readonly string[],
  from: Date,
  to: Date
): Promise<Array<{ providerId: string; start: string; end: string }>> {
  if (providerIds.length === 0) return [];
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT provider_id, requested_start, ${REQUEST_END_SQL} AS requested_end
     FROM requests
     WHERE provider_id IN (?) AND status = ? AND price_status = ?
       AND requested_start < ? AND ${REQUEST_END_SQL} > ?`,
    [
      DEFAULT_VISIT_MINUTES,
      providerIds,
      REQUEST_STATUS.PENDING,
      PRICE_STATUS.PROPOSED,
      to,
      DEFAULT_VISIT_MINUTES,
      from,
    ]
  );
  return rows.map((row) => ({
    providerId: String(row.provider_id),
    start: formatMysqlDateTime(String(row.requested_start)),
    end: formatMysqlDateTime(String(row.requested_end)),
  }));
}

export async function findRequestById(id: string): Promise<Request | null> {
  const [rows] = await pool.query<RequestRow[]>(
    `SELECT ${REQUEST_COLUMNS} FROM requests WHERE requests.id = ?`,
    [...REQUEST_COLUMNS_PARAMS, id]
  );
  const row = rows[0];
  return row ? mapRow(row) : null;
}

// The names for one request as the viewer sees them; null if it is gone.
export async function findRequestNames(
  id: string,
  viewer: RequestActorRole
): Promise<RequestNames | null> {
  const [rows] = await pool.query<RequestNamesRow[]>(
    `SELECT ${nameColumns(viewer)} FROM requests ${RETURN_OF_JOIN}
     WHERE requests.id = ?`,
    [id]
  );
  const row = rows[0];
  return row ? mapNames(row) : null;
}

type NamedRequestRow = RequestRow & RequestNamesRow;

export async function listRequestsForCustomer(
  customerId: string
): Promise<NamedRequest[]> {
  const [rows] = await pool.query<NamedRequestRow[]>(
    `SELECT ${REQUEST_COLUMNS}, ${nameColumns(REQUEST_ACTOR_ROLE.CUSTOMER)}
     FROM requests ${RETURN_OF_JOIN}
     WHERE requests.customer_id = ? ORDER BY requests.created_at DESC`,
    [...REQUEST_COLUMNS_PARAMS, customerId]
  );
  return rows.map((row) => ({ ...mapRow(row), ...mapNames(row) }));
}

export async function listRequestsForProvider(
  providerId: string
): Promise<NamedRequest[]> {
  const [rows] = await pool.query<NamedRequestRow[]>(
    `SELECT ${REQUEST_COLUMNS}, ${nameColumns(REQUEST_ACTOR_ROLE.PROVIDER)}
     FROM requests ${RETURN_OF_JOIN}
     WHERE requests.provider_id = ? ORDER BY requests.created_at DESC`,
    [...REQUEST_COLUMNS_PARAMS, providerId]
  );
  return rows.map((row) => ({ ...mapRow(row), ...mapNames(row) }));
}

// One of the customer's jobs with a provider, as the return-visit match
// (return-visit-rules.ts) reads it.
export interface ReturnVisitJob {
  id: string;
  categoryId: number;
  status: RequestStatus;
  price: string | null;
  completedAt: string | null;
  returnOfRequestId: string | null;
}

// Every job of this customer with this provider: the originals and the return
// visits to them. On the transaction's connection when booking, after the
// booking locks. Served by idx_req_customer_status (customer_id prefix).
export async function listJobsWithProvider(
  customerId: string,
  providerId: string,
  db: Pool | PoolConnection = pool
): Promise<ReturnVisitJob[]> {
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT id, category_id, status, price, completed_at, return_of_request_id
     FROM requests WHERE customer_id = ? AND provider_id = ?`,
    [customerId, providerId]
  );
  return rows.map((row) => ({
    id: String(row.id),
    categoryId: Number(row.category_id),
    status: row.status as RequestStatus,
    price: row.price === null ? null : String(row.price),
    completedAt:
      row.completed_at === null
        ? null
        : formatMysqlDateTime(String(row.completed_at)),
    returnOfRequestId:
      row.return_of_request_id === null
        ? null
        : String(row.return_of_request_id),
  }));
}
