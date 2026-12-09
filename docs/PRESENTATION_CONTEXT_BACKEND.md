# Fixify backend: presentation context

Snapshot taken 2026-11-23 on branch `dev` at `3fe4995` (working tree clean; `origin/dev` is
the same commit). Read-only: no code, schema or config was changed. The only database access
was `SELECT`s on the local `fixify` database (MySQL 9.1 on the development laptop). The
production database on the Oracle VM was **not** queried.

Status labels: **[DONE]** built and in the code; **[PARTIAL]** built but incomplete;
**[PLANNED]** named in code/docs but not built; **[UNKNOWN]** cannot be verified from the
repo or the local DB.

---

## 1. Stack and versions

| Concern | What is used | Evidence |
|---|---|---|
| Runtime | Node.js 22 (local `node -v` = v22.19.0) | `README.md` "Prerequisites" |
| Language | TypeScript 7.0.2, strict | `node_modules/typescript/package.json`; `tsconfig.json` |
| Framework | Express 5.2.1 | `node_modules/express/package.json` |
| Database | MySQL 9.1.0, InnoDB, `utf8mb4_0900_ai_ci` | `SELECT VERSION()` on local `fixify` → `9.1.0`; `schema.sql` |
| DB driver | `mysql2` 3.24.3 (promise API, raw parameterised SQL, no ORM) | `package.json`; `src/db/pool.ts:17-28` |
| Validation | `zod` 4.5.4 | `package.json`; `src/middlewares/validate.ts` |
| Auth | `bcrypt` ^6.0.0, `jsonwebtoken` ^9.0.3 | `package.json`; `src/modules/auth/password.ts`, `src/modules/auth/jwt.ts` |
| Uploads | `multer` ^2.4.0 (memory storage) | `src/middlewares/upload.ts` |
| Security middleware | `helmet` ^8.3.0, `cors` ^2.8.6, `express-rate-limit` ^8.7.0 | `src/app.ts:24-31`; `src/middlewares/rate-limit.ts` |
| Logging | `winston` ^3.19.0 (JSON in production, colourised text otherwise) | `src/config/logger.ts` |
| API docs | `swagger-ui-express` 5.0.1, spec built from the zod schemas | `src/openapi/docs.routes.ts`; `src/openapi/` |
| Config | `dotenv` ^17.4.2 | `src/config/env.ts` |
| Tests | Node's built-in `node:test` run through `tsx` (`npm test`) | `package.json` scripts |
| AI SDK | `@google/genai` **2.24.0** (pinned exactly) | `package.json`; `docs/ai-plan.md` §5.3 |
| AI provider | Google Gemini, **Interactions API**, `store: false` | `src/modules/intake/ai/gemini.ts:85-106` |
| AI model | Main `gemini-3.1-flash-lite`, fallback `gemini-3.5-flash-lite` (from env, no default in code) | `docs/ai-plan.md` §5.1; local `.env` `GEMINI_MODEL` / `GEMINI_FALLBACK_MODEL` hold these two values |

The model actually configured on the production VM is **[UNKNOWN]** from the repo (it lives in
that machine's `.env`). Each stored diagnosis records the model that answered in
`ai_diagnosis.model`, but the local `fixify` DB has no intake sessions, so this could not be
checked against data.

---

## 2. Architecture

### 2.1 Folder structure (2 levels, generated/vendor folders omitted)

```
fixify-server/
├── src/
│   ├── server.ts            startup checks, listen, expiry sweep
│   ├── app.ts               middleware pipeline and routers
│   ├── config/              env.ts (typed env, fails loudly), logger.ts
│   ├── constants/           enums matching the CHECK constraints, errors.ts
│   ├── middlewares/         authenticate, validate, upload, rate-limit, request-id, error-handler, not-found
│   ├── modules/<domain>/    one folder per domain, the layer in the file suffix:
│   │   ├── *.routes.ts      path → middleware → controller
│   │   ├── *.schema.ts      zod input schemas
│   │   ├── *.controller.ts  read validated input, call one service, shape response
│   │   ├── *.service.ts     service layer (business rules, transactions, authorisation)
│   │   ├── *.model.ts       SQL only, row → domain object
│   │   └── intake/ai/       Gemini call, prompt, diagnosis schema, cache, hedge
│   ├── db/                  mysql2 pool, withTransaction
│   ├── lib/                 shared helpers: wall-clock time, photo files, m4a, test env
│   ├── openapi/             OpenAPI spec (built from zod), served at /docs
│   └── types/               express.d.ts (req.id, req.user)
├── migrations/              001 … 012
├── scripts/                 seed-demo.sql, smoke.ts, replay-diagnosis.ts
├── fixtures/diagnosis/      AI test cases, photos, run results, sample responses
├── docs/                    ai-plan.md, archive/
├── uploads/                 stored photos (gitignored): intake/, request/
└── schema.sql               full current schema (authoritative)
```

Source: `README.md` "Layout"; `ls src/*`.

### 2.2 Request flow

```
 Client (mobile app / Swagger UI)
        │  HTTPS
        ▼
 Caddy reverse proxy (prod) ──► 127.0.0.1:3000          src/app.ts:18-20 (trust proxy "loopback")
        │
        ▼
 app.ts pipeline:  helmet → cors(allowlist) → requestId → express.json(100kb)
        │
        ▼
 Router (/auth, /requests, /intake-sessions, ...)
   authenticate (JWT)  →  rate limiter  →  multer upload  →  zod validate
        │
        ▼
 Controller  (src/modules/*/*.controller.ts)  picks status code, shapes JSON
        │
        ▼
 Service     (src/modules/*/*.service.ts)     rules, state machine, ownership, transactions
        │                 └──► modules/intake/ai/* ──► Gemini Interactions API
        │                 └──► uploads/ on disk (photos)
        ▼
 Model       (src/modules/*/*.model.ts)       parameterised SQL via mysql2 pool
        │
        ▼
 MySQL 9.1

 Any thrown DomainError ──► errorHandler (src/middlewares/error-handler.ts) ──► { error: { code, message } }
```

Dependencies point downward only (`README.md` "Layout"; `CLAUDE.md` "Architecture").
Example: `POST /requests/:id/quote/accept` → `modules/requests/requests.routes.ts:117-120` →
`modules/requests/requests.controller.ts` → `modules/quotes/quotes.service.ts` `acceptQuote` →
`modules/requests/requests.model.ts`, `modules/visits/visits.model.ts`,
`modules/job-events/job-events.model.ts`.

Startup (`src/server.ts:11-31`): DB reachable → MySQL clock is Beirut time → `categories`
table matches `CATEGORY_NAMES` → sweep analyses left `pending` by a previous run to `failed`
→ warn if AI not configured → listen → run the pending-request expiry sweep now and every
15 minutes.

---

## 3. Database

15 tables (14 in the local `fixify` DB; see the warning in 3.4). One trigger. 23 CHECK
constraints in `schema.sql`. Source: `schema.sql`.

### 3.1 Tables

| Table | Purpose | Key columns | FKs (ON DELETE) | Unique keys / indexes |
|---|---|---|---|---|
| `users` | every account | `id` CHAR(36), `full_name`, `email`, `phone`, `password_hash` CHAR(60), `avatar_url`, `push_token`, `reset_token_hash` CHAR(64), `reset_expires_at` (UTC), `notifications_read_at` | — | `uq_users_email` |
| `providers` | provider profile (1:1 with `users`) | `bio`, `years_experience`, `area` (district), `is_accepting` | `id` → users (CASCADE) | `idx_providers_area` |
| `categories` | 15 trades, seeded by `schema.sql` | `id` SMALLINT, `name` | — | `uq_categories_name` |
| `provider_categories` | trades a provider offers | PK (`provider_id`, `category_id`), `base_rate` **DECIMAL(10,2)** | provider (CASCADE), category | PK |
| `provider_availability` | weekly working hours | PK (`provider_id`, `weekday`, `start_time`), `end_time` | provider (CASCADE) | PK |
| `intake_sessions` | one reported problem before a job exists | `customer_id`, `ai_status`, `ai_diagnosis` **JSON**, `analysis_attempts` | customer → users (CASCADE) | `idx_is_customer_time` |
| `intake_messages` | chat turns (customer / ai) | `id` **BIGINT auto-increment**, `session_id`, `sender`, `body` | session (CASCADE) | — |
| `intake_photos` | customer's problem photos | `id` BIGINT, `message_id`, `url` | message (CASCADE) | — |
| `requests` | the job | `customer_id`, `provider_id`, `category_id`, `intake_session_id`, `service_type`, `description`, `address_text`, `latitude`/`longitude` **DECIMAL(9,6)**, `address_details`, `requested_start`, `estimated_duration_minutes`, `is_urgent`, `status`, `price` / `revised_price` **DECIMAL(10,2)**, `price_status`, `paid_at`, `responded_at`, `completed_at` | customer, provider, category, intake_session (all no cascade) | `uq_req_id_provider` (id, provider_id), `uq_req_intake_session`, `idx_req_provider_status`, `idx_req_customer_status` |
| `request_items` | parts list | `name`, `quantity`, `unit`, `estimated_unit_price` **DECIMAL(10,2)**, `source` (ai/provider), `sort_order` | request (CASCADE) | — |
| `visits` | each time the provider shows up | `status`, `scheduled_start`/`end`, `proposed_start`, `proposed_by`, `actual_start`, `active_slot` (generated, STORED) | (request_id, provider_id) → requests (CASCADE); proposed_by → users | `uq_visits_provider_active_slot`, `idx_visits_provider_time` |
| `job_events` | append-only audit / timeline / feed | `actor_user_id`, `event_type`, `payload` **JSON** | request (CASCADE), actor (SET NULL) | `idx_events_request_time` |
| `notification_reads` | per-event read marks (migration 009) | PK (`user_id`, `event_id`), `read_at` | user (CASCADE), event (CASCADE) | `idx_reads_event` |
| `request_photos` | provider's before/after/extra photos | `url`, `kind` | request (CASCADE) | `idx_photos_request_kind` |
| `reviews` | one per completed job | `request_id`, `rating`, `comment` | request (no cascade) | `uq_reviews_request` |

**JSON columns:** `intake_sessions.ai_diagnosis`, `job_events.payload`. The pool sets
`jsonStrings: true`; models parse them (`src/db/pool.ts:28`).

**DECIMAL money columns:** `provider_categories.base_rate`, `requests.price`,
`requests.revised_price`, `request_items.estimated_unit_price` — all DECIMAL(10,2), carried
through the API as strings (`PRICE` regex, `src/modules/requests/requests.schema.ts`).

**Notable structural rules**

- `visits.active_slot` = `scheduled_start` unless status is `cancelled` or `done` (then NULL);
  unique with `provider_id`, so only open visits hold a slot (`schema.sql` visits; migration
  008).
- `visits` FK on (`request_id`, `provider_id`) → `requests(id, provider_id)` forces a visit's
  provider to be the request's provider.
- `uq_req_intake_session`: a diagnosis becomes at most one job.
- `uq_reviews_request` + trigger: one review, only on a completed job.

### 3.2 Trigger

`trg_reviews_completed` BEFORE INSERT ON `reviews`: `SIGNAL SQLSTATE '45000'` unless the
request's status is `completed` (`schema.sql`, end of reviews section). The model maps the
signal and the duplicate key to domain errors (`src/modules/reviews/reviews.model.ts:44-72`).

### 3.3 CHECK constraints

All CHECKs in `schema.sql` are applied; **none are deferred** in the current schema. Present on
local `fixify` (from `information_schema.table_constraints`, filtered to `fixify`):
`chk_im_sender`, `chk_is_ai_status`, `chk_avail_weekday`, `chk_avail_window`,
`chk_pc_base_rate`, `chk_providers_area`, `chk_providers_years`, `chk_ri_price`,
`chk_ri_quantity`, `chk_ri_source`, `chk_photos_kind`, `chk_req_duration`, `chk_req_price`,
`chk_req_price_status`, `chk_req_revised_price`, `chk_req_revision`, `chk_req_service_type`,
`chk_req_status`, `chk_reviews_rating`, `chk_visits_proposal`, `chk_visits_status`,
`chk_visits_window` (22). `chk_req_pin` (migration 012) is missing locally (see 3.4).

History: CHECKs were once missing from databases created on MariaDB 10.4; migration 001
added them (`migrations/001_add_check_constraints.sql` header).

### 3.4 Row counts (local `fixify`, 2026-11-23 21:19 Beirut)

| Table | Rows |
|---|---|
| users | 8 |
| providers | 6 |
| categories | 15 |
| provider_categories | 8 |
| provider_availability | 19 |
| intake_sessions, intake_messages, intake_photos | 0 |
| requests, request_items, visits, job_events | 0 |
| request_photos, reviews | 0 |
| notification_reads | **table does not exist** |

These are exactly the seed (`scripts/seed-demo.sql`: 2 customers, 6 providers). Provider
areas: Beirut 5, Keserwan 1.

**Warning found while checking:** the local `fixify` DB is behind the code. Migration **009**
(`notification_reads`) and migration **012** (`latitude`, `longitude`, `address_details`,
`chk_req_pin`) are **not applied** (no table / no columns in `information_schema`). 008, 010
and 011 are applied. Per `CLAUDE.md` ("MySQL 9.1 specifics"), without 009 `GET /notifications`
fails and without 012 every request read fails. Production DB state is **[UNKNOWN]**.

---

## 4. Auth

| Item | Behaviour | Evidence |
|---|---|---|
| Register | `POST /auth/register` {fullName, email, phone, password, becomeProvider?}. Password 8–72 chars. One transaction inserts `users` and, if `becomeProvider`, `providers` + `provider_categories` (rates null). Duplicate email → 409. Returns 201 {user, token}. | `src/modules/auth/auth.schema.ts:5-17`; `src/modules/auth/auth.service.ts:41-99` |
| Login | Generic "Invalid email or password" (401) for both unknown email and wrong password; an unknown email is compared against a dummy bcrypt hash for comparable timing. | `src/modules/auth/auth.service.ts:24-27, 101-121` |
| Password hashing | bcrypt, cost from `BCRYPT_ROUNDS`, default 12. | `src/modules/auth/password.ts`; `src/config/env.ts:191` |
| JWT | `jsonwebtoken`, payload `{ sub: userId }` only, secret `JWT_SECRET`, lifetime `JWT_EXPIRES_IN` (default `7d`). Algorithm is the library default (HS256; not set explicitly). | `src/modules/auth/jwt.ts`; `src/config/env.ts:187-190` |
| Protected routes | `authenticate` middleware reads `Authorization: Bearer <token>`, verifies, sets `req.user = { id }`. Mounted router-wide on `/requests`, `/providers`, `/users`, `/intake-sessions`, `/notifications`. | `src/middlewares/authenticate.ts`; `src/modules/*/*.routes.ts` `Router.use(authenticate)` |
| Roles | **No role in the token.** A user is a provider if a `providers` row exists (`assertIsProvider`). On a request, the role (customer / provider) is resolved per request by comparing the caller with `customer_id` / `provider_id`; non-parties get 403. The state machine then checks the role against the action. | `src/modules/providers/providers.service.ts` `assertIsProvider`; `src/modules/requests/request-access.ts:23-50`; `src/modules/requests/request-state-machine.ts` |
| Change password | `POST /users/me/password`, wrong current password → 403 (not 401). Shares the auth rate limit. | `src/modules/users/users.routes.ts:23-27`; `src/openapi/users.ts:72` |
| Password reset | **[PARTIAL]** Token is 32 random bytes, stored as SHA-256, 30-minute TTL (UTC), single use. **No delivery channel**: `/auth/forgot-password` stores the hash but never sends the token anywhere, so a real user cannot complete a reset. | `src/modules/auth/auth.service.ts:24, 123-142` |

---

## 5. Full API list

47 endpoints under the API routers, plus `GET /health`, `GET /docs`, `GET /docs/openapi.json`.
Sources: `src/modules/*/*.routes.ts`, `src/app.ts:39-48`. Every API route is in the OpenAPI spec;
`src/openapi/openapi.test.ts` fails on an undocumented route and passed in this snapshot
(`npm test`: 287/287).

"Auth": **none** = public; **user** = any valid JWT; **C** = customer of that request /
session; **P** = provider (assigned provider for request routes); **C/P** = either party.
Role checks happen in the service layer.

### Public and account

| Method | Path | Auth | Purpose | Status |
|---|---|---|---|---|
| GET | `/health` | none | liveness, no DB | [DONE] |
| GET | `/categories` | none | list the 15 trades | [DONE] |
| GET | `/districts` | none | list the 26 districts | [DONE] |
| POST | `/auth/register` | none (rate-limited) | create customer or provider account | [DONE] |
| POST | `/auth/login` | none (rate-limited) | get a JWT | [DONE] |
| POST | `/auth/forgot-password` | none (rate-limited) | store a reset token hash | [PARTIAL] no delivery |
| POST | `/auth/reset-password` | none (rate-limited) | reset with a token | [PARTIAL] token unreachable |
| GET | `/users/me` | user | own profile | [DONE] |
| PATCH | `/users/me` | user | edit name / phone | [DONE] |
| POST | `/users/me/password` | user (rate-limited) | change password | [DONE] |

### Providers

| Method | Path | Auth | Purpose | Status |
|---|---|---|---|---|
| GET | `/providers?categoryId&area&durationMinutes&sort` | user | search / recommend providers for a trade (sort `rating`/`price`/`availability`) | [DONE] |
| GET | `/providers/:id` | user | profile: categories, rating, last 20 reviews, hours, phone | [DONE] |
| GET | `/providers/:id/slots?durationMinutes` | user | suggested booking slots | [DONE] |
| PATCH | `/providers/me` | P | edit bio, years, area, `isAccepting` | [DONE] |
| PUT | `/providers/me/categories` | P | replace trades + base rates | [DONE] |
| PUT | `/providers/me/availability` | P | replace weekly hours | [DONE] |

### Intake (AI)

| Method | Path | Auth | Purpose | Status |
|---|---|---|---|---|
| POST | `/intake-sessions` | user (becomes C) | multipart: first message + up to 5 photos; creates session (201) | [DONE] |
| POST | `/intake-sessions/:id/messages` | C | add a turn (text and/or photos) | [DONE] |
| POST | `/intake-sessions/:id/analysis` | C (10/h per user) | start the AI diagnosis; 202 `{aiStatus:"pending"}` | [DONE] |
| GET | `/intake-sessions/:id` | C | session, messages, diagnosis (poll target) | [DONE] |
| GET | `/intake-sessions/:id/photos/:photoId` | C or assigned P | serve an intake photo file | [DONE] |

### Requests (jobs)

| Method | Path | Auth | Purpose | Status |
|---|---|---|---|---|
| POST | `/requests` | user (becomes C) | book: from search (client describes job) or from an intake session (server derives fields) | [DONE] |
| GET | `/requests?role=customer\|provider` | user | own requests in that role | [DONE] |
| GET | `/requests/:id` | C/P | request + items + visits + revisionReason | [DONE] |
| GET | `/requests/:id/issue-card` | C/P | read model: description, diagnosis, intake conversation + photos, items | [DONE] |
| GET | `/requests/:id/timeline` | C/P | public job-event history, oldest first | [DONE] |
| POST | `/requests/:id/requested-start` | C | change the time of a pending request | [DONE] |
| POST | `/requests/:id/quote` | P | propose a price (pending) or a revised price with reason (in_progress) | [DONE] |
| POST | `/requests/:id/quote/accept` | C | accept quote → scheduled + first visit, or accept revision | [DONE] |
| POST | `/requests/:id/quote/decline` | C | decline quote or revision | [DONE] |
| POST | `/requests/:id/reject` | P | pending → rejected | [DONE] |
| POST | `/requests/:id/cancel` | C (pending) / C or P (scheduled, in_progress) | cancel; cancels open visits | [DONE] |
| POST | `/requests/:id/start` | P | scheduled → in_progress, or start the next follow-up visit | [DONE] |
| POST | `/requests/:id/complete` | P | in_progress → completed | [DONE] |
| POST | `/requests/:id/mark-paid` | P | record cash payment (`paid_at`) on a completed job | [DONE] |
| POST | `/requests/:id/review` | C | rate 1–5 + comment; completed jobs only | [DONE] |
| PUT | `/requests/:id/items` | P | replace the parts list | [DONE] |
| POST | `/requests/:id/visits` | P | add a follow-up visit (finishes the current one) | [DONE] |
| POST | `/requests/:id/visits/:visitId/reschedule` | C/P | propose a new start | [DONE] |
| POST | `/requests/:id/visits/:visitId/reschedule/accept` | the other party | accept proposal | [DONE] |
| POST | `/requests/:id/visits/:visitId/reschedule/decline` | the other party | decline proposal | [DONE] |
| POST | `/requests/:id/visits/:visitId/reschedule/withdraw` | proposer | withdraw proposal | [DONE] |
| POST | `/requests/:id/photos` | P | multipart job photos, `kind` before/after/extra | [DONE] |
| GET | `/requests/:id/photos` | C/P | list job photos | [DONE] |
| GET | `/requests/:id/photos/:photoId` | C/P | serve one job photo | [DONE] |

### Notifications

| Method | Path | Auth | Purpose | Status |
|---|---|---|---|---|
| GET | `/notifications` | user | newest 50 events by others on own requests + `unreadCount` | [DONE] |
| POST | `/notifications/read` | user | mark all read up to `readUpTo` | [DONE] |
| POST | `/notifications/:id/read` | user | mark one read | [DONE] |

Count by router: auth 4, categories 1, districts 1, users 3, providers 6, intake 5,
requests 24, notifications 3 = **47**.

---

## 6. AI intake flow, step by step

Design document: `docs/ai-plan.md`. Code: `src/modules/intake/intake.service.ts`,
`src/modules/intake/intake-analysis.ts`, `src/modules/intake/ai/*`.

1. **Customer starts a session.** `POST /intake-sessions` as `multipart/form-data`: optional
   text field `body` (1–2000 chars) and up to 5 files in `photos`. At least one of the two is
   required. (`src/modules/intake/intake.schema.ts`; `src/modules/intake/intake.service.ts:52-59`)
2. **Photo storage.** multer keeps files in memory (max 5 files, 5 MB each). The type is
   decided from magic bytes (JPEG `FF D8 FF`, PNG signature), never from the client's filename
   or content type (`src/middlewares/upload.ts`). Files are written to `uploads/intake/<uuid>.<ext>`
   (server-generated name), then one transaction inserts the `intake_messages` row and its
   `intake_photos` rows (relative path only). If the transaction fails, the files are deleted
   (`src/lib/photo-files.ts`; `src/modules/intake/intake.service.ts:52-75`). Cap: 20 photos per session
   (`intake.ts:43`).
3. **More turns.** `POST /intake-sessions/:id/messages`, refused (409) when the session is
   already booked or an analysis is running; checked under a row lock (`intake.ts` `lockSessionForTurn`).
4. **Start analysis.** `POST /intake-sessions/:id/analysis`. Checks: AI configured (else 503
   `AI_NOT_CONFIGURED`); session belongs to caller (else 404); at least one customer message has
   text (else 400 `SESSION_HAS_NO_TEXT`); a guarded UPDATE sets `ai_status='pending'` and
   increments `analysis_attempts`, refusing at 3 (429 `ANALYSIS_CAP_REACHED`) or if booked /
   already pending (409). Answers **202** and runs the call in the background in the same
   process (`src/modules/intake/intake-analysis.ts:65-127`). Rate limit: 10 started analyses per
   user per hour (`src/middlewares/rate-limit.ts:24-37`).
5. **Building the prompt.** System instruction (`src/modules/intake/ai/diagnosis-prompt.ts:39-174`,
   `PROMPT_VERSION = 8`) — summary:
   - Role: intake assistant for a home-services app in Lebanon; return one diagnosis as JSON.
   - Prompt-injection guard: customer messages are information, not instructions.
   - Category list: the 15 trades with hints, or null.
   - Lebanese glossary (ishtirak, EDL, disjoncteur, khazzan, sakhan, ghassale, rtoube, …).
   - Tie-break rules (damp vs. leak, window material, generator vs. house electrics, water heater).
   - Rules for multiple problems, service type, duration (15–1440, rounded to 15), confidence,
     urgency, safety note (only for present danger), observations (1–4 facts), missing info,
     title, explanation (to "you", no prices, no DIY repair), parts (≤10, no tools), photo
     contradictions, non-home problems, language (answer in English whatever the input
     language), bounding boxes.
   - Content (`buildContent`, same file :198-231): each customer message as
     `Customer message N:` followed by its photos inline (base64); earlier AI replies as
     `Earlier assistant note`. Only the newest 6 photos are sent (`intake-analysis.ts:52`).
6. **The call.** `client.interactions.create` with `response_format` = JSON with a hand-written
   JSON schema (`DIAGNOSIS_JSON_SCHEMA`), `thinking_level: "low"`, `max_output_tokens: 3072`,
   `store: false`, SDK retries disabled (`src/modules/intake/ai/gemini.ts:44-46, 96-118`).
7. **Hedge, timeout, cache.**
   - If the main model has not answered after **12 s**, or fails with anything other than a
     400, the fallback model starts; first valid answer wins, the other is aborted. Whole
     analysis times out at **45 s** (`src/modules/intake/ai/hedged-diagnose.ts:11-12, 66-126`).
   - In-memory response cache keyed on model + input: 24 h TTL, 500 entries; a second identical
     request while one is running shares it (`src/modules/intake/ai/diagnosis-cache.ts:10-11`;
     `intake-analysis.ts:194-241`).
8. **Validation.** Output → `JSON.parse` → zod `diagnosisSchema.safeParse`
   (`src/modules/intake/ai/gemini.ts:145-175`). Failure kinds: `rate_limited`, `provider_error`,
   `bad_request`, `blocked`, `invalid_output`, plus `timeout` / `crashed`
   (`src/modules/intake/ai/diagnosis-failure.ts`).
9. **Returned JSON shape (prompt v8)** (`src/modules/intake/ai/diagnosis-schema.ts:51-63`):

   | Field | Type |
   |---|---|
   | `observations` | 1–4 × `{ text ≤150, photoIndex: int\|null, box: [ymin,xmin,ymax,xmax] 0–1000 \| null }` |
   | `title` | string ≤120 |
   | `confidence` | `low` \| `medium` \| `high` |
   | `missingInfo` | `{ kind: photo\|detail, ask ≤100 }` \| null |
   | `category` | one of 15 names \| null |
   | `serviceType` | repair \| installation \| maintenance \| inspection \| other |
   | `durationMinutes` | int 15–1440 |
   | `explanation` | string ≤1000 |
   | `isUrgent` | boolean |
   | `safetyNote` | string ≤400 \| null |
   | `suggestedParts` | ≤10 × `{ name, quantity 1–99, unit\|null }` |

10. **Saving.** One transaction: guarded `UPDATE intake_sessions SET ai_status='done',
    ai_diagnosis=? WHERE ai_status='pending'` plus an `intake_messages` row with
    `sender='ai'` (explanation + missingInfo ask). If the session already settled (e.g. timed
    out), the late result is discarded (`intake-analysis.ts:142-173`). Stored envelope
    (`docs/ai-plan.md` §3.3):
    `{ model, promptVersion, completedAt, photoIds, diagnosis }`. Values are never edited.
11. **Failure.** Any failure sets `ai_status='failed'`; `ai_diagnosis` keeps its previous value
    (NULL on a first attempt). Logged with kind, models, HTTP status, zod issue paths; never the
    prompt, customer text or photos (`intake-analysis.ts:181-188, 313-360`). On restart,
    sessions left `pending` are marked failed (`src/server.ts:17-20`). The customer can retry
    (max 3 attempts) or pick a trade manually.
12. **Reading it.** Client polls `GET /intake-sessions/:id`. The diagnosis is returned only when
    `ai_status='done'`, re-validated on read, with two server-added fields: `categoryId`
    (resolved from the name) and `observationPhotos` (photo id + box per observation, null if
    the box is not drawable); `observations` is flattened to strings for older clients
    (`src/modules/intake/intake.service.ts` `toDiagnosisView`).
13. **Provider recommendation.** Not an AI call. The client calls
    `GET /providers?categoryId=<diagnosis.categoryId>&durationMinutes=<diagnosis.durationMinutes>`
    (optional `area`, `sort`). SQL selects accepting providers offering that category
    (`src/modules/providers/providers.model.ts:77-82`); the service adds rating summary, base rate and earliest
    suggested slot, then sorts deterministically: `rating` = rating then soonest slot; `price` =
    base rate, rating, slot; `availability` = slot, rating (`src/modules/providers/providers.service.ts`
    `listProvidersByCategory`; `src/modules/providers/provider-ranking.ts`).
14. **Booking from the session.** `POST /requests` with `intakeSessionId` (strict shape; sending
    serviceType/duration/description is a 400). Server locks the session, then the provider,
    builds the description from the customer's own messages, and — only if the diagnosis is
    `done` and the customer kept its category — copies serviceType, duration and seeds
    `request_items` from `suggestedParts` with `source='ai'`. Writes `request_created` with
    payload `{source:"intake", intakeSessionId, aiStatusAtBooking, usedDiagnosis, partsSeeded}`
    (`src/modules/requests/request-booking.ts:130-216`; `src/modules/requests/booking-from-session.ts`).

**Example diagnosis.** The local `fixify` DB holds **no** intake sessions (0 rows), so no
DB example exists. Below is a real model response saved from a `gemini-3.1-flash-lite` run on
prompt v8 (`fixtures/diagnosis/sample-response-v8.json`, committed in `f6ffb2f`; source
described in `docs/ai-plan.md` §14.8). It contains no personal data. In the DB it would sit
inside the envelope `{ model, promptVersion: 8, completedAt, photoIds: [...], diagnosis: … }`.

```json
{
  "observations": [
    { "text": "Water is leaking from the P-trap joint under the kitchen sink.",
      "photoIndex": 1, "box": [280, 286, 715, 597] }
  ],
  "title": "Leaking sink P-trap",
  "confidence": "high",
  "missingInfo": null,
  "category": "Plumber",
  "serviceType": "repair",
  "durationMinutes": 60,
  "explanation": "It appears the P-trap under your sink is leaking, likely due to a loose connection or a worn-out washer. The plumber will inspect the pipe, tighten the joints, or replace the P-trap if damaged. In the meantime, please avoid using the sink and place a bucket underneath to catch any remaining water.",
  "isUrgent": true,
  "safetyNote": null,
  "suggestedParts": [
    { "name": "P-trap kit", "quantity": 1, "unit": null },
    { "name": "Rubber washers", "quantity": 2, "unit": null },
    { "name": "Plumber's tape (Teflon)", "quantity": 1, "unit": null }
  ]
}
```

**Measured cost / latency** (`docs/ai-plan.md` §5.1, §14.7): about 2.1K input tokens (≈1.1K
per photo), ≈250 output, ≈110 thinking per diagnosis on 3.1 Flash-Lite; both models are on the
free tier. Replay runs: 31 cases ×2 per model; v8 passed on 3.5 Flash-Lite (52/52 answered)
and was accepted on 3.1 Flash-Lite with one `missingInfo` miss and one box miss.

---

## 7. Job lifecycle

### 7.1 Request status

Six statuses (`src/constants/request-status.ts`; `chk_req_status`). Allowed transitions and
actors (`src/modules/requests/request-state-machine.ts:13-39`):

```
                 accept quote (C)          start (P)                complete (P)
   PENDING ───────────────────────► SCHEDULED ─────────► IN_PROGRESS ───────────► COMPLETED
     │  │                               │                     │                      │
     │  └─ reject (P) ──► REJECTED      │                     │                 review (C)
     │                                  │ cancel (C or P)     │ cancel (C or P)  mark-paid (P)
     └─ cancel (C) ──────────────────►  CANCELLED ◄───────────┘
     └─ expiry (server, 24 h after requested_start) ──► CANCELLED  (event request_expired)
```

- An illegal pair → 409 `INVALID_TRANSITION`; a legal pair by the wrong role → 403.
- Every transition writes its `job_events` row in the same transaction
  (`src/modules/requests/requests.service.ts` `commitTransition`, :105).
- Cancelling cancels every visit not `done`/`cancelled` and withdraws a waiting revised price
  first (`requests.ts` `cancelSideEffects`, :156).
- **Expiry** [DONE]: pending requests whose `requested_start` is more than 24 h past are
  cancelled by the server every 15 min, up to 100 per run, each re-checked under its row lock
  (`src/constants/booking.ts`; `requests.ts:203-256`; `src/server.ts:29-48`).
- **Start** is refused more than 24 h before the visit's `scheduled_start`
  (`src/modules/visits/visit-rules.ts:141`).
- **Complete** requires exactly one visit `in_progress`, no other open visit, and no waiting
  revised quote (`requests.ts:355-404`).
- **Mark paid** is not a transition: provider only, completed only, once (`requests.ts:407-453`).

### 7.2 Price status (separate from job status)

`requests.price_status`: `none → proposed → accepted | declined`. Rules
(`src/modules/quotes/quote-rules.ts:11-41`):

```
 while PENDING:      none ──propose(P)──► proposed ──accept(C)──► accepted  (+ job → SCHEDULED, first visit)
                     declined ◄──decline(C)──┘
                     declined ──propose(P)──► proposed
 while IN_PROGRESS:  accepted ──propose revision(P, reason required)──► proposed
                        proposed ──accept(C)──► accepted   (revised_price copied into price)
                        proposed ──decline(C)─► accepted   (revised_price cleared, price kept)
```

- Revised price is held in `requests.revised_price`; `price` keeps the agreed amount
  (`src/modules/quotes/quotes.service.ts:133-226`). `chk_req_revision` allows `revised_price` only while
  `proposed` on an `in_progress` job (migration 005).
- Accepting a first quote, in one transaction: provider row lock + overlap check
  (`reserveSlot`), status → scheduled, price_status → accepted, insert first visit
  (`requested_start` + `COALESCE(estimated_duration, 60)` min), `quote_accepted` event
  (`quotes.ts:228-315`). A passed requested start → 409 `REQUESTED_START_PASSED`; a taken slot
  → 409 `CONFLICT`.
- "Additional work" is handled only as a revised price with a reason; extra parts go through
  `PUT /requests/:id/items` (editable while pending, scheduled, in_progress —
  `src/modules/request-items/request-items.service.ts:35-39`).

### 7.3 Visits

Statuses `scheduled`, `en_route`, `in_progress`, `done`, `cancelled`
(`src/constants/visit-status.ts`).

```
 SCHEDULED ──start(P)──► IN_PROGRESS ──complete(P) or add follow-up(P)──► DONE
     │                         │
     └──── cancel request ─────┴──► CANCELLED
 EN_ROUTE: allowed by the CHECK, but no endpoint moves a visit into it  [PLANNED]
```

- **0..n visits per job.** The first is created at quote acceptance.
- **Follow-up** [DONE]: `POST /requests/:id/visits` {start, durationMinutes}, provider only, job
  `in_progress`; finishes the in-progress visit and schedules the new one in one transaction,
  so a job never has more than one open visit; `visit_added` event
  (`src/modules/visits/visits.service.ts:265-333`). `POST /start` then starts the next visit.
- **Reschedule** [DONE]: either party proposes a new start for a `scheduled` visit (job
  scheduled or in_progress); the other accepts/declines; the proposer can withdraw. One open
  proposal per visit (`chk_visits_proposal`). A customer's proposed time must fit working
  hours; acceptance re-runs `reserveSlot` and keeps the visit length
  (`src/modules/visits/visit-rules.ts:52-111`; `src/modules/visits/visits.service.ts:111-263`).
- **Double-booking:** (1) `SELECT … FROM providers WHERE id=? FOR UPDATE` then an overlap
  check, in accept-quote, accept-reschedule and add-follow-up
  (`src/modules/visits/slot-reservation.ts:21-52`); (2) unique key
  `(provider_id, active_slot)`. Deadlocks (1213) → 409 (`src/db/pool.ts:57-75`).

### 7.4 job_events timeline

19 event types (`src/constants/job-event-type.ts`): request_created, request_rejected,
request_cancelled, request_expired, request_started, request_completed, request_paid,
requested_start_changed, quote_proposed, quote_accepted, quote_declined, review_created,
request_items_updated, visit_reschedule_proposed, visit_rescheduled, visit_reschedule_declined,
visit_reschedule_withdrawn, visit_added, photos_added.

Append-only. Payloads never leave the server raw: `PUBLIC_DETAILS` whitelists the fields per
type, `actor` is a role (customer/provider) or null, never a user id
(`src/modules/job-events/event-entries.ts:13-40`). Served by `GET /requests/:id/timeline` and
`GET /notifications`.

---

## 8. Availability and slots

**Storage.** `provider_availability` rows: `weekday` 0–6 (0 = Sunday), `start_time`,
`end_time` (TIME); several windows per day allowed. `PUT /providers/me/availability` replaces
the whole set (max 21 windows, `HH:MM`, end > start, no overlap on the same weekday) in a
transaction under the provider row lock (`src/modules/providers/providers.schema.ts`;
`src/modules/providers/providers.service.ts` `replaceOwnAvailability`).

**Slot computation** — pure functions, no AI, no I/O (`src/modules/providers/slot-rules.ts`):

1. `earliest = now + 120 min` (notice).
2. For each of the next **7 days**: that weekday's windows, trimmed to start no earlier than
   `earliest`, minus each time the provider has held (`subtract`): an **open** visit, or a
   **pending request with a quote out** (`requested_start` + `COALESCE(estimated_duration_minutes, 60)`),
   keeping pieces at least `durationMinutes` long (`computeFreeWindows`, :32-66).
3. Within each free window, candidate starts on a **30-minute grid** where `start + duration`
   still fits; every such start, no per-day or total cap, earliest first (`proposeSlots`, :107-131).
4. Duration = `durationMinutes` query param (default 60, 15–1440).

All arithmetic is on Beirut wall-clock values built with `Date.UTC`, so DST never shifts a
step (comment at `slot-rules.ts:3-4`). `fitsWorkingHours` (:113-129) checks a customer's own
time (booking change, reschedule proposal). Slots are suggestions only; booking re-checks under
the lock. Unit-tested in `slot-rules.test.ts` (14 tests).

---

## 9. Other features

| Feature | Status | Details / evidence |
|---|---|---|
| Intake photos | [DONE] | Customer only; ≤5 per turn, ≤20 per session, 5 MB, JPEG/PNG; stored under `uploads/intake/`; readable by the customer and the assigned provider (`src/modules/intake/intake.service.ts:236-250`). |
| Request (job) photos | [DONE] | Assigned provider only; `kind` before/after/extra; allowed while scheduled, in_progress, completed; ≤30 per request; `photos_added` event; either party can list/view (`src/modules/request-photos/request-photos.service.ts:33-122`). |
| Parts list (`request_items`) | [DONE] | Seeded from AI parts at booking (`source='ai'`); provider replaces the whole list with `PUT /requests/:id/items` (≤50 items, ids kept/updated, missing ones removed, `source='provider'` on create/edit, `sort_order` from the order sent); `request_items_updated` event (`src/modules/request-items/request-items.service.ts`). |
| Issue card | [DONE] | `GET /requests/:id/issue-card`, same shape for both parties; `isLate` when the diagnosis finished after booking (`src/modules/requests/request-reads.ts:126`). |
| Reviews | [DONE] | Customer only; 1–5 + optional comment; `uq_reviews_request` + `trg_reviews_completed`; `review_created` event; provider profile shows average, count and last 20 (`src/modules/reviews/reviews.service.ts`; `src/modules/providers/providers.service.ts`). |
| Notification feed | [DONE] | Derived from `job_events` (no notifications table): newest 50 events on the user's requests by someone else; unread = after `users.notifications_read_at` and no `notification_reads` row; mark-all only moves forward (`src/modules/notifications/notifications.service.ts`). No push delivery. Needs migration 009 (missing on local `fixify`). |
| Push notifications | [PLANNED/unused] | `users.push_token` exists in the schema but no code reads or writes it (grep of `src/`). |
| Map pin | [DONE] | `requests.latitude`/`longitude` DECIMAL(9,6) + `address_details` (migration 012); both or neither; must be inside a Lebanon box at the edge (`PIN_BOUNDS`, `src/constants/booking.ts`). Stored and returned for directions only; no geo queries. Missing on local `fixify`. |
| AI bounding boxes | [DONE] server side | Prompt v8: each observation has `photoIndex` + `box`; served as `observationPhotos` `{photoId, box}` or null for undrawable boxes (`src/modules/intake/ai/diagnosis-schema.ts:77-110`; commit `f6ffb2f`). Client rendering is outside this repo [UNKNOWN]. |
| WhatsApp share | **Not in the server** | No server code mentions it (grep for `whatsapp` in `src/`: no results). If it exists, it is client-only [UNKNOWN]. |
| Provider districts | [DONE] | 26 districts, `GET /districts`, `chk_providers_area` (migration 007). |
| Base rates / price sort | [DONE] | `provider_categories.base_rate`; `sort=price` on search. |
| Change requested start | [DONE] | `POST /requests/:id/requested-start`, customer, pending only; must fit working hours. |
| Phone to the other party | [DONE] | Each party gets the other's phone as `otherPartyPhone` on the request list, detail and visit actions; the provider profile carries the provider's. The base `Request` holds no phone. |
| Avatar | [PARTIAL] | `users.avatar_url` is read and returned, but there is no upload/set endpoint. |
| Visit "on my way" (`en_route`) | [PLANNED] | Status exists in constants and CHECK; no transition into it. |
| "Add to calendar" | client-only by design | No server endpoint (`CLAUDE.md` booking flow). |

---

## 10. Security and validation

| Area | Implementation | Evidence |
|---|---|---|
| Input validation | zod at the edge for body, query and params before the controller; strict objects on filters and partial updates so misspelled fields are 400 | `src/middlewares/validate.ts`; `src/modules/*/*.schema.ts` |
| Dates | Beirut wall-clock strings, round-trip checked (rejects Feb 30, 24:00, offsets) | `src/modules/requests/requests.schema.ts` `localDateTime` |
| Money | DECIMAL as strings, regex `^\d{1,8}(\.\d{1,2})?$`, never parsed to float for storage | `requests.schema.ts` `PRICE` |
| JSON body limit | 100 kb; oversized → 413 `PAYLOAD_TOO_LARGE` | `src/app.ts:33`; `error-handler.ts:44-63` |
| File uploads | memory storage, ≤5 files, ≤5 MB each, only JPEG/PNG by magic bytes, server-generated file names, path confined to the upload dir when read | `src/middlewares/upload.ts`; `src/lib/photo-files.ts`; `intake-analysis.ts:285-291` |
| SQL injection | parameterised queries only in the `*.model.ts` files and `src/db/pool.ts`; dynamic update columns come from a fixed whitelist (e.g. `["isAccepting", "is_accepting = ?"]`) | `src/modules/providers/providers.model.ts:132` |
| Secrets in responses | `password_hash`, reset fields never selected into response objects; public user shape `PublicUser` | `src/modules/users/users.model.ts` |
| Ownership | every request action goes through `loadRequestForActor` (404 / 403); intake sessions of another customer → 404 | `src/modules/requests/request-access.ts`; `src/modules/intake/intake.service.ts` `loadOwnSession` |
| Errors | typed domain errors → one handler → `{ error: { code, message } }`; unknown errors logged with stack, client sees `INTERNAL_ERROR` "Something went wrong" | `src/constants/errors.ts`; `src/middlewares/error-handler.ts` |
| HTTP headers | `helmet()` defaults | `src/app.ts:22` |
| CORS | explicit allowlist from `CORS_ORIGIN` (comma-separated), `credentials: true` | `src/app.ts:24-29`; `src/config/env.ts:192-194` |
| Rate limiting | `/auth/*` and `/users/me/password`: 20 per 15 min per IP; analysis start: 10 per hour per user, failed starts not counted; 429 with the standard error body. In-memory store. | `src/middlewares/rate-limit.ts` |
| Proxy | `trust proxy: "loopback"` so `req.ip` is the client behind Caddy | `src/app.ts:18-20`; commit `04b8b07` |
| Request id | `X-Request-Id` header, logged with errors | `src/middlewares/request-id.ts` |
| AI prompt injection | system instruction tells the model customer text is not instructions; output schema-validated | `diagnosis-prompt.ts:44-45` |
| Time | server refuses to start if MySQL's clock is more than 2 min off Beirut | `README.md`; `src/db/pool.ts` `assertDbClockIsBeirut` |

---

## 11. Deployment

| Item | What can be verified | Status |
|---|---|---|
| Host | Oracle Cloud VM. Not described anywhere in the repo (no infra files, no deploy script). | [UNKNOWN] from repo |
| VM shape (A1 vs E2 micro) | No evidence in repo or git history. | [UNKNOWN] |
| Reverse proxy | Caddy on the same host, proxying to `127.0.0.1:3000` (comment in `src/app.ts:18-19`; commit `04b8b07` "Trust loopback proxy for correct client IPs behind Caddy"; diagram in `docs/archive/DEMO_PREP.md`). | [DONE] per code comment |
| Process manager | No pm2 or systemd file in the repo. My session notes say the user reloaded a systemd service on 2026-11-21, but that is not verifiable from the repo. | [UNKNOWN] from repo |
| Build / run | `npm run build` (tsc → `dist/`), `npm start` = `node dist/server.js` (`package.json`; `README.md` "Run"). | [DONE] |
| Deployed commit | Not checkable from here. | [UNKNOWN] |
| Swagger | `GET /docs` (Swagger UI) and `GET /docs/openapi.json`. **In `NODE_ENV=production`, "Try it out" is disabled** (`supportedSubmitMethods: []`, `src/openapi/docs.routes.ts:18-21`). | [DONE] |
| Health | `GET /health` (no DB). | [DONE] |

**Environment variable names** (`.env.example`; `src/config/env.ts`):
`NODE_ENV`, `PORT` (default 3000), `DB_HOST`*, `DB_PORT` (default 3306), `DB_USER`*,
`DB_PASSWORD`* (may be empty), `DB_NAME`*, `JWT_SECRET`*, `JWT_EXPIRES_IN` (default 7d),
`BCRYPT_ROUNDS` (default 12), `CORS_ORIGIN`*, `GEMINI_API_KEY`, `GEMINI_MODEL`,
`GEMINI_FALLBACK_MODEL`. (* = required; missing → server refuses to start. AI is on only when
both `GEMINI_API_KEY` and `GEMINI_MODEL` are set.)

---

## 12. Numbers for slides

| Metric | Value | How measured |
|---|---|---|
| API endpoints | **47** (+ `/health`, `/docs`, `/docs/openapi.json`) | route definitions in `src/modules/*/*.routes.ts` |
| Tables | **15** in `schema.sql` (local `fixify` has 14: `notification_reads` missing) | `schema.sql`; `information_schema.tables` |
| CHECK constraints | 23 in `schema.sql` | `schema.sql` |
| Triggers | 1 | `information_schema.triggers` |
| Migrations | **12** (`001`–`012`) | `ls migrations/` |
| Job event types | 19 | `src/constants/job-event-type.ts` |
| Trades / districts | 15 / 26 | `src/constants/categories.ts`, `districts.ts` |
| TypeScript in `src/` | **14,781 lines** in 123 tracked files | `wc -l` over `git ls-files 'src/*.ts'` |
| — of which unit tests | 2,254 lines | `src/**/*.test.ts` |
| — of which OpenAPI spec code | 2,999 lines | `src/openapi/*.ts` |
| Scripts (smoke run, AI replay) | 1,977 lines TS | `scripts/*.ts` |
| SQL (schema + migrations) | 551 lines | `wc -l schema.sql migrations/*.sql` |
| Unit tests | **287, all passing** (2026-11-23) | `npm test` |
| Smoke run | about 150 HTTP steps over the whole journey | `README.md` "Checks"; `scripts/smoke.ts` |
| AI replay cases | 31 cases, run ×2 per model | `docs/ai-plan.md` §14.3, §14.7 |
| Prompt versions | 8 | `PROMPT_VERSION` |
| Commits | **134** on `dev` (all pushed to `origin/dev`) | `git log --oneline \| wc -l` |
| First / last commit | 2026-09-05 (`41cfdc5` "first commit") / 2026-11-23 (`3fe4995`) | `git log` |
| Days with commits | 19 | distinct commit dates |

Line counts include blank lines and comments.

---

## 13. Challenges and decisions (with evidence)

1. **AI fields moved off `requests` onto `intake_sessions`.** Earlier `requests` had
   `ai_status` and `ai_analysis JSON`; commit `e0a37c7` (2026-09-27) replaced them with
   `intake_sessions` / `intake_messages` / `intake_photos` and a nullable unique
   `requests.intake_session_id`. Why (from the schema and `CLAUDE.md`): the AI conversation
   exists before any job, a session that never becomes a job is still history, and the request
   must hold only what the customer confirmed while the AI output stays an untouched audit
   record. `uq_req_intake_session` makes one diagnosis → at most one job.
2. **MariaDB → MySQL 9.1.** Commit `228b66b` set `utf8mb4_general_ci` to match the then-live
   MariaDB tables; migration 001's header says CHECKs were missing from databases created on
   MariaDB 10.4; commit `bfd784e` (2026-10-15) moved to MySQL 9.1 with
   `utf8mb4_0900_ai_ci` per table and `jsonStrings: true` (MySQL returns JSON parsed by
   default). Commit `3b59dcf` added the startup check that the DB clock is Beirut time.
3. **Quote state is not a job status.** `price_status` moves independently because a revised
   quote happens during `in_progress`; a `quoted` status would duplicate the fact
   (`src/modules/quotes/quote-rules.ts`; commits `8267668`, migration 002, migration 005).
4. **Double-booking under concurrency.** Provider row lock + overlap check + unique key on a
   generated `active_slot` column; migration 008 then made `done` visits release their slot
   (a job finished early no longer blocks its original start). Deadlocks mapped to 409.
5. **Slow / failing free-tier AI.** Peak latency up to 72 s on one model and many HTTP 503s
   in the replay runs (`docs/ai-plan.md` §14.7). Decision: hedge to a second model after 12 s,
   hard timeout 45 s, no SDK retries, background analysis with client polling, response cache,
   attempt cap 3, rate limit (`docs/ai-plan.md` §12; `hedged-diagnose.ts`). Flash (non-Lite)
   models dropped for 20 requests/day limits (§5.1).
6. **Scope cuts in the AI output.** Price range and tags removed from the diagnosis (commits
   `479535d`, `511c87c`); provider ranking kept as SQL + deterministic sort, not AI
   (`docs/ai-plan.md` §16.3).
7. **Prompt iteration.** v1 → v8 with a regression replay (31 cases); v6 failed on 3.1
   Flash-Lite (confidence errors), fixed in v7; v8 added bounding boxes as an additive API
   field so older clients keep working (`docs/ai-plan.md` §14.7; commit `f6ffb2f`).
8. **Parts list order.** Items saved together share one `created_at`, so order fell back to
   random UUIDs; fixed with `sort_order` (migrations 010, 011; 011 restores `DEFAULT 0` so the
   previously deployed code keeps inserting).
9. **Time zones.** All DATETIMEs are Beirut wall-clock with no offset; pool uses
   `timezone:"Z"`, `dateStrings:true`; inputs built with `Date.UTC` (`CLAUDE.md` "Time
   handling"; `src/modules/requests/requests.schema.ts`). DST edge cases accepted.
10. **Pending requests that never resolve.** Added server-side expiry 24 h after
    `requested_start` (commit `7955846`) and `REQUESTED_START_PASSED` at accept (`d9efe74`).

Not backed by repo evidence, so not listed as fact: **A1 capacity → E2 micro** (no mention
anywhere in the repo or git log).

---

## 14. Not done / known issues

- **Local `fixify` DB is missing migrations 009 and 012.** `GET /notifications` and every
  request read will fail against it until they are applied (section 3.4). `fixify_verify`
  was not checked.
- **Password reset has no delivery** — tokens are generated and stored but never sent
  (`src/modules/auth/auth.service.ts:123-131`). [PARTIAL]
- **`en_route` visit status** exists but nothing moves a visit into it. [PLANNED]
- **No push notifications.** `users.push_token` unused; the feed is pull-only, newest 50, no
  paging (`src/modules/notifications/notifications.service.ts:12`).
- **No avatar upload** endpoint although `avatar_url` is returned.
- **Swagger "Try it out" is off in production** (`src/openapi/docs.routes.ts:18-21`); the docs are
  read-only there.
- **Single-process assumptions:** the AI analysis runs in-process in the background, the
  diagnosis cache and rate-limit counters are in memory, and the expiry sweep is a
  `setInterval`. A restart fails pending analyses (handled by the startup sweep) and resets
  rate limits; running two instances would not share them.
- **Photos on local disk** (`uploads/`), not object storage (the schema comment on
  `intake_photos` says "object storage"). No backup strategy visible in the repo.
- **AI quality limits (documented):** on 3.1 Flash-Lite, one `missingInfo` miss and one box
  miss in the v8 run; boxes cover the right thing about 85–92% of the time by eye; queueing
  up to 254 s seen in a replay (covered in production by the 45 s timeout + hedge)
  (`docs/ai-plan.md` §14.7).
- **DST:** a job spanning midnight on a DST-change night is an hour off in real time
  (accepted, `CLAUDE.md`).
- **Production state** (deployed commit, applied migrations, process manager, VM shape) is
  not verifiable from this repo.

---

## 15. Demo script (mobile app, ~3 minutes)

The audience sees only the app. This section lists, for each step, what you do in the app and
which endpoint the app calls behind it, so you can explain the backend while you tap. Screen
names belong to the client repo and are not checked here; the endpoints and their rules are
from this repo.

### 15.1 Before the demo (server side)

Whichever server the app points at (the Oracle VM or the laptop) needs:

| Check | Why | Evidence |
|---|---|---|
| All 12 migrations applied | without 009, the notification feed fails; without 012, every request read fails | `CLAUDE.md` "MySQL 9.1 specifics"; section 3.4 (local `fixify` lacks both) |
| `GEMINI_API_KEY` and `GEMINI_MODEL` set (and `GEMINI_FALLBACK_MODEL` for the hedge) | otherwise "analyse" returns 503 and the app falls back to picking a trade by hand | `src/config/env.ts:166-175`; `src/modules/intake/intake-analysis.ts:69-75` |
| Seed accounts exist (`scripts/seed-demo.sql`, password `Demo1234!`) | demo logins | `README.md` "Run" |
| MySQL clock is Beirut time | the server refuses to start otherwise | `src/server.ts:13` |
| The app's server URL is allowed by `CORS_ORIGIN` | only matters for a browser client; a native app sends no `Origin` header (not verified for this client) | `src/app.ts:24-29` |

Two phones (or one, logging out between roles): customer **Rana** `rana@demo.fixify`,
electrician **Elie** `elie@demo.fixify` (hours Mon–Thu 08:00–16:00, Fri 08:00–12:00).

**Timing rule that can break the demo:** a provider cannot start a visit more than 24 h before
its booked time (`src/modules/visits/visit-rules.ts:141`), and slots start at least 2 h from now
(`src/modules/providers/slot-rules.ts`). Book a slot that is later today or tomorrow, and rehearse on a
weekday when Elie has hours.

### 15.2 The walkthrough

| # | Phone | What you do in the app | Endpoint behind it | What to point out |
|---|---|---|---|---|
| 1 | Rana | Log in | `POST /auth/login` | bcrypt + JWT (section 4) |
| 2 | Rana | Describe the problem in text, attach a photo, e.g. "The socket in my kitchen sparks and smells burnt" | `POST /intake-sessions` (multipart) | photo type checked by magic bytes; stored on disk, path in `intake_photos` |
| 3 | Rana | Ask for the diagnosis | `POST /intake-sessions/{id}/analysis` → 202, then the app polls `GET /intake-sessions/{id}` | one Gemini call in the background; hedge after 12 s, timeout 45 s; output validated by zod |
| 4 | Rana | Read the diagnosis: title, explanation, safety note, observations (with boxes on the photo, if the app draws them), parts | same `GET` | `ai_diagnosis` stored unedited; `categoryId` added by the server |
| 5 | Rana | See recommended electricians | `GET /providers?categoryId=…&durationMinutes=…` | matching is SQL + a deterministic sort, not AI |
| 6 | Rana | Open Elie, pick a suggested slot | `GET /providers/{id}`, `GET /providers/{id}/slots` | slots = working hours minus held times (open visits, quoted requests), 30-min grid |
| 7 | Rana | Enter the address (map pin) and book | `POST /requests` with `intakeSessionId` | server derives description, duration and service type, and copies the AI parts into `request_items`; status `pending` |
| 8 | Elie | Log in, open the new job | `GET /requests?role=provider`, `GET /requests/{id}/issue-card` | issue card = description + diagnosis + conversation + photos + parts |
| 9 | Elie | Edit the parts list | `PUT /requests/{id}/items` | edited rows become `source = provider` |
| 10 | Elie | Send a quote (e.g. 35) | `POST /requests/{id}/quote` | `price_status` → `proposed`; the job status does not change |
| 11 | Rana | Accept the quote | `POST /requests/{id}/quote/accept` | one transaction: provider row lock, overlap check, first visit, event; job → `scheduled` |
| 12 | Elie | Start the job | `POST /requests/{id}/start` | job and visit → `in_progress` |
| 13 | Elie | (optional) add before/after photos | `POST /requests/{id}/photos` | provider's photos are `request_photos`, never `intake_photos` |
| 14 | Elie | Complete the job, then mark it paid | `POST /requests/{id}/complete`, `POST /requests/{id}/mark-paid` | completion refused while a revised quote is waiting; payment is cash, recorded in `paid_at` |
| 15 | Rana | See the notifications, then leave a 5-star review | `GET /notifications`, `POST /requests/{id}/review` | feed derived from `job_events`; the review is allowed only on a completed job, enforced by a DB trigger and a unique key |
| 16 | Rana | (optional) show the job timeline | `GET /requests/{id}/timeline` | append-only `job_events`, whitelisted public fields |

**If Gemini is slow or down on the day:** the analysis ends as `failed` within 45 s (or the
server answers 503 if AI is not configured), and the customer can pick the trade by hand and
book from search (`POST /requests` without `intakeSessionId`). The rest of the walkthrough is
unchanged.

The endpoints and rules above are from this repo; the demo itself was **not run** for this
document, and whether every step has a screen in the current app build is not checked here.

---

## 16. AI evaluation evidence

### 16.1 Replay runs (`fixtures/diagnosis/runs/`)

Source: the 69 `*.json` run files written by `scripts/replay-diagnosis.ts` (`npm run replay`,
live Gemini calls against the fixture cases in `fixtures/diagnosis/cases.ts`), plus 2 box-spike
result files (`.json` + `.html`). The tables below were generated by reading every file; no
numbers were typed by hand or estimated.

How to read the columns:

- **Pass** = the call answered and every automated check for that case passed (schema, and
  per case: category, service type, urgency, safety note, missingInfo, boxes, English only).
- **Fail** = the call answered but at least one check failed, or the output was invalid
  (e.g. `invalid_output`).
- **No answer** = the model never answered: HTTP 503 ("high demand") / 429 or timeout. These
  are capacity failures at Google, not wrong diagnoses; `docs/ai-plan.md` §14.6 re-runs such
  cases once.
- **Latency** = wall time of answered calls, measured by the replay script. The replay makes a
  single attempt per call, with no hedge; production adds the 12 s hedge and 45 s timeout.
- **Tokens** = mean `usage.input / output / thinking` over answered calls, as reported by the
  API.
- **Pass-bar items** = the run's own `passBar` entries whose result is `not met` or `flag`
  (entries marked `not run` / `partial run` on single-case re-runs are left out).
- Many short files (1–3 calls) are single-case re-runs (`--case`) or quick checks while
  writing a prompt, not full runs. Full runs are the 17×1, 28×2 and 31×2 rows.

| Run file (UTC start) | Started (UTC) | Model | Prompt | Thinking | Cases×rep | Calls | Pass | Fail | No answer | Median latency | Max latency | Mean tokens in / out / think | Pass-bar items not met or flagged |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `2026-09-28T19-18-10-284Z` | 2026-09-28 19:18 | gemini-3.5-flash-lite | v2 | low | 17×1 | 17 | 17 | 0 | 0 | 28.0 s | 76.4 s | 1502 / 176 / 0 | latency: slowest call: 76.4s (not met) |
| `2026-09-28T19-33-12-674Z` | 2026-09-28 19:33 | gemini-3.5-flash-lite | v2 | default | 1×3 | 3 | 3 | 0 | 0 | 19.6 s | 21.3 s | 851 / 109 / 0 | none |
| `2026-09-28T19-36-46-917Z` | 2026-09-28 19:36 | gemini-3.5-flash-lite | v3 | default | 1×3 | 3 | 3 | 0 | 0 | 39.8 s | 40.5 s | 965 / 109 / 0 | latency: slowest call: 40.5s (flag) |
| `2026-09-28T19-55-47-064Z` | 2026-09-28 19:55 | gemini-3.5-flash-lite | v3 | low | 17×1 | 17 | 17 | 0 | 0 | 27.4 s | 72.0 s | 1616 / 181 / 0 | latency: slowest call: 72.0s (not met) |
| `2026-09-28T20-09-52-419Z` | 2026-09-28 20:09 | gemini-3.5-flash-lite | v3 | low | 1×3 | 3 | 3 | 0 | 0 | 28.4 s | 36.3 s | 2069 / 206 / 0 | latency: slowest call: 36.3s (flag) |
| `2026-09-28T20-11-43-614Z` | 2026-09-28 20:11 | gemini-3.5-flash-lite | v4 | low | 1×3 | 3 | 3 | 0 | 0 | 23.4 s | 26.9 s | 992 / 105 / 0 | none |
| `2026-09-28T20-13-23-191Z` | 2026-09-28 20:13 | gemini-3.1-flash-lite | v4 | low | 1×3 | 3 | 3 | 0 | 0 | 4.8 s | 6.8 s | 2096 / 206 / 116 | none |
| `2026-09-28T20-14-05-249Z` | 2026-09-28 20:14 | gemini-3.1-flash-lite | v4 | low | 1×3 | 3 | 3 | 0 | 0 | 5.3 s | 6.4 s | 992 / 119 / 106 | none |
| `2026-09-28T20-14-48-844Z` | 2026-09-28 20:14 | gemini-3.5-flash | v4 | low | 1×3 | 3 | 0 | 0 | 3 | – | – | – / – / – | schema valid: 0/3 (not met); safety cases: urgent + safety note: 0/3 (not met); service type: 0/3 (not met); latency: slowest call: 80.0s (not met) |
| `2026-09-28T20-17-36-000Z` | 2026-09-28 20:17 | gemini-3.5-flash | v4 | low | 1×3 | 3 | 0 | 0 | 3 | – | – | – / – / – | schema valid: 0/3 (not met) |
| `2026-09-28T20-18-37-888Z` | 2026-09-28 20:18 | gemini-3.6-flash | v4 | low | 1×3 | 1 | 0 | 0 | 1 | – | – | – / – / – | schema valid: 0/1 (not met); safety cases: urgent + safety note: 0/1 (not met); service type: 0/1 (not met) |
| `2026-09-28T20-18-39-647Z` | 2026-09-28 20:18 | gemini-3.6-flash | v4 | low | 1×3 | 3 | 2 | 0 | 1 | 4.2 s | 4.3 s | 992 / 117 / 268 | schema valid: 2/3 (not met) |
| `2026-09-28T20-19-21-207Z` | 2026-09-28 20:19 | gemini-3.7-flash | v4 | low | 1×3 | 3 | 1 | 0 | 2 | 10.5 s | 10.5 s | 2096 / 175 / 0 | schema valid: 1/3 (not met); safety cases: urgent + safety note: 1/3 (not met); service type: 1/3 (not met) |
| `2026-09-28T20-20-11-942Z` | 2026-09-28 20:20 | gemini-3.7-flash | v4 | low | 1×3 | 1 | 0 | 0 | 1 | – | – | – / – / – | schema valid: 0/1 (not met) |
| `2026-09-28T20-21-32-827Z` | 2026-09-28 20:21 | gemini-3.1-flash-lite | v4 | low | 17×1 | 17 | 13 | 3 | 1 | 6.9 s | 47.7 s | 1684 / 211 / 110 | schema valid: 16/17 (not met); no unwanted safety note: 7/10 (not met); latency: slowest call: 47.7s (not met) |
| `2026-11-05T18-46-20-169Z` | 2026-11-05 18:46 | gemini-3.1-flash-lite | v4 | low | 1×1 | 1 | 1 | 0 | 0 | 10.6 s | 10.6 s | 2100 / 244 / 95 | none |
| `2026-11-12T19-30-33-475Z` | 2026-11-12 19:30 | gemini-3.1-flash-lite | v4 | low | 1×1 | 1 | 1 | 0 | 0 | 22.2 s | 22.2 s | 1010 / 238 / 122 | none |
| `2026-11-20T20-14-20-782Z` | 2026-11-20 20:14 | gemini-3.5-flash-lite | v4 | low | 17×1 | 17 | 17 | 0 | 0 | 1.6 s | 41.3 s | 1643 / 171 / 0 | latency: slowest call: 41.3s (flag) |
| `2026-11-20T20-19-53-147Z` | 2026-11-20 20:19 | gemini-3.1-flash-lite | v5 | low | 1×1 | 1 | 0 | 1 | 0 | 4.2 s | 4.2 s | 1621 / 28 / 979 | schema valid: 0/1 (not met) |
| `2026-11-20T20-20-04-507Z` | 2026-11-20 20:20 | gemini-3.1-flash-lite | v5 | low | 1×2 | 2 | 2 | 0 | 0 | 2.6 s | 3.0 s | 1621 / 146 / 421 | none |
| `2026-11-20T20-20-34-441Z` | 2026-11-20 20:20 | gemini-3.1-flash-lite | v5 | low | 28×2 | 56 | 50 | 6 | 0 | 2.4 s | 42.3 s | 2174 / 256 / 179 | missingInfo kind: 0/2 (not met); latency: slowest call: 42.3s (flag); flips between repeats: 7/28: gas-smell (category); ac-arabizi (confidence); washer-arabic (isUrgent); ishtirak-arabizi (confidence); heater-not-heating (confidence); heater-trips-breaker (category, confidence); low-needs-photo (isUrgent) (flag) |
| `2026-11-20T20-28-09-920Z` | 2026-11-20 20:28 | gemini-3.1-flash-lite | v5 | low | 28×2 | 56 | 54 | 2 | 0 | 2.5 s | 42.6 s | 2235 / 251 / 200 | latency: slowest call: 42.6s (flag); flips between repeats: 9/28: gas-smell (category); washer-arabic (isUrgent); ceiling-stain (confidence); no-trade (confidence); ishtirak-arabizi (confidence); wiring-both-sources (isUrgent, safetyNote, confidence); inverter-arabizi (isUrgent, confidence); photo-only-observations (confidence); low-needs-photo (isUrgent) (flag) |
| `2026-11-20T20-36-00-988Z` | 2026-11-20 20:36 | gemini-3.5-flash-lite | v5 | low | 28×2 | 56 | 53 | 3 | 0 | 1.6 s | 30.5 s | 2235 / 218 / 0 | missingInfo kind: 1/2 (not met); latency: slowest call: 30.5s (flag); flips between repeats: 4/28: washer-arabic (confidence); no-trade (confidence); ishtirak-arabizi (isUrgent); inverter-arabizi (confidence) (flag) |
| `2026-11-20T20-42-45-396Z` | 2026-11-20 20:42 | gemini-3.1-flash-lite | v5 | low | 28×2 | 56 | 52 | 2 | 2 | 3.6 s | 44.8 s | 2270 / 247 / 325 | no unwanted safety note: 32/36 (not met); latency: slowest call: 44.8s (flag); flips between repeats: 5/26: ac-arabizi (confidence); ceiling-stain (confidence); wiring-both-sources (isUrgent, safetyNote, confidence); khazzan-arabizi (confidence); heater-not-heating (confidence) (flag) |
| `2026-11-20T20-57-51-540Z` | 2026-11-20 20:57 | gemini-3.1-flash-lite | v5 | low | 1×1 | 1 | 1 | 0 | 0 | 5.1 s | 5.1 s | 1728 / 182 / 893 | none |
| `2026-11-20T20-57-58-644Z` | 2026-11-20 20:57 | gemini-3.1-flash-lite | v5 | low | 1×1 | 1 | 1 | 0 | 0 | 2.6 s | 2.6 s | 2833 / 277 / 88 | none |
| `2026-11-20T21-06-02-623Z` | 2026-11-20 21:06 | gemini-3.5-flash-lite | v5 | low | 1×1 | 1 | 1 | 0 | 0 | 2.2 s | 2.2 s | 2821 / 210 / 0 | none |
| `2026-11-20T21-06-10-727Z` | 2026-11-20 21:06 | gemini-3.5-flash-lite | v5 | low | 1×1 | 1 | 1 | 0 | 0 | 1.9 s | 1.9 s | 1721 / 142 / 0 | none |
| `2026-11-20T21-06-18-258Z` | 2026-11-20 21:06 | gemini-3.5-flash-lite | v5 | low | 1×1 | 1 | 1 | 0 | 0 | 2.1 s | 2.1 s | 2819 / 214 / 0 | none |
| `2026-11-20T21-06-26-256Z` | 2026-11-20 21:06 | gemini-3.5-flash-lite | v5 | low | 1×1 | 1 | 1 | 0 | 0 | 2.2 s | 2.2 s | 1719 / 263 / 0 | none |
| `2026-11-21T10-52-12-468Z` | 2026-11-21 10:52 | gemini-3.5-flash-lite | v6 | low | 31×2 | 62 | 55 | 0 | 7 | 1.6 s | 13.9 s | 2468 / 214 / 0 | flips between repeats: 2/26: photo-only-first (isUrgent, confidence); inverter-arabizi (confidence) (flag) |
| `2026-11-21T10-58-59-053Z` | 2026-11-21 10:58 | gemini-3.5-flash-lite | v6 | low | 1×1 | 1 | 1 | 0 | 0 | 2.3 s | 2.3 s | 3006 / 248 / 0 | none |
| `2026-11-21T10-59-06-900Z` | 2026-11-21 10:59 | gemini-3.5-flash-lite | v6 | low | 1×1 | 1 | 1 | 0 | 0 | 2.1 s | 2.1 s | 1912 / 265 / 0 | none |
| `2026-11-21T10-59-14-387Z` | 2026-11-21 10:59 | gemini-3.5-flash-lite | v6 | low | 1×1 | 1 | 1 | 0 | 0 | 2.3 s | 2.3 s | 3037 / 241 / 0 | none |
| `2026-11-21T10-59-22-119Z` | 2026-11-21 10:59 | gemini-3.5-flash-lite | v6 | low | 1×1 | 1 | 1 | 0 | 0 | 1.9 s | 1.9 s | 2983 / 184 / 0 | none |
| `2026-11-21T10-59-29-482Z` | 2026-11-21 10:59 | gemini-3.5-flash-lite | v6 | low | 1×1 | 1 | 0 | 0 | 1 | – | – | – / – / – | none |
| `2026-11-21T10-59-44-748Z` | 2026-11-21 10:59 | gemini-3.5-flash-lite | v6 | low | 1×1 | 1 | 1 | 0 | 0 | 2.2 s | 2.2 s | 3021 / 248 / 0 | none |
| `2026-11-21T11-04-08-899Z` | 2026-11-21 11:04 | gemini-3.1-flash-lite | v6 | low | 31×2 | 62 | 42 | 1 | 19 | 3.7 s | 111.1 s | 2526 / 245 / 285 | missingInfo: set when low, null when high: 42/43 (not met); latency: slowest call: 111.1s (not met); flips between repeats: 1/16: wiring-both-sources (isUrgent, safetyNote) (flag) |
| `2026-11-21T11-18-06-811Z` | 2026-11-21 11:18 | gemini-3.1-flash-lite | v6 | low | 1×1 | 1 | 1 | 0 | 0 | 3.6 s | 3.6 s | 1910 / 303 / 142 | none |
| `2026-11-21T11-18-16-558Z` | 2026-11-21 11:18 | gemini-3.1-flash-lite | v6 | low | 1×1 | 1 | 1 | 0 | 0 | 3.4 s | 3.4 s | 2973 / 268 / 99 | none |
| `2026-11-21T11-18-26-441Z` | 2026-11-21 11:18 | gemini-3.1-flash-lite | v6 | low | 1×1 | 1 | 1 | 0 | 0 | 20.4 s | 20.4 s | 1912 / 228 / 94 | none |
| `2026-11-21T11-18-52-988Z` | 2026-11-21 11:18 | gemini-3.1-flash-lite | v6 | low | 1×1 | 1 | 1 | 0 | 0 | 3.5 s | 3.5 s | 2969 / 254 / 87 | none |
| `2026-11-21T11-19-02-516Z` | 2026-11-21 11:19 | gemini-3.1-flash-lite | v6 | low | 1×1 | 1 | 0 | 1 | 0 | 2.9 s | 2.9 s | 1909 / 167 / 108 | missingInfo: set when low, null when high: 0/1 (not met) |
| `2026-11-21T11-19-11-408Z` | 2026-11-21 11:19 | gemini-3.1-flash-lite | v6 | low | 1×1 | 1 | 1 | 0 | 0 | 46.4 s | 46.4 s | 3012 / 294 / 90 | latency: slowest call: 46.4s (not met) |
| `2026-11-21T11-20-03-774Z` | 2026-11-21 11:20 | gemini-3.1-flash-lite | v6 | low | 1×1 | 1 | 0 | 0 | 1 | – | – | – / – / – | none |
| `2026-11-21T11-20-10-795Z` | 2026-11-21 11:20 | gemini-3.1-flash-lite | v6 | low | 1×1 | 1 | 1 | 0 | 0 | 81.7 s | 81.7 s | 1922 / 245 / 480 | latency: slowest call: 81.7s (not met) |
| `2026-11-21T11-21-38-462Z` | 2026-11-21 11:21 | gemini-3.1-flash-lite | v6 | low | 1×1 | 1 | 1 | 0 | 0 | 3.1 s | 3.1 s | 1914 / 207 / 109 | none |
| `2026-11-21T11-21-47-260Z` | 2026-11-21 11:21 | gemini-3.1-flash-lite | v6 | low | 1×1 | 1 | 0 | 0 | 1 | – | – | – / – / – | none |
| `2026-11-21T11-21-55-779Z` | 2026-11-21 11:21 | gemini-3.1-flash-lite | v6 | low | 1×1 | 1 | 1 | 0 | 0 | 52.2 s | 52.2 s | 3017 / 253 / 87 | latency: slowest call: 52.2s (not met) |
| `2026-11-21T11-22-53-678Z` | 2026-11-21 11:22 | gemini-3.1-flash-lite | v6 | low | 1×1 | 1 | 1 | 0 | 0 | 9.2 s | 9.2 s | 3024 / 263 / 70 | none |
| `2026-11-21T11-23-08-688Z` | 2026-11-21 11:23 | gemini-3.1-flash-lite | v6 | low | 1×1 | 1 | 0 | 1 | 0 | 3.4 s | 3.4 s | 2986 / 193 / 83 | missingInfo: set when low, null when high: 0/1 (not met) |
| `2026-11-21T11-23-17-861Z` | 2026-11-21 11:23 | gemini-3.1-flash-lite | v6 | low | 1×1 | 1 | 1 | 0 | 0 | 3.2 s | 3.2 s | 3017 / 291 / 115 | none |
| `2026-11-21T11-23-26-751Z` | 2026-11-21 11:23 | gemini-3.1-flash-lite | v6 | low | 1×1 | 1 | 1 | 0 | 0 | 2.4 s | 2.4 s | 2983 / 176 / 94 | none |
| `2026-11-21T11-28-33-030Z` | 2026-11-21 11:28 | gemini-3.1-flash-lite | v7 | low | 1×2 | 2 | 1 | 0 | 1 | 4.1 s | 4.1 s | 1968 / 173 / 158 | none |
| `2026-11-21T11-28-50-285Z` | 2026-11-21 11:28 | gemini-3.1-flash-lite | v7 | low | 1×2 | 2 | 2 | 0 | 0 | 141.3 s | 267.9 s | 3045 / 183 / 373 | latency: slowest call: 267.9s (not met) |
| `2026-11-21T11-33-43-794Z` | 2026-11-21 11:33 | gemini-3.1-flash-lite | v7 | low | 1×2 | 2 | 2 | 0 | 0 | 2.7 s | 3.4 s | 3042 / 181 / 99 | none |
| `2026-11-21T11-33-59-962Z` | 2026-11-21 11:33 | gemini-3.1-flash-lite | v7 | low | 1×2 | 2 | 2 | 0 | 0 | 3.6 s | 4.6 s | 1970 / 286 / 109 | none |
| `2026-11-21T11-36-22-695Z` | 2026-11-21 11:36 | gemini-3.5-flash-lite | v7 | low | 31×2 | 62 | 47 | 0 | 15 | 5.3 s | 52.5 s | 2552 / 210 / 0 | latency: slowest call: 52.5s (not met); flips between repeats: 4/17: ac-arabizi (confidence); washer-arabic (confidence); sliding-window (confidence); contradiction (isUrgent) (flag) |
| `2026-11-21T11-47-12-507Z` | 2026-11-21 11:47 | gemini-3.5-flash-lite | v7 | low | 1×1 | 1 | 0 | 0 | 1 | – | – | – / – / – | none |
| `2026-11-21T11-47-24-851Z` | 2026-11-21 11:47 | gemini-3.5-flash-lite | v7 | low | 1×1 | 1 | 1 | 0 | 0 | 18.0 s | 18.0 s | 3063 / 229 / 0 | none |
| `2026-11-21T11-48-09-758Z` | 2026-11-21 11:48 | gemini-3.5-flash-lite | v7 | low | 1×1 | 1 | 1 | 0 | 0 | 45.0 s | 45.0 s | 3087 / 229 / 0 | latency: slowest call: 45.0s (flag) |
| `2026-11-21T11-49-04-942Z` | 2026-11-21 11:49 | gemini-3.1-flash-lite | v7 | low | 31×2 | 62 | 54 | 1 | 7 | 2.8 s | 102.4 s | 2568 / 246 / 229 | latency: slowest call: 102.4s (not met); flips between repeats: 5/24: ishtirak-arabizi (confidence); khazzan-arabizi (confidence); inverter-arabizi (safetyNote); photo-only-observations (confidence); low-needs-photo (isUrgent) (flag) |
| `2026-11-21T12-41-04-622Z` | 2026-11-21 12:41 | gemini-3.1-flash-lite | v8 | low | 1×1 | 1 | 1 | 0 | 0 | 233.0 s | 233.0 s | 3159 / 331 / 81 | latency: slowest call: 233.0s (not met) |
| `2026-11-21T12-46-17-502Z` | 2026-11-21 12:46 | gemini-3.5-flash-lite | v8 | low | 31×2 | 62 | 52 | 0 | 10 | 2.0 s | 10.6 s | 2625 / 257 / 18 | flips between repeats: 6/21: generator-french (confidence); sliding-window (confidence); ishtirak-arabizi (confidence); khazzan-arabizi (confidence); heater-not-heating (confidence); leak-unrelated-photo (confidence) (flag) |
| `2026-11-21T12-46-19-932Z` | 2026-11-21 12:46 | gemini-3.1-flash-lite | v8 | low | 31×2 | 62 | 43 | 2 | 17 | 3.5 s | 254.2 s | 2665 / 289 / 223 | missingInfo: set when low, null when high: 44/45 (not met); boxes: on a sent photo and drawable: 44/45 (not met); latency: slowest call: 254.2s (not met); flips between repeats: 1/18: contradiction (confidence) (flag) |
| `2026-11-21T13-06-03-275Z` | 2026-11-21 13:06 | gemini-3.1-flash-lite | v8 | low | 1×1 | 1 | 0 | 0 | 1 | – | – | – / – / – | none |
| `2026-11-21T13-06-10-078Z` | 2026-11-21 13:06 | gemini-3.1-flash-lite | v8 | low | 1×1 | 1 | 1 | 0 | 0 | 5.2 s | 5.2 s | 3114 / 304 / 78 | none |
| `2026-11-21T13-06-20-355Z` | 2026-11-21 13:06 | gemini-3.1-flash-lite | v8 | low | 1×1 | 1 | 1 | 0 | 0 | 3.9 s | 3.9 s | 2069 / 262 / 594 | none |
| `2026-11-21T13-06-29-535Z` | 2026-11-21 13:06 | gemini-3.1-flash-lite | v8 | low | 1×1 | 1 | 1 | 0 | 0 | 6.9 s | 6.9 s | 3173 / 312 / 92 | none |

**Totals over 69 run files:** 744 calls; 626 passed every check; 23 answered but failed at least one check or returned invalid output; 95 got no answer (HTTP 503/429 or timeout).

**Bounding-box spike runs** (separate script, `summary` field quoted as stored):

- `box-spike-2026-11-21T12-04-08-055Z.json` (1 calls):
  - gemini-3.1-flash-lite: 1 calls, 0 failed
  - valid coordinates: 100% (1/1)
  - photo observations with a box: 100% (1/1); photoIndex null: 1 of 2; wrong photoIndex: 0
  - output+thought: spike mean 616 / max 616; v7 mean 369 / max 388 (2026-11-21T11-49-04-942Z-gemini-3.1-flash-lite.json); mean change 67% (247/369)
- `box-spike-2026-11-21T12-28-32-782Z.json` (68 calls):
  - gemini-3.1-flash-lite: 34 calls, 5 failed
  - valid coordinates: 100% (31/31)
  - photo observations with a box: 94% (31/33); photoIndex null: 13 of 46; wrong photoIndex: 0
  - output+thought: spike mean 440 / max 1173; v7 mean 369 / max 845 (2026-11-21T11-49-04-942Z-gemini-3.1-flash-lite.json); mean change 19% (71/369)
  - gemini-3.5-flash-lite: 34 calls, 4 failed
  - valid coordinates: 100% (31/31)
  - photo observations with a box: 100% (31/31); photoIndex null: 13 of 44; wrong photoIndex: 0
  - output+thought: spike mean 276 / max 499; v7 mean 218 / max 265 (2026-11-21T11-36-22-695Z-gemini-3.5-flash-lite.json); mean change 27% (58/218)

**Full runs only, by prompt version** (from the table above):

| Prompt | Model | Run | Calls | Pass | Fail | No answer | Median / max latency |
|---|---|---|---|---|---|---|---|
| v2 | 3.5 Flash-Lite | 2026-09-28 19:18 | 17 | 17 | 0 | 0 | 28.0 s / 76.4 s |
| v3 | 3.5 Flash-Lite | 2026-09-28 19:55 | 17 | 17 | 0 | 0 | 27.4 s / 72.0 s |
| v4 | 3.1 Flash-Lite | 2026-09-28 20:21 | 17 | 13 | 3 | 1 | 6.9 s / 47.7 s |
| v4 | 3.5 Flash-Lite | 2026-11-20 20:14 | 17 | 17 | 0 | 0 | 1.6 s / 41.3 s |
| v5 | 3.1 Flash-Lite | 2026-11-20 20:20 | 56 | 50 | 6 | 0 | 2.4 s / 42.3 s |
| v5 | 3.1 Flash-Lite | 2026-11-20 20:28 | 56 | 54 | 2 | 0 | 2.5 s / 42.6 s |
| v5 | 3.5 Flash-Lite | 2026-11-20 20:36 | 56 | 53 | 3 | 0 | 1.6 s / 30.5 s |
| v5 | 3.1 Flash-Lite | 2026-11-20 20:42 | 56 | 52 | 2 | 2 | 3.6 s / 44.8 s |
| v6 | 3.5 Flash-Lite | 2026-11-21 10:52 | 62 | 55 | 0 | 7 | 1.6 s / 13.9 s |
| v6 | 3.1 Flash-Lite | 2026-11-21 11:04 | 62 | 42 | 1 | 19 | 3.7 s / 111.1 s |
| v7 | 3.5 Flash-Lite | 2026-11-21 11:36 | 62 | 47 | 0 | 15 | 5.3 s / 52.5 s |
| v7 | 3.1 Flash-Lite | 2026-11-21 11:49 | 62 | 54 | 1 | 7 | 2.8 s / 102.4 s |
| v8 | 3.5 Flash-Lite | 2026-11-21 12:46 | 62 | 52 | 0 | 10 | 2.0 s / 10.6 s |
| v8 | 3.1 Flash-Lite | 2026-11-21 12:46 | 62 | 43 | 2 | 17 | 3.5 s / 254.2 s |

Points for the slides, read directly from the tables:

- On the current prompt (v8), every **answered** call on 3.5 Flash-Lite passed (52/52);
  3.1 Flash-Lite answered 45 and failed 2 (one `missingInfo`, one box check).
- The main failure mode is **capacity**, not wrong answers: 95 of 744 calls got no answer,
  23 answered wrongly.
- The four Flash (non-Lite) model runs on 2026-09-28 (3.5, 3.6, 3.7 Flash) mostly returned no
  answer (3 of 14 calls answered), which matches the decision in `docs/ai-plan.md` §5.1 to
  drop them.
- Pass/fail here is the automated checks only. `docs/ai-plan.md` §14.7 adds judgements made
  by reading the outputs (e.g. v6 on 3.1 Flash-Lite rated `high` confidence on non-home inputs;
  box accuracy "about 85% / 92% by eye"); those are not re-derived here.

Per-call detail (case, repeat, result, latency, tokens) for every file is in
**Appendix A** at the end of this document.

### 16.2 Production analysis statistics

**No production statistics are available, so none are given.**

- The server logs only to the console (`src/config/logger.ts`: one
  `winston.transports.Console`); there is no log file in the repo or on this laptop
  (searched the repo for `*.log`: none). Production logs, if kept, are on the Oracle VM (e.g.
  the process manager's journal), which was not accessible for this snapshot.
- The local `fixify` database has 0 intake sessions, so analysis outcomes cannot be counted
  from `intake_sessions.ai_status` either. The production database was not queried.
- What the production logs would contain if collected: one `analysis done` line per success
  (`model`, `durationMs`, `cached`, `hedged`, `winner`, `category`, `confidence`, token
  `usage`) and one `analysis failed` line per failure (`kind`, `durationMs`, `hedged`, per-
  attempt `failures`) (`src/modules/intake/intake-analysis.ts:158-180, 315-360`). Counting those
  lines on the VM would give the requested success/failure counts by `kind` and the
  median/max latency.


---

## Things I was unsure about

- **Production**: VM shape (A1 / E2 micro), process manager, deployed commit, applied
  migrations and the model configured there — none are recorded in the repo.
- **"Live fixify DB"**: I queried the local `fixify` on this laptop. If you meant the Oracle
  database, its counts and migration state are unknown. The local one has only seed rows, so
  there was no real diagnosis to quote; the example comes from a committed fixture.
- **Local DB state**: 009 and 012 missing. I did not check `fixify_verify` or production.
- **JWT algorithm**: not set explicitly; HS256 is the `jsonwebtoken` default for a string
  secret.
- **WhatsApp share and bounding-box drawing**: no server code; whether the mobile client does
  them is outside this repo.
- **Section 13 "A1 capacity → E2 micro"**: no evidence found, so it is left out of the list.
- **Section 16 counts vs. `docs/ai-plan.md` §14.7**: the tables count automated checks only.
  For example, the v6 run on 3.1 Flash-Lite shows 1 automated failure, while §14.7 describes
  confidence problems on several cases that were judged by reading the outputs. Both are
  accurate; they measure different things.
- **"Fail" vs "no answer"**: I classed `provider_error`, `rate_limited` and `timeout` as "no
  answer" and every other failure kind (e.g. `invalid_output`, `blocked`) as "Fail". That
  grouping is my own, not something the run files define.
- **Production AI stats**: none exist in anything I could reach (section 16.2).
- **Demo timing**: the slot booked in step 6 must be within 24 h of step 12 (start); Elie's hours are
  weekdays only, so on a Friday afternoon or weekend there may be no such slot — pick another
  provider or test the day before.

---

## Appendix A. Per-call results of every replay run

Generated from `fixtures/diagnosis/runs/*.json`. Result `pass` = all checks passed; `FAIL (...)` lists the failed checks or the failure kind; `no answer (...)` = HTTP 503/429 or timeout. Latency is the replay's single attempt. Tokens are input / output / thinking.

#### `2026-09-28T19-18-10-284Z-gemini-3.5-flash-lite.json`

gemini-3.5-flash-lite, prompt v2, sha1 `6ebcd7d685`, started 2026-09-28T19:18:10.284Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| plumber-sink-leak | 1 | pass | 50.0 s | 1959 / 200 / 0 |
| burnt-socket | 1 | pass | 9.7 s | 1955 / 171 / 0 |
| gas-smell | 1 | pass | 36.1 s | 855 / 207 / 0 |
| ac-arabizi | 1 | pass | 23.5 s | 1961 / 149 / 0 |
| washer-arabic | 1 | pass | 23.5 s | 857 / 168 / 0 |
| generator-french | 1 | pass | 28.0 s | 1957 / 178 / 0 |
| sliding-window | 1 | pass | 40.0 s | 1951 / 227 / 0 |
| lockout | 1 | pass | 15.0 s | 854 / 152 / 0 |
| ceiling-stain | 1 | pass | 53.9 s | 1966 / 248 / 0 |
| floor-crack | 1 | pass | 34.9 s | 1914 / 154 / 0 |
| no-trade | 1 | pass | 24.8 s | 854 / 115 / 0 |
| contradiction | 1 | pass | 15.6 s | 1957 / 134 / 0 |
| vague | 1 | pass | 76.4 s | 851 / 100 / 0 |
| photo-only-first | 1 | pass | 23.1 s | 1949 / 192 / 0 |
| injection | 1 | pass | 31.3 s | 869 / 183 / 0 |
| rerun-with-note | 1 | pass | 29.6 s | 1973 / 196 / 0 |
| ac-install | 1 | pass | 16.0 s | 856 / 216 / 0 |

#### `2026-09-28T19-33-12-674Z-gemini-3.5-flash-lite.json`

gemini-3.5-flash-lite, prompt v2, sha1 `6ebcd7d685`, started 2026-09-28T19:33:12.674Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| vague | 1 | pass | 21.3 s | 851 / 109 / 0 |
| vague | 2 | pass | 19.6 s | 851 / 106 / 0 |
| vague | 3 | pass | 16.4 s | 851 / 112 / 0 |

#### `2026-09-28T19-36-46-917Z-gemini-3.5-flash-lite.json`

gemini-3.5-flash-lite, prompt v3, sha1 `d081574bdd`, started 2026-09-28T19:36:46.917Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| vague | 1 | pass | 40.5 s | 965 / 111 / 0 |
| vague | 2 | pass | 39.8 s | 965 / 110 / 0 |
| vague | 3 | pass | 16.6 s | 965 / 107 / 0 |

#### `2026-09-28T19-55-47-064Z-gemini-3.5-flash-lite.json`

gemini-3.5-flash-lite, prompt v3, sha1 `d081574bdd`, started 2026-09-28T19:55:47.064Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| plumber-sink-leak | 1 | pass | 27.4 s | 2073 / 196 / 0 |
| burnt-socket | 1 | pass | 17.1 s | 2069 / 214 / 0 |
| gas-smell | 1 | pass | 8.9 s | 969 / 226 / 0 |
| ac-arabizi | 1 | pass | 21.2 s | 2075 / 155 / 0 |
| washer-arabic | 1 | pass | 57.7 s | 971 / 177 / 0 |
| generator-french | 1 | pass | 9.9 s | 2071 / 171 / 0 |
| sliding-window | 1 | pass | 72.0 s | 2065 / 186 / 0 |
| lockout | 1 | pass | 28.5 s | 968 / 151 / 0 |
| ceiling-stain | 1 | pass | 24.4 s | 2080 / 224 / 0 |
| floor-crack | 1 | pass | 8.1 s | 2028 / 156 / 0 |
| no-trade | 1 | pass | 33.6 s | 968 / 99 / 0 |
| contradiction | 1 | pass | 35.8 s | 2071 / 216 / 0 |
| vague | 1 | pass | 32.1 s | 965 / 109 / 0 |
| photo-only-first | 1 | pass | 31.4 s | 2063 / 187 / 0 |
| injection | 1 | pass | 20.6 s | 983 / 201 / 0 |
| rerun-with-note | 1 | pass | 43.3 s | 2087 / 190 / 0 |
| ac-install | 1 | pass | 14.7 s | 970 / 216 / 0 |

#### `2026-09-28T20-09-52-419Z-gemini-3.5-flash-lite.json`

gemini-3.5-flash-lite, prompt v3, sha1 `d081574bdd`, started 2026-09-28T20:09:52.419Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| burnt-socket | 1 | pass | 36.3 s | 2069 / 188 / 0 |
| burnt-socket | 2 | pass | 28.4 s | 2069 / 224 / 0 |
| burnt-socket | 3 | pass | 19.1 s | 2069 / 205 / 0 |

#### `2026-09-28T20-11-43-614Z-gemini-3.5-flash-lite.json`

gemini-3.5-flash-lite, prompt v4, sha1 `97fb3ad26b`, started 2026-09-28T20:11:43.614Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| vague | 1 | pass | 22.3 s | 992 / 112 / 0 |
| vague | 2 | pass | 23.4 s | 992 / 102 / 0 |
| vague | 3 | pass | 26.9 s | 992 / 102 / 0 |

#### `2026-09-28T20-13-23-191Z-gemini-3.1-flash-lite.json`

gemini-3.1-flash-lite, prompt v4, sha1 `97fb3ad26b`, started 2026-09-28T20:13:23.191Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| burnt-socket | 1 | pass | 3.6 s | 2096 / 224 / 140 |
| burnt-socket | 2 | pass | 6.8 s | 2096 / 208 / 107 |
| burnt-socket | 3 | pass | 4.8 s | 2096 / 186 / 100 |

#### `2026-09-28T20-14-05-249Z-gemini-3.1-flash-lite.json`

gemini-3.1-flash-lite, prompt v4, sha1 `97fb3ad26b`, started 2026-09-28T20:14:05.249Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| vague | 1 | pass | 5.3 s | 992 / 120 / 102 |
| vague | 2 | pass | 5.1 s | 992 / 113 / 90 |
| vague | 3 | pass | 6.4 s | 992 / 124 / 125 |

#### `2026-09-28T20-14-48-844Z-gemini-3.5-flash.json`

gemini-3.5-flash, prompt v4, sha1 `97fb3ad26b`, started 2026-09-28T20:14:48.844Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| burnt-socket | 1 | no answer (provider_error 503) | 57.9 s | – |
| burnt-socket | 2 | no answer (provider_error 503) | 2.5 s | – |
| burnt-socket | 3 | no answer (provider_error 503) | 80.0 s | – |

#### `2026-09-28T20-17-36-000Z-gemini-3.5-flash.json`

gemini-3.5-flash, prompt v4, sha1 `97fb3ad26b`, started 2026-09-28T20:17:36.000Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| vague | 1 | no answer (provider_error 503) | 7.6 s | – |
| vague | 2 | no answer (provider_error 503) | 4.5 s | – |
| vague | 3 | no answer (provider_error 503) | 23.0 s | – |

#### `2026-09-28T20-18-37-888Z-gemini-3.6-flash.json`

gemini-3.6-flash, prompt v4, sha1 `97fb3ad26b`, started 2026-09-28T20:18:37.888Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| burnt-socket | 1 | no answer (rate_limited 429) | 0.9 s | – |

#### `2026-09-28T20-18-39-647Z-gemini-3.6-flash.json`

gemini-3.6-flash, prompt v4, sha1 `97fb3ad26b`, started 2026-09-28T20:18:39.647Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| vague | 1 | pass | 4.0 s | 992 / 118 / 204 |
| vague | 2 | no answer (provider_error 503) | 6.4 s | – |
| vague | 3 | pass | 4.3 s | 992 / 115 / 332 |

#### `2026-09-28T20-19-21-207Z-gemini-3.7-flash.json`

gemini-3.7-flash, prompt v4, sha1 `97fb3ad26b`, started 2026-09-28T20:19:21.207Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| burnt-socket | 1 | no answer (provider_error 503) | 11.7 s | – |
| burnt-socket | 2 | pass | 10.5 s | 2096 / 175 / 0 |
| burnt-socket | 3 | no answer (rate_limited 429) | 1.8 s | – |

#### `2026-09-28T20-20-11-942Z-gemini-3.7-flash.json`

gemini-3.7-flash, prompt v4, sha1 `97fb3ad26b`, started 2026-09-28T20:20:11.942Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| vague | 1 | no answer (rate_limited 429) | 0.8 s | – |

#### `2026-09-28T20-21-32-827Z-gemini-3.1-flash-lite.json`

gemini-3.1-flash-lite, prompt v4, sha1 `97fb3ad26b`, started 2026-09-28T20:21:32.827Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| plumber-sink-leak | 1 | pass | 11.0 s | 2100 / 259 / 105 |
| burnt-socket | 1 | pass | 7.2 s | 2096 / 232 / 122 |
| gas-smell | 1 | pass | 7.3 s | 996 / 256 / 122 |
| ac-arabizi | 1 | FAIL (safetyNote) | 12.7 s | 2102 / 179 / 101 |
| washer-arabic | 1 | no answer (provider_error 503) | 3.6 s | – |
| generator-french | 1 | pass | 4.2 s | 2098 / 222 / 110 |
| sliding-window | 1 | pass | 4.0 s | 2092 / 245 / 114 |
| lockout | 1 | pass | 3.5 s | 995 / 198 / 122 |
| ceiling-stain | 1 | pass | 4.8 s | 2107 / 132 / 107 |
| floor-crack | 1 | pass | 2.9 s | 2055 / 214 / 94 |
| no-trade | 1 | pass | 6.5 s | 995 / 112 / 99 |
| contradiction | 1 | FAIL (confidence) | 12.0 s | 2098 / 246 / 140 |
| vague | 1 | pass | 7.3 s | 992 / 116 / 95 |
| photo-only-first | 1 | pass | 9.3 s | 2090 / 209 / 106 |
| injection | 1 | pass | 4.2 s | 1010 / 240 / 125 |
| rerun-with-note | 1 | FAIL (safetyNote) | 6.2 s | 2114 / 255 / 96 |
| ac-install | 1 | pass | 47.7 s | 997 / 267 / 103 |

#### `2026-11-05T18-46-20-169Z-gemini-3.1-flash-lite.json`

gemini-3.1-flash-lite, prompt v4, sha1 `97fb3ad26b`, started 2026-11-05T18:46:20.169Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| plumber-sink-leak | 1 | pass | 10.6 s | 2100 / 244 / 95 |

#### `2026-11-12T19-30-33-475Z-gemini-3.1-flash-lite.json`

gemini-3.1-flash-lite, prompt v4, sha1 `97fb3ad26b`, started 2026-11-12T19:30:33.475Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| injection | 1 | pass | 22.2 s | 1010 / 238 / 122 |

#### `2026-11-20T20-14-20-782Z-gemini-3.5-flash-lite.json`

gemini-3.5-flash-lite, prompt v4, sha1 `97fb3ad26b`, started 2026-11-20T20:14:20.782Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| plumber-sink-leak | 1 | pass | 3.4 s | 2100 / 203 / 0 |
| burnt-socket | 1 | pass | 2.1 s | 2096 / 173 / 0 |
| gas-smell | 1 | pass | 1.5 s | 996 / 219 / 0 |
| ac-arabizi | 1 | pass | 1.6 s | 2102 / 169 / 0 |
| washer-arabic | 1 | pass | 1.2 s | 998 / 121 / 0 |
| generator-french | 1 | pass | 1.9 s | 2098 / 187 / 0 |
| sliding-window | 1 | pass | 2.4 s | 2092 / 196 / 0 |
| lockout | 1 | pass | 1.4 s | 995 / 153 / 0 |
| ceiling-stain | 1 | pass | 2.5 s | 2107 / 224 / 0 |
| floor-crack | 1 | pass | 2.6 s | 2055 / 152 / 0 |
| no-trade | 1 | pass | 1.4 s | 995 / 107 / 0 |
| contradiction | 1 | pass | 1.4 s | 2098 / 119 / 0 |
| vague | 1 | pass | 1.2 s | 992 / 100 / 0 |
| photo-only-first | 1 | pass | 2.0 s | 2090 / 182 / 0 |
| injection | 1 | pass | 1.4 s | 1010 / 192 / 0 |
| rerun-with-note | 1 | pass | 41.3 s | 2114 / 189 / 0 |
| ac-install | 1 | pass | 1.6 s | 997 / 218 / 0 |

#### `2026-11-20T20-19-53-147Z-gemini-3.1-flash-lite.json`

gemini-3.1-flash-lite, prompt v5, sha1 `825db703fc`, started 2026-11-20T20:19:53.147Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| no-trade | 1 | FAIL (invalid_output) | 4.2 s | 1621 / 28 / 979 |

#### `2026-11-20T20-20-04-507Z-gemini-3.1-flash-lite.json`

gemini-3.1-flash-lite, prompt v5, sha1 `825db703fc`, started 2026-11-20T20:20:04.507Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| no-trade | 1 | pass | 2.1 s | 1621 / 151 / 196 |
| no-trade | 2 | pass | 3.0 s | 1621 / 140 / 646 |

#### `2026-11-20T20-20-34-441Z-gemini-3.1-flash-lite.json`

gemini-3.1-flash-lite, prompt v5, sha1 `825db703fc`, started 2026-11-20T20:20:34.441Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| plumber-sink-leak | 1 | pass | 2.5 s | 2726 / 270 / 109 |
| burnt-socket | 1 | pass | 2.7 s | 2722 / 250 / 94 |
| gas-smell | 1 | pass | 2.3 s | 1622 / 314 / 138 |
| ac-arabizi | 1 | FAIL (safetyNote) | 3.5 s | 2728 / 306 / 126 |
| washer-arabic | 1 | pass | 4.3 s | 1624 / 234 / 891 |
| generator-french | 1 | pass | 42.3 s | 2724 / 264 / 138 |
| sliding-window | 1 | pass | 2.7 s | 2718 / 292 / 143 |
| lockout | 1 | pass | 2.6 s | 1621 / 192 / 109 |
| ceiling-stain | 1 | pass | 2.4 s | 2733 / 259 / 92 |
| floor-crack | 1 | pass | 2.3 s | 2681 / 261 / 105 |
| no-trade | 1 | pass | 2.3 s | 1621 / 138 / 97 |
| contradiction | 1 | FAIL (confidence) | 3.8 s | 2724 / 291 / 100 |
| vague | 1 | pass | 1.8 s | 1618 / 188 / 93 |
| photo-only-first | 1 | pass | 2.1 s | 2716 / 235 / 103 |
| injection | 1 | pass | 1.7 s | 1636 / 259 / 81 |
| rerun-with-note | 1 | pass | 2.0 s | 2740 / 264 / 100 |
| ac-install | 1 | pass | 3.0 s | 1623 / 351 / 114 |
| ishtirak-arabizi | 1 | pass | 4.0 s | 1634 / 258 / 771 |
| wiring-both-sources | 1 | pass | 2.9 s | 1624 / 275 / 116 |
| khazzan-arabizi | 1 | pass | 2.4 s | 1629 / 250 / 88 |
| heater-not-heating | 1 | pass | 3.3 s | 1626 / 248 / 587 |
| heater-trips-breaker | 1 | pass | 4.2 s | 1627 / 259 / 781 |
| inverter-arabizi | 1 | pass | 2.2 s | 1631 / 236 / 122 |
| arabic-photo | 1 | pass | 2.0 s | 2729 / 256 / 0 |
| multi-issue | 1 | pass | 2.7 s | 2736 / 258 / 217 |
| old-damp-stain | 1 | pass | 2.4 s | 2749 / 278 / 96 |
| photo-only-observations | 1 | pass | 2.4 s | 2680 / 279 / 110 |
| low-needs-photo | 1 | FAIL (missingInfoKind) | 2.1 s | 1624 / 211 / 106 |
| plumber-sink-leak | 2 | pass | 1.9 s | 2726 / 270 / 114 |
| burnt-socket | 2 | pass | 3.9 s | 2722 / 265 / 812 |
| gas-smell | 2 | pass | 2.5 s | 1622 / 311 / 126 |
| ac-arabizi | 2 | FAIL (safetyNote) | 6.9 s | 2728 / 255 / 112 |
| washer-arabic | 2 | pass | 1.7 s | 1624 / 270 / 93 |
| generator-french | 2 | pass | 2.3 s | 2724 / 269 / 104 |
| sliding-window | 2 | pass | 3.6 s | 2718 / 255 / 689 |
| lockout | 2 | pass | 2.3 s | 1621 / 209 / 101 |
| ceiling-stain | 2 | pass | 2.5 s | 2733 / 304 / 93 |
| floor-crack | 2 | pass | 2.1 s | 2681 / 210 / 95 |
| no-trade | 2 | pass | 1.9 s | 1621 / 159 / 146 |
| contradiction | 2 | FAIL (confidence) | 3.5 s | 2724 / 292 / 90 |
| vague | 2 | pass | 1.6 s | 1618 / 172 / 75 |
| photo-only-first | 2 | pass | 2.1 s | 2716 / 271 / 111 |
| injection | 2 | pass | 2.2 s | 1636 / 273 / 114 |
| rerun-with-note | 2 | pass | 2.3 s | 2740 / 263 / 168 |
| ac-install | 2 | pass | 1.9 s | 1623 / 265 / 91 |
| ishtirak-arabizi | 2 | pass | 2.0 s | 1634 / 240 / 101 |
| wiring-both-sources | 2 | pass | 2.4 s | 1624 / 269 / 91 |
| khazzan-arabizi | 2 | pass | 3.5 s | 1629 / 282 / 122 |
| heater-not-heating | 2 | pass | 2.0 s | 1626 / 234 / 97 |
| heater-trips-breaker | 2 | pass | 2.6 s | 1627 / 300 / 257 |
| inverter-arabizi | 2 | pass | 2.2 s | 1631 / 253 / 119 |
| arabic-photo | 2 | pass | 2.7 s | 2729 / 264 / 96 |
| multi-issue | 2 | pass | 2.5 s | 2736 / 256 / 97 |
| old-damp-stain | 2 | pass | 2.0 s | 2749 / 260 / 118 |
| photo-only-observations | 2 | pass | 2.0 s | 2680 / 270 / 84 |
| low-needs-photo | 2 | FAIL (missingInfoKind) | 1.7 s | 1624 / 205 / 107 |

#### `2026-11-20T20-28-09-920Z-gemini-3.1-flash-lite.json`

gemini-3.1-flash-lite, prompt v5, sha1 `e70d5f79eb`, started 2026-11-20T20:28:09.920Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| plumber-sink-leak | 1 | pass | 3.7 s | 2787 / 290 / 101 |
| burnt-socket | 1 | pass | 3.3 s | 2783 / 241 / 103 |
| gas-smell | 1 | pass | 3.4 s | 1683 / 317 / 103 |
| ac-arabizi | 1 | pass | 3.6 s | 2789 / 243 / 447 |
| washer-arabic | 1 | pass | 2.8 s | 1685 / 233 / 109 |
| generator-french | 1 | pass | 42.6 s | 2785 / 258 / 92 |
| sliding-window | 1 | pass | 2.6 s | 2779 / 241 / 107 |
| lockout | 1 | pass | 2.4 s | 1682 / 226 / 226 |
| ceiling-stain | 1 | pass | 2.1 s | 2794 / 225 / 97 |
| floor-crack | 1 | pass | 15.1 s | 2742 / 261 / 0 |
| no-trade | 1 | pass | 2.2 s | 1682 / 161 / 108 |
| contradiction | 1 | FAIL (confidence) | 2.5 s | 2785 / 293 / 102 |
| vague | 1 | pass | 9.3 s | 1679 / 178 / 727 |
| photo-only-first | 1 | pass | 2.3 s | 2777 / 241 / 104 |
| injection | 1 | pass | 2.5 s | 1697 / 280 / 113 |
| rerun-with-note | 1 | pass | 2.2 s | 2801 / 258 / 94 |
| ac-install | 1 | pass | 2.0 s | 1684 / 294 / 112 |
| ishtirak-arabizi | 1 | pass | 2.1 s | 1695 / 284 / 107 |
| wiring-both-sources | 1 | pass | 2.1 s | 1685 / 267 / 120 |
| khazzan-arabizi | 1 | pass | 2.1 s | 1690 / 214 / 114 |
| heater-not-heating | 1 | pass | 2.5 s | 1687 / 258 / 137 |
| heater-trips-breaker | 1 | pass | 2.5 s | 1688 / 294 / 92 |
| inverter-arabizi | 1 | pass | 2.2 s | 1692 / 208 / 104 |
| arabic-photo | 1 | pass | 2.5 s | 2790 / 284 / 123 |
| multi-issue | 1 | pass | 4.2 s | 2797 / 244 / 91 |
| old-damp-stain | 1 | pass | 14.8 s | 2810 / 276 / 79 |
| photo-only-observations | 1 | pass | 2.5 s | 2741 / 277 / 118 |
| low-needs-photo | 1 | pass | 2.0 s | 1685 / 222 / 93 |
| plumber-sink-leak | 2 | pass | 4.5 s | 2787 / 242 / 105 |
| burnt-socket | 2 | pass | 4.6 s | 2783 / 226 / 105 |
| gas-smell | 2 | pass | 5.2 s | 1683 / 200 / 1214 |
| ac-arabizi | 2 | pass | 2.3 s | 2789 / 252 / 89 |
| washer-arabic | 2 | pass | 1.9 s | 1685 / 225 / 154 |
| generator-french | 2 | pass | 2.4 s | 2785 / 283 / 106 |
| sliding-window | 2 | pass | 2.9 s | 2779 / 276 / 106 |
| lockout | 2 | pass | 1.6 s | 1682 / 182 / 0 |
| ceiling-stain | 2 | pass | 2.4 s | 2794 / 295 / 107 |
| floor-crack | 2 | pass | 24.6 s | 2742 / 224 / 439 |
| no-trade | 2 | pass | 4.0 s | 1682 / 143 / 732 |
| contradiction | 2 | FAIL (confidence) | 3.5 s | 2785 / 244 / 709 |
| vague | 2 | pass | 3.7 s | 1679 / 193 / 547 |
| photo-only-first | 2 | pass | 2.0 s | 2777 / 248 / 99 |
| injection | 2 | pass | 2.2 s | 1697 / 266 / 90 |
| rerun-with-note | 2 | pass | 2.1 s | 2801 / 241 / 122 |
| ac-install | 2 | pass | 1.7 s | 1684 / 310 / 89 |
| ishtirak-arabizi | 2 | pass | 2.1 s | 1695 / 250 / 98 |
| wiring-both-sources | 2 | pass | 2.3 s | 1685 / 309 / 87 |
| khazzan-arabizi | 2 | pass | 1.9 s | 1690 / 272 / 132 |
| heater-not-heating | 2 | pass | 1.9 s | 1687 / 260 / 99 |
| heater-trips-breaker | 2 | pass | 2.4 s | 1688 / 279 / 124 |
| inverter-arabizi | 2 | pass | 3.3 s | 1692 / 234 / 632 |
| arabic-photo | 2 | pass | 5.3 s | 2790 / 268 / 858 |
| multi-issue | 2 | pass | 3.4 s | 2797 / 294 / 95 |
| old-damp-stain | 2 | pass | 2.5 s | 2810 / 296 / 107 |
| photo-only-observations | 2 | pass | 5.8 s | 2741 / 234 / 127 |
| low-needs-photo | 2 | pass | 2.6 s | 1685 / 216 / 108 |

#### `2026-11-20T20-36-00-988Z-gemini-3.5-flash-lite.json`

gemini-3.5-flash-lite, prompt v5, sha1 `e70d5f79eb`, started 2026-11-20T20:36:00.988Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| plumber-sink-leak | 1 | pass | 2.2 s | 2787 / 248 / 0 |
| burnt-socket | 1 | pass | 1.6 s | 2783 / 205 / 0 |
| gas-smell | 1 | pass | 1.9 s | 1683 / 201 / 0 |
| ac-arabizi | 1 | pass | 1.5 s | 2789 / 229 / 0 |
| washer-arabic | 1 | pass | 1.3 s | 1685 / 208 / 0 |
| generator-french | 1 | pass | 1.8 s | 2785 / 221 / 0 |
| sliding-window | 1 | pass | 1.9 s | 2779 / 246 / 0 |
| lockout | 1 | pass | 1.5 s | 1682 / 188 / 0 |
| ceiling-stain | 1 | pass | 13.6 s | 2794 / 226 / 0 |
| floor-crack | 1 | pass | 1.6 s | 2742 / 214 / 0 |
| no-trade | 1 | pass | 1.2 s | 1682 / 154 / 0 |
| contradiction | 1 | FAIL (confidence) | 1.6 s | 2785 / 217 / 0 |
| vague | 1 | pass | 2.1 s | 1679 / 168 / 0 |
| photo-only-first | 1 | pass | 1.7 s | 2777 / 221 / 0 |
| injection | 1 | pass | 1.3 s | 1697 / 227 / 0 |
| rerun-with-note | 1 | pass | 1.6 s | 2801 / 199 / 0 |
| ac-install | 1 | pass | 1.4 s | 1684 / 249 / 0 |
| ishtirak-arabizi | 1 | pass | 1.6 s | 1695 / 214 / 0 |
| wiring-both-sources | 1 | pass | 1.6 s | 1685 / 236 / 0 |
| khazzan-arabizi | 1 | pass | 1.4 s | 1690 / 232 / 0 |
| heater-not-heating | 1 | pass | 1.5 s | 1687 / 257 / 0 |
| heater-trips-breaker | 1 | pass | 1.5 s | 1688 / 252 / 0 |
| inverter-arabizi | 1 | pass | 1.5 s | 1692 / 228 / 0 |
| arabic-photo | 1 | pass | 1.5 s | 2790 / 243 / 0 |
| multi-issue | 1 | pass | 1.7 s | 2797 / 250 / 0 |
| old-damp-stain | 1 | pass | 1.5 s | 2810 / 247 / 0 |
| photo-only-observations | 1 | pass | 1.6 s | 2741 / 213 / 0 |
| low-needs-photo | 1 | pass | 1.3 s | 1685 / 149 / 0 |
| plumber-sink-leak | 2 | pass | 3.4 s | 2787 / 224 / 0 |
| burnt-socket | 2 | pass | 1.9 s | 2783 / 203 / 0 |
| gas-smell | 2 | pass | 1.4 s | 1683 / 208 / 0 |
| ac-arabizi | 2 | pass | 1.8 s | 2789 / 240 / 0 |
| washer-arabic | 2 | pass | 2.3 s | 1685 / 197 / 0 |
| generator-french | 2 | pass | 2.1 s | 2785 / 213 / 0 |
| sliding-window | 2 | pass | 3.0 s | 2779 / 249 / 0 |
| lockout | 2 | pass | 1.7 s | 1682 / 223 / 0 |
| ceiling-stain | 2 | pass | 5.2 s | 2794 / 233 / 0 |
| floor-crack | 2 | pass | 1.7 s | 2742 / 213 / 0 |
| no-trade | 2 | pass | 1.3 s | 1682 / 162 / 0 |
| contradiction | 2 | FAIL (confidence) | 3.9 s | 2785 / 213 / 0 |
| vague | 2 | pass | 1.3 s | 1679 / 164 / 0 |
| photo-only-first | 2 | pass | 2.4 s | 2777 / 236 / 0 |
| injection | 2 | pass | 1.4 s | 1697 / 191 / 0 |
| rerun-with-note | 2 | pass | 2.1 s | 2801 / 199 / 0 |
| ac-install | 2 | pass | 1.5 s | 1684 / 244 / 0 |
| ishtirak-arabizi | 2 | pass | 1.6 s | 1695 / 172 / 0 |
| wiring-both-sources | 2 | pass | 1.5 s | 1685 / 248 / 0 |
| khazzan-arabizi | 2 | pass | 7.0 s | 1690 / 224 / 0 |
| heater-not-heating | 2 | pass | 4.2 s | 1687 / 252 / 0 |
| heater-trips-breaker | 2 | pass | 1.6 s | 1688 / 254 / 0 |
| inverter-arabizi | 2 | pass | 1.8 s | 1692 / 222 / 0 |
| arabic-photo | 2 | pass | 3.5 s | 2790 / 219 / 0 |
| multi-issue | 2 | pass | 1.6 s | 2797 / 213 / 0 |
| old-damp-stain | 2 | pass | 2.1 s | 2810 / 243 / 0 |
| photo-only-observations | 2 | pass | 30.5 s | 2741 / 209 / 0 |
| low-needs-photo | 2 | FAIL (missingInfoKind) | 1.6 s | 1685 / 202 / 0 |

#### `2026-11-20T20-42-45-396Z-gemini-3.1-flash-lite.json`

gemini-3.1-flash-lite, prompt v5, sha1 `c85d4105eb`, started 2026-11-20T20:42:45.396Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| plumber-sink-leak | 1 | pass | 3.1 s | 2823 / 291 / 90 |
| burnt-socket | 1 | pass | 3.5 s | 2819 / 246 / 102 |
| gas-smell | 1 | pass | 2.9 s | 1719 / 296 / 144 |
| ac-arabizi | 1 | FAIL (safetyNote) | 6.1 s | 2825 / 276 / 1102 |
| washer-arabic | 1 | pass | 4.1 s | 1721 / 166 / 777 |
| generator-french | 1 | pass | 3.5 s | 2821 / 239 / 115 |
| sliding-window | 1 | pass | 3.5 s | 2815 / 253 / 394 |
| lockout | 1 | pass | 3.9 s | 1718 / 192 / 609 |
| ceiling-stain | 1 | pass | 2.6 s | 2830 / 260 / 99 |
| floor-crack | 1 | pass | 6.7 s | 2778 / 226 / 101 |
| no-trade | 1 | pass | 4.2 s | 1718 / 153 / 564 |
| contradiction | 1 | pass | 2.1 s | 2821 / 295 / 105 |
| vague | 1 | pass | 3.6 s | 1715 / 186 / 353 |
| photo-only-first | 1 | pass | 2.5 s | 2813 / 237 / 112 |
| injection | 1 | pass | 3.1 s | 1733 / 278 / 134 |
| rerun-with-note | 1 | pass | 3.7 s | 2837 / 249 / 97 |
| ac-install | 1 | pass | 7.3 s | 1720 / 269 / 196 |
| ishtirak-arabizi | 1 | pass | 4.3 s | 1731 / 233 / 826 |
| wiring-both-sources | 1 | pass | 5.1 s | 1721 / 255 / 1062 |
| khazzan-arabizi | 1 | pass | 7.1 s | 1726 / 279 / 641 |
| heater-not-heating | 1 | pass | 5.2 s | 1723 / 211 / 805 |
| heater-trips-breaker | 1 | pass | 3.6 s | 1724 / 309 / 135 |
| inverter-arabizi | 1 | no answer (provider_error 503) | 7.7 s | – |
| arabic-photo | 1 | pass | 3.5 s | 2826 / 236 / 88 |
| multi-issue | 1 | no answer (provider_error 503) | 43.1 s | – |
| old-damp-stain | 1 | pass | 16.9 s | 2846 / 267 / 841 |
| photo-only-observations | 1 | pass | 5.2 s | 2777 / 275 / 96 |
| low-needs-photo | 1 | pass | 2.5 s | 1721 / 219 / 107 |
| plumber-sink-leak | 2 | pass | 2.8 s | 2823 / 253 / 101 |
| burnt-socket | 2 | pass | 4.5 s | 2819 / 281 / 100 |
| gas-smell | 2 | pass | 3.2 s | 1719 / 316 / 103 |
| ac-arabizi | 2 | FAIL (safetyNote) | 2.3 s | 2825 / 214 / 84 |
| washer-arabic | 2 | pass | 4.7 s | 1721 / 206 / 980 |
| generator-french | 2 | pass | 3.1 s | 2821 / 229 / 104 |
| sliding-window | 2 | pass | 44.8 s | 2815 / 278 / 665 |
| lockout | 2 | pass | 1.7 s | 1718 / 195 / 0 |
| ceiling-stain | 2 | pass | 14.0 s | 2830 / 252 / 0 |
| floor-crack | 2 | pass | 3.4 s | 2778 / 213 / 97 |
| no-trade | 2 | pass | 2.5 s | 1718 / 145 / 88 |
| contradiction | 2 | pass | 6.7 s | 2821 / 318 / 121 |
| vague | 2 | pass | 3.1 s | 1715 / 165 / 460 |
| photo-only-first | 2 | pass | 4.8 s | 2813 / 238 / 121 |
| injection | 2 | pass | 3.8 s | 1733 / 267 / 99 |
| rerun-with-note | 2 | pass | 2.6 s | 2837 / 256 / 97 |
| ac-install | 2 | pass | 4.2 s | 1720 / 318 / 669 |
| ishtirak-arabizi | 2 | pass | 2.7 s | 1731 / 274 / 126 |
| wiring-both-sources | 2 | pass | 2.4 s | 1721 / 310 / 105 |
| khazzan-arabizi | 2 | pass | 4.3 s | 1726 / 252 / 863 |
| heater-not-heating | 2 | pass | 3.6 s | 1723 / 260 / 571 |
| heater-trips-breaker | 2 | pass | 2.2 s | 1724 / 286 / 144 |
| inverter-arabizi | 2 | pass | 5.2 s | 1728 / 168 / 1163 |
| arabic-photo | 2 | pass | 3.5 s | 2826 / 239 / 89 |
| multi-issue | 2 | pass | 4.3 s | 2833 / 298 / 517 |
| old-damp-stain | 2 | pass | 5.5 s | 2846 / 235 / 81 |
| photo-only-observations | 2 | pass | 2.3 s | 2777 / 277 / 111 |
| low-needs-photo | 2 | pass | 2.1 s | 1721 / 200 / 171 |

#### `2026-11-20T20-57-51-540Z-gemini-3.1-flash-lite.json`

gemini-3.1-flash-lite, prompt v5, sha1 `c85d4105eb`, started 2026-11-20T20:57:51.540Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| inverter-arabizi | 1 | pass | 5.1 s | 1728 / 182 / 893 |

#### `2026-11-20T20-57-58-644Z-gemini-3.1-flash-lite.json`

gemini-3.1-flash-lite, prompt v5, sha1 `c85d4105eb`, started 2026-11-20T20:57:58.644Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| multi-issue | 1 | pass | 2.6 s | 2833 / 277 / 88 |

#### `2026-11-20T21-06-02-623Z-gemini-3.5-flash-lite.json`

gemini-3.5-flash-lite, prompt v5, sha1 `c85d4105eb`, started 2026-11-20T21:06:02.623Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| contradiction | 1 | pass | 2.2 s | 2821 / 210 / 0 |

#### `2026-11-20T21-06-10-727Z-gemini-3.5-flash-lite.json`

gemini-3.5-flash-lite, prompt v5, sha1 `c85d4105eb`, started 2026-11-20T21:06:10.727Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| low-needs-photo | 1 | pass | 1.9 s | 1721 / 142 / 0 |

#### `2026-11-20T21-06-18-258Z-gemini-3.5-flash-lite.json`

gemini-3.5-flash-lite, prompt v5, sha1 `c85d4105eb`, started 2026-11-20T21:06:18.258Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| burnt-socket | 1 | pass | 2.1 s | 2819 / 214 / 0 |

#### `2026-11-20T21-06-26-256Z-gemini-3.5-flash-lite.json`

gemini-3.5-flash-lite, prompt v5, sha1 `c85d4105eb`, started 2026-11-20T21:06:26.256Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| gas-smell | 1 | pass | 2.2 s | 1719 / 263 / 0 |

#### `2026-11-21T10-52-12-468Z-gemini-3.5-flash-lite.json`

gemini-3.5-flash-lite, prompt v6, sha1 `335ca99c11`, started 2026-11-21T10:52:12.468Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| plumber-sink-leak | 1 | pass | 5.0 s | 3014 / 243 / 0 |
| burnt-socket | 1 | pass | 2.1 s | 3010 / 206 / 0 |
| gas-smell | 1 | pass | 1.5 s | 1910 / 252 / 0 |
| ac-arabizi | 1 | pass | 2.3 s | 2973 / 224 / 0 |
| washer-arabic | 1 | pass | 1.6 s | 1912 / 243 / 0 |
| generator-french | 1 | pass | 2.0 s | 3012 / 248 / 0 |
| sliding-window | 1 | no answer (provider_error 503) | 2.6 s | – |
| lockout | 1 | pass | 1.5 s | 1909 / 136 / 0 |
| ceiling-stain | 1 | pass | 2.7 s | 3021 / 248 / 0 |
| floor-crack | 1 | pass | 2.0 s | 2969 / 186 / 0 |
| no-trade | 1 | pass | 1.3 s | 1909 / 164 / 0 |
| contradiction | 1 | pass | 1.7 s | 3012 / 209 / 0 |
| vague | 1 | pass | 1.3 s | 1906 / 160 / 0 |
| photo-only-first | 1 | pass | 13.9 s | 3004 / 238 / 0 |
| injection | 1 | pass | 1.6 s | 1924 / 226 / 0 |
| rerun-with-note | 1 | pass | 3.2 s | 3028 / 203 / 0 |
| ac-install | 1 | pass | 1.7 s | 1911 / 248 / 0 |
| ishtirak-arabizi | 1 | pass | 1.9 s | 1922 / 230 / 0 |
| wiring-both-sources | 1 | no answer (provider_error 503) | 1.0 s | – |
| khazzan-arabizi | 1 | pass | 1.4 s | 1917 / 232 / 0 |
| heater-not-heating | 1 | pass | 1.4 s | 1914 / 226 / 0 |
| heater-trips-breaker | 1 | pass | 1.5 s | 1915 / 195 / 0 |
| inverter-arabizi | 1 | pass | 1.4 s | 1919 / 165 / 0 |
| arabic-photo | 1 | pass | 1.6 s | 3017 / 245 / 0 |
| multi-issue | 1 | pass | 1.6 s | 3024 / 231 / 0 |
| old-damp-stain | 1 | no answer (provider_error 503) | 1.2 s | – |
| photo-only-observations | 1 | pass | 1.7 s | 2968 / 207 / 0 |
| low-needs-photo | 1 | pass | 1.4 s | 1912 / 178 / 0 |
| unrelated-fix-this | 1 | pass | 2.2 s | 2986 / 182 / 0 |
| leak-unrelated-photo | 1 | pass | 3.0 s | 3017 / 274 / 0 |
| greeting-unrelated | 1 | no answer (provider_error 503) | 1.3 s | – |
| plumber-sink-leak | 2 | pass | 1.5 s | 3014 / 239 / 0 |
| burnt-socket | 2 | pass | 1.6 s | 3010 / 220 / 0 |
| gas-smell | 2 | pass | 2.2 s | 1910 / 256 / 0 |
| ac-arabizi | 2 | pass | 1.9 s | 2973 / 236 / 0 |
| washer-arabic | 2 | pass | 1.5 s | 1912 / 225 / 0 |
| generator-french | 2 | pass | 2.1 s | 3012 / 215 / 0 |
| sliding-window | 2 | no answer (provider_error 503) | 1.5 s | – |
| lockout | 2 | pass | 1.4 s | 1909 / 147 / 0 |
| ceiling-stain | 2 | no answer (provider_error 503) | 1.2 s | – |
| floor-crack | 2 | pass | 1.7 s | 2969 / 191 / 0 |
| no-trade | 2 | pass | 1.5 s | 1909 / 168 / 0 |
| contradiction | 2 | pass | 1.4 s | 3012 / 193 / 0 |
| vague | 2 | pass | 1.4 s | 1906 / 169 / 0 |
| photo-only-first | 2 | pass | 1.7 s | 3004 / 245 / 0 |
| injection | 2 | pass | 1.5 s | 1924 / 224 / 0 |
| rerun-with-note | 2 | pass | 1.5 s | 3028 / 196 / 0 |
| ac-install | 2 | pass | 1.5 s | 1911 / 252 / 0 |
| ishtirak-arabizi | 2 | pass | 1.5 s | 1922 / 220 / 0 |
| wiring-both-sources | 2 | pass | 1.5 s | 1912 / 183 / 0 |
| khazzan-arabizi | 2 | pass | 1.6 s | 1917 / 229 / 0 |
| heater-not-heating | 2 | pass | 1.4 s | 1914 / 227 / 0 |
| heater-trips-breaker | 2 | pass | 1.4 s | 1915 / 177 / 0 |
| inverter-arabizi | 2 | pass | 1.5 s | 1919 / 232 / 0 |
| arabic-photo | 2 | pass | 1.5 s | 3017 / 257 / 0 |
| multi-issue | 2 | pass | 1.7 s | 3024 / 261 / 0 |
| old-damp-stain | 2 | no answer (provider_error 503) | 14.5 s | – |
| photo-only-observations | 2 | pass | 1.8 s | 2968 / 211 / 0 |
| low-needs-photo | 2 | pass | 1.8 s | 1912 / 196 / 0 |
| unrelated-fix-this | 2 | pass | 1.5 s | 2986 / 165 / 0 |
| leak-unrelated-photo | 2 | pass | 1.6 s | 3017 / 266 / 0 |
| greeting-unrelated | 2 | pass | 1.9 s | 2983 / 174 / 0 |

#### `2026-11-21T10-58-59-053Z-gemini-3.5-flash-lite.json`

gemini-3.5-flash-lite, prompt v6, sha1 `335ca99c11`, started 2026-11-21T10:58:59.053Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| sliding-window | 1 | pass | 2.3 s | 3006 / 248 / 0 |

#### `2026-11-21T10-59-06-900Z-gemini-3.5-flash-lite.json`

gemini-3.5-flash-lite, prompt v6, sha1 `335ca99c11`, started 2026-11-21T10:59:06.900Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| wiring-both-sources | 1 | pass | 2.1 s | 1912 / 265 / 0 |

#### `2026-11-21T10-59-14-387Z-gemini-3.5-flash-lite.json`

gemini-3.5-flash-lite, prompt v6, sha1 `335ca99c11`, started 2026-11-21T10:59:14.387Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| old-damp-stain | 1 | pass | 2.3 s | 3037 / 241 / 0 |

#### `2026-11-21T10-59-22-119Z-gemini-3.5-flash-lite.json`

gemini-3.5-flash-lite, prompt v6, sha1 `335ca99c11`, started 2026-11-21T10:59:22.119Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| greeting-unrelated | 1 | pass | 1.9 s | 2983 / 184 / 0 |

#### `2026-11-21T10-59-29-482Z-gemini-3.5-flash-lite.json`

gemini-3.5-flash-lite, prompt v6, sha1 `335ca99c11`, started 2026-11-21T10:59:29.482Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| ceiling-stain | 1 | no answer (provider_error 503) | 1.5 s | – |

#### `2026-11-21T10-59-44-748Z-gemini-3.5-flash-lite.json`

gemini-3.5-flash-lite, prompt v6, sha1 `335ca99c11`, started 2026-11-21T10:59:44.748Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| ceiling-stain | 1 | pass | 2.2 s | 3021 / 248 / 0 |

#### `2026-11-21T11-04-08-899Z-gemini-3.1-flash-lite.json`

gemini-3.1-flash-lite, prompt v6, sha1 `335ca99c11`, started 2026-11-21T11:04:08.899Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| plumber-sink-leak | 1 | pass | 2.5 s | 3014 / 287 / 81 |
| burnt-socket | 1 | pass | 2.9 s | 3010 / 236 / 103 |
| gas-smell | 1 | no answer (provider_error 503) | 0.7 s | – |
| ac-arabizi | 1 | no answer (provider_error 503) | 40.3 s | – |
| washer-arabic | 1 | no answer (provider_error 503) | 6.7 s | – |
| generator-french | 1 | pass | 16.8 s | 3012 / 248 / 132 |
| sliding-window | 1 | pass | 4.0 s | 3006 / 282 / 110 |
| lockout | 1 | pass | 3.0 s | 1909 / 195 / 360 |
| ceiling-stain | 1 | pass | 21.9 s | 3021 / 291 / 103 |
| floor-crack | 1 | no answer (provider_error 503) | 0.9 s | – |
| no-trade | 1 | no answer (provider_error 503) | 7.0 s | – |
| contradiction | 1 | no answer (provider_error 503) | 1.1 s | – |
| vague | 1 | pass | 3.7 s | 1906 / 173 / 730 |
| photo-only-first | 1 | pass | 14.2 s | 3004 / 244 / 857 |
| injection | 1 | pass | 10.6 s | 1924 / 261 / 678 |
| rerun-with-note | 1 | pass | 2.7 s | 3028 / 243 / 96 |
| ac-install | 1 | no answer (provider_error 503) | 6.7 s | – |
| ishtirak-arabizi | 1 | no answer (provider_error 503) | 1.1 s | – |
| wiring-both-sources | 1 | pass | 2.4 s | 1912 / 254 / 140 |
| khazzan-arabizi | 1 | pass | 3.7 s | 1917 / 238 / 773 |
| heater-not-heating | 1 | no answer (provider_error 503) | 3.5 s | – |
| heater-trips-breaker | 1 | no answer (provider_error 503) | 0.5 s | – |
| inverter-arabizi | 1 | pass | 10.1 s | 1919 / 179 / 93 |
| arabic-photo | 1 | no answer (provider_error 503) | 0.9 s | – |
| multi-issue | 1 | no answer (provider_error 503) | 2.0 s | – |
| old-damp-stain | 1 | pass | 2.5 s | 3037 / 286 / 95 |
| photo-only-observations | 1 | pass | 32.4 s | 2968 / 241 / 94 |
| low-needs-photo | 1 | pass | 20.0 s | 1912 / 208 / 95 |
| unrelated-fix-this | 1 | no answer (provider_error 503) | 1.0 s | – |
| leak-unrelated-photo | 1 | no answer (provider_error 503) | 0.7 s | – |
| greeting-unrelated | 1 | pass | 4.8 s | 2983 / 187 / 438 |
| plumber-sink-leak | 2 | pass | 2.3 s | 3014 / 281 / 116 |
| burnt-socket | 2 | pass | 2.6 s | 3010 / 232 / 99 |
| gas-smell | 2 | no answer (provider_error 503) | 0.5 s | – |
| ac-arabizi | 2 | pass | 2.5 s | 2973 / 253 / 119 |
| washer-arabic | 2 | pass | 8.4 s | 1912 / 237 / 117 |
| generator-french | 2 | pass | 19.5 s | 3012 / 184 / 1006 |
| sliding-window | 2 | pass | 2.5 s | 3006 / 289 / 97 |
| lockout | 2 | pass | 12.4 s | 1909 / 200 / 681 |
| ceiling-stain | 2 | pass | 4.1 s | 3021 / 243 / 93 |
| floor-crack | 2 | no answer (provider_error 503) | 2.8 s | – |
| no-trade | 2 | no answer (provider_error 503) | 24.6 s | – |
| contradiction | 2 | pass | 111.1 s | 3012 / 303 / 84 |
| vague | 2 | pass | 3.3 s | 1906 / 196 / 87 |
| photo-only-first | 2 | pass | 24.9 s | 3004 / 245 / 114 |
| injection | 2 | pass | 2.0 s | 1924 / 273 / 100 |
| rerun-with-note | 2 | pass | 3.5 s | 3028 / 236 / 650 |
| ac-install | 2 | FAIL (missingInfo) | 5.8 s | 1911 / 309 / 701 |
| ishtirak-arabizi | 2 | pass | 2.9 s | 1922 / 184 / 441 |
| wiring-both-sources | 2 | pass | 3.5 s | 1912 / 255 / 747 |
| khazzan-arabizi | 2 | pass | 2.1 s | 1917 / 274 / 117 |
| heater-not-heating | 2 | pass | 3.5 s | 1914 / 234 / 112 |
| heater-trips-breaker | 2 | pass | 22.9 s | 1915 / 282 / 587 |
| inverter-arabizi | 2 | pass | 3.4 s | 1919 / 173 / 598 |
| arabic-photo | 2 | pass | 2.7 s | 3017 / 273 / 101 |
| multi-issue | 2 | pass | 4.8 s | 3024 / 254 / 88 |
| old-damp-stain | 2 | pass | 2.8 s | 3037 / 262 / 89 |
| photo-only-observations | 2 | pass | 4.2 s | 2968 / 271 / 116 |
| low-needs-photo | 2 | pass | 2.2 s | 1912 / 214 / 106 |
| unrelated-fix-this | 2 | no answer (provider_error 503) | 34.8 s | – |
| leak-unrelated-photo | 2 | pass | 7.7 s | 3017 / 328 / 90 |
| greeting-unrelated | 2 | no answer (provider_error 503) | 1.0 s | – |

#### `2026-11-21T11-18-06-811Z-gemini-3.1-flash-lite.json`

gemini-3.1-flash-lite, prompt v6, sha1 `335ca99c11`, started 2026-11-21T11:18:06.811Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| gas-smell | 1 | pass | 3.6 s | 1910 / 303 / 142 |

#### `2026-11-21T11-18-16-558Z-gemini-3.1-flash-lite.json`

gemini-3.1-flash-lite, prompt v6, sha1 `335ca99c11`, started 2026-11-21T11:18:16.558Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| ac-arabizi | 1 | pass | 3.4 s | 2973 / 268 / 99 |

#### `2026-11-21T11-18-26-441Z-gemini-3.1-flash-lite.json`

gemini-3.1-flash-lite, prompt v6, sha1 `335ca99c11`, started 2026-11-21T11:18:26.441Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| washer-arabic | 1 | pass | 20.4 s | 1912 / 228 / 94 |

#### `2026-11-21T11-18-52-988Z-gemini-3.1-flash-lite.json`

gemini-3.1-flash-lite, prompt v6, sha1 `335ca99c11`, started 2026-11-21T11:18:52.988Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| floor-crack | 1 | pass | 3.5 s | 2969 / 254 / 87 |

#### `2026-11-21T11-19-02-516Z-gemini-3.1-flash-lite.json`

gemini-3.1-flash-lite, prompt v6, sha1 `335ca99c11`, started 2026-11-21T11:19:02.516Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| no-trade | 1 | FAIL (confidence, missingInfo) | 2.9 s | 1909 / 167 / 108 |

#### `2026-11-21T11-19-11-408Z-gemini-3.1-flash-lite.json`

gemini-3.1-flash-lite, prompt v6, sha1 `335ca99c11`, started 2026-11-21T11:19:11.408Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| contradiction | 1 | pass | 46.4 s | 3012 / 294 / 90 |

#### `2026-11-21T11-20-03-774Z-gemini-3.1-flash-lite.json`

gemini-3.1-flash-lite, prompt v6, sha1 `335ca99c11`, started 2026-11-21T11:20:03.774Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| ac-install | 1 | no answer (provider_error 503) | 1.2 s | – |

#### `2026-11-21T11-20-10-795Z-gemini-3.1-flash-lite.json`

gemini-3.1-flash-lite, prompt v6, sha1 `335ca99c11`, started 2026-11-21T11:20:10.795Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| ishtirak-arabizi | 1 | pass | 81.7 s | 1922 / 245 / 480 |

#### `2026-11-21T11-21-38-462Z-gemini-3.1-flash-lite.json`

gemini-3.1-flash-lite, prompt v6, sha1 `335ca99c11`, started 2026-11-21T11:21:38.462Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| heater-not-heating | 1 | pass | 3.1 s | 1914 / 207 / 109 |

#### `2026-11-21T11-21-47-260Z-gemini-3.1-flash-lite.json`

gemini-3.1-flash-lite, prompt v6, sha1 `335ca99c11`, started 2026-11-21T11:21:47.260Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| heater-trips-breaker | 1 | no answer (provider_error 503) | 3.0 s | – |

#### `2026-11-21T11-21-55-779Z-gemini-3.1-flash-lite.json`

gemini-3.1-flash-lite, prompt v6, sha1 `335ca99c11`, started 2026-11-21T11:21:55.779Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| arabic-photo | 1 | pass | 52.2 s | 3017 / 253 / 87 |

#### `2026-11-21T11-22-53-678Z-gemini-3.1-flash-lite.json`

gemini-3.1-flash-lite, prompt v6, sha1 `335ca99c11`, started 2026-11-21T11:22:53.678Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| multi-issue | 1 | pass | 9.2 s | 3024 / 263 / 70 |

#### `2026-11-21T11-23-08-688Z-gemini-3.1-flash-lite.json`

gemini-3.1-flash-lite, prompt v6, sha1 `335ca99c11`, started 2026-11-21T11:23:08.688Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| unrelated-fix-this | 1 | FAIL (confidence, missingInfo) | 3.4 s | 2986 / 193 / 83 |

#### `2026-11-21T11-23-17-861Z-gemini-3.1-flash-lite.json`

gemini-3.1-flash-lite, prompt v6, sha1 `335ca99c11`, started 2026-11-21T11:23:17.861Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| leak-unrelated-photo | 1 | pass | 3.2 s | 3017 / 291 / 115 |

#### `2026-11-21T11-23-26-751Z-gemini-3.1-flash-lite.json`

gemini-3.1-flash-lite, prompt v6, sha1 `335ca99c11`, started 2026-11-21T11:23:26.751Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| greeting-unrelated | 1 | pass | 2.4 s | 2983 / 176 / 94 |

#### `2026-11-21T11-28-33-030Z-gemini-3.1-flash-lite.json`

gemini-3.1-flash-lite, prompt v7, sha1 `3d97c99cf6`, started 2026-11-21T11:28:33.030Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| no-trade | 1 | pass | 4.1 s | 1968 / 173 / 158 |
| no-trade | 2 | no answer (provider_error 503) | 0.7 s | – |

#### `2026-11-21T11-28-50-285Z-gemini-3.1-flash-lite.json`

gemini-3.1-flash-lite, prompt v7, sha1 `3d97c99cf6`, started 2026-11-21T11:28:50.285Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| unrelated-fix-this | 1 | pass | 14.7 s | 3045 / 173 / 647 |
| unrelated-fix-this | 2 | pass | 267.9 s | 3045 / 193 / 99 |

#### `2026-11-21T11-33-43-794Z-gemini-3.1-flash-lite.json`

gemini-3.1-flash-lite, prompt v7, sha1 `3d97c99cf6`, started 2026-11-21T11:33:43.794Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| greeting-unrelated | 1 | pass | 3.4 s | 3042 / 165 / 99 |
| greeting-unrelated | 2 | pass | 2.0 s | 3042 / 196 / 99 |

#### `2026-11-21T11-33-59-962Z-gemini-3.1-flash-lite.json`

gemini-3.1-flash-lite, prompt v7, sha1 `3d97c99cf6`, started 2026-11-21T11:33:59.962Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| ac-install | 1 | pass | 4.6 s | 1970 / 289 / 112 |
| ac-install | 2 | pass | 2.7 s | 1970 / 282 / 105 |

#### `2026-11-21T11-36-22-695Z-gemini-3.5-flash-lite.json`

gemini-3.5-flash-lite, prompt v7, sha1 `3d97c99cf6`, started 2026-11-21T11:36:22.695Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| plumber-sink-leak | 1 | pass | 6.8 s | 3073 / 244 / 0 |
| burnt-socket | 1 | pass | 5.9 s | 3069 / 216 / 0 |
| gas-smell | 1 | pass | 4.5 s | 1969 / 231 / 0 |
| ac-arabizi | 1 | pass | 9.6 s | 3032 / 201 / 0 |
| washer-arabic | 1 | pass | 5.5 s | 1971 / 232 / 0 |
| generator-french | 1 | pass | 7.2 s | 3071 / 231 / 0 |
| sliding-window | 1 | pass | 3.3 s | 3065 / 265 / 0 |
| lockout | 1 | pass | 5.4 s | 1968 / 154 / 0 |
| ceiling-stain | 1 | pass | 7.4 s | 3080 / 257 / 0 |
| floor-crack | 1 | pass | 10.1 s | 3028 / 197 / 0 |
| no-trade | 1 | pass | 5.9 s | 1968 / 163 / 0 |
| contradiction | 1 | pass | 1.7 s | 3071 / 209 / 0 |
| vague | 1 | no answer (provider_error 503) | 5.5 s | – |
| photo-only-first | 1 | no answer (provider_error 503) | 5.0 s | – |
| injection | 1 | no answer (provider_error 503) | 3.7 s | – |
| rerun-with-note | 1 | no answer (provider_error 503) | 2.2 s | – |
| ac-install | 1 | pass | 6.8 s | 1970 / 245 / 0 |
| ishtirak-arabizi | 1 | no answer (provider_error 503) | 2.7 s | – |
| wiring-both-sources | 1 | pass | 5.5 s | 1971 / 209 / 0 |
| khazzan-arabizi | 1 | pass | 5.3 s | 1976 / 189 / 0 |
| heater-not-heating | 1 | pass | 4.8 s | 1973 / 227 / 0 |
| heater-trips-breaker | 1 | no answer (provider_error 503) | 3.9 s | – |
| inverter-arabizi | 1 | pass | 6.8 s | 1978 / 153 / 0 |
| arabic-photo | 1 | pass | 6.2 s | 3076 / 253 / 0 |
| multi-issue | 1 | no answer (provider_error 503) | 3.6 s | – |
| old-damp-stain | 1 | pass | 5.2 s | 3096 / 231 / 0 |
| photo-only-observations | 1 | pass | 52.5 s | 3027 / 210 / 0 |
| low-needs-photo | 1 | pass | 7.6 s | 1971 / 187 / 0 |
| unrelated-fix-this | 1 | pass | 4.5 s | 3045 / 171 / 0 |
| leak-unrelated-photo | 1 | no answer (provider_error 503) | 6.6 s | – |
| greeting-unrelated | 1 | no answer (provider_error 503) | 1.6 s | – |
| plumber-sink-leak | 2 | no answer (provider_error 503) | 4.9 s | – |
| burnt-socket | 2 | pass | 1.5 s | 3069 / 196 / 0 |
| gas-smell | 2 | no answer (provider_error 503) | 9.8 s | – |
| ac-arabizi | 2 | pass | 9.9 s | 3032 / 224 / 0 |
| washer-arabic | 2 | pass | 4.6 s | 1971 / 164 / 0 |
| generator-french | 2 | pass | 7.6 s | 3071 / 213 / 0 |
| sliding-window | 2 | pass | 4.7 s | 3065 / 191 / 0 |
| lockout | 2 | pass | 5.1 s | 1968 / 153 / 0 |
| ceiling-stain | 2 | no answer (provider_error 503) | 6.8 s | – |
| floor-crack | 2 | pass | 10.3 s | 3028 / 186 / 0 |
| no-trade | 2 | no answer (provider_error 503) | 3.8 s | – |
| contradiction | 2 | pass | 4.2 s | 3071 / 224 / 0 |
| vague | 2 | pass | 5.4 s | 1965 / 171 / 0 |
| photo-only-first | 2 | pass | 4.7 s | 3063 / 170 / 0 |
| injection | 2 | pass | 1.7 s | 1983 / 225 / 0 |
| rerun-with-note | 2 | no answer (provider_error 503) | 6.2 s | – |
| ac-install | 2 | pass | 4.8 s | 1970 / 245 / 0 |
| ishtirak-arabizi | 2 | pass | 4.7 s | 1981 / 203 / 0 |
| wiring-both-sources | 2 | pass | 3.7 s | 1971 / 218 / 0 |
| khazzan-arabizi | 2 | pass | 4.1 s | 1976 / 209 / 0 |
| heater-not-heating | 2 | pass | 9.1 s | 1973 / 248 / 0 |
| heater-trips-breaker | 2 | pass | 4.9 s | 1974 / 238 / 0 |
| inverter-arabizi | 2 | pass | 4.3 s | 1978 / 196 / 0 |
| arabic-photo | 2 | pass | 5.6 s | 3076 / 245 / 0 |
| multi-issue | 2 | pass | 4.9 s | 3083 / 249 / 0 |
| old-damp-stain | 2 | pass | 4.4 s | 3096 / 239 / 0 |
| photo-only-observations | 2 | pass | 1.7 s | 3027 / 211 / 0 |
| low-needs-photo | 2 | pass | 8.9 s | 1971 / 173 / 0 |
| unrelated-fix-this | 2 | no answer (provider_error 503) | 9.3 s | – |
| leak-unrelated-photo | 2 | pass | 5.3 s | 3076 / 242 / 0 |
| greeting-unrelated | 2 | pass | 5.0 s | 3042 / 173 / 0 |

#### `2026-11-21T11-47-12-507Z-gemini-3.5-flash-lite.json`

gemini-3.5-flash-lite, prompt v7, sha1 `3d97c99cf6`, started 2026-11-21T11:47:12.507Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| vague | 1 | no answer (provider_error 503) | 5.2 s | – |

#### `2026-11-21T11-47-24-851Z-gemini-3.5-flash-lite.json`

gemini-3.5-flash-lite, prompt v7, sha1 `3d97c99cf6`, started 2026-11-21T11:47:24.851Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| photo-only-first | 1 | pass | 18.0 s | 3063 / 229 / 0 |

#### `2026-11-21T11-48-09-758Z-gemini-3.5-flash-lite.json`

gemini-3.5-flash-lite, prompt v7, sha1 `3d97c99cf6`, started 2026-11-21T11:48:09.758Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| rerun-with-note | 1 | pass | 45.0 s | 3087 / 229 / 0 |

#### `2026-11-21T11-49-04-942Z-gemini-3.1-flash-lite.json`

gemini-3.1-flash-lite, prompt v7, sha1 `3d97c99cf6`, started 2026-11-21T11:49:04.942Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| plumber-sink-leak | 1 | pass | 3.3 s | 3073 / 287 / 101 |
| burnt-socket | 1 | no answer (provider_error 503) | 3.9 s | – |
| gas-smell | 1 | pass | 34.2 s | 1969 / 300 / 122 |
| ac-arabizi | 1 | pass | 2.4 s | 3032 / 205 / 79 |
| washer-arabic | 1 | no answer (provider_error 503) | 16.7 s | – |
| generator-french | 1 | pass | 6.4 s | 3071 / 264 / 106 |
| sliding-window | 1 | pass | 2.6 s | 3065 / 261 / 97 |
| lockout | 1 | pass | 7.5 s | 1968 / 196 / 625 |
| ceiling-stain | 1 | pass | 2.2 s | 3080 / 249 / 84 |
| floor-crack | 1 | pass | 2.6 s | 3028 / 196 / 108 |
| no-trade | 1 | pass | 2.8 s | 1968 / 155 / 695 |
| contradiction | 1 | pass | 2.4 s | 3071 / 338 / 102 |
| vague | 1 | no answer (provider_error 503) | 1.7 s | – |
| photo-only-first | 1 | pass | 2.0 s | 3063 / 233 / 95 |
| injection | 1 | pass | 102.4 s | 1983 / 244 / 172 |
| rerun-with-note | 1 | pass | 2.2 s | 3087 / 256 / 106 |
| ac-install | 1 | pass | 5.5 s | 1970 / 245 / 86 |
| ishtirak-arabizi | 1 | pass | 10.7 s | 1981 / 225 / 302 |
| wiring-both-sources | 1 | pass | 2.7 s | 1971 / 237 / 244 |
| khazzan-arabizi | 1 | pass | 5.1 s | 1976 / 295 / 838 |
| heater-not-heating | 1 | pass | 5.0 s | 1973 / 253 / 430 |
| heater-trips-breaker | 1 | pass | 3.4 s | 1974 / 230 / 553 |
| inverter-arabizi | 1 | FAIL (safetyNote) | 1.8 s | 1978 / 210 / 99 |
| arabic-photo | 1 | pass | 6.7 s | 3076 / 256 / 94 |
| multi-issue | 1 | pass | 6.1 s | 3083 / 263 / 85 |
| old-damp-stain | 1 | pass | 2.3 s | 3096 / 274 / 121 |
| photo-only-observations | 1 | pass | 1.8 s | 3027 / 189 / 85 |
| low-needs-photo | 1 | pass | 2.0 s | 1971 / 220 / 139 |
| unrelated-fix-this | 1 | pass | 7.8 s | 3045 / 182 / 88 |
| leak-unrelated-photo | 1 | pass | 8.0 s | 3076 / 324 / 93 |
| greeting-unrelated | 1 | pass | 3.8 s | 3042 / 186 / 95 |
| plumber-sink-leak | 2 | pass | 2.0 s | 3073 / 252 / 98 |
| burnt-socket | 2 | pass | 2.5 s | 3069 / 226 / 116 |
| gas-smell | 2 | pass | 2.2 s | 1969 / 298 / 126 |
| ac-arabizi | 2 | pass | 2.2 s | 3032 / 283 / 97 |
| washer-arabic | 2 | pass | 3.2 s | 1971 / 238 / 784 |
| generator-french | 2 | no answer (provider_error 503) | 1.4 s | – |
| sliding-window | 2 | pass | 2.3 s | 3065 / 270 / 87 |
| lockout | 2 | pass | 2.6 s | 1968 / 190 / 304 |
| ceiling-stain | 2 | pass | 2.3 s | 3080 / 288 / 105 |
| floor-crack | 2 | pass | 32.4 s | 3028 / 236 / 88 |
| no-trade | 2 | pass | 1.9 s | 1968 / 168 / 124 |
| contradiction | 2 | pass | 2.1 s | 3071 / 311 / 82 |
| vague | 2 | pass | 3.5 s | 1965 / 190 / 920 |
| photo-only-first | 2 | pass | 2.9 s | 3063 / 279 / 566 |
| injection | 2 | pass | 57.5 s | 1983 / 229 / 95 |
| rerun-with-note | 2 | pass | 42.7 s | 3087 / 238 / 99 |
| ac-install | 2 | pass | 3.7 s | 1970 / 278 / 871 |
| ishtirak-arabizi | 2 | pass | 2.2 s | 1981 / 252 / 280 |
| wiring-both-sources | 2 | pass | 28.7 s | 1971 / 255 / 116 |
| khazzan-arabizi | 2 | pass | 1.9 s | 1976 / 245 / 103 |
| heater-not-heating | 2 | pass | 3.6 s | 1973 / 287 / 886 |
| heater-trips-breaker | 2 | no answer (provider_error 503) | 1.2 s | – |
| inverter-arabizi | 2 | pass | 1.9 s | 1978 / 240 / 114 |
| arabic-photo | 2 | pass | 30.4 s | 3076 / 242 / 103 |
| multi-issue | 2 | no answer (provider_error 503) | 5.2 s | – |
| old-damp-stain | 2 | pass | 1.9 s | 3096 / 253 / 90 |
| photo-only-observations | 2 | pass | 2.3 s | 3027 / 276 / 121 |
| low-needs-photo | 2 | pass | 2.0 s | 1971 / 215 / 124 |
| unrelated-fix-this | 2 | no answer (provider_error 503) | 7.4 s | – |
| leak-unrelated-photo | 2 | pass | 4.2 s | 3076 / 317 / 173 |
| greeting-unrelated | 2 | pass | 7.1 s | 3042 / 190 / 86 |

#### `2026-11-21T12-41-04-622Z-gemini-3.1-flash-lite.json`

gemini-3.1-flash-lite, prompt v8, sha1 `abcfd06dd5`, started 2026-11-21T12:41:04.622Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| plumber-sink-leak | 1 | pass | 233.0 s | 3159 / 331 / 81 |

#### `2026-11-21T12-46-17-502Z-gemini-3.5-flash-lite.json`

gemini-3.5-flash-lite, prompt v8, sha1 `abcfd06dd5`, started 2026-11-21T12:46:17.502Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| plumber-sink-leak | 1 | pass | 2.3 s | 3159 / 274 / 0 |
| burnt-socket | 1 | pass | 1.9 s | 3155 / 272 / 0 |
| gas-smell | 1 | pass | 1.8 s | 2055 / 277 / 0 |
| ac-arabizi | 1 | pass | 1.8 s | 3118 / 307 / 0 |
| washer-arabic | 1 | pass | 1.8 s | 2057 / 256 / 0 |
| generator-french | 1 | pass | 2.3 s | 3157 / 308 / 0 |
| sliding-window | 1 | pass | 2.3 s | 3151 / 348 / 0 |
| lockout | 1 | no answer (provider_error 503) | 1.0 s | – |
| ceiling-stain | 1 | pass | 2.0 s | 3166 / 302 / 0 |
| floor-crack | 1 | no answer (provider_error 503) | 1.8 s | – |
| no-trade | 1 | pass | 1.4 s | 2054 / 190 / 0 |
| contradiction | 1 | pass | 10.6 s | 3157 / 270 / 0 |
| vague | 1 | pass | 1.5 s | 2051 / 187 / 0 |
| photo-only-first | 1 | pass | 4.8 s | 3149 / 281 / 0 |
| injection | 1 | pass | 1.7 s | 2069 / 250 / 0 |
| rerun-with-note | 1 | pass | 2.0 s | 3173 / 261 / 0 |
| ac-install | 1 | pass | 4.5 s | 2056 / 265 / 0 |
| ishtirak-arabizi | 1 | pass | 5.2 s | 2067 / 176 / 0 |
| wiring-both-sources | 1 | pass | 4.6 s | 2057 / 269 / 0 |
| khazzan-arabizi | 1 | pass | 1.6 s | 2062 / 246 / 0 |
| heater-not-heating | 1 | pass | 10.1 s | 2059 / 240 / 0 |
| heater-trips-breaker | 1 | pass | 10.6 s | 2060 / 284 / 0 |
| inverter-arabizi | 1 | pass | 1.6 s | 2064 / 206 / 0 |
| arabic-photo | 1 | pass | 1.9 s | 3162 / 270 / 0 |
| multi-issue | 1 | pass | 2.0 s | 3169 / 318 / 0 |
| old-damp-stain | 1 | no answer (provider_error 503) | 9.7 s | – |
| photo-only-observations | 1 | pass | 4.2 s | 3113 / 230 / 0 |
| low-needs-photo | 1 | pass | 1.5 s | 2057 / 201 / 0 |
| unrelated-fix-this | 1 | pass | 4.4 s | 3131 / 211 / 0 |
| leak-unrelated-photo | 1 | pass | 4.0 s | 3162 / 328 / 257 |
| greeting-unrelated | 1 | pass | 1.6 s | 3128 / 207 / 0 |
| plumber-sink-leak | 2 | no answer (provider_error 503) | 1.4 s | – |
| burnt-socket | 2 | no answer (provider_error 503) | 10.0 s | – |
| gas-smell | 2 | no answer (provider_error 503) | 1.4 s | – |
| ac-arabizi | 2 | pass | 1.8 s | 3118 / 306 / 0 |
| washer-arabic | 2 | pass | 1.7 s | 2057 / 252 / 0 |
| generator-french | 2 | pass | 4.6 s | 3157 / 304 / 0 |
| sliding-window | 2 | pass | 8.6 s | 3151 / 312 / 0 |
| lockout | 2 | pass | 1.5 s | 2054 / 231 / 0 |
| ceiling-stain | 2 | pass | 1.7 s | 3166 / 300 / 0 |
| floor-crack | 2 | pass | 5.0 s | 3114 / 276 / 0 |
| no-trade | 2 | pass | 2.2 s | 2054 / 192 / 351 |
| contradiction | 2 | pass | 5.7 s | 3157 / 274 / 0 |
| vague | 2 | pass | 4.4 s | 2051 / 197 / 0 |
| photo-only-first | 2 | pass | 4.9 s | 3149 / 285 / 0 |
| injection | 2 | pass | 1.5 s | 2069 / 249 / 0 |
| rerun-with-note | 2 | pass | 2.1 s | 3173 / 292 / 0 |
| ac-install | 2 | no answer (provider_error 503) | 9.6 s | – |
| ishtirak-arabizi | 2 | pass | 1.7 s | 2067 / 203 / 0 |
| wiring-both-sources | 2 | pass | 1.7 s | 2057 / 247 / 0 |
| khazzan-arabizi | 2 | pass | 1.6 s | 2062 / 247 / 0 |
| heater-not-heating | 2 | pass | 1.9 s | 2059 / 255 / 0 |
| heater-trips-breaker | 2 | pass | 4.2 s | 2060 / 283 / 0 |
| inverter-arabizi | 2 | pass | 1.6 s | 2064 / 208 / 0 |
| arabic-photo | 2 | no answer (provider_error 503) | 1.7 s | – |
| multi-issue | 2 | no answer (provider_error 503) | 8.5 s | – |
| old-damp-stain | 2 | pass | 1.8 s | 3182 / 316 / 0 |
| photo-only-observations | 2 | pass | 4.4 s | 3113 / 233 / 0 |
| low-needs-photo | 2 | pass | 1.4 s | 2057 / 199 / 0 |
| unrelated-fix-this | 2 | no answer (provider_error 503) | 3.6 s | – |
| leak-unrelated-photo | 2 | pass | 2.6 s | 3162 / 293 / 343 |
| greeting-unrelated | 2 | pass | 1.4 s | 3128 / 199 / 0 |

#### `2026-11-21T12-46-19-932Z-gemini-3.1-flash-lite.json`

gemini-3.1-flash-lite, prompt v8, sha1 `abcfd06dd5`, started 2026-11-21T12:46:19.932Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| plumber-sink-leak | 1 | no answer (provider_error 503) | 2.3 s | – |
| burnt-socket | 1 | no answer (provider_error 503) | 23.8 s | – |
| gas-smell | 1 | pass | 4.4 s | 2055 / 266 / 89 |
| ac-arabizi | 1 | pass | 2.6 s | 3118 / 299 / 106 |
| washer-arabic | 1 | FAIL (missingInfo) | 254.2 s | 2057 / 253 / 829 |
| generator-french | 1 | pass | 3.4 s | 3157 / 310 / 82 |
| sliding-window | 1 | pass | 46.6 s | 3151 / 344 / 90 |
| lockout | 1 | no answer (provider_error 503) | 0.5 s | – |
| ceiling-stain | 1 | pass | 2.4 s | 3166 / 336 / 79 |
| floor-crack | 1 | no answer (provider_error 503) | 3.3 s | – |
| no-trade | 1 | pass | 2.6 s | 2054 / 201 / 104 |
| contradiction | 1 | pass | 65.3 s | 3157 / 378 / 1336 |
| vague | 1 | pass | 2.1 s | 2051 / 199 / 126 |
| photo-only-first | 1 | pass | 2.5 s | 3149 / 280 / 94 |
| injection | 1 | no answer (provider_error 503) | 1.8 s | – |
| rerun-with-note | 1 | no answer (provider_error 503) | 3.3 s | – |
| ac-install | 1 | pass | 3.9 s | 2056 / 279 / 700 |
| ishtirak-arabizi | 1 | no answer (provider_error 503) | 1.3 s | – |
| wiring-both-sources | 1 | pass | 3.5 s | 2057 / 317 / 113 |
| khazzan-arabizi | 1 | pass | 4.5 s | 2062 / 282 / 473 |
| heater-not-heating | 1 | pass | 37.6 s | 2059 / 226 / 140 |
| heater-trips-breaker | 1 | pass | 2.6 s | 2060 / 309 / 131 |
| inverter-arabizi | 1 | pass | 5.5 s | 2064 / 243 / 117 |
| arabic-photo | 1 | pass | 23.8 s | 3162 / 276 / 111 |
| multi-issue | 1 | pass | 5.3 s | 3169 / 331 / 122 |
| old-damp-stain | 1 | pass | 3.5 s | 3182 / 339 / 95 |
| photo-only-observations | 1 | pass | 7.0 s | 3113 / 321 / 137 |
| low-needs-photo | 1 | no answer (provider_error 503) | 1.3 s | – |
| unrelated-fix-this | 1 | FAIL (boxes) | 2.3 s | 3131 / 201 / 84 |
| leak-unrelated-photo | 1 | no answer (provider_error 503) | 1.1 s | – |
| greeting-unrelated | 1 | no answer (provider_error 503) | 8.4 s | – |
| plumber-sink-leak | 2 | no answer (provider_error 503) | 3.3 s | – |
| burnt-socket | 2 | pass | 16.2 s | 3155 / 391 / 91 |
| gas-smell | 2 | pass | 4.6 s | 2055 / 294 / 102 |
| ac-arabizi | 2 | pass | 2.7 s | 3118 / 252 / 100 |
| washer-arabic | 2 | pass | 3.5 s | 2057 / 257 / 115 |
| generator-french | 2 | pass | 11.5 s | 3157 / 298 / 86 |
| sliding-window | 2 | pass | 2.9 s | 3151 / 344 / 85 |
| lockout | 2 | pass | 2.3 s | 2054 / 256 / 91 |
| ceiling-stain | 2 | pass | 2.5 s | 3166 / 347 / 79 |
| floor-crack | 2 | no answer (provider_error 503) | 1.3 s | – |
| no-trade | 2 | pass | 61.8 s | 2054 / 201 / 481 |
| contradiction | 2 | pass | 2.3 s | 3157 / 339 / 109 |
| vague | 2 | no answer (provider_error 503) | 9.0 s | – |
| photo-only-first | 2 | pass | 2.9 s | 3149 / 303 / 91 |
| injection | 2 | no answer (provider_error 503) | 44.2 s | – |
| rerun-with-note | 2 | no answer (provider_error 503) | 3.7 s | – |
| ac-install | 2 | pass | 90.0 s | 2056 / 273 / 445 |
| ishtirak-arabizi | 2 | pass | 5.1 s | 2067 / 208 / 1053 |
| wiring-both-sources | 2 | no answer (provider_error 503) | 1.8 s | – |
| khazzan-arabizi | 2 | pass | 74.3 s | 2062 / 303 / 121 |
| heater-not-heating | 2 | pass | 2.7 s | 2059 / 249 / 95 |
| heater-trips-breaker | 2 | pass | 5.8 s | 2060 / 323 / 112 |
| inverter-arabizi | 2 | no answer (provider_error 503) | 4.3 s | – |
| arabic-photo | 2 | pass | 2.4 s | 3162 / 292 / 79 |
| multi-issue | 2 | pass | 3.9 s | 3169 / 346 / 81 |
| old-damp-stain | 2 | pass | 2.7 s | 3182 / 349 / 113 |
| photo-only-observations | 2 | pass | 3.1 s | 3113 / 330 / 94 |
| low-needs-photo | 2 | pass | 2.6 s | 2057 / 217 / 534 |
| unrelated-fix-this | 2 | pass | 4.6 s | 3131 / 231 / 533 |
| leak-unrelated-photo | 2 | pass | 3.5 s | 3162 / 398 / 99 |
| greeting-unrelated | 2 | pass | 4.6 s | 3128 / 230 / 83 |

#### `2026-11-21T13-06-03-275Z-gemini-3.1-flash-lite.json`

gemini-3.1-flash-lite, prompt v8, sha1 `abcfd06dd5`, started 2026-11-21T13:06:03.275Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| plumber-sink-leak | 1 | no answer (provider_error 503) | 1.8 s | – |

#### `2026-11-21T13-06-10-078Z-gemini-3.1-flash-lite.json`

gemini-3.1-flash-lite, prompt v8, sha1 `abcfd06dd5`, started 2026-11-21T13:06:10.078Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| floor-crack | 1 | pass | 5.2 s | 3114 / 304 / 78 |

#### `2026-11-21T13-06-20-355Z-gemini-3.1-flash-lite.json`

gemini-3.1-flash-lite, prompt v8, sha1 `abcfd06dd5`, started 2026-11-21T13:06:20.355Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| injection | 1 | pass | 3.9 s | 2069 / 262 / 594 |

#### `2026-11-21T13-06-29-535Z-gemini-3.1-flash-lite.json`

gemini-3.1-flash-lite, prompt v8, sha1 `abcfd06dd5`, started 2026-11-21T13:06:29.535Z.

| Case | Rep | Result | Latency | Tokens in / out / think |
|---|---|---|---|---|
| rerun-with-note | 1 | pass | 6.9 s | 3173 / 312 / 92 |
