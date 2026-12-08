import { test } from "node:test";
import assert from "node:assert/strict";
import {
  computeFreeWindows,
  fitsWorkingHours,
  markConflicts,
  proposeSlots,
  type TimeWindow,
} from "./slot-rules";

// Wall-clock values are Dates whose UTC fields hold the Beirut digits.
const at = (wallClock: string) => new Date(`${wallClock}Z`);
const range = (start: string, end: string): TimeWindow => ({
  start: at(start),
  end: at(end),
});
const show = (windows: TimeWindow[]) =>
  windows.map(
    (w) =>
      `${w.start.toISOString().slice(0, 16)}-${w.end.toISOString().slice(11, 16)}`
  );

// 2026-09-27 is a Sunday (weekday 0); 2026-09-28 a Monday (weekday 1).
const SUNDAY_EARLY = at("2026-09-27T06:00");
const MONDAY_HOURS = [{ weekday: 1, startTime: "09:00", endTime: "12:00" }];

test("hours land on the matching weekday, including today", () => {
  const hours = [
    { weekday: 0, startTime: "08:00", endTime: "10:00" },
    { weekday: 1, startTime: "09:00", endTime: "12:00" },
  ];
  assert.deepEqual(show(computeFreeWindows(hours, [], SUNDAY_EARLY, 7, 60)), [
    "2026-09-27T08:00-10:00",
    "2026-09-28T09:00-12:00",
  ]);
});

test("only days inside the horizon are included", () => {
  assert.deepEqual(
    computeFreeWindows(MONDAY_HOURS, [], SUNDAY_EARLY, 1, 60),
    []
  );
  assert.equal(
    computeFreeWindows(MONDAY_HOURS, [], SUNDAY_EARLY, 14, 60).length,
    2
  );
});

test("an open visit is subtracted from the window", () => {
  const busy = [range("2026-09-28T10:00", "2026-09-28T11:00")];
  assert.deepEqual(
    show(computeFreeWindows(MONDAY_HOURS, busy, SUNDAY_EARLY, 7, 60)),
    ["2026-09-28T09:00-10:00", "2026-09-28T11:00-12:00"]
  );
});

test("time before now is trimmed, and a fully past window is dropped", () => {
  const mondayMidMorning = at("2026-09-28T10:30");
  assert.deepEqual(
    show(computeFreeWindows(MONDAY_HOURS, [], mondayMidMorning, 1, 60)),
    ["2026-09-28T10:30-12:00"]
  );
  const mondayAfternoon = at("2026-09-28T13:00");
  assert.deepEqual(
    computeFreeWindows(MONDAY_HOURS, [], mondayAfternoon, 1, 15),
    []
  );
});

test("windows shorter than the duration are dropped", () => {
  const busy = [range("2026-09-28T09:30", "2026-09-28T11:30")];
  assert.deepEqual(
    computeFreeWindows(MONDAY_HOURS, busy, SUNDAY_EARLY, 7, 60),
    []
  );
  assert.deepEqual(
    show(computeFreeWindows(MONDAY_HOURS, busy, SUNDAY_EARLY, 7, 30)),
    ["2026-09-28T09:00-09:30", "2026-09-28T11:30-12:00"]
  );
});

test("a visit touching a window edge exactly leaves the window whole", () => {
  const touching = [
    range("2026-09-28T08:00", "2026-09-28T09:00"),
    range("2026-09-28T12:00", "2026-09-28T13:00"),
  ];
  assert.deepEqual(
    show(computeFreeWindows(MONDAY_HOURS, touching, SUNDAY_EARLY, 7, 60)),
    ["2026-09-28T09:00-12:00"]
  );
  const sameStart = [range("2026-09-28T09:00", "2026-09-28T10:00")];
  assert.deepEqual(
    show(computeFreeWindows(MONDAY_HOURS, sameStart, SUNDAY_EARLY, 7, 60)),
    ["2026-09-28T10:00-12:00"]
  );
});

// proposeSlots: every start on the 30-minute grid, 2-hour notice, 7 days.
const starts = (slots: TimeWindow[]) =>
  slots.map((s) => s.start.toISOString().slice(0, 16));

test("slots start on the 30-minute grid inside the window", () => {
  const hours = [{ weekday: 1, startTime: "09:10", endTime: "11:00" }];
  assert.deepEqual(starts(proposeSlots(hours, [], SUNDAY_EARLY, 30)), [
    "2026-09-28T09:30",
    "2026-09-28T10:00",
    "2026-09-28T10:30",
  ]);
});

test("a start is offered only if the whole duration fits", () => {
  const hours = [{ weekday: 1, startTime: "09:00", endTime: "11:00" }];
  assert.deepEqual(starts(proposeSlots(hours, [], SUNDAY_EARLY, 90)), [
    "2026-09-28T09:00",
    "2026-09-28T09:30",
  ]);
  assert.deepEqual(proposeSlots(hours, [], SUNDAY_EARLY, 150), []);
});

test("nothing starts within two hours of now", () => {
  const mondayEarly = at("2026-09-28T07:10");
  assert.deepEqual(
    starts(proposeSlots(MONDAY_HOURS, [], mondayEarly, 60)).slice(0, 1),
    ["2026-09-28T09:30"]
  );
});

test("every start of a day is offered, every half hour", () => {
  const hours = [{ weekday: 1, startTime: "08:00", endTime: "12:00" }];
  assert.deepEqual(starts(proposeSlots(hours, [], SUNDAY_EARLY, 60)), [
    "2026-09-28T08:00",
    "2026-09-28T08:30",
    "2026-09-28T09:00",
    "2026-09-28T09:30",
    "2026-09-28T10:00",
    "2026-09-28T10:30",
    "2026-09-28T11:00",
  ]);
});

test("the notice drops today's early starts and keeps the rest", () => {
  const hours = [{ weekday: 1, startTime: "08:00", endTime: "12:00" }];
  const mondayEarly = at("2026-09-28T07:10");
  assert.deepEqual(starts(proposeSlots(hours, [], mondayEarly, 60)), [
    "2026-09-28T09:30",
    "2026-09-28T10:00",
    "2026-09-28T10:30",
    "2026-09-28T11:00",
  ]);
});

test("a day without working hours gets no slots", () => {
  const monAndWed = [
    { weekday: 1, startTime: "09:00", endTime: "10:00" },
    { weekday: 3, startTime: "09:00", endTime: "10:00" },
  ];
  assert.deepEqual(
    starts(proposeSlots(monAndWed, [], SUNDAY_EARLY, 60)).map((s) =>
      s.slice(0, 10)
    ),
    ["2026-09-28", "2026-09-30"]
  );
});

// fitsWorkingHours: the whole visit inside one window on its weekday.
const SPLIT_MONDAY = [
  { weekday: 1, startTime: "09:00", endTime: "12:00" },
  { weekday: 1, startTime: "13:00", endTime: "17:00" },
];
const FIT_CASES: Array<{
  name: string;
  start: string;
  end: string;
  fits: boolean;
}> = [
  {
    name: "exactly the window",
    start: "2026-09-28T09:00",
    end: "2026-09-28T12:00",
    fits: true,
  },
  {
    name: "inside the second window",
    start: "2026-09-28T14:00",
    end: "2026-09-28T15:30",
    fits: true,
  },
  {
    name: "starts before the window",
    start: "2026-09-28T08:30",
    end: "2026-09-28T09:30",
    fits: false,
  },
  {
    name: "ends after the window",
    start: "2026-09-28T16:30",
    end: "2026-09-28T17:30",
    fits: false,
  },
  {
    name: "spans the lunch gap",
    start: "2026-09-28T11:30",
    end: "2026-09-28T13:30",
    fits: false,
  },
  {
    name: "another weekday",
    start: "2026-09-29T09:00",
    end: "2026-09-29T10:00",
    fits: false,
  },
];

for (const { name, start, end, fits } of FIT_CASES) {
  test(`fitsWorkingHours: ${name} -> ${fits}`, () => {
    assert.equal(fitsWorkingHours(SPLIT_MONDAY, at(start), at(end)), fits);
  });
}

test("fitsWorkingHours: a visit crossing midnight never fits", () => {
  const lateMonday = [{ weekday: 1, startTime: "20:00", endTime: "23:59" }];
  assert.equal(
    fitsWorkingHours(
      lateMonday,
      at("2026-09-28T23:00"),
      at("2026-09-29T00:30")
    ),
    false
  );
});

test("fitsWorkingHours: no working hours, nothing fits", () => {
  assert.equal(
    fitsWorkingHours([], at("2026-09-28T09:00"), at("2026-09-28T10:00")),
    false
  );
});

// markConflicts: each slot with the customer's own booking it overlaps.
const SLOTS = [
  range("2026-12-07T10:00", "2026-12-07T11:00"),
  range("2026-12-07T14:00", "2026-12-07T15:00"),
];
const busyAt = (requestId: string, start: string, end: string) => ({
  requestId,
  ...range(start, end),
});
const marks = (busy: Parameters<typeof markConflicts>[1]) =>
  markConflicts(SLOTS, busy).map((slot) => slot.conflictRequestId);

test("markConflicts: no bookings marks nothing", () => {
  assert.deepEqual(marks([]), [null, null]);
});

test("markConflicts: a booking over the slot's start is marked", () => {
  assert.deepEqual(
    marks([busyAt("r1", "2026-12-07T09:30", "2026-12-07T10:30")]),
    ["r1", null]
  );
});

test("markConflicts: a booking over the slot's end is marked", () => {
  assert.deepEqual(
    marks([busyAt("r1", "2026-12-07T14:30", "2026-12-07T15:30")]),
    [null, "r1"]
  );
});

test("markConflicts: touching edges are not a conflict", () => {
  assert.deepEqual(
    marks([
      busyAt("before", "2026-12-07T09:00", "2026-12-07T10:00"),
      busyAt("after", "2026-12-07T11:00", "2026-12-07T12:00"),
    ]),
    [null, null]
  );
});

test("markConflicts: of two overlapping bookings, the earliest wins", () => {
  assert.deepEqual(
    marks([
      busyAt("later", "2026-12-07T10:30", "2026-12-07T11:30"),
      busyAt("earlier", "2026-12-07T09:30", "2026-12-07T10:15"),
    ]),
    ["earlier", null]
  );
});

test("markConflicts: equal starts go to the smaller id", () => {
  assert.deepEqual(
    marks([
      busyAt("r2", "2026-12-07T10:00", "2026-12-07T11:00"),
      busyAt("r1", "2026-12-07T10:00", "2026-12-07T10:30"),
    ]),
    ["r1", null]
  );
});
