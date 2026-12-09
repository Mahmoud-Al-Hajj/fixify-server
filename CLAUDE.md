# Fixify — Server

## What this project is

The REST API behind Fixify, a mobile marketplace connecting customers in Lebanon with
local skilled service providers (electricians, plumbers, appliance technicians).

It is a university capstone project (CSC 299, Haigazian University), built to production
standards. The deliverable is a working, testable API — scope discipline matters more than
feature count.

**Two roles.** Customers describe a problem in a chat-style intake (text and photos),
review the AI diagnosis, pick one of the providers recommended for it (or search by
trade), book an appointment slot, accept or decline quotes, track jobs through their
visits, and review completed work. Providers manage the trades they offer, set weekly
working hours, read each incoming job as an issue card, confirm or edit the suggested
parts list, quote prices, and reject, schedule, and complete jobs. Both are rows in
`users`; a provider additionally has a `providers` row.

**Customer and provider never message each other through the app.** When the customer
needs to reach the other party, the client opens the phone dialer with their number
(`otherPartyPhone`, see Security). The intake "chat" is between the customer and the AI only.

**The central domain rule.** Every review is structurally tied to a completed job. A review
cannot exist without a request that reached `completed`, and each request is reviewable at
most once. This is enforced by the schema — a unique key and a `BEFORE INSERT` trigger —
not only by application code.

### Source of truth

`schema.sql` is authoritative for the data model. Read it before writing any query. Do not
reconstruct table shapes from this file, from `docs/archive/fixify.md`, or from memory —
those describe intent; the schema describes what exists.

Read `docs/ai-plan.md` before touching intake, analysis, or booking from a session.

All status values, service types, and other enum-like literals live in `src/constants/`.
Never inline a status string. The same lists are enforced by CHECK constraints in the
database (see "Schema and constraints" below); the constants file is what keeps the code
and the constraints in agreement.

### Folders

Code is grouped by domain under `src/modules/<domain>/`; inside a domain, the
file suffix names the layer.

| Layer                       | Where                                                   |
| --------------------------- | ------------------------------------------------------- |
| Middleware                  | `src/middlewares/`                                      |
| Routes                      | `src/modules/<domain>/<domain>.routes.ts`               |
| Input schemas (zod)         | `src/modules/<domain>/<domain>.schema.ts`               |
| Controllers                 | `src/modules/<domain>/<domain>.controller.ts`           |
| Services                    | `src/modules/<domain>/<domain>.service.ts`, `*-rules.ts` and the other plain modules in a domain |
| Model                       | `src/modules/<domain>/<domain>.model.ts`                |
| DB pool, transactions       | `src/db/pool.ts`                                        |
| Shared helpers              | `src/lib/` (wall-clock time, photo files, m4a, test env) |
| OpenAPI spec                | `src/openapi/`                                          |
| Config                      | `src/config/`                                           |
| Domain types, errors, enums | `src/constants/`                                        |

Domains: `auth`, `users`, `categories`, `districts`, `providers`, `intake` (with
`ai/`), `notifications`, `job-events`, `requests`, `quotes`, `visits`,
`request-items`, `request-photos`, `reviews`. Quotes, visits, items, photos and
reviews have no router of their own; their endpoints are on the requests router.
Services were once called libraries (`src/libraries/`); older documents use that name.

---

## The domain model

Seven concepts. Understand the relationships before touching any of them.

**Intake session — one problem the customer reported, before any job exists.** Owned by
the customer. Holds the AI status and the raw AI diagnosis (`ai_diagnosis`, JSON). Its
turns live in `intake_messages` (`sender` is `customer` or `ai`), and the images the
customer attached live in `intake_photos`, one row per image, linked to the message it
was sent with. A customer message may also carry one voice note (`audio_path`,
`audio_seconds`, migration 014; `docs/ai-plan.md` §4.4a). A session that never becomes a
job is still kept as the customer's history.

> Naming rule: **intake = before the job, request = the job.** The `intake_*` names are
> final; do not rename them.

**Request — the job.** One customer, one provider, one category. Carries the confirmed
description, service type, duration, address, chosen start time, price, and overall
status. `intake_session_id` links it to the conversation it came from — unique, so a
diagnosis becomes at most one job, and nullable, because a customer can still book
through plain category search with no intake at all. The request holds the values the
customer *confirmed*; the AI's original output stays on the intake session.

**Request item — one part or material the provider needs for the job.** Belongs to one
request. Rows are seeded from the AI's suggested parts list when the request is created
(`source = 'ai'`); the assigned provider may edit, add, or remove them from the issue
card, and any row the provider creates or edits is marked `source = 'provider'`. The list
keeps the provider's order in `sort_order` (every save rewrites it from the order sent);
read it `ORDER BY sort_order, id`, never by `created_at`, which ties within one insert.

**Visit — one time the provider shows up.** A request has zero or more visits. This split
is what makes rescheduling, follow-ups, revisits and multi-day work possible without
adding job statuses. The first visit is created when a quote is accepted. Later visits are
added only by the assigned provider as a follow-up while the job is `in_progress`
(`POST /requests/:id/visits`), which finishes the visit in progress in the same
transaction, so a job never has more than one open visit.

**Job event — an append-only record of every meaningful action.** Powers three features:
the booking timeline, the audit trail, and the notification feed. Never updated, never
deleted. Payloads never leave the server as stored: both reads use the public event view
in `modules/job-events/event-entries.ts` (`PUBLIC_DETAILS`, a whitelist per event type; `actor`
is a role, never a user id, and null when the account is gone or the server acted, as in
`request_expired`). `GET /requests/:id/timeline` is either party's history,
oldest first. `GET /notifications` is the newest 50 events on the user's requests made by
someone else, with `unreadCount`; unread means `created_at > users.notifications_read_at`
(NULL = all) and no `notification_reads` row for that user and event, one SQL expression for
both. `POST /notifications/:id/read` marks one event read (404 when it is not in the
caller's feed). `POST /notifications/read { readUpTo }` moves
`notifications_read_at` forward only, capped at MySQL's clock.

**Request photo — the provider's job photos: `before`, `after`, or `extra`.** `kind`
implies who uploaded it; there is no `uploaded_by` column. The customer's photos of the
problem are **not** request photos — they are `intake_photos`. Never save a customer
upload into `request_photos`, and never add a `kind` for it.

**Review — one per completed request.** Enforced in the schema.

### The issue card

The issue card is a read model, not a table. It is what either party of a request (the
customer or the assigned provider) sees for it, in one shape: the request's confirmed
description and diagnosis, the intake conversation and its photos (reached through `requests.intake_session_id`), and the current
`request_items`. The diagnosis carries `categoryId` (resolved by the server) and the card
says `isLate` when it arrived after booking. A provider can read an intake session only
through a request assigned to them — never directly by session id.

### Booking flow

```
intake session ──AI diagnosis──> recommended providers ──customer picks provider──>
suggested slots (deterministic) ──customer picks slot──> request created (PENDING)
```

The chosen slot is stored in `requests.requested_start`. **The time is held from the
moment the provider sends a quote**, not when the customer requests it and not only once
the customer accepts (decided 2026-11-28, `Fixify_booking_conflicts.md`). A provider's time
is held by a `pending` request with `price_status = 'proposed'` and a `requested_start`,
over `[requested_start, + COALESCE(estimated_duration_minutes, 60) min)`, or by an open
visit. A pending request with no quote out holds nothing: two customers may both request
10:00, and the provider picks one by quoting it.

- **Creating a request** and **changing its requested start** are refused with 409
  `CUSTOMER_TIME_CONFLICT` when the customer already has a pending request or an open
  visit at an overlapping time, with any provider (`error.details.requestId` is that
  request), and with 409 `SLOT_HELD` when the provider's time is held.
- **Quoting a pending request** (the first quote, or again after a decline) is refused
  with 409 `SLOT_HELD` when another hold overlaps it, and with 409 `REQUESTED_START_PASSED`
  when its time has passed. It rejects every other pending request of that provider at an
  overlapping time with no quote out (`none` or `declined`): a `request_auto_rejected`
  event each, actor the provider, public details `reason` only. A revised quote on an
  `in_progress` job holds nothing new.
- **Declining** releases the time; auto-rejected requests stay rejected and rebook. Every
  request response carries `rejectReason`: `SLOT_TAKEN` when a `request_auto_rejected`
  event exists for it, else null (a provider's reject included). Derived, no column.
- **Changing the requested start** (`POST /requests/:id/requested-start`, `pending` only):
  a future time that fits the provider's working hours for
  `COALESCE(estimated_duration_minutes, 60)` (400 otherwise), checked like a booking with
  the request itself excluded; the same time again is a no-op. A proposed quote is withdrawn
  (`price_status` `none`, `price` NULL), which releases its hold; the provider quotes
  again. The event records `quoteReset` and, when reset, `previousPrice`. It never rejects
  other requests; only a quote does.
- **Accepting the quote** inserts the first visit (its own hold is excluded); the visits
  unique key stays the guarantee (see "Double-booking"). 409 `CONFLICT` if the slot was
  taken anyway, 409 `REQUESTED_START_PASSED` if the time has passed.
- **Suggested slots** leave out every held time, and mark each slot with the caller's own
  overlapping booking (`conflictRequestId`; null on the provider's own slots).

"Add to calendar" is entirely client-side (the device calendar); the server exposes no
calendar or ICS endpoint.

### Request lifecycle

```
PENDING ──accept quote(C)──> SCHEDULED ──start(P)──> IN_PROGRESS ──complete(P)──> COMPLETED
   │                              │                        │                          │
   ├──reject(P)──> REJECTED       │                        │                    unlocks Review
   └──cancel(C)──> CANCELLED <────┴────────────────────────┘
                                  cancel (C or P)
```

Six statuses: `pending`, `scheduled`, `in_progress`, `completed`, `rejected`, `cancelled`.
The intake session is not part of this lifecycle — a request starts at `pending` when it
is created.

**Cancelling.** Every cancel carries a reason from the caller's role
(`CANCEL_REASONS_BY_ROLE`, `constants/cancel-reason.ts`): the customer `changed_plans`,
`found_someone_else`, `provider_no_show`, `other`; the provider `cannot_make_it`,
`customer_no_show`, `job_not_suitable`, `other`. A note (trimmed, at most 300) is required
with `other`. No column: the reason lives in the `request_cancelled` payload
`{ from, reason, note?, late? }`, all four public.

**The cancel window.** A `scheduled` job cannot be cancelled from `CANCEL_CUTOFF_HOURS` (3)
before its earliest open visit starts until that visit's `scheduled_end` (closed exactly at
the cutoff): 409 `CANCEL_WINDOW_CLOSED`, `details: { closesAt, reopensAt }`. Reason `other`
with a note still cancels, as a late cancel (`late: true`). Before the window, and after a
missed visit's end, the cancel is free; `pending` and `in_progress` jobs have no window. The
rule is pure (`modules/requests/cancel-rules.ts`, `now` passed in) and runs inside the cancel
transaction after `lockRequestForUpdate`, on the open visits read there, so a racing
reschedule accept (which locks the request row first) cannot slip past it. Inside the same
window no new time may be proposed for that visit (below). `GET /requests` and
`GET /requests/:id` carry `cancelWindow: { closesAt, reopensAt } | null` (`cancelWindowView`),
so the client compares times and keeps no 3-hour constant of its own.

**Return visits.** A booking may return to the customer's last job with the same
provider in the same category, to have it put right: the most recently completed one,
completed less than `RETURN_VISIT_WINDOW_HOURS` (24) ago, with no return visit to it
`pending`, `scheduled` or `in_progress` (no fallback to an older job). The rule is pure
(`pickReturnMatch`, `modules/requests/return-visit-rules.ts`). `GET /requests/return-match` asks it
before booking; `POST /requests` with `isReturnVisit: true` asks it again after
`lockBookingParties` and, on a match, sets `requests.return_of_request_id` (migration 013,
permanent); no match books a normal request without an error. The link shows as
`returnOfRequestId` on every request, `returnOf { requestId, price, completedAt }` on the
reads, and `returnOfRequestId` in the `request_created` payload (no separate event). A
return visit is not a follow-up visit (`POST /requests/:id/visits`): it is a new request.

A return visit is quoted free (`0`) or strictly below its original's final `price`, first
quote and revision alike (`assertQuotePrice`, `modules/quotes/quote-rules.ts`, integer cents from
the digits, never a float): 400 `RETURN_VISIT_PRICE`, `details: { cap }` otherwise. The cap
holds after the 24 hours (the link is permanent), and a chain only gets stricter: a cap of
`0.00` allows only `0`. A normal request is refused at `0` (400 `VALIDATION_FAILED`, checked
in the service, not the schema). A completed job priced `0.00` cannot be marked paid (409).
Turning down a return visit needs a reason (`REJECT_REASON`,
`constants/reject-reason.ts`: `not_related_to_my_work`, `cannot_come`, `other` with a note
of at most 300); a normal request takes no reason (400). The `request_rejected` payload is
`{ reason, note? }`, both public.

**Expiry.** A `pending` request whose `requested_start` passed more than 24 hours ago
(`PENDING_EXPIRY_HOURS`) is cancelled by the server: `expirePendingRequests`
(`modules/requests/requests.service.ts`), run from `server.ts` on start and then every 15 minutes. It is
the cancel transition with no actor: a `request_expired` event with no actor and no
payload, in both parties' feeds. There is no `expired` status. The 24 hours count from
`requested_start`, never from either party's last action, so no action keeps a dead request
alive. Each request is re-checked under its row lock (`lockExpiredPendingRequest`), so a
time the customer just moved forward is not expired. A request with no `requested_start`
never expires.

**Quote state is NOT a job status.** It lives in `requests.price_status`
(`none` → `proposed` → `accepted` | `declined`) and moves independently, because a revised
quote happens while the job is already `in_progress`. There is no `quoted` job status. Do
not add one — it would be a second source of truth for the same fact.

**Revised quotes.** While a job is `in_progress` the provider may propose a new price, with
a reason. It waits in `requests.revised_price`; meanwhile `price` keeps the agreed amount
and `price_status` is `proposed`. Accepting copies `revised_price` into `price` and clears
it; declining just clears it. Both return `price_status` to `accepted`. A job cannot be
completed while a revision is waiting (the completing UPDATE checks it). Cancelling
withdraws a waiting revision first; the agreed price stays. `chk_req_revision` (migration
005) allows `revised_price` only while `proposed` on an `in_progress` job. On a return
visit the revision has the same cap as the first quote. The agreed price
is always `requests.price`: never derive or restore a price from `job_events`, which are
an audit trail only.

### Visit lifecycle

```
SCHEDULED ─────────start(P)────────> IN_PROGRESS ──complete(P)──> DONE
   │  └──> EN_ROUTE ──────────────────────┘    │
   │          │                                │
   └──────────┴─────────── cancel ─────────────┴──> CANCELLED
```

Starting a job moves the visit straight from `SCHEDULED` to `IN_PROGRESS`. On a job already
`in_progress` (a follow-up is scheduled), start moves that next visit instead and writes
another `request_started` event with its `visitId`; the job status does not change. Either
start is refused (409 `CONFLICT`) more than 24 hours before the visit's `scheduled_start`
(`assertStartNotTooEarly`, `modules/visits/visit-rules.ts`); to start earlier the provider
proposes a new time. A late start is always allowed. `EN_ROUTE`
("On my way") is a Phase 4 addition to be layered on top of this later; nothing moves a
visit into it yet, and nothing is designed around it. Cancelling a request cancels every
visit that is not yet `DONE` or `CANCELLED`, which releases its slot (`active_slot`
becomes NULL).

A reschedule updates the visit row in place (`proposed_start` / `proposed_by`, then
confirmed by the other party). There is no `rescheduled` status — the history lives in
`job_events`. Either party proposes a new start for a `scheduled` visit while the job is
`scheduled` or `in_progress`; the other accepts or declines; the proposer can withdraw.
On a `scheduled` job, a propose inside the visit's cancel window (from 3 hours before its
start until its end) is a 409 `CANCEL_WINDOW_CLOSED`; answering an earlier proposal stays
allowed, and a job `in_progress` has no window.
One open proposal per visit (`chk_visits_proposal`, migration 006, which also limits it
to `scheduled` visits; starting or cancelling a visit clears it). A customer's time must
fit the provider's working hours (`fitsWorkingHours`); the provider's need not. Accepting
keeps the visit's length, refuses a time that has passed (409), and runs the same
`reserveSlot` as quote acceptance. Proposing and accepting also refuse a time on the
customer's own other booking, with any provider (`findCustomerTimeConflict`, this request
excluded): 409 `CUSTOMER_TIME_CONFLICT`, with `details.requestId` only when the customer is
acting (`customerClashRefusal`); the provider is told only that the customer has another
booking. Propose checks without a lock (advice); accept checks under the locks, so an older
proposal that has since become a clash is refused. A follow-up visit (provider-only) does
not check the customer. The rules are `assertRescheduleAction`
(`modules/visits/visit-rules.ts`).

Visits are the source of truth for appointment times. `requests.requested_start` keeps the
last time the customer chose before the quote was accepted and is not updated when the first
visit is rescheduled. A time change racing a quote accept can leave the visit at the old time;
once scheduled, the visit is the truth.

Every transition, on both request and visit, is validated server-side against the current
persisted state. The client's claim about current state is never trusted.

**Explicitly out of scope.** These were considered and rejected. Do not build, suggest, or
scaffold them, and do not reintroduce them as "while we're here" improvements:

- Payments, wallets, escrow, or any payment processing (price is a record of an
  agreement; settlement is cash, recorded via `paid_at`)
- Location or geospatial search or distance calculations (`providers.area` is a district
  name from a fixed list, and that is the whole feature). The request's map pin
  (`latitude`/`longitude`, migration 012) is stored and returned for directions only; no
  query filters, sorts or measures by it
- Provider verification / document upload
- Messaging between customer and provider in any form, real-time, or websockets (contact
  is a phone call placed by the client; the intake conversation is customer ↔ AI, stored
  as ordinary rows over ordinary REST)
- An in-app calendar, calendar sync, or ICS generation ("Add to calendar" writes to the
  device calendar on the client)
- Admin panel, admin routes, or an admin role
- Two-sided availability matching (the provider declares hours; the customer picks)
- Multi-provider bidding on one request
- A `notifications` table (the feed is derived from `job_events`; unread from
  `users.notifications_read_at` and `notification_reads`, which holds only read marks)
- Tags or a price range from the AI, in any form (cut from the diagnosis)
- An AI-ranked provider list (matching is a SQL query; see "AI")
- Invoicing or receipts as persisted documents

If a task appears to require one of these, stop and say so.

---

## Stack

| Concern    | Choice                                                                  |
| ---------- | ----------------------------------------------------------------------- |
| Runtime    | Node.js, TypeScript (strict)                                            |
| Framework  | Express.js                                                              |
| Database   | MySQL 9.1, InnoDB, accessed via `mysql2/promise`                        |
| Auth       | bcrypt password hashing, JWT sessions                                   |
| Validation | Schema validation at the edge, before any handler logic                 |
| AI         | Google Gemini API (free tier) — exactly one structured-JSON call: the intake diagnosis |

No ORM. Raw parameterised SQL in the model layer. This is deliberate — the schema is part
of the project's contribution and is not to be hidden behind an abstraction.

---

## Architecture — layers and dependency direction

```
HTTP
 │
 ▼
Middleware        helmet · cors · rate limiting · request logging
                  JWT verification · schema validation
 │
 ▼
Routes            path → middleware chain → controller. Nothing else.
 │
 ▼
Controllers       parse the validated request, call one service, map the
                  result to an HTTP response. No business logic.
 │
 ▼
Services          business rules, the request state machine, provider
                  matching, slot suggestions, authorisation decisions,
                  transaction boundaries. Knows nothing about HTTP.
 │
 ▼
Model             SQL only. Parameterised queries, row → domain mapping.
                  Knows nothing about business rules.
 │
 ▼
MySQL
```

**Dependencies point downward only.** A model never imports a service. A service never
imports Express types, never sees `req` or `res`, and never sets a status code. A
controller never writes SQL.

**The test:** if a service function cannot be called from a script with no HTTP server
running, the layering is wrong.

### What belongs where

| Put this                                                                   | Here                    |
| -------------------------------------------------------------------------- | ----------------------- |
| Route path, HTTP method, middleware chain                                  | Route                   |
| Reading validated input, choosing a status code, shaping the response body | Controller              |
| "Only the assigned provider may reject this request"                       | Service                 |
| "Only the assigned provider may edit this request's parts list"            | Service                 |
| "PENDING may go to SCHEDULED, REJECTED, or CANCELLED"                      | Service (state machine) |
| "Accepting a quote creates the first visit"                                | Service (transaction)   |
| "Creating a request from an intake seeds its parts list"                   | Service (transaction)   |
| Choosing which providers to recommend for a diagnosis                      | Service + Model (SQL)   |
| Suggesting slots from working hours minus held times (no AI)              | Service (`slot-rules`)  |
| Calling the Gemini API and parsing/validating its response                 | Dedicated AI module     |
| `SELECT ... WHERE id = ?`                                                  | Model                   |
| Unique constraint on `(request_id)` in reviews                             | Schema                  |
| Password hashing, JWT signing and verification                             | Dedicated auth module   |

---

## The four phases

**Every task runs through all four, in order. Phases 1 and 2 produce no file edits.**

### Phase 1 — Explore

- Read `schema.sql` for every table the task touches, before writing any query.
- Read the relevant files in `src/constants/` — never invent an enum value.
- Read the files you intend to change and the files they import.
- List what already exists — model functions, service functions, middleware — before
  proposing anything new.

On an empty or near-empty area of the codebase, the schema and the constants ARE the
exploration. "There was nothing to read" is not an acceptable Phase 1 output.

Output what you found. Not a plan yet.

### Phase 2 — Plan

- Files to create or modify, and what changes in each.
- The endpoint contract: method, path, auth requirement, request shape, response shape,
  and every error case with its status code.
- Which layer each piece of logic lands in, and why.
- Any SQL you intend to write, and whether it needs a transaction.
- Which `job_events` rows the operation writes, if any.
- Whether it calls the AI module, which of the two calls, and what happens when it fails.
- Any assumption, stated explicitly.

**For a step over ~100 lines, then stop and wait for confirmation.** For such a step, a
plan followed immediately by an implementation in the same turn has skipped the gate and
is wrong regardless of code quality. Smaller changes go on to Phase 3 without stopping
(see "Working rules").

### Phase 3 — Implement

Build exactly what was confirmed. No opportunistic refactors, no adjacent fixes. If
implementation reveals the plan was wrong, stop and return to Phase 2. One endpoint or one
module per pass.

### Phase 4 — Verify

- `npm run lint` passes: `tsc --noEmit` and `prettier --check .` (there is no
  separate linter).
- The exact request to send to exercise it, and the expected response.
- Which error paths were checked and which were not.

Never claim something works if it has not been run. "It compiles" and "it works" are
different claims.

---

## When to stop and ask

Stopping is correct behaviour, not failure. Stop when:

- A change would require a schema migration.
- Two reasonable interpretations of the requirement exist.
- The task appears to need something in the out-of-scope list.
- Existing code contradicts these rules and it is unclear which wins.
- A fix would require touching a layer outside the stated scope.
- A new status value, service type, or enum member seems necessary.
- A task would need a second AI call, or would make AI output final without a human
  confirming it.
- A task would expose a contact detail other than the phone number to the other party,
  or expose the phone number anywhere beyond what Security describes.

Do not resolve ambiguity by picking the likelier option. Ask focused questions with the
options laid out.

---

## SQL and data access

- **Parameterised queries only.** No string concatenation or template literals building SQL
  with values in them, ever, including for `LIMIT`, `ORDER BY`, and dynamic filters. Build
  dynamic clauses from a whitelist of known-safe fragments, never from request input.
- All SQL lives in the model layer. A `SELECT` outside a `*.model.ts` file or
  `src/db/pool.ts` is a bug.
- Never `SELECT *`. Name the columns, so a schema change surfaces at the call site.
- Multi-statement writes that must succeed or fail together run in a transaction, with the
  connection passed explicitly. Do not rely on ambient state.
- Models return mapped domain objects, not raw `RowDataPacket`. The shape of a database
  row does not leak upward.
- `password_hash`, `reset_token_hash`, and `reset_expires_at` are never selected into any
  object that can reach a response body.
- Every query filtered on a column in a hot path has an index. If you add such a query,
  say which index serves it.
- Not every id is a UUID. Most tables use `CHAR(36)` UUIDs; `intake_messages.id` and
  `intake_photos.id` are `BIGINT` auto-increment (so conversation turns keep a reliable
  order — order messages by `id`, not `created_at`). Type them accordingly.

### Time handling

- Every DATETIME holds **Beirut wall-clock time with no offset**. The one exception is
  `users.reset_expires_at`, a true UTC instant: written from `Date.now()` and compared
  with `UTC_TIMESTAMP(3)` in SQL, never with `NOW()`.
- Build booking times only with the existing helpers: `beirutNow()` for "now",
  `wallClockToDate()` for a value read from a column, and `Date.UTC(...)` from wall-clock
  digits for input (as `localDateTime` in `modules/requests/requests.schema.ts` does). Never
  `new Date()` or `new Date(string)` for a booking time — both depend on the machine's
  time zone.
- The pool sets `timezone: "Z"` and `dateStrings: true`. Writes encode a Date through its
  UTC getters, so a Date built with `Date.UTC` from Beirut digits stores exactly those
  digits. Reads return the raw string (normalised by `formatMysqlDateTime`), so the driver
  never shifts a value.
- Columns the database stamps itself (`created_at`, `updated_at`, `responded_at`,
  `completed_at`, `paid_at`, `visits.actual_start`) use `CURRENT_TIMESTAMP(3)` in
  MySQL's `SYSTEM` zone, which must be Beirut. The server checks this at startup and
  refuses to start otherwise.
- **API times are Beirut wall-clock with no offset** (e.g. `2026-09-29T08:00:00.000`).
  Clients must treat them as `Asia/Beirut` explicitly and never parse them with
  `new Date(string)`, which uses the device's zone and is wrong on a UTC emulator or a
  phone abroad. This includes the mobile "Add to calendar".
- DST is accepted as-is for the MVP: on the autumn change the 23:00 hour happens twice, and
  on the spring change the 00:00 hour does not exist. Wall-clock arithmetic stays
  self-consistent; a job spanning midnight on those nights is an hour off in real time.

### MySQL 9.1 specifics

- `JSON` is a native type, which mysql2 would return already parsed. The pool
  sets `jsonStrings: true`, so JSON columns come back as strings. Models parse
  them in one place when mapping the row; nothing above the model layer ever
  sees raw JSON text. MySQL stores JSON normalised: object keys may come back
  in a different order, values unchanged.
- Constraints are removed with `ALTER TABLE t DROP CONSTRAINT name` (MySQL
  8.0.19+; `DROP CHECK name` also works for a CHECK).
- Tables use `utf8mb4` with `COLLATE=utf8mb4_0900_ai_ci`, set on each table;
  id and hash columns are `ascii`.
- Migrations live in `migrations/NNN_description.sql` and are applied with the
  `mysql` client. `schema.sql` always describes the current full schema, so a
  fresh database is built from `schema.sql` alone (loaded into an existing
  `fixify` database; see the README); migrations bring an existing database up
  to date.
- Migration 009 (`notification_reads`) must be applied before deploying the code
  that reads it, or `GET /notifications` fails.
- Migrations 010 and 011 (`request_items.sort_order`) must both be applied before deploying
  the code that reads it, or every parts-list read and save fails. 011 keeps `DEFAULT 0`
  (010 drops it) so the previously deployed code, which inserts without the column,
  keeps working in between.
- Migration 012 (`requests.latitude`, `longitude`, `address_details`) must be applied
  before deploying the code that reads it, or every request read fails.
- Migration 013 (`requests.return_of_request_id`) must be applied before deploying the
  code that reads it, or every request read fails.
- Migration 014 (`intake_messages.audio_path`, `audio_seconds`) must be applied before
  deploying the code that reads it, or every intake message read fails (session reads,
  the issue card, analysis and booking from a session).


### Operations that require a transaction

These are not optional. Each writes to more than one table and must be atomic:

- **Creating a request from an intake session** — insert the `requests` row (with
  `intake_session_id`), insert the AI's suggested parts as `request_items` rows with
  `source = 'ai'`, insert a `job_events` row.
- **Saving the provider's parts list** — apply the inserts, updates, and deletes to
  `request_items`, insert a `job_events` row.
- **Accepting a quote** — update `requests.status` and `price_status`, insert the first
  `visits` row, insert a `job_events` row.
- **Completing a job** — update `requests.status` and `completed_at`, update the visit,
  insert a `job_events` row.
- **Any status transition** — the status update and its `job_events` row are one unit. A
  transition without its event breaks the timeline and the notification feed.

Recording an intake turn (a message plus its photos) is also one unit: the message row and
its `intake_photos` rows commit together.

### Double-booking

Two layers, both required:

1. **Overlap check under a lock.** Inside the accept-quote, accept-reschedule and
   add-follow-up transactions, the service takes `SELECT … FROM providers WHERE id = ? FOR
   UPDATE` (`lockProviderForUpdate`) before any plain read. Only then does it check what
   holds the provider's time (`assertProviderTimeFree`): an open visit overlapping the new
   `[start, end)` (a visit being moved is excluded) or a pending request with a quote out
   (the request being accepted is excluded), and insert or move the visit. All three go
   through `reserveSlot` (`modules/visits/slot-reservation.ts`). Every booking and every first quote for a provider takes the same lock
   first, so the check cannot race. No consistent (plain) read may come before the lock:
   InnoDB takes the snapshot at the first consistent read, so a read before the lock could
   miss a visit committed while waiting. A locking read such as `lockRequestForUpdate` may
   precede it (it reads the latest data and fixes no snapshot); add-follow-up and reschedule
   accept do exactly that, locking the request row first in the same order as cancel. An
   overlap maps to a `ConflictError` with code `CONFLICT` here (the client reads it at
   accept as "this time was just taken"); the creation-time guard and quoting use
   `SLOT_HELD`. This is the one approved exception to "no
   check-then-insert"; do not copy the pattern without the lock.
2. **Unique key.** `visits` has a unique key on `(provider_id, active_slot)`, where
   `active_slot` is a generated column that is `NULL` for cancelled and done visits
   (migration 008), so only open visits hold a slot. It catches
   identical start times even if a code path skips the check. Application code catches
   `ER_DUP_ENTRY` on that key and maps it to a `ConflictError` telling the customer the
   slot was taken.

Suggested slots (see `docs/ai-plan.md` §16.4) are only suggestions; they do not replace
either layer.

**Creation-time guard.** `createRequest`, `createRequestFromSession` and
`changeRequestedStart` take `lockBookingParties` (the customer's `users` row, then the
provider) before their first plain read, then call `assertRequestTimeFree`
(`modules/visits/slot-reservation.ts`): `findCustomerTimeConflict` (this customer's pending
requests and open visits, any provider; `CUSTOMER_TIME_CONFLICT` with the request's id),
then `assertProviderTimeFree` (`SLOT_HELD`). A request with no estimate counts 60 minutes;
the request being moved is excluded. Never retried by the server. The customer lock
serializes one customer's bookings with different providers; the provider lock
serializes every booking and quote for one provider.

**Quote hold.** `proposeQuote` on a pending request takes the provider lock, runs
`assertProviderTimeFree` (excluding itself), saves the quote, then rejects the
overlapping unquoted requests (`findAutoRejectCandidates`, then `rejectIfUnquoted` by
primary key, one row at a time in id order, never a range UPDATE) with an event each, all
in one transaction.

**Lock order.** Intake session → customer (`users`) → provider → request rows (the
request itself, then auto-reject candidates by id). Quote acceptance: provider → request.
Reschedule accept: request row → customer (`users`) → provider; add-follow-up: request
row → provider (the cancel order, see below). There is no cycle: the paths that lock the
customer or the provider first (create, retime, quote, quote accept) touch only `pending`
rows after them, and those that lock a request first lock only `scheduled` or
`in_progress` rows, so nothing holding a customer or provider lock ever waits on a row a
reschedule accept holds. One residual: a provider who is also some customer's customer has
one `users` row in both roles, and a `job_events` insert takes a shared foreign-key lock
on its actor's row, so a long chain of bookings and quotes across several accounts can
deadlock; InnoDB detects it and `withTransaction` maps it to 409.

**Deadlocks.** An INSERT into `visits` or `job_events` checks its foreign key with a shared
lock on the parent `requests` row, so a transaction that writes a visit before that insert
can deadlock with a cancel (request row, then visits). Take the request row first where a
transaction both locks visits and inserts children of the request. `withTransaction` maps
any remaining deadlock (1213, `ER_LOCK_DEADLOCK`) to a 409 `ConflictError`; the client
retries.

---

## Schema and constraints

Domain invariants belong in the database, enforced by constraints, not by application code
alone:

- Foreign keys with explicit `ON DELETE` behaviour. Deleting an intake session cascades to
  its messages and photos; deleting a request cascades to its `request_items`. An intake
  session referenced by a request cannot be deleted (no cascade on
  `requests.intake_session_id`).
- Unique key guaranteeing one review per request, plus the `trg_reviews_completed`
  trigger enforcing that the request is `completed`.
- Unique key guaranteeing one request per intake session (`uq_req_intake_session`).
- Unique key preventing double-booked visit slots.
- `NOT NULL` wherever the domain requires a value.

**CHECK constraints are not done.** `schema.sql` defines CHECKs for request status, service
type, `price_status`, price ranges, estimated duration (15–1440 minutes), visit status and
window, availability weekday and window, photo kinds, `intake_sessions.ai_status`,
`intake_messages.sender`, and `request_items` quantity, price, and source. An invalid
value is now rejected by the database with an error — which means a mismatch between
`src/constants/` and the schema surfaces as a runtime failure, not as bad data. Keep the
two in step: a new enum value is a constants change **and** a migration, never one
without the other. Still validate at the edge; a CHECK violation reaching the client as a
500 is a bug.

Schema changes go through a migration file, never a manual `ALTER` run by hand. Never edit
a migration that has already been applied — add a new one.

---

## AI

Exactly one AI call (the Gemini intake diagnosis); provider matching and slots are deterministic code.
All AI, matching and slot rules live in `docs/ai-plan.md` (§16 plus the sections it cites); read it before touching any of them.

---

## File uploads

Photos are stored outside the database; the table holds a URL reference only. There are
two photo tables, and they are not interchangeable:

- `intake_photos` — images the customer attaches to an intake message. Written only by the
  session's customer.
- `request_photos` — the provider's `before` / `after` / `extra` job photos. Written only
  by the assigned provider.

For both:

- Validate MIME type and size at the edge, before the handler runs. Do not trust the
  client-supplied content type alone.
- Never derive a storage path from a user-supplied filename.
- Cap the number of photos per message and per request.
- An upload endpoint verifies ownership of the parent (intake session or request) exactly
  like any other user-owned resource.

Voice notes follow the same rules: one per customer intake message, on
`intake_messages.audio_path` (never in a photo table), AAC .m4a checked by its bytes and
its length measured by the server (`lib/m4a.ts`), at most 3 per session, readable
only by the session's customer and the assigned provider (`docs/ai-plan.md` §4.4a).

---

## Security

- Passwords are bcrypt-hashed with an appropriate cost factor. Plaintext passwords never
  appear in logs, responses, error messages, or variables that outlive the hashing call.
- JWTs are verified in middleware, not per-route. The verified payload is attached to the
  request in one typed place.
- **Authentication and authorisation are separate.** Middleware answers "who is this".
  Services answer "may this user do this to this resource". Never infer ownership from a
  client-supplied id — load the row and check.
- Every endpoint that mutates or reads user-owned data verifies ownership against the
  authenticated user. A valid token is not authorisation.
- On a request, "owner" means the customer OR the assigned provider — and which one
  matters. A provider may reject; a customer may not. A customer may accept a quote; a
  provider may not. A customer may review; a provider may not. The assigned provider may
  edit the parts list; the customer may not. Check the role against the action, not just
  membership.
- An intake session belongs to its customer. A provider may read a session's messages and
  photos only through a request that is assigned to them; no endpoint returns a session
  to anyone else.
- Each party's phone number is returned to the other so the client can place the call:
  the provider's on the provider profile, and the other party's as `otherPartyPhone` on
  the request reads (list, detail, visit actions) (decided 2026-11-29). It is the only
  contact detail exposed across the two roles. Select it explicitly, never by returning
  the whole `users` row, and never on the base `Request`, which writes and bare
  responses pass around.
- Secrets come from environment variables via a single typed config module that fails
  loudly at startup if a required variable is missing. No `process.env` access scattered
  through the codebase, no fallback defaults for secrets. The one exception is AI: it is
  enabled only when both `GEMINI_API_KEY` and `GEMINI_MODEL` are set. If either is
  missing, the server starts with a warning and starting an analysis returns 503. There
  is no default model in code.
- `helmet`, `cors` with an explicit origin allowlist, and rate limiting on auth endpoints
  and on the endpoints that trigger the AI call.
- Login failures return the same generic message and comparable timing whether the email
  exists or not. Do not leak account existence.
- Password reset tokens are stored hashed, single-use, and time-limited.

---

## Validation and errors

- Every endpoint validates its input at the edge, before the controller runs. Controllers
  receive data already known to be well-formed and typed.
- Validation covers shape, type, range, and length — not just presence.
- Errors are typed domain errors thrown by services (`NotFoundError`, `ForbiddenError`,
  `ConflictError`, `InvalidTransitionError`), mapped to HTTP status codes in one central
  error-handling middleware. Services never choose status codes.
- Error responses have a consistent shape and never expose stack traces, SQL, driver
  messages, or internal paths.
- No empty catch blocks. No swallowed promises. No `catch (e) { console.log(e) }`.
- Log server-side with enough context to diagnose — request id, user id, operation. Never
  log secrets, tokens, passwords, or full request bodies containing them.

---

## Code quality

- TypeScript strict mode. No `any`, no `@ts-ignore`, no disabled lint rules. A type problem
  is a design problem to raise, not suppress.
- No `console.log` in committed code. Use the logger.
- Functions do one thing. A controller that is 80 lines is doing a service's job.
- Name things for what they mean in the domain (`rejectRequest`, not `updateStatus2`).
- No dead code, commented-out alternatives, TODO placeholders, or unused exports left
  behind.
- No premature abstraction. An interface with one implementation and one call site is
  noise. Extract when there is a second real case, not in anticipation of one.
- Async/await throughout. No mixed promise chains, no floating promises.

## Production standard

Every line written ships as-is.

- No temporary endpoints, debug routes, or hardcoded credentials.
- No mock data returned from a real handler. If data is unavailable, say so and ask.
- Do not add infrastructure that was not asked for: no analytics, no APM, no caching
  layer, no message queue. The one approved cache is the in-memory diagnosis cache
  (`docs/ai-plan.md` §12.5a). Production quality means the code is finished, not that it has
  more machinery.

Seed scripts are the one exception, and only under `scripts/`, never reachable from a
route. Demo data for the presentation belongs there.

The request state machine, the quote rules (`modules/quotes/quote-rules.ts`) and the
reschedule and early-start rules (`modules/visits/visit-rules.ts`) are expected to have unit tests, and so are
slot generation and `fitsWorkingHours` (`modules/providers/slot-rules.ts`), the search order
(`sortMatches`, `modules/providers/provider-ranking.ts`) and the booking-from-session derivations
(`deriveBookingFields`, `buildDescription`). Other test suites are added on request, not
by default.

---

## Definition of done

- [ ] Does only what was confirmed in Phase 2
- [ ] `npm run lint` passes (`tsc --noEmit` + `prettier --check .`)
- [ ] Every layer boundary respected — no SQL outside models, no HTTP types in services
- [ ] All input validated at the edge — including AI responses
- [ ] Ownership verified for every user-owned resource, against the correct role
- [ ] All SQL parameterised, no `SELECT *`
- [ ] Multi-table writes wrapped in a transaction
- [ ] Status transitions write their `job_events` row in the same transaction
- [ ] No enum value inlined as a string literal; constants match the CHECK constraints
- [ ] AI output never written as final truth; stored diagnosis is the validated output,
      values never edited
- [ ] Error paths return correct status codes with a consistent body
- [ ] No secrets, hashes, or tokens reachable from any response
- [ ] No `any`, no `console.log`, no dead or commented-out code
- [ ] Actually exercised with a real request, not only type-checked
- [ ] What was not verified is stated explicitly

---

## Working rules

- Prompt and model work is frozen at v9 (voice notes, 2026-12-01): no prompt changes or
  replay runs unless something breaks or the user asks (the prompt research, R1–R9, waits
  for the user's go-ahead).
- `docs/ai-plan.md` is the only plan. Doc changes are their own `docs:` commit (see
  "Commits").
- Estimate and stop for approval only for steps over ~100 lines. Smaller changes: build,
  show the diff, commit.
- Before claiming something exists or is done, prove it in the report with quoted output:
  `git show --stat`, a grep, or test output.
- Don't assume. If the code or the plan doesn't settle something, ask before building it.

---

## Git

- Never create, switch, merge or delete git branches unless the user explicitly asks in
  that message. Work on the current branch and report which one it is.

### Commits

From Fowler's "two hats", Beck's *Tidy First?* and Google's small-CL guidance. The
reasoning and sources: https://claude.ai/artifact/5L2qtXbGK8Jy1HFYfoo6WZ

- **One hat per commit.** `refactor:` changes structure only, with tests and smoke green
  before and after. `fix:` / `feat:` changes behaviour, and the message says what a client
  will notice. `docs:` changes documents only. Never mix them. When a task needs both, the
  refactor lands first in its own commit ("make the change easy, then make the easy
  change").
- **Small commits.** Aim for about 300 changed lines or fewer. A pure move or rename may be
  larger, and its message says it is one.
- **Judge a refactor by change, not by line count.** Does a typical change now touch one
  module? Is each new interface simpler than what it hides? A split adds imports and
  headers; report moved lines and net lines separately.
- **No wrapper unless it hides something.** A helper, wrapper or module must hide a rule, a
  query or an ordering, or serve a second real caller. Nothing that only forwards a call.

---

## Communication

- Short and direct. No preamble, no restating the request.
- Diffs for small changes; full files for large rewrites.
- State uncertainty as uncertainty. Do not present a guess as a fact.
- When a rule here conflicts with the request, name the conflict rather than silently
  choosing.
- Explain the reasoning behind non-obvious choices — especially layering and schema
  decisions. Why matters more than what.
- When a mistake is found, say what was wrong and why, not just the corrected version.
