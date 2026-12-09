import { test } from "node:test";
import assert from "node:assert/strict";
import {
  REQUEST_ACTOR_ROLE,
  REQUEST_STATUS,
  type RequestActorRole,
} from "../../constants/request-status";
import {
  CANCEL_REASON,
  type CancelReason,
} from "../../constants/cancel-reason";
import {
  ConflictError,
  ERROR_CODE,
  ValidationError,
} from "../../constants/errors";
import {
  assertCancelAllowed,
  assertCancelReasonForRole,
  cancelWindowView,
  type CancelCheck,
} from "./cancel-rules";

// Wall-clock values are Dates whose UTC fields hold the Beirut digits.
const at = (wallClock: string) => new Date(`${wallClock}Z`);

// A scheduled job whose visit runs 12:00-13:00, so the window is closed from
// 09:00 until 13:00; each case changes what it needs.
const base: CancelCheck = {
  status: REQUEST_STATUS.SCHEDULED,
  visit: { start: at("2026-10-15T12:00"), end: at("2026-10-15T13:00") },
  reason: CANCEL_REASON.CHANGED_PLANS,
  now: at("2026-10-15T08:00"),
};

const ALLOWED: Array<[string, Partial<CancelCheck>, boolean]> = [
  [
    "a pending job, whatever the time",
    { status: REQUEST_STATUS.PENDING, visit: null },
    false,
  ],
  ["a scheduled job before the cutoff", {}, false],
  [
    "a scheduled job one millisecond before the cutoff",
    { now: new Date(at("2026-10-15T09:00").getTime() - 1) },
    false,
  ],
  [
    "inside the window with other (a late cancel)",
    { now: at("2026-10-15T11:00"), reason: CANCEL_REASON.OTHER },
    true,
  ],
  [
    "exactly at the cutoff with other (a late cancel)",
    { now: at("2026-10-15T09:00"), reason: CANCEL_REASON.OTHER },
    true,
  ],
  [
    "at the visit's end (a missed visit)",
    { now: at("2026-10-15T13:00"), reason: CANCEL_REASON.PROVIDER_NO_SHOW },
    false,
  ],
  ["after the visit's end", { now: at("2026-10-15T18:00") }, false],
  [
    "a job in progress inside the visit's time",
    { status: REQUEST_STATUS.IN_PROGRESS, now: at("2026-10-15T12:30") },
    false,
  ],
];

for (const [name, change, late] of ALLOWED) {
  test(`cancel: ${name} is allowed${late ? " as late" : ""}`, () => {
    assert.deepEqual(assertCancelAllowed({ ...base, ...change }), { late });
  });
}

const REFUSED: Array<[string, Partial<CancelCheck>]> = [
  ["exactly at the cutoff", { now: at("2026-10-15T09:00") }],
  ["inside the window", { now: at("2026-10-15T11:00") }],
  ["during the visit", { now: at("2026-10-15T12:30") }],
  [
    "inside the window with a no-show reason",
    { now: at("2026-10-15T12:59"), reason: CANCEL_REASON.CUSTOMER_NO_SHOW },
  ],
];

for (const [name, change] of REFUSED) {
  test(`cancel: ${name} is refused with CANCEL_WINDOW_CLOSED`, () => {
    assert.throws(
      () => assertCancelAllowed({ ...base, ...change }),
      (err: unknown) =>
        err instanceof ConflictError &&
        err.code === ERROR_CODE.CANCEL_WINDOW_CLOSED &&
        JSON.stringify(err.details) ===
          JSON.stringify({
            closesAt: "2026-10-15T09:00:00.000",
            reopensAt: "2026-10-15T13:00:00.000",
          })
    );
  });
}

const VISIT = {
  scheduledStart: "2026-10-15T12:00:00.000",
  scheduledEnd: "2026-10-15T13:00:00.000",
};

test("cancel window view: a scheduled job shows its visit's window", () => {
  assert.deepEqual(cancelWindowView(REQUEST_STATUS.SCHEDULED, VISIT), {
    closesAt: "2026-10-15T09:00:00.000",
    reopensAt: "2026-10-15T13:00:00.000",
  });
});

test("cancel window view: null on any other job or with no open visit", () => {
  assert.equal(cancelWindowView(REQUEST_STATUS.IN_PROGRESS, VISIT), null);
  assert.equal(cancelWindowView(REQUEST_STATUS.PENDING, null), null);
  assert.equal(cancelWindowView(REQUEST_STATUS.SCHEDULED, null), null);
});

const { CUSTOMER, PROVIDER } = REQUEST_ACTOR_ROLE;
const ROLE_REASONS: Array<[RequestActorRole, CancelReason, boolean]> = [
  [CUSTOMER, CANCEL_REASON.CHANGED_PLANS, true],
  [CUSTOMER, CANCEL_REASON.PROVIDER_NO_SHOW, true],
  [CUSTOMER, CANCEL_REASON.OTHER, true],
  [CUSTOMER, CANCEL_REASON.CUSTOMER_NO_SHOW, false],
  [CUSTOMER, CANCEL_REASON.CANNOT_MAKE_IT, false],
  [PROVIDER, CANCEL_REASON.CANNOT_MAKE_IT, true],
  [PROVIDER, CANCEL_REASON.JOB_NOT_SUITABLE, true],
  [PROVIDER, CANCEL_REASON.OTHER, true],
  [PROVIDER, CANCEL_REASON.CHANGED_PLANS, false],
  [PROVIDER, CANCEL_REASON.PROVIDER_NO_SHOW, false],
];

for (const [role, reason, allowed] of ROLE_REASONS) {
  test(`cancel reason: ${role} with ${reason} is ${allowed ? "allowed" : "refused"}`, () => {
    if (allowed) {
      assert.doesNotThrow(() => assertCancelReasonForRole(role, reason));
    } else {
      assert.throws(
        () => assertCancelReasonForRole(role, reason),
        (err: unknown) =>
          err instanceof ValidationError && err.code === "VALIDATION_FAILED"
      );
    }
  });
}
