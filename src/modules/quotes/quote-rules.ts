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
import { DEFAULT_VISIT_MINUTES } from "../../constants/booking";

// Legal quote moves, and while the request is in which status. Pending moves are the initial quote. In-progress moves are a revised
// quote for extra work found mid-job; declining a revision keeps the agreed
// price, so it also lands on accepted.
export const QUOTE_RULES: ReadonlyArray<{
  from: PriceStatus;
  to: PriceStatus;
  during: readonly RequestStatus[];
}> = [
  {
    from: PRICE_STATUS.NONE,
    to: PRICE_STATUS.PROPOSED,
    during: [REQUEST_STATUS.PENDING],
  },
  {
    from: PRICE_STATUS.DECLINED,
    to: PRICE_STATUS.PROPOSED,
    during: [REQUEST_STATUS.PENDING],
  },
  {
    from: PRICE_STATUS.PROPOSED,
    to: PRICE_STATUS.ACCEPTED,
    during: [REQUEST_STATUS.PENDING, REQUEST_STATUS.IN_PROGRESS],
  },
  {
    from: PRICE_STATUS.PROPOSED,
    to: PRICE_STATUS.DECLINED,
    during: [REQUEST_STATUS.PENDING],
  },
  {
    from: PRICE_STATUS.ACCEPTED,
    to: PRICE_STATUS.PROPOSED,
    during: [REQUEST_STATUS.IN_PROGRESS],
  },
];

export function assertQuoteMove(
  fromPriceStatus: PriceStatus,
  toPriceStatus: PriceStatus,
  requestStatus: RequestStatus
): void {
  const move = `quote from '${fromPriceStatus}' to '${toPriceStatus}'`;
  const rule = QUOTE_RULES.find(
    (r) => r.from === fromPriceStatus && r.to === toPriceStatus
  );
  if (!rule) {
    throw new InvalidTransitionError(`Cannot move ${move}`);
  }
  if (!rule.during.includes(requestStatus)) {
    throw new InvalidTransitionError(
      `Cannot move ${move} while the request is '${requestStatus}'`
    );
  }
}

// The time a first quote on a pending request holds (CLAUDE.md
// "Double-booking"): [requestedStart, + estimate, or DEFAULT_VISIT_MINUTES).
// null when the request has no requested start (booked before one was
// required): it holds nothing. A time that has passed cannot be quoted.
export function quoteHoldWindow(
  request: {
    requestedStart: Date | null;
    estimatedDurationMinutes: number | null;
  },
  now: Date
): { start: Date; end: Date } | null {
  const start = request.requestedStart;
  if (start === null) return null;
  if (start <= now) {
    throw new ConflictError(
      "The requested start time has passed; the customer must change it before a quote",
      ERROR_CODE.REQUESTED_START_PASSED
    );
  }
  const minutes = request.estimatedDurationMinutes ?? DEFAULT_VISIT_MINUTES;
  return { start, end: new Date(start.getTime() + minutes * 60_000) };
}

// A PRICE string (modules/requests/requests.schema.ts) as integer cents, read
// from its digits: money is never parsed into a float. Under 10^10, so exact.
export function priceCents(price: string): number {
  const [whole = "0", fraction = ""] = price.split(".");
  return Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
}

export function isFree(price: string): boolean {
  return priceCents(price) === 0;
}

// A first or revised quote. A normal request needs a price above 0. A return
// visit (cap: the original job's final price) is free or strictly cheaper
// than the original; a chain of return visits only gets stricter, and a cap of
// 0.00 allows only 0.
export function assertQuotePrice(price: string, cap: string | null): void {
  const cents = priceCents(price);
  if (cap === null) {
    if (cents === 0) {
      throw new ValidationError("Price must be greater than 0");
    }
    return;
  }
  if (cents !== 0 && cents >= priceCents(cap)) {
    throw new ValidationError(
      `A return visit is free or costs less than the original job (${cap})`,
      ERROR_CODE.RETURN_VISIT_PRICE,
      { cap }
    );
  }
}
