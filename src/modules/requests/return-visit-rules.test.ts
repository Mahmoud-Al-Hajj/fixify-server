import { test } from "node:test";
import assert from "node:assert/strict";
import { REQUEST_STATUS } from "../../constants/request-status";
import { ValidationError } from "../../constants/errors";
import type { ReturnVisitJob } from "./requests.model";
import { assertRejectReasonFits, pickReturnMatch } from "./return-visit-rules";

// Wall-clock values are Dates whose UTC fields hold the Beirut digits.
const NOW = new Date("2026-10-15T12:00:00.000Z");
const PLUMBING = 2;

// A plumbing job completed at the given time; each case changes what it needs.
const job = (
  id: string,
  completedAt: string | null,
  change: Partial<ReturnVisitJob> = {}
): ReturnVisitJob => ({
  id,
  categoryId: PLUMBING,
  status: REQUEST_STATUS.COMPLETED,
  price: "80.00",
  completedAt,
  returnOfRequestId: null,
  ...change,
});

// A return visit to the given job, still waiting.
const returnTo = (id: string, original: string, change = {}) =>
  job(id, null, {
    status: REQUEST_STATUS.PENDING,
    price: null,
    returnOfRequestId: original,
    ...change,
  });

const CASES: Array<[string, ReturnVisitJob[], string | null]> = [
  ["no jobs", [], null],
  ["a job completed an hour ago", [job("a", "2026-10-15T11:00:00.000")], "a"],
  [
    "the most recent of two completed jobs",
    [job("a", "2026-10-15T09:00:00.000"), job("b", "2026-10-15T10:00:00.000")],
    "b",
  ],
  [
    "a job in another category",
    [job("a", "2026-10-15T11:00:00.000", { categoryId: 5 })],
    null,
  ],
  [
    "a cancelled original",
    [job("a", null, { status: REQUEST_STATUS.CANCELLED })],
    null,
  ],
  [
    "a rejected original",
    [job("a", null, { status: REQUEST_STATUS.REJECTED })],
    null,
  ],
  [
    "completed exactly 24 hours ago",
    [job("a", "2026-10-14T12:00:00.000")],
    null,
  ],
  [
    "completed just under 24 hours ago",
    [job("a", "2026-10-14T12:00:00.001")],
    "a",
  ],
  [
    "an open return visit to the original",
    [job("a", "2026-10-15T11:00:00.000"), returnTo("r", "a")],
    null,
  ],
  [
    "a scheduled return visit to the original",
    [
      job("a", "2026-10-15T11:00:00.000"),
      returnTo("r", "a", { status: REQUEST_STATUS.SCHEDULED }),
    ],
    null,
  ],
  [
    "an open return visit blocks without falling back to an older job",
    [
      job("old", "2026-10-15T08:00:00.000"),
      job("a", "2026-10-15T11:00:00.000"),
      returnTo("r", "a"),
    ],
    null,
  ],
  [
    "a cancelled return visit does not block",
    [
      job("a", "2026-10-15T11:00:00.000"),
      returnTo("r", "a", { status: REQUEST_STATUS.CANCELLED }),
    ],
    "a",
  ],
  [
    "a rejected return visit does not block",
    [
      job("a", "2026-10-15T11:00:00.000"),
      returnTo("r", "a", { status: REQUEST_STATUS.REJECTED }),
    ],
    "a",
  ],
  [
    "a completed return visit is itself the most recent original",
    [
      job("a", "2026-10-15T08:00:00.000"),
      job("r", "2026-10-15T11:00:00.000", {
        price: "0.00",
        returnOfRequestId: "a",
      }),
    ],
    "r",
  ],
];

for (const [name, jobs, expected] of CASES) {
  test(`return match: ${name} → ${expected ?? "none"}`, () => {
    assert.equal(
      pickReturnMatch(jobs, PLUMBING, NOW)?.requestId ?? null,
      expected
    );
  });
}

test("return match: carries the original's price and completion", () => {
  assert.deepEqual(
    pickReturnMatch([job("a", "2026-10-15T11:00:00.000")], PLUMBING, NOW),
    { requestId: "a", price: "80.00", completedAt: "2026-10-15T11:00:00.000" }
  );
});

test("reject: a return visit needs a reason; a normal request takes none", () => {
  assert.doesNotThrow(() => assertRejectReasonFits(true, true));
  assert.doesNotThrow(() => assertRejectReasonFits(false, false));
  assert.throws(() => assertRejectReasonFits(true, false), ValidationError);
  assert.throws(() => assertRejectReasonFits(false, true), ValidationError);
});
