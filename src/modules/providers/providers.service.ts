import { withTransaction } from "../../db/pool";
import {
  listProvidersByCategory as listProvidersByCategoryModel,
  findProviderProfile,
  listCategoriesForProvider,
  updateProviderProfile,
  lockProviderForUpdate,
  replaceProviderCategories,
  listAvailability,
  replaceAvailability,
  type WeeklyHours,
  type ProviderSummary,
  type ProviderProfile,
  type ProviderProfileChanges,
  type OfferedCategory,
  type CategoryRate,
} from "./providers.model";
import { findCategoryIds } from "../categories/categories.model";
import { listOpenVisitsForProviders } from "../visits/visits.model";
import {
  listCustomerBusyWindows,
  listQuotedPendingForProviders,
} from "../requests/requests.model";
import {
  beirutNow,
  formatWallClock,
  wallClockToDate,
} from "../../lib/format-datetime";
import {
  markConflicts,
  proposeSlots,
  SLOT_HORIZON_DAYS,
  type TimeWindow,
} from "./slot-rules";
import {
  findRatingSummariesForProviders,
  listRecentReviewsForProvider,
  type RatingSummary,
  type Review,
} from "../reviews/reviews.model";
import type { ProviderSort } from "../../constants/provider-sort";
import { sortMatches } from "./provider-ranking";
import {
  NotFoundError,
  ForbiddenError,
  ValidationError,
  ConflictError,
} from "../../constants/errors";

const PROFILE_REVIEW_LIMIT = 20;
const NO_RATINGS: RatingSummary = { average: null, count: 0 };

// conflictRequestId: the caller's own booking at an overlapping time, which
// would make booking this slot a CUSTOMER_TIME_CONFLICT; null otherwise.
export interface Slot {
  start: string;
  end: string;
  conflictRequestId: string | null;
}

export interface ProviderMatch {
  provider: ProviderSummary;
  // The provider's "from" price for the searched trade.
  baseRate: string | null;
  rating: RatingSummary;
  earliestSlot: string | null;
}

// Each provider's suggested slots (proposeSlots) from their weekly hours minus
// the times held: open visits and quotes out (CLAUDE.md "Double-booking").
// Both are loaded one day past the horizon because the booking notice can
// push the first day to tomorrow. Requests with no quote out hold nothing.
async function slotsForProviders(
  ids: readonly string[],
  durationMinutes: number
): Promise<Map<string, TimeWindow[]>> {
  const now = beirutNow();
  const visitsUntil = new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate() + SLOT_HORIZON_DAYS + 1
    )
  );
  const [hours, visits, quotes] = await Promise.all([
    listAvailability(ids),
    listOpenVisitsForProviders(ids, now, visitsUntil),
    listQuotedPendingForProviders(ids, now, visitsUntil),
  ]);
  const held = [
    ...visits.map((visit) => ({
      providerId: visit.providerId,
      start: visit.scheduledStart,
      end: visit.scheduledEnd,
    })),
    ...quotes,
  ];
  return new Map(
    ids.map((id) => [
      id,
      proposeSlots(
        hours.filter((h) => h.providerId === id),
        held
          .filter((window) => window.providerId === id)
          .map((window) => ({
            start: wallClockToDate(window.start),
            end: wallClockToDate(window.end),
          })),
        now,
        durationMinutes
      ),
    ])
  );
}

// Deterministic matching (no AI): accepting providers in the category (and
// area), in the order `sort` asks for (provider-ranking.ts). earliestSlot is
// the first suggested slot, so the list agrees with GET /providers/:id/slots.
// A category with no providers is an empty list, not an error.
export async function listProvidersByCategory(
  categoryId: number,
  area: string | null,
  durationMinutes: number,
  sort: ProviderSort
): Promise<ProviderMatch[]> {
  const providers = await listProvidersByCategoryModel(categoryId, area);
  const ids = providers.map((provider) => provider.id);
  const [ratings, slots] = await Promise.all([
    findRatingSummariesForProviders(ids),
    slotsForProviders(ids, durationMinutes),
  ]);
  const matches = providers.map(({ baseRate, ...provider }) => ({
    provider,
    baseRate,
    rating: ratings.get(provider.id) ?? NO_RATINGS,
    earliestSlot: formatEarliest(slots.get(provider.id)),
  }));
  return sortMatches(matches, sort);
}

function formatEarliest(slots: TimeWindow[] | undefined): string | null {
  const first = slots?.[0];
  return first ? formatWallClock(first.start) : null;
}

// The provider's suggested slots, each marked with the caller's own booking
// it overlaps (markConflicts). The provider looking at their own slots gets
// no marks: those are their customers' times, not theirs.
export async function getProviderSlots(
  providerId: string,
  durationMinutes: number,
  callerId: string
): Promise<Slot[]> {
  const profile = await findProviderProfile(providerId);
  if (!profile) {
    throw new NotFoundError("Provider not found");
  }
  if (!profile.isAccepting) {
    throw new ConflictError(
      "This provider is not currently accepting requests"
    );
  }
  const slots =
    (await slotsForProviders([providerId], durationMinutes)).get(providerId) ??
    [];
  const first = slots[0];
  const last = slots.at(-1);
  const busy =
    callerId === providerId || !first || !last
      ? []
      : (await listCustomerBusyWindows(callerId, first.start, last.end)).map(
          (window) => ({
            requestId: window.requestId,
            start: wallClockToDate(window.start),
            end: wallClockToDate(window.end),
          })
        );
  return markConflicts(slots, busy).map((slot) => ({
    start: formatWallClock(slot.start),
    end: formatWallClock(slot.end),
    conflictRequestId: slot.conflictRequestId,
  }));
}

export interface ProviderProfileDetails {
  profile: ProviderProfile;
  categories: OfferedCategory[];
  rating: RatingSummary;
  reviews: Review[];
  availability: WeeklyHours[];
}

// The rating covers every review; the list holds only the most recent ones.
export async function getProviderProfile(
  providerId: string
): Promise<ProviderProfileDetails> {
  const profile = await findProviderProfile(providerId);
  if (!profile) {
    throw new NotFoundError("Provider not found");
  }
  const categories = await listCategoriesForProvider(providerId);
  const ratings = await findRatingSummariesForProviders([providerId]);
  const reviews = await listRecentReviewsForProvider(
    providerId,
    PROFILE_REVIEW_LIMIT
  );
  const availability = await listAvailability([providerId]);
  return {
    profile,
    categories,
    rating: ratings.get(providerId) ?? NO_RATINGS,
    reviews,
    availability: availability.map(({ weekday, startTime, endTime }) => ({
      weekday,
      startTime,
      endTime,
    })),
  };
}

// Self-management always targets the caller's own row: the provider id is the
// authenticated user's id, never a value from the request.
async function assertIsProvider(userId: string, action: string): Promise<void> {
  if (!(await findProviderProfile(userId))) {
    throw new ForbiddenError(`Only providers can ${action}`);
  }
}

export async function updateOwnProviderProfile(
  userId: string,
  changes: ProviderProfileChanges
): Promise<ProviderProfileDetails> {
  await assertIsProvider(userId, "edit a provider profile");
  await updateProviderProfile(userId, changes);
  return getProviderProfile(userId);
}

// The ids are unique already (checked at the edge).
export async function replaceOwnCategories(
  userId: string,
  categories: readonly CategoryRate[]
): Promise<OfferedCategory[]> {
  await assertIsProvider(userId, "edit offered categories");

  const ids = categories.map((category) => category.categoryId);
  const knownIds = await findCategoryIds(ids);
  const unknown = ids.filter((id) => !knownIds.includes(id));
  if (unknown.length > 0) {
    throw new ValidationError(`Unknown category id(s): ${unknown.join(", ")}`);
  }

  await withTransaction(async (conn) => {
    await lockProviderForUpdate(conn, userId);
    await replaceProviderCategories(conn, userId, categories);
  });

  return listCategoriesForProvider(userId);
}

// Replaces the provider's whole weekly pattern. Windows on the same weekday
// may not overlap; each window's end > start is checked at the edge.
export async function replaceOwnAvailability(
  userId: string,
  hours: readonly WeeklyHours[]
): Promise<WeeklyHours[]> {
  await assertIsProvider(userId, "set working hours");
  const sorted = [...hours].sort(
    (a, b) => a.weekday - b.weekday || a.startTime.localeCompare(b.startTime)
  );
  sorted.forEach((current, i) => {
    const previous = sorted[i - 1];
    if (
      previous?.weekday === current.weekday &&
      current.startTime < previous.endTime
    ) {
      throw new ValidationError(
        `Working hours overlap on weekday ${current.weekday}`
      );
    }
  });
  await withTransaction(async (conn) => {
    await lockProviderForUpdate(conn, userId);
    await replaceAvailability(conn, userId, sorted);
  });
  return sorted;
}
