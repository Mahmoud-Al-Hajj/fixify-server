import { test } from "node:test";
import assert from "node:assert/strict";
import { PRICE_STATUS, type PriceStatus } from "../../constants/price-status";
import {
  REQUEST_STATUS,
  type RequestStatus,
} from "../../constants/request-status";
import {
  ConflictError,
  ERROR_CODE,
  InvalidTransitionError,
  ValidationError,
} from "../../constants/errors";
import {
  assertQuoteMove,
  assertQuotePrice,
  isFree,
  quoteHoldWindow,
} from "./quote-rules";

interface Case {
  from: PriceStatus;
  to: PriceStatus;
  during: RequestStatus;
}

const ALLOWED_CASES: Case[] = [
  {
    from: PRICE_STATUS.NONE,
    to: PRICE_STATUS.PROPOSED,
    during: REQUEST_STATUS.PENDING,
  },
  {
    from: PRICE_STATUS.DECLINED,
    to: PRICE_STATUS.PROPOSED,
    during: REQUEST_STATUS.PENDING,
  },
  {
    from: PRICE_STATUS.PROPOSED,
    to: PRICE_STATUS.ACCEPTED,
    during: REQUEST_STATUS.PENDING,
  },
  {
    from: PRICE_STATUS.PROPOSED,
    to: PRICE_STATUS.DECLINED,
    during: REQUEST_STATUS.PENDING,
  },
  {
    from: PRICE_STATUS.ACCEPTED,
    to: PRICE_STATUS.PROPOSED,
    during: REQUEST_STATUS.IN_PROGRESS,
  },
  {
    from: PRICE_STATUS.PROPOSED,
    to: PRICE_STATUS.ACCEPTED,
    during: REQUEST_STATUS.IN_PROGRESS,
  },
];

for (const { from, to, during } of ALLOWED_CASES) {
  test(`quote ${from} -> ${to} while ${during} is allowed`, () => {
    assert.doesNotThrow(() => assertQuoteMove(from, to, during));
  });
}

function assertRefused(
  from: PriceStatus,
  to: PriceStatus,
  during: RequestStatus,
  wrongStatus: boolean
): void {
  try {
    assertQuoteMove(from, to, during);
    assert.fail("expected assertQuoteMove to throw");
  } catch (err) {
    assert.ok(err instanceof InvalidTransitionError);
    assert.equal(err.code, "INVALID_TRANSITION");
    assert.equal(err.message.includes("while the request is"), wrongStatus);
  }
}

// Moves no rule allows, whatever the request status.
const WRONG_PRICE_STATUS_MOVES: Array<{ from: PriceStatus; to: PriceStatus }> =
  [
    { from: PRICE_STATUS.NONE, to: PRICE_STATUS.ACCEPTED },
    { from: PRICE_STATUS.NONE, to: PRICE_STATUS.DECLINED },
    { from: PRICE_STATUS.DECLINED, to: PRICE_STATUS.ACCEPTED },
    { from: PRICE_STATUS.DECLINED, to: PRICE_STATUS.DECLINED },
    { from: PRICE_STATUS.ACCEPTED, to: PRICE_STATUS.ACCEPTED },
    { from: PRICE_STATUS.ACCEPTED, to: PRICE_STATUS.DECLINED },
    { from: PRICE_STATUS.PROPOSED, to: PRICE_STATUS.PROPOSED },
    { from: PRICE_STATUS.ACCEPTED, to: PRICE_STATUS.NONE },
  ];

for (const { from, to } of WRONG_PRICE_STATUS_MOVES) {
  for (const during of Object.values(REQUEST_STATUS)) {
    test(`quote ${from} -> ${to} while ${during} is refused`, () => {
      assertRefused(from, to, during, false);
    });
  }
}

// Each allowed move, during every request status not listed for it above:
// e.g. accepting a quote on a cancelled, rejected or completed job.
const ALLOWED_MOVES = new Map(
  ALLOWED_CASES.map(({ from, to }) => [`${from}->${to}`, { from, to }])
);

for (const { from, to } of ALLOWED_MOVES.values()) {
  for (const during of Object.values(REQUEST_STATUS)) {
    const allowed = ALLOWED_CASES.some(
      (c) => c.from === from && c.to === to && c.during === during
    );
    if (allowed) continue;
    test(`quote ${from} -> ${to} while ${during} is refused`, () => {
      assertRefused(from, to, during, true);
    });
  }
}

// quoteHoldWindow: the time a first quote holds.
const NOW = new Date(Date.UTC(2026, 11, 1, 9, 0));
const at = (hour: number, minute = 0) =>
  new Date(Date.UTC(2026, 11, 1, hour, minute));

test("a request with no requested start holds nothing", () => {
  assert.equal(
    quoteHoldWindow(
      { requestedStart: null, estimatedDurationMinutes: 90 },
      NOW
    ),
    null
  );
});

for (const [label, start] of [
  ["passed", at(8)],
  ["exactly now", NOW],
] as const) {
  test(`a requested start that is ${label} cannot be quoted`, () => {
    assert.throws(
      () =>
        quoteHoldWindow(
          { requestedStart: start, estimatedDurationMinutes: 60 },
          NOW
        ),
      (err) =>
        err instanceof ConflictError &&
        err.code === ERROR_CODE.REQUESTED_START_PASSED
    );
  });
}

test("the window uses the estimate", () => {
  assert.deepEqual(
    quoteHoldWindow(
      { requestedStart: at(10), estimatedDurationMinutes: 90 },
      NOW
    ),
    { start: at(10), end: at(11, 30) }
  );
});

test("a request nobody estimated holds 60 minutes", () => {
  assert.deepEqual(
    quoteHoldWindow(
      { requestedStart: at(10), estimatedDurationMinutes: null },
      NOW
    ),
    { start: at(10), end: at(11) }
  );
});

// assertQuotePrice: [price, cap (null on a normal request), refusal code or
// null when allowed]. A revised quote goes through the same check, so these
// cover it too.
const PRICES: Array<[string, string | null, string | null]> = [
  ["45.00", null, null],
  ["0.01", null, null],
  ["0", null, "VALIDATION_FAILED"],
  ["0.00", null, "VALIDATION_FAILED"],
  ["0", "80.00", null],
  ["0.00", "80.00", null],
  ["79.99", "80.00", null],
  ["79.9", "80.00", null],
  ["80", "80.00", ERROR_CODE.RETURN_VISIT_PRICE],
  ["80.00", "80.00", ERROR_CODE.RETURN_VISIT_PRICE],
  ["80.01", "80.00", ERROR_CODE.RETURN_VISIT_PRICE],
  ["1000", "80.00", ERROR_CODE.RETURN_VISIT_PRICE],
  // A chain: the return visit was done for 30.00, so the next one is capped
  // there, not at the first job's 80.00.
  ["30.00", "30.00", ERROR_CODE.RETURN_VISIT_PRICE],
  ["29.99", "30.00", null],
  // A cap of 0.00 (a free return visit returned to again): only free.
  ["0", "0.00", null],
  ["0.01", "0.00", ERROR_CODE.RETURN_VISIT_PRICE],
];

for (const [price, cap, refused] of PRICES) {
  test(`quote price ${price} with cap ${cap ?? "none"} is ${refused ?? "allowed"}`, () => {
    if (refused === null) {
      assert.doesNotThrow(() => assertQuotePrice(price, cap));
    } else {
      assert.throws(
        () => assertQuotePrice(price, cap),
        (err: unknown) =>
          err instanceof ValidationError &&
          err.code === refused &&
          (cap === null ? err.details === null : err.details?.cap === cap)
      );
    }
  });
}

test("a free job is one priced 0.00, which mark-paid refuses", () => {
  assert.equal(isFree("0.00"), true);
  assert.equal(isFree("0.01"), false);
  assert.equal(isFree("25.00"), false);
});
