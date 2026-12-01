// End-to-end smoke run of the whole booking journey over HTTP. Never run
// from npm test.
//
//   npm run smoke                 AI off: analysis must answer 503
//   npm run smoke -- --overlap-only   only the overlapping-requests and
//                                     slot-mark sections
//   npm run smoke -- --live-ai    one real diagnosis (1-2 Gemini calls);
//                                 only when the user asks for it
//
// Starts its own server on fixify_verify (never the live DB), registers a
// fresh customer and provider, and walks: profile → intake → analysis →
// search → slots → booking → issue card → parts → quote → names → slot
// conflict → requested start → reschedule →
// start → revised quote → follow-up → complete → paid → review → rating,
// with refusals along the way. Server times are sent back unchanged.
// Sequential; one line per step; stops at the first mismatch.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { AI_STATUS } from "../src/constants/ai-status";
import { ITEM_SOURCE } from "../src/constants/item-source";
import { PRICE_STATUS } from "../src/constants/price-status";
import {
  REQUEST_ACTOR_ROLE,
  REQUEST_STATUS,
} from "../src/constants/request-status";
import { VISIT_STATUS } from "../src/constants/visit-status";
import { ERROR_CODE } from "../src/constants/errors";
import { CANCEL_REASON } from "../src/constants/cancel-reason";
import { REJECT_REASON } from "../src/constants/reject-reason";
import { beirutNow, formatWallClock } from "../src/models-db/format-datetime";
import { JOB_EVENT_TYPE } from "../src/constants/job-event-type";

const PORT = 3101;
const BASE = `http://localhost:${PORT}`;
const PHOTO = "fixtures/diagnosis/photos/sink-leak.jpg";
const VOICE_NOTE = "fixtures/diagnosis/audio/voice-plus-photo.m4a";
const PASSWORD = "Smoke1234!";
const AREA = "Beirut";

const { values: args } = parseArgs({
  options: {
    "live-ai": { type: "boolean", default: false },
    "overlap-only": { type: "boolean", default: false },
  },
});
const liveAi = args["live-ai"];

type Json = Record<string, unknown>;
interface Reply {
  status: number;
  body: Json;
}

class SmokeFailure extends Error {}

function at(value: unknown, path: string): unknown {
  return path
    .split(".")
    .reduce<unknown>(
      (v, key) =>
        typeof v === "object" && v !== null
          ? (v as Record<string, unknown>)[key]
          : undefined,
      value
    );
}

function text(value: unknown, path: string): string {
  const found = at(value, path);
  if (typeof found !== "string") {
    throw new SmokeFailure(`${path} is not a string: ${JSON.stringify(found)}`);
  }
  return found;
}

function list(value: unknown, path: string): unknown[] {
  const found = at(value, path);
  if (!Array.isArray(found)) {
    throw new SmokeFailure(`${path} is not a list: ${JSON.stringify(found)}`);
  }
  return found;
}

async function api(
  method: string,
  path: string,
  token: string | null,
  body?: Json | FormData
): Promise<Reply> {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined && !(body instanceof FormData)) {
    headers["Content-Type"] = "application/json";
  }
  const res = await fetch(BASE + path, {
    method,
    headers,
    body:
      body === undefined || body instanceof FormData
        ? body
        : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Json };
}

// An image route: the status, and the content type in place of a JSON body.
async function getPhoto(path: string, token: string): Promise<Reply> {
  const res = await fetch(BASE + path, {
    headers: { Authorization: `Bearer ${token}` },
  });
  await res.arrayBuffer();
  return {
    status: res.status,
    body: { contentType: res.headers.get("content-type") },
  };
}

let stepNo = 0;

// One step: the expected status, then any [path, value] checks on the body.
async function step(
  label: string,
  expected: number,
  call: () => Promise<Reply>,
  checks: Array<[string, unknown]> = []
): Promise<Json> {
  stepNo++;
  const reply = await call();
  const failed = checks.filter(
    ([path, value]) => at(reply.body, path) !== value
  );
  const ok = reply.status === expected && failed.length === 0;
  console.log(
    `${String(stepNo).padStart(2)}  ${label.padEnd(60)} ${expected} → ${reply.status}  ${ok ? "✓" : "✗"}`
  );
  if (!ok) {
    for (const [path, value] of failed) {
      console.log(
        `    ${path}: expected ${JSON.stringify(value)}, got ${JSON.stringify(at(reply.body, path))}`
      );
    }
    console.log(JSON.stringify(reply.body, null, 2));
    throw new SmokeFailure(`step ${stepNo} failed`);
  }
  return reply.body;
}

// The server under test, always on fixify_verify. With AI off the key is
// blanked; dotenv never overrides a variable that is already set.
async function startServer() {
  const server = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
    env: {
      ...process.env,
      DB_NAME: "fixify_verify",
      PORT: String(PORT),
      ...(liveAi ? {} : { GEMINI_API_KEY: "" }),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  server.stdout.on("data", (chunk: Buffer) => (log += chunk.toString()));
  server.stderr.on("data", (chunk: Buffer) => (log += chunk.toString()));
  for (let i = 0; i < 60; i++) {
    if (server.exitCode !== null) break;
    const up = await fetch(`${BASE}/health`).then(
      (res) => res.ok,
      () => false
    );
    if (up) return { server, log: () => log };
    await sleep(500);
  }
  server.kill();
  throw new SmokeFailure(`server did not start:\n${log}`);
}

async function journey(): Promise<void> {
  const run = Date.now();
  const categories = list(
    await step("categories", 200, () => api("GET", "/categories", null)),
    "categories"
  );
  const plumber = categories.find((c) => at(c, "name") === "Plumber");
  const plumberId = at(plumber, "id");

  // Accounts, profile, categories, working hours.
  const reg = (who: string, extra: Json) =>
    api("POST", "/auth/register", null, {
      fullName: `Smoke ${who}`,
      email: `smoke-${run}-${who}@test.fixify`,
      phone: who === "provider" ? "+961 3 999 002" : "+961 3 999 001",
      password: PASSWORD,
      ...extra,
    });
  await step("register customer", 201, () => reg("customer", {}));
  const providerUser = await step("register provider (Plumber)", 201, () =>
    reg("provider", { becomeProvider: { categoryIds: [plumberId] } })
  );
  const providerId = text(providerUser, "user.id");
  const login = async (who: string) =>
    text(
      await step(`login ${who}`, 200, () =>
        api("POST", "/auth/login", null, {
          email: `smoke-${run}-${who}@test.fixify`,
          password: PASSWORD,
        })
      ),
      "token"
    );
  const customer = await login("customer");
  const provider = await login("provider");
  await step("provider profile (bio, area, accepting)", 200, () =>
    api("PATCH", "/providers/me", provider, {
      bio: "Smoke-test plumber",
      area: AREA,
      isAccepting: true,
    })
  );
  await step(
    "provider categories with a base rate",
    200,
    () =>
      api("PUT", "/providers/me/categories", provider, {
        categories: [{ categoryId: plumberId, baseRate: "30" }],
      }),
    [["categories.0.baseRate", "30.00"]]
  );
  await step("provider working hours (every day 07:00-21:00)", 200, () =>
    api("PUT", "/providers/me/availability", provider, {
      availability: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
        weekday,
        startTime: "07:00",
        endTime: "21:00",
      })),
    })
  );

  // Intake: a text turn, then a photo turn, then the analysis.
  const turn = new FormData();
  turn.append("body", "water leaking under my kitchen sink");
  const session = await step("intake session with a text message", 201, () =>
    api("POST", "/intake-sessions", customer, turn)
  );
  const sessionId = text(session, "session.id");
  const photo = new FormData();
  photo.append(
    "photos",
    new Blob([await readFile(PHOTO)], { type: "image/jpeg" }),
    "sink-leak.jpg"
  );
  await step("intake message with a photo", 201, () =>
    api("POST", `/intake-sessions/${sessionId}/messages`, customer, photo)
  );
  const voice = new FormData();
  voice.append(
    "audio",
    new Blob([await readFile(VOICE_NOTE)], { type: "audio/mp4" }),
    "voice.m4a"
  );
  await step(
    "intake message with a voice note",
    201,
    () =>
      api("POST", `/intake-sessions/${sessionId}/messages`, customer, voice),
    [["message.audio.seconds", 7]]
  );
  const analysis = () =>
    api("POST", `/intake-sessions/${sessionId}/analysis`, customer);
  let categoryId = plumberId;
  let duration = 60;
  if (liveAi) {
    await step("start analysis", 202, analysis);
    let polled: Json = {};
    for (let i = 0; i < 30; i++) {
      await sleep(2000);
      polled = (await api("GET", `/intake-sessions/${sessionId}`, customer))
        .body;
      if (at(polled, "session.aiStatus") !== AI_STATUS.PENDING) break;
    }
    await step(
      "poll until done",
      200,
      async () => ({ status: 200, body: polled }),
      [
        ["session.aiStatus", AI_STATUS.DONE],
        ["session.diagnosis.category", "Plumber"],
      ]
    );
    categoryId = at(polled, "session.diagnosis.categoryId");
    duration = Number(at(polled, "session.diagnosis.durationMinutes"));
  } else {
    await step("start analysis (AI off)", 503, analysis, [
      ["error.code", ERROR_CODE.AI_NOT_CONFIGURED],
    ]);
  }
  // A second customer, fresh each run: a seed account keeps bookings from
  // earlier runs, which could overlap this run's times (CUSTOMER_TIME_CONFLICT).
  await step("register a second customer", 201, () => reg("other", {}));
  const other = await login("other");
  await step("refused: another customer reads the session", 404, () =>
    api("GET", `/intake-sessions/${sessionId}`, other)
  );

  // Search, slots, booking from the session.
  const found = list(
    await step("providers for the trade, area and duration", 200, () =>
      api(
        "GET",
        `/providers?categoryId=${String(categoryId)}&area=${AREA}&durationMinutes=${duration}`,
        customer
      )
    ),
    "providers"
  );
  const ours = found.find((p) => at(p, "id") === providerId);
  if (at(ours, "baseRate") !== "30.00") {
    throw new SmokeFailure(
      `our provider is missing or has the wrong base rate: ${JSON.stringify(ours)}`
    );
  }
  // Each sort keeps its key in order, with missing values last.
  const search = (sort: string) =>
    api(
      "GET",
      `/providers?categoryId=${String(categoryId)}&durationMinutes=${duration}&sort=${sort}`,
      customer
    );
  const inOrder = (values: unknown[], numeric: boolean) => {
    const present = values.filter((v) => v !== null);
    const sorted = [...present].sort((a, b) =>
      numeric ? Number(a) - Number(b) : String(a) < String(b) ? -1 : 1
    );
    return JSON.stringify(present) === JSON.stringify(sorted);
  };
  for (const [sort, key, numeric] of [
    ["price", "baseRate", true],
    ["availability", "earliestSlot", false],
  ] as const) {
    const sorted = list(
      await step(`providers sorted by ${sort}`, 200, () => search(sort)),
      "providers"
    );
    const values = sorted.map((p) => at(p, key));
    const firstNull = values.indexOf(null);
    if (
      !inOrder(values, numeric) ||
      (firstNull !== -1 && values.slice(firstNull).some((v) => v !== null))
    ) {
      throw new SmokeFailure(
        `${sort} order is wrong: ${JSON.stringify(values)}`
      );
    }
  }
  await step("refused: an unknown sort", 400, () => search("cheapest"));
  const slots = async (label: string) =>
    list(
      await step(label, 200, () =>
        api(
          "GET",
          `/providers/${providerId}/slots?durationMinutes=${duration}`,
          customer
        )
      ),
      "slots"
    );
  const firstSlot = text((await slots("slots"))[0], "start");
  const booked = await step(
    "book from the session (slot time unchanged)",
    201,
    () =>
      api("POST", "/requests", customer, {
        providerId,
        categoryId,
        addressText: "Hamra, smoke test",
        latitude: 33.8966,
        longitude: 35.4823,
        addressDetails: "  3rd floor  ",
        requestedStart: firstSlot,
        intakeSessionId: sessionId,
      }),
    [
      ["request.status", REQUEST_STATUS.PENDING],
      ["request.requestedStart", firstSlot],
      ["request.latitude", 33.8966],
      ["request.longitude", 35.4823],
      ["request.addressDetails", "3rd floor"],
    ]
  );
  const id = text(booked, "request.id");
  const req = (suffix: string) => `/requests/${id}${suffix}`;
  await step("refused: customer rejects", 403, () =>
    api("POST", req("/reject"), customer)
  );
  const providerCard = await step(
    "issue card",
    200,
    () => api("GET", req("/issue-card"), provider),
    [
      ["issueCard.aiStatus", liveAi ? AI_STATUS.DONE : AI_STATUS.NONE],
      ["issueCard.isLate", false],
      ["issueCard.request.latitude", 33.8966],
      ["issueCard.request.longitude", 35.4823],
    ]
  );
  const customerCard = await step("issue card (customer)", 200, () =>
    api("GET", req("/issue-card"), customer)
  );
  if (JSON.stringify(customerCard) !== JSON.stringify(providerCard)) {
    throw new SmokeFailure(
      `the customer's issue card differs from the provider's: ${JSON.stringify(customerCard)}`
    );
  }
  const photoUrl = list(customerCard, "issueCard.messages")
    .flatMap((m) => list(m, "photos"))
    .map((p) => text(p, "url"))[0];
  if (photoUrl === undefined) {
    throw new SmokeFailure("the issue card lists no intake photo");
  }
  await step(
    "customer fetches the photo from their issue card",
    200,
    () => getPhoto(photoUrl, customer),
    [["contentType", "image/jpeg"]]
  );
  const voiceUrl = list(customerCard, "issueCard.messages")
    .map((m) => at(m, "audio.url"))
    .find((url): url is string => typeof url === "string");
  if (voiceUrl === undefined) {
    throw new SmokeFailure("the issue card lists no voice note");
  }
  await step(
    "provider plays the voice note from the issue card",
    200,
    () => getPhoto(voiceUrl, provider),
    [["contentType", "audio/mp4"]]
  );
  await step("refused: another customer opens the issue card", 403, () =>
    api("GET", req("/issue-card"), other)
  );
  const tony = text(
    await step("login seed provider Tony", 200, () =>
      api("POST", "/auth/login", null, {
        email: "tony@demo.fixify",
        password: "Demo1234!",
      })
    ),
    "token"
  );
  await step("refused: a provider not assigned opens the issue card", 403, () =>
    api("GET", req("/issue-card"), tony)
  );
  if (!liveAi) {
    await step(
      "request detail (customer): no parts yet, items is []",
      200,
      () => api("GET", req(""), customer),
      [["request.items.length", 0]]
    );
  }
  await step("provider edits the parts list", 200, () =>
    api("PUT", req("/items"), provider, {
      items: [
        {
          name: "Sink trap washer",
          quantity: 2,
          unit: null,
          estimatedUnitPrice: "1.50",
        },
        {
          name: "PTFE tape",
          quantity: 1,
          unit: "roll",
          estimatedUnitPrice: "2.00",
        },
      ],
    })
  );
  const card = await step("issue card after the edit", 200, () =>
    api("GET", req("/issue-card"), provider)
  );
  for (const [role, token] of [
    [REQUEST_ACTOR_ROLE.CUSTOMER, customer],
    [REQUEST_ACTOR_ROLE.PROVIDER, provider],
  ] as const) {
    const seen = await step(
      `request detail (${role}) lists the parts`,
      200,
      () => api("GET", req(""), token),
      [
        ["request.items.length", 2],
        ["request.items.0.name", "Sink trap washer"],
        ["request.items.0.source", ITEM_SOURCE.PROVIDER],
        ["request.items.1.name", "PTFE tape"],
      ]
    );
    if (
      JSON.stringify(at(seen, "request.items")) !==
      JSON.stringify(at(card, "issueCard.items"))
    ) {
      throw new SmokeFailure(
        `the ${role}'s items differ from the issue card's: ${JSON.stringify(at(seen, "request.items"))}`
      );
    }
  }
  // The provider's order is kept, and a save that only reorders sticks.
  const saved = list(card, "issueCard.items").map((item) => ({
    id: text(item, "id"),
    name: text(item, "name"),
    quantity: Number(at(item, "quantity")),
    unit: at(item, "unit"),
    estimatedUnitPrice: at(item, "estimatedUnitPrice"),
  }));
  for (const [label, order, first] of [
    ["provider reverses the parts (reorder only)", [1, 0], "PTFE tape"],
    ["provider restores the order", [0, 1], "Sink trap washer"],
  ] as const) {
    await step(label, 200, () =>
      api("PUT", req("/items"), provider, {
        items: order.map((index) => saved[index]),
      })
    );
    await step(
      `the parts come back in that order (${first} first)`,
      200,
      () => api("GET", req(""), customer),
      [["request.items.0.name", first]]
    );
  }
  await step("register a user who is not on the request", 201, () =>
    reg("stranger", {})
  );
  const stranger = await login("stranger");
  await step("refused: a stranger reads the request", 403, () =>
    api("GET", req(""), stranger)
  );
  await step("refused: a stranger fetches the intake photo", 403, () =>
    getPhoto(photoUrl, stranger)
  );
  await step("refused: a stranger plays the voice note", 403, () =>
    getPhoto(voiceUrl, stranger)
  );

  // Quote, acceptance, reschedule. Another customer books the same time while
  // the first job has no quote out: an unquoted request holds nothing.
  const clash = text(
    await step(
      "book another customer's job for the same time (search)",
      201,
      () =>
        api("POST", "/requests", other, {
          providerId,
          categoryId,
          addressText: "Hamra, smoke test",
          requestedStart: firstSlot,
          description: "Dripping bathroom tap",
          estimatedDurationMinutes: 60,
        }),
      [
        ["request.latitude", null],
        ["request.longitude", null],
        ["request.addressDetails", null],
      ]
    ),
    "request.id"
  );
  await step(
    "issue card of a job booked without the AI (customer)",
    200,
    () => api("GET", `/requests/${clash}/issue-card`, other),
    [
      ["issueCard.aiStatus", null],
      ["issueCard.diagnosis", null],
      ["issueCard.isLate", false],
      ["issueCard.messages.length", 0],
    ]
  );
  // The quote holds the time and rejects the other customer's job.
  await step(
    "provider quotes 80.00",
    200,
    () => api("POST", req("/quote"), provider, { price: "80.00" }),
    [["request.priceStatus", PRICE_STATUS.PROPOSED]]
  );
  await step(
    "the other customer's job was rejected by the quote",
    200,
    () => api("GET", `/requests/${clash}`, other),
    [["request.status", REQUEST_STATUS.REJECTED]]
  );
  const rejection = list(
    await step("its timeline (other customer)", 200, () =>
      api("GET", `/requests/${clash}/timeline`, other)
    ),
    "timeline"
  ).at(-1);
  if (
    at(rejection, "type") !== JOB_EVENT_TYPE.REQUEST_AUTO_REJECTED ||
    at(rejection, "actor") !== REQUEST_ACTOR_ROLE.PROVIDER ||
    JSON.stringify(at(rejection, "details")) !==
      JSON.stringify({ reason: "SLOT_TAKEN" })
  ) {
    throw new SmokeFailure(
      `expected request_auto_rejected by the provider, reason only: ${JSON.stringify(rejection)}`
    );
  }
  await step(
    "refused: a third customer books the quoted time",
    409,
    () =>
      api("POST", "/requests", stranger, {
        providerId,
        categoryId,
        addressText: "Hamra, smoke test",
        requestedStart: firstSlot,
        description: "Leaking pipe",
        estimatedDurationMinutes: 60,
      }),
    [["error.code", ERROR_CODE.SLOT_HELD]]
  );
  // The slot list hides a quoted time, and shows it again once declined.
  const listsFirstSlot = async (label: string) =>
    (await slots(label)).some((slot) => at(slot, "start") === firstSlot);
  if (await listsFirstSlot("slots while the quote is out")) {
    throw new SmokeFailure(`the quoted time ${firstSlot} is still listed`);
  }
  await step("customer declines the quote", 200, () =>
    api("POST", req("/quote/decline"), customer)
  );
  if (!(await listsFirstSlot("slots after the decline"))) {
    throw new SmokeFailure(`the declined time ${firstSlot} is not listed`);
  }
  await step(
    "provider quotes 80.00 again",
    200,
    () => api("POST", req("/quote"), provider, { price: "80.00" }),
    [["request.priceStatus", PRICE_STATUS.PROPOSED]]
  );
  await step("refused: provider accepts the quote", 403, () =>
    api("POST", req("/quote/accept"), provider)
  );

  await step(
    "customer accepts the quote",
    200,
    () => api("POST", req("/quote/accept"), customer),
    [
      ["request.status", REQUEST_STATUS.SCHEDULED],
      // A bare response carries no phone, in either field.
      ["request.providerPhone", undefined],
      ["request.customerPhone", undefined],
      ["request.otherPartyPhone", undefined],
    ]
  );
  await step("refused: review before completion", 409, () =>
    api("POST", req("/review"), customer, { rating: 5, comment: null })
  );

  // Each party sees the trade and the other party's name.
  for (const [role, token, otherName, otherPhone] of [
    [REQUEST_ACTOR_ROLE.CUSTOMER, customer, "Smoke provider", "+961 3 999 002"],
    [REQUEST_ACTOR_ROLE.PROVIDER, provider, "Smoke customer", "+961 3 999 001"],
  ] as const) {
    const listed = list(
      await step(`requests list (${role})`, 200, () =>
        api("GET", `/requests?role=${role}`, token)
      ),
      "requests"
    ).find((r) => at(r, "id") === id);
    if (
      at(listed, "categoryName") !== "Plumber" ||
      at(listed, "otherPartyName") !== otherName ||
      at(listed, "otherPartyPhone") !== otherPhone
    ) {
      throw new SmokeFailure(
        `the ${role} list shows the wrong names: ${JSON.stringify(listed)}`
      );
    }
  }
  await step(
    "request detail (provider)",
    200,
    () => api("GET", req(""), provider),
    [
      ["request.categoryName", "Plumber"],
      ["request.otherPartyName", "Smoke customer"],
      ["request.otherPartyPhone", "+961 3 999 001"],
      ["request.customerPhone", undefined],
    ]
  );
  const detail = await step(
    "request with its visit",
    200,
    () => api("GET", req(""), customer),
    [
      ["request.categoryName", "Plumber"],
      ["request.otherPartyName", "Smoke provider"],
      ["request.otherPartyPhone", "+961 3 999 002"],
      ["request.providerPhone", undefined],
    ]
  );

  // The rejected customer books again: the visit holds the old time, so they
  // book a free one, then move it.
  await step(
    "refused: the rejected customer books the visit's time",
    409,
    () =>
      api("POST", "/requests", other, {
        providerId,
        categoryId,
        addressText: "Hamra, smoke test",
        requestedStart: firstSlot,
        description: "Dripping bathroom tap",
        estimatedDurationMinutes: 60,
      }),
    [["error.code", ERROR_CODE.SLOT_HELD]]
  );
  const free = list(
    await step("slots for the second job", 200, () =>
      api("GET", `/providers/${providerId}/slots?durationMinutes=60`, other)
    ),
    "slots"
  );
  const freeStart = text(free[0], "start");
  const bookedAt = text(free[1], "start");
  const second = text(
    await step("book the second job at a free time", 201, () =>
      api("POST", "/requests", other, {
        providerId,
        categoryId,
        addressText: "Hamra, smoke test",
        requestedStart: bookedAt,
        description: "Dripping bathroom tap",
        estimatedDurationMinutes: 60,
      })
    ),
    "request.id"
  );
  const secondReq = (suffix: string) => `/requests/${second}${suffix}`;
  const moveTo = (token: string, start: string) =>
    api("POST", secondReq("/requested-start"), token, {
      requestedStart: start,
    });
  await step("refused: provider changes the requested start", 403, () =>
    moveTo(provider, freeStart)
  );
  await step(
    "refused: a requested start in the past",
    400,
    () => moveTo(other, "2020-01-01T08:00:00.000"),
    [["error.message", "requestedStart must be in the future"]]
  );
  await step(
    "refused: a requested start outside working hours",
    400,
    () => moveTo(other, `${firstSlot.slice(0, 10)}T22:00:00.000`),
    [["error.message", "That time is outside the provider's working hours"]]
  );
  await step(
    "refused: move the second job onto the visit's time",
    409,
    () => moveTo(other, firstSlot),
    [["error.code", ERROR_CODE.SLOT_HELD]]
  );
  await step(
    "customer moves the second job to another free time",
    200,
    () => moveTo(other, freeStart),
    [["request.requestedStart", freeStart]]
  );
  await step(
    "the same time again changes nothing",
    200,
    () => moveTo(other, freeStart),
    [["request.requestedStart", freeStart]]
  );
  await step("provider quotes the second job", 200, () =>
    api("POST", secondReq("/quote"), provider, { price: "40.00" })
  );
  await step(
    "customer accepts the second job's quote",
    200,
    () => api("POST", secondReq("/quote/accept"), other),
    [["request.status", REQUEST_STATUS.SCHEDULED]]
  );
  await step(
    "the second job's visit is at the new time",
    200,
    () => api("GET", secondReq(""), other),
    [["request.visits.0.scheduledStart", freeStart]]
  );
  await step("refused: change the requested start once scheduled", 409, () =>
    moveTo(other, bookedAt)
  );
  const visit1 = text(list(detail, "request.visits")[0], "id");
  const newStart = text(
    (await slots("slots again (the visit's own slot is now busy)"))[0],
    "start"
  );
  await step(
    "customer proposes another time (slot unchanged)",
    200,
    () =>
      api("POST", req(`/visits/${visit1}/reschedule`), customer, {
        start: newStart,
      }),
    [
      ["request.visits.0.proposedBy", "customer"],
      ["request.otherPartyName", "Smoke provider"],
    ]
  );
  await step(
    "provider accepts the new time",
    200,
    () => api("POST", req(`/visits/${visit1}/reschedule/accept`), provider),
    [
      ["request.visits.0.scheduledStart", newStart],
      ["request.visits.0.proposedStart", null],
      ["request.otherPartyName", "Smoke customer"],
    ]
  );

  // On site: start, revised quote, follow-up, second start, complete.
  await step(
    "provider starts",
    200,
    () => api("POST", req("/start"), provider),
    [["request.status", REQUEST_STATUS.IN_PROGRESS]]
  );
  await step(
    "provider proposes a revised quote with a reason",
    200,
    () =>
      api("POST", req("/quote"), provider, {
        price: "110.00",
        reason: "Corroded pipe joint",
      }),
    [["request.revisedPrice", "110.00"]]
  );
  await step("refused: complete while the revision waits", 409, () =>
    api("POST", req("/complete"), provider)
  );
  await step(
    "customer accepts the revision",
    200,
    () => api("POST", req("/quote/accept"), customer),
    [
      ["request.price", "110.00"],
      ["request.revisedPrice", null],
    ]
  );
  const followUpStart = text(
    (await slots("slots for the follow-up"))[0],
    "start"
  );
  await step("refused: customer adds a follow-up", 403, () =>
    api("POST", req("/visits"), customer, {
      start: followUpStart,
      durationMinutes: 60,
    })
  );
  const added = await step("provider adds a follow-up visit", 201, () =>
    api("POST", req("/visits"), provider, {
      start: followUpStart,
      durationMinutes: 60,
    })
  );
  // Visits are ordered by start time, so look them up by id: the follow-up
  // can take a slot earlier than the one visit 1 was moved to.
  const visits = list(added, "request.visits");
  const followUp = visits.find((v) => at(v, "id") !== visit1);
  const first = visits.find((v) => at(v, "id") === visit1);
  if (
    at(first, "status") !== VISIT_STATUS.DONE ||
    at(followUp, "status") !== VISIT_STATUS.SCHEDULED ||
    at(followUp, "scheduledStart") !== followUpStart
  ) {
    throw new SmokeFailure(
      `follow-up: expected visit 1 done and the new visit scheduled at ${followUpStart}: ${JSON.stringify(visits)}`
    );
  }
  await step("provider starts the follow-up", 200, () =>
    api("POST", req("/start"), provider)
  );
  await step("refused: start again while a visit is in progress", 409, () =>
    api("POST", req("/start"), provider)
  );
  await step(
    "provider completes",
    200,
    () => api("POST", req("/complete"), provider),
    [["request.status", REQUEST_STATUS.COMPLETED]]
  );

  // Paid, reviewed, rated.
  await step("refused: customer marks paid", 403, () =>
    api("POST", req("/mark-paid"), customer)
  );
  await step("provider marks paid", 200, () =>
    api("POST", req("/mark-paid"), provider)
  );
  await step("customer reviews", 201, () =>
    api("POST", req("/review"), customer, {
      rating: 5,
      comment: "Fixed in two visits",
    })
  );
  await step("refused: a second review", 409, () =>
    api("POST", req("/review"), customer, { rating: 4, comment: null })
  );
  await step(
    "provider profile shows the rating",
    200,
    () => api("GET", `/providers/${providerId}`, customer),
    [
      ["provider.rating.average", 5],
      ["provider.rating.count", 1],
    ]
  );

  // Timeline and notifications.
  const timeline = list(
    await step("timeline (customer)", 200, () =>
      api("GET", req("/timeline"), customer)
    ),
    "timeline"
  );
  const types = timeline.map((e) => at(e, "type"));
  if (
    types[0] !== "request_created" ||
    types[types.length - 1] !== "review_created" ||
    JSON.stringify(timeline).includes("intakeSessionId")
  ) {
    throw new SmokeFailure(`timeline is wrong: ${JSON.stringify(types)}`);
  }
  const feed = await step("provider's notifications", 200, () =>
    api("GET", "/notifications", provider)
  );
  const items = list(feed, "notifications").filter(
    (n) => at(n, "requestId") === id
  );
  if (
    items.length === 0 ||
    items.some((n) => at(n, "actor") !== "customer") ||
    at(items[0], "categoryName") !== "Plumber" ||
    at(items[0], "otherPartyName") !== "Smoke customer" ||
    Number(at(feed, "unreadCount")) < items.length
  ) {
    throw new SmokeFailure(
      `the feed should list only the customer's actions, unread: ${JSON.stringify(feed)}`
    );
  }
  // One event for the move: the repeated time wrote none.
  const moves = list(feed, "notifications").filter(
    (n) =>
      at(n, "requestId") === second &&
      at(n, "type") === JOB_EVENT_TYPE.REQUESTED_START_CHANGED
  );
  if (
    moves.length !== 1 ||
    at(moves[0], "actor") !== REQUEST_ACTOR_ROLE.CUSTOMER ||
    at(moves[0], "details.from") !== bookedAt ||
    at(moves[0], "details.to") !== freeStart
  ) {
    throw new SmokeFailure(
      `the feed should show one requested start change: ${JSON.stringify(moves)}`
    );
  }

  // One notification read on its own; the others keep their state.
  const opened = text(items[0], "id");
  if (at(items[0], "unread") !== true) {
    throw new SmokeFailure(
      `the item to open should be unread: ${JSON.stringify(items[0])}`
    );
  }
  const unreadBefore = Number(at(feed, "unreadCount"));
  await step(
    "provider opens one notification",
    200,
    () => api("POST", `/notifications/${opened}/read`, provider),
    [["unreadCount", unreadBefore - 1]]
  );
  const after = await step(
    "provider's notifications after opening one",
    200,
    () => api("GET", "/notifications", provider)
  );
  const unreadById = new Map(
    list(feed, "notifications").map((n) => [text(n, "id"), at(n, "unread")])
  );
  const changed = list(after, "notifications").filter(
    (n) =>
      at(n, "unread") !==
      (text(n, "id") === opened ? false : unreadById.get(text(n, "id")))
  );
  if (changed.length > 0) {
    throw new SmokeFailure(
      `only the opened item should turn read: ${JSON.stringify(changed)}`
    );
  }
  await step(
    "provider opens it again (no-op)",
    200,
    () => api("POST", `/notifications/${opened}/read`, provider),
    [["unreadCount", unreadBefore - 1]]
  );
  const own = timeline.find(
    (e) => at(e, "actor") === REQUEST_ACTOR_ROLE.PROVIDER
  );
  if (own === undefined) {
    throw new SmokeFailure("the timeline should have a provider action");
  }
  await step("refused: provider opens their own action", 404, () =>
    api("POST", `/notifications/${text(own, "id")}/read`, provider)
  );
  await step("refused: another customer opens the notification", 404, () =>
    api("POST", `/notifications/${opened}/read`, other)
  );
  await step("refused: opening an unknown notification", 404, () =>
    api("POST", `/notifications/${randomUUID()}/read`, provider)
  );
  await step("refused: opening a notification by a non-uuid id", 400, () =>
    api("POST", "/notifications/not-a-uuid/read", provider)
  );

  await step(
    "provider marks notifications read",
    200,
    () =>
      api("POST", "/notifications/read", provider, {
        readUpTo: text(list(feed, "notifications")[0], "at"),
      }),
    [["unreadCount", 0]]
  );
}

// Overlapping requests (CLAUDE.md "Double-booking"). Fresh accounts and one
// calendar day per scenario, so nothing here depends on the journey above.
async function overlapChecks(): Promise<void> {
  const run = Date.now();
  const categories = list(
    await step("overlap: categories", 200, () =>
      api("GET", "/categories", null)
    ),
    "categories"
  );
  const categoryId = at(
    categories.find((c) => at(c, "name") === "Plumber"),
    "id"
  );
  const otherTrade = at(
    categories.find((c) => at(c, "name") === "Electrician"),
    "id"
  );
  const register = async (who: string, extra: Json) => {
    const email = `overlap-${run}-${who}@test.fixify`;
    const registered = await step(`overlap: register ${who}`, 201, () =>
      api("POST", "/auth/register", null, {
        fullName: `Overlap ${who}`,
        email,
        phone: "+961 3 999 003",
        password: PASSWORD,
        ...extra,
      })
    );
    // The token from register: a login per account would hit the auth
    // rate limit (20 per 15 minutes) over a whole run.
    return {
      id: text(registered, "user.id"),
      token: text(registered, "token"),
    };
  };
  const provider = await register("provider", {
    becomeProvider: { categoryIds: [categoryId] },
  });
  // A second provider, for a customer's bookings with two providers.
  const provider2 = await register("provider2", {
    becomeProvider: { categoryIds: [categoryId] },
  });
  const alice = (await register("alice", {})).token;
  const bob = (await register("bob", {})).token;
  const carol = (await register("carol", {})).token;
  for (const [who, p] of [
    ["provider", provider],
    ["provider2", provider2],
  ] as const) {
    await step(`overlap: ${who} profile`, 200, () =>
      api("PATCH", "/providers/me", p.token, {
        bio: "Overlap-test plumber",
        area: AREA,
        isAccepting: true,
      })
    );
    await step(`overlap: ${who} working hours (07:00-21:00)`, 200, () =>
      api("PUT", "/providers/me/availability", p.token, {
        availability: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
          weekday,
          startTime: "07:00",
          endTime: "21:00",
        })),
      })
    );
  }

  // One day per scenario, from 10 days out (a Beirut date is never behind it).
  let dayNo = 10;
  const nextDay = () =>
    new Date(Date.now() + dayNo++ * 86_400_000).toISOString().slice(0, 10);
  const book = (
    token: string,
    day: string,
    time: string,
    minutes = 60,
    providerId = provider.id
  ) =>
    api("POST", "/requests", token, {
      providerId,
      categoryId,
      addressText: "Hamra, overlap test",
      requestedStart: `${day}T${time}:00.000`,
      description: "Overlap test job",
      estimatedDurationMinutes: minutes,
    });
  const booked = async (
    token: string,
    day: string,
    time: string,
    m = 60,
    providerId = provider.id
  ) =>
    text(
      await step(
        `book ${day} ${time} (${m} min)${providerId === provider.id ? "" : " with provider2"}`,
        201,
        () => book(token, day, time, m, providerId)
      ),
      "request.id"
    );
  const post = (token: string, path: string, body?: Json) =>
    api("POST", path, token, body);
  const moveTo = (token: string, id: string, day: string, time: string) =>
    post(token, `/requests/${id}/requested-start`, {
      requestedStart: `${day}T${time}:00.000`,
    });
  const quote = (id: string) =>
    step("provider quotes", 200, () =>
      post(provider.token, `/requests/${id}/quote`, { price: "25.00" })
    );
  const accepted = async (id: string, token: string) => {
    await quote(id);
    await step("quote accepted", 200, () =>
      post(token, `/requests/${id}/quote/accept`)
    );
  };
  // Refused booking or move: CUSTOMER_TIME_CONFLICT over the customer's own
  // booking (with its id), else SLOT_HELD over the provider's open visit or
  // another customer's quote. Refused accept or reschedule: still CONFLICT.
  const own = (requestId: string): Array<[string, unknown]> => [
    ["error.code", ERROR_CODE.CUSTOMER_TIME_CONFLICT],
    ["error.details.requestId", requestId],
  ];
  const held: Array<[string, unknown]> = [["error.code", ERROR_CODE.SLOT_HELD]];
  const conflict: Array<[string, unknown]> = [["error.code", "CONFLICT"]];
  const changedPlans = { reason: CANCEL_REASON.CHANGED_PLANS };

  // 1. The same time twice, then with another provider.
  let day = nextDay();
  const twice = await booked(alice, day, "10:00");
  await step(
    "refused: the exact same time again",
    409,
    () => book(alice, day, "10:00"),
    own(twice)
  );
  await step(
    "refused: the same time with another provider",
    409,
    () => book(alice, day, "10:30", 60, provider2.id),
    own(twice)
  );
  await booked(alice, day, "11:00", 60, provider2.id);

  // 2. Partial overlap at either end.
  day = nextDay();
  const partial = await booked(alice, day, "10:00");
  await step(
    "refused: starts inside the existing one",
    409,
    () => book(alice, day, "10:30"),
    own(partial)
  );
  await step(
    "refused: ends inside the existing one",
    409,
    () => book(alice, day, "09:30"),
    own(partial)
  );

  // 3. Fully contained, and fully containing.
  day = nextDay();
  const long = await booked(alice, day, "10:00", 120);
  await step(
    "refused: contained in the existing one",
    409,
    () => book(alice, day, "10:30", 30),
    own(long)
  );
  const short = await booked(alice, day, "14:00", 30);
  await step(
    "refused: contains the existing one",
    409,
    () => book(alice, day, "13:00", 180),
    own(short)
  );

  // 4. Back to back is fine.
  day = nextDay();
  await booked(alice, day, "10:00");
  await booked(alice, day, "11:00");
  await booked(alice, day, "09:00");

  // 5. A cancelled booking frees its time: a pending request, then a visit.
  day = nextDay();
  const pending = await booked(alice, day, "10:00");
  await step("cancel the pending request", 200, () =>
    post(alice, `/requests/${pending}/cancel`, changedPlans)
  );
  await booked(alice, day, "10:00");
  day = nextDay();
  const scheduled = await booked(alice, day, "10:00");
  await accepted(scheduled, alice);
  await step(
    "refused: another customer, over an open visit",
    409,
    () => book(bob, day, "10:30"),
    held
  );
  await step(
    "refused: another provider, over the customer's own visit",
    409,
    () => book(alice, day, "10:30", 60, provider2.id),
    own(scheduled)
  );
  await step("cancel the scheduled request", 200, () =>
    post(alice, `/requests/${scheduled}/cancel`, changedPlans)
  );
  await booked(bob, day, "10:30");

  // 6. Moving a pending request's time, and rescheduling a visit.
  day = nextDay();
  const visitJob = await booked(alice, day, "10:00");
  await accepted(visitJob, alice);
  const mine = await booked(bob, day, "12:00");
  await step(
    "refused: move onto an open visit",
    409,
    () => moveTo(bob, mine, day, "10:30"),
    held
  );
  await step("move to free time", 200, () => moveTo(bob, mine, day, "13:00"), [
    ["request.requestedStart", `${day}T13:00:00.000`],
  ]);
  await step("move overlapping only its own old time", 200, () =>
    moveTo(bob, mine, day, "13:30")
  );
  const second = await booked(bob, day, "16:00");
  await step(
    "refused: move onto own pending request",
    409,
    () => moveTo(bob, second, day, "14:00"),
    own(mine)
  );
  await step("move clear of it", 200, () => moveTo(bob, second, day, "15:00"));
  // A visit reschedule onto another open visit is still refused at accept.
  const otherVisit = await booked(bob, day, "18:00");
  await accepted(otherVisit, bob);
  const visitId = text(
    list(
      await step("visit of the 10:00 job", 200, () =>
        api("GET", `/requests/${visitJob}`, alice)
      ),
      "request.visits"
    )[0],
    "id"
  );
  const reschedule = `/requests/${visitJob}/visits/${visitId}/reschedule`;
  await step("propose 18:30", 200, () =>
    post(alice, reschedule, { start: `${day}T18:30:00.000` })
  );
  await step(
    "refused: accept onto an open visit",
    409,
    () => post(provider.token, `${reschedule}/accept`),
    conflict
  );
  await step("provider declines it", 200, () =>
    post(provider.token, `${reschedule}/decline`)
  );
  await step("propose 20:00", 200, () =>
    post(alice, reschedule, { start: `${day}T20:00:00.000` })
  );
  await step("accept onto free time", 200, () =>
    post(provider.token, `${reschedule}/accept`)
  );

  // 7. Races over real HTTP.
  const race = async (
    label: string,
    wanted: string,
    calls: Array<() => Promise<Reply>>
  ) => {
    const replies = await Promise.all(calls.map((call) => call()));
    const statuses = replies.map((reply) => reply.status).sort();
    await step(
      label,
      200,
      async () => ({ status: 200, body: { statuses: statuses.join(",") } }),
      [["statuses", wanted]]
    );
  };
  for (let round = 1; round <= 3; round++) {
    day = nextDay();
    await race(`race ${round}: same customer, same slot`, "201,409", [
      () => book(alice, day, "10:00"),
      () => book(alice, day, "10:00"),
    ]);
  }
  day = nextDay();
  await race("race: same customer, overlapping slots", "201,409", [
    () => book(alice, day, "10:00"),
    () => book(alice, day, "10:30"),
  ]);
  day = nextDay();
  await race("race: same customer, two providers, same time", "201,409", [
    () => book(alice, day, "10:00"),
    () => book(alice, day, "10:00", 60, provider2.id),
  ]);
  // 8. A quote holds the time (Fixify_booking_conflicts.md §4).
  const statusOf = async (id: string, token: string) =>
    text((await api("GET", `/requests/${id}`, token)).body, "request.status");
  const expectStatus = async (
    label: string,
    id: string,
    token: string,
    status: string
  ) =>
    step(label, 200, () => api("GET", `/requests/${id}`, token), [
      ["request.status", status],
    ]);
  // 4. Two customers may both request one time while nobody is quoted.
  day = nextDay();
  const a = await booked(alice, day, "10:00");
  const b = await booked(bob, day, "10:30");
  const bLater = await booked(bob, day, "12:00");
  // 5. Quoting A rejects B's overlapping request, not B's later one.
  await quote(a);
  await step(
    "B's overlapping request was rejected: slot taken",
    200,
    () => api("GET", `/requests/${b}`, bob),
    [
      ["request.status", "rejected"],
      ["request.rejectReason", "SLOT_TAKEN"],
    ]
  );
  const bobsRow = list(
    await step("B's requests list", 200, () =>
      api("GET", "/requests?role=customer", bob)
    ),
    "requests"
  ).find((row) => at(row, "id") === b);
  if (at(bobsRow, "rejectReason") !== "SLOT_TAKEN") {
    throw new SmokeFailure(
      `the list row should say SLOT_TAKEN: ${JSON.stringify(bobsRow)}`
    );
  }
  await expectStatus(
    "B's later request is still pending",
    bLater,
    bob,
    "pending"
  );
  // 6. A third customer cannot book the held time.
  await step(
    "refused: a third customer, over a quote",
    409,
    () => book(carol, day, "10:15"),
    held
  );
  // 7. A declines: the time is free again; B stays rejected and rebooks.
  await step("A declines the quote", 200, () =>
    post(alice, `/requests/${a}/quote/decline`)
  );
  await step(
    "a declined request has no reject reason",
    200,
    () => api("GET", `/requests/${a}`, alice),
    [
      ["request.priceStatus", PRICE_STATUS.DECLINED],
      ["request.rejectReason", null],
    ]
  );
  await expectStatus("B stays rejected", b, bob, "rejected");
  const b2 = await booked(bob, day, "10:30");
  // 8. Re-quoting A with nobody else quoted rejects B's new request ...
  await quote(a);
  await expectStatus("B's new request was rejected", b2, bob, "rejected");
  // ... and once someone else is quoted, A cannot be quoted again.
  await step("A declines again", 200, () =>
    post(alice, `/requests/${a}/quote/decline`)
  );
  const c = await booked(carol, day, "10:30");
  await quote(c);
  await expectStatus(
    "A (declined) was rejected by C's quote",
    a,
    alice,
    "rejected"
  );
  await step("refused: re-quote A after C was quoted", 409, () =>
    post(provider.token, `/requests/${a}/quote`, { price: "25.00" })
  );
  await step(
    "a request the provider rejects has no reject reason",
    200,
    () => post(provider.token, `/requests/${bLater}/reject`),
    [
      ["request.status", "rejected"],
      ["request.rejectReason", null],
    ]
  );
  // 17. Cancelling the quoted request frees the time.
  await step("C cancels", 200, () =>
    post(carol, `/requests/${c}/cancel`, changedPlans)
  );
  await booked(bob, day, "10:30");

  // 18. A visit cannot be rescheduled onto a quoted time.
  day = nextDay();
  const job = await booked(alice, day, "14:00");
  await accepted(job, alice);
  const quoted = await booked(bob, day, "16:00");
  await quote(quoted);
  const jobVisit = text(
    list(
      await step("visit of the 14:00 job", 200, () =>
        api("GET", `/requests/${job}`, alice)
      ),
      "request.visits"
    )[0],
    "id"
  );
  const moveVisit = `/requests/${job}/visits/${jobVisit}/reschedule`;
  await step("propose 16:30 (a quote holds it)", 200, () =>
    post(alice, moveVisit, { start: `${day}T16:30:00.000` })
  );
  await step(
    "refused: accept onto a quoted time",
    409,
    () => post(provider.token, `${moveVisit}/accept`),
    conflict
  );

  // 21. Moving a request's time (RT1-RT6).
  const lastEvent = async (label: string, id: string, token: string) =>
    list(
      await step(label, 200, () =>
        api("GET", `/requests/${id}/timeline`, token)
      ),
      "timeline"
    ).at(-1);
  day = nextDay();
  const rt = await booked(alice, day, "10:00");
  await quote(rt);
  await step(
    "RT1 the same time again changes nothing",
    200,
    () => moveTo(alice, rt, day, "10:00"),
    [
      ["request.priceStatus", PRICE_STATUS.PROPOSED],
      ["request.price", "25.00"],
    ]
  );
  const bobQuoted = await booked(bob, day, "13:00");
  await quote(bobQuoted);
  await step(
    "RT5 refused: move onto another customer's quote",
    409,
    () => moveTo(alice, rt, day, "13:30"),
    held
  );
  const aliceElsewhere = await booked(alice, day, "15:00", 60, provider2.id);
  await step(
    "RT4 refused: move onto own booking with another provider",
    409,
    () => moveTo(alice, rt, day, "15:00"),
    own(aliceElsewhere)
  );
  await step(
    "RT2 move a quoted request: the quote is withdrawn",
    200,
    () => moveTo(alice, rt, day, "11:00"),
    [
      ["request.priceStatus", PRICE_STATUS.NONE],
      ["request.price", null],
    ]
  );
  const reset = await lastEvent("RT2 its timeline", rt, alice);
  if (
    JSON.stringify(at(reset, "details")) !==
    JSON.stringify({
      from: `${day}T10:00:00.000`,
      to: `${day}T11:00:00.000`,
      quoteReset: true,
      previousPrice: "25.00",
    })
  ) {
    throw new SmokeFailure(`RT2 event is wrong: ${JSON.stringify(reset)}`);
  }
  await step("RT2 the old time is free for another customer", 201, () =>
    book(carol, day, "10:00")
  );
  const bobUnquoted = await booked(bob, day, "17:00");
  await step("RT6 move onto another customer's unquoted request", 200, () =>
    moveTo(alice, rt, day, "17:30")
  );
  await expectStatus("RT6 it stays pending", bobUnquoted, bob, "pending");
  await quote(rt);
  await expectStatus(
    "RT6 quoting the moved request rejects it",
    bobUnquoted,
    bob,
    "rejected"
  );
  const declined = await booked(alice, day, "19:00");
  await quote(declined);
  await step("RT3 decline the quote", 200, () =>
    post(alice, `/requests/${declined}/quote/decline`)
  );
  await step(
    "RT3 move a declined request: the quote state stays",
    200,
    () => moveTo(alice, declined, day, "19:30"),
    [["request.priceStatus", PRICE_STATUS.DECLINED]]
  );
  const kept = await lastEvent("RT3 its timeline", declined, alice);
  if (
    at(kept, "details.quoteReset") !== false ||
    at(kept, "details.previousPrice") !== undefined
  ) {
    throw new SmokeFailure(`RT3 event is wrong: ${JSON.stringify(kept)}`);
  }

  // 22. A reschedule cannot land on the customer's other booking (any
  // provider). The customer is told which request; the provider is not.
  const providerClash: Array<[string, unknown]> = [
    ["error.code", ERROR_CODE.CUSTOMER_TIME_CONFLICT],
    ["error.message", "The customer has another booking at that time."],
    ["error.details", undefined],
  ];
  day = nextDay();
  const j = await booked(alice, day, "10:00");
  await accepted(j, alice);
  const k = await booked(alice, day, "14:00", 60, provider2.id);
  const jVisit = text(
    list(
      await step("visit of the 10:00 job (reschedule checks)", 200, () =>
        api("GET", `/requests/${j}`, alice)
      ),
      "request.visits"
    )[0],
    "id"
  );
  const resched = `/requests/${j}/visits/${jVisit}/reschedule`;
  const proposeAt = (token: string, time: string) =>
    post(token, resched, { start: `${day}T${time}:00.000` });
  await step(
    "refused: customer proposes onto own other booking",
    409,
    () => proposeAt(alice, "14:00"),
    own(k)
  );
  await step(
    "refused: provider proposes onto the customer's booking",
    409,
    () => proposeAt(provider.token, "14:30"),
    providerClash
  );
  await step("provider proposes 16:00", 200, () =>
    proposeAt(provider.token, "16:00")
  );
  const k2 = await booked(alice, day, "16:00", 60, provider2.id);
  await step(
    "refused: customer accepts the older proposal, now a clash",
    409,
    () => post(alice, `${resched}/accept`),
    own(k2)
  );
  await step("provider withdraws it", 200, () =>
    post(provider.token, `${resched}/withdraw`)
  );
  await step("customer proposes 18:00", 200, () => proposeAt(alice, "18:00"));
  await booked(alice, day, "18:00", 60, provider2.id);
  await step(
    "refused: provider accepts the older proposal, now a clash",
    409,
    () => post(provider.token, `${resched}/accept`),
    providerClash
  );
  await step("customer withdraws it", 200, () =>
    post(alice, `${resched}/withdraw`)
  );
  await step("customer proposes 12:00", 200, () => proposeAt(alice, "12:00"));
  await step(
    "provider accepts 12:00",
    200,
    () => post(provider.token, `${resched}/accept`),
    [["request.visits.0.scheduledStart", `${day}T12:00:00.000`]]
  );

  // 23. The cancel window: from 3 hours before a scheduled visit until its
  // end, only reason other with a note cancels, as a late cancel. The
  // provider moves the visit to an hour from now (a provider's time need not
  // fit working hours).
  day = nextDay();
  const soonJob = await booked(alice, day, "10:00");
  await accepted(soonJob, alice);
  const soonVisit = text(
    list(
      await step("visit of the window job", 200, () =>
        api("GET", `/requests/${soonJob}`, alice)
      ),
      "request.visits"
    )[0],
    "id"
  );
  const soonStart = new Date(beirutNow().getTime() + 3_600_000);
  const soon = formatWallClock(soonStart);
  const soonResched = `/requests/${soonJob}/visits/${soonVisit}/reschedule`;
  await step("provider proposes a start in an hour", 200, () =>
    post(provider.token, soonResched, { start: soon })
  );
  await step(
    "customer accepts it",
    200,
    () => post(alice, `${soonResched}/accept`),
    [["request.visits.0.scheduledStart", soon]]
  );
  const soonWindow: Array<[string, unknown]> = [
    [
      "closesAt",
      formatWallClock(new Date(soonStart.getTime() - 3 * 3_600_000)),
    ],
    ["reopensAt", formatWallClock(new Date(soonStart.getTime() + 3_600_000))],
  ];
  await step(
    "its details show the cancel window",
    200,
    () => api("GET", `/requests/${soonJob}`, alice),
    soonWindow.map(([key, value]) => [`request.cancelWindow.${key}`, value])
  );
  await step(
    "refused: the customer proposes a new time inside the window",
    409,
    () => post(alice, soonResched, { start: `${day}T12:00:00.000` }),
    [
      ["error.code", ERROR_CODE.CANCEL_WINDOW_CLOSED],
      ...soonWindow.map(([key, value]): [string, unknown] => [
        `error.details.${key}`,
        value,
      ]),
    ]
  );
  const soonCancel = `/requests/${soonJob}/cancel`;
  await step(
    "refused: cancel without a reason",
    400,
    () => post(alice, soonCancel),
    [["error.code", "VALIDATION_FAILED"]]
  );
  await step(
    "refused: the provider gives a customer's reason",
    400,
    () => post(provider.token, soonCancel, changedPlans),
    [["error.code", "VALIDATION_FAILED"]]
  );
  await step(
    "refused: cancel inside the window",
    409,
    () => post(alice, soonCancel, changedPlans),
    [
      ["error.code", ERROR_CODE.CANCEL_WINDOW_CLOSED],
      ...soonWindow.map(([key, value]): [string, unknown] => [
        `error.details.${key}`,
        value,
      ]),
    ]
  );
  const lateNote = "A family emergency; I have to travel today.";
  await step(
    "a late cancel with other and a note",
    200,
    () =>
      post(alice, soonCancel, { reason: CANCEL_REASON.OTHER, note: lateNote }),
    [["request.status", REQUEST_STATUS.CANCELLED]]
  );
  const lateEvent = await lastEvent("its timeline", soonJob, alice);
  for (const [key, value] of [
    ["type", JOB_EVENT_TYPE.REQUEST_CANCELLED],
    ["actor", REQUEST_ACTOR_ROLE.CUSTOMER],
    ["details.from", REQUEST_STATUS.SCHEDULED],
    ["details.reason", CANCEL_REASON.OTHER],
    ["details.note", lateNote],
    ["details.late", true],
  ] as const) {
    if (at(lateEvent, key) !== value) {
      throw new SmokeFailure(
        `late cancel event ${key}: ${JSON.stringify(lateEvent)}`
      );
    }
  }

  // 24. A return visit within 24 hours of a completed job. The job is moved
  // to an hour from now so the provider may start and complete it today.
  day = nextDay();
  const original = await booked(alice, day, "10:00");
  await accepted(original, alice);
  const originalVisit = text(
    list(
      await step("visit of the job to return to", 200, () =>
        api("GET", `/requests/${original}`, alice)
      ),
      "request.visits"
    )[0],
    "id"
  );
  const originalResched = `/requests/${original}/visits/${originalVisit}/reschedule`;
  await step("provider moves it to an hour from now", 200, () =>
    post(provider.token, originalResched, {
      start: formatWallClock(new Date(beirutNow().getTime() + 3_600_000)),
    })
  );
  await step("customer accepts", 200, () =>
    post(alice, `${originalResched}/accept`)
  );
  await step("provider starts it", 200, () =>
    post(provider.token, `/requests/${original}/start`)
  );
  await step("provider completes it", 200, () =>
    post(provider.token, `/requests/${original}/complete`)
  );
  const returnMatch = (trade: unknown) =>
    api(
      "GET",
      `/requests/return-match?providerId=${provider.id}&categoryId=${String(trade)}`,
      alice
    );
  await step(
    "return match: the completed job",
    200,
    () => returnMatch(categoryId),
    [
      ["match.requestId", original],
      ["match.price", "25.00"],
    ]
  );
  await step(
    "return match: another trade has none",
    200,
    () => returnMatch(otherTrade),
    [["match", null]]
  );
  day = nextDay();
  const bookReturn = (time: string, isReturnVisit: boolean) =>
    api("POST", "/requests", alice, {
      providerId: provider.id,
      categoryId,
      addressText: "Hamra, return visit test",
      requestedStart: `${day}T${time}:00.000`,
      description: "The leak is back",
      estimatedDurationMinutes: 60,
      isReturnVisit,
    });
  const returnVisit = text(
    await step(
      "book it as a return visit",
      201,
      () => bookReturn("10:00", true),
      [["request.returnOfRequestId", original]]
    ),
    "request.id"
  );
  await step(
    "its details carry returnOf",
    200,
    () => api("GET", `/requests/${returnVisit}`, provider.token),
    [
      ["request.returnOf.requestId", original],
      ["request.returnOf.price", "25.00"],
    ]
  );
  const created = list(
    await step("its timeline", 200, () =>
      api("GET", `/requests/${returnVisit}/timeline`, provider.token)
    ),
    "timeline"
  )[0];
  if (
    at(created, "type") !== JOB_EVENT_TYPE.REQUEST_CREATED ||
    at(created, "details.returnOfRequestId") !== original
  ) {
    throw new SmokeFailure(
      `request_created is wrong: ${JSON.stringify(created)}`
    );
  }
  await step(
    "a second return visit while the first is open is normal",
    201,
    () => bookReturn("13:00", true),
    [["request.returnOfRequestId", null]]
  );
  const normal = text(
    await step(
      "isReturnVisit false books a normal request",
      201,
      () => bookReturn("16:00", false),
      [["request.returnOfRequestId", null]]
    ),
    "request.id"
  );

  // 25. A return visit is quoted 0 or below the original's price; a free job
  // is never marked paid; turning one down needs a reason.
  const quoteAt = (id: string, price: string) =>
    post(provider.token, `/requests/${id}/quote`, { price });
  await step(
    "refused: a return visit quoted above the original",
    400,
    () => quoteAt(returnVisit, "30.00"),
    [
      ["error.code", ERROR_CODE.RETURN_VISIT_PRICE],
      ["error.details.cap", "25.00"],
    ]
  );
  await step(
    "the return visit quoted free",
    200,
    () => quoteAt(returnVisit, "0"),
    [["request.price", "0.00"]]
  );
  await step("customer accepts the free quote", 200, () =>
    post(alice, `/requests/${returnVisit}/quote/accept`)
  );
  const returnVisitId = text(
    list(
      await step("visit of the return visit", 200, () =>
        api("GET", `/requests/${returnVisit}`, alice)
      ),
      "request.visits"
    )[0],
    "id"
  );
  const returnResched = `/requests/${returnVisit}/visits/${returnVisitId}/reschedule`;
  await step("provider moves it to an hour from now", 200, () =>
    post(provider.token, returnResched, {
      start: formatWallClock(new Date(beirutNow().getTime() + 3_600_000)),
    })
  );
  await step("customer accepts", 200, () =>
    post(alice, `${returnResched}/accept`)
  );
  await step("provider starts the return visit", 200, () =>
    post(provider.token, `/requests/${returnVisit}/start`)
  );
  await step("provider completes the return visit", 200, () =>
    post(provider.token, `/requests/${returnVisit}/complete`)
  );
  await step(
    "refused: marking a free job paid",
    409,
    () => post(provider.token, `/requests/${returnVisit}/mark-paid`),
    [["error.code", "CONFLICT"]]
  );
  // A return to the free return visit: capped at 0.00, so only free.
  const chained = text(
    await step(
      "book a return to the return visit",
      201,
      () => bookReturn("18:00", true),
      [["request.returnOfRequestId", returnVisit]]
    ),
    "request.id"
  );
  await step(
    "refused: a chained return visit quoted 0.01",
    400,
    () => quoteAt(chained, "0.01"),
    [["error.details.cap", "0.00"]]
  );
  await step(
    "refused: turning down a return visit with no reason",
    400,
    () => post(provider.token, `/requests/${chained}/reject`),
    [["error.code", "VALIDATION_FAILED"]]
  );
  await step(
    "turning it down with cannot_come",
    200,
    () =>
      post(provider.token, `/requests/${chained}/reject`, {
        reason: REJECT_REASON.CANNOT_COME,
      }),
    [["request.status", REQUEST_STATUS.REJECTED]]
  );
  const rejected = await lastEvent("its timeline", chained, alice);
  if (
    at(rejected, "type") !== JOB_EVENT_TYPE.REQUEST_REJECTED ||
    at(rejected, "details.reason") !== REJECT_REASON.CANNOT_COME
  ) {
    throw new SmokeFailure(
      `request_rejected is wrong: ${JSON.stringify(rejected)}`
    );
  }
  await step(
    "refused: a reason on a normal request",
    400,
    () =>
      post(provider.token, `/requests/${normal}/reject`, {
        reason: REJECT_REASON.CANNOT_COME,
      }),
    [["error.code", "VALIDATION_FAILED"]]
  );

  // 10. Two quotes on overlapping times at once: one wins.
  day = nextDay();
  const r1 = await booked(alice, day, "10:00");
  const r2 = await booked(bob, day, "10:30");
  await race("race: quote two overlapping requests", "200,409", [
    () => post(provider.token, `/requests/${r1}/quote`, { price: "25.00" }),
    () => post(provider.token, `/requests/${r2}/quote`, { price: "25.00" }),
  ]);
  const states = [await statusOf(r1, alice), await statusOf(r2, bob)].sort();
  await step(
    "one is quoted, the other rejected",
    200,
    async () => ({ status: 200, body: { states: states.join(",") } }),
    [["states", "pending,rejected"]]
  );
  // 11. A booking racing a quote for the same time: either the booking is
  // refused, or it lands first and the quote rejects it.
  day = nextDay();
  const r3 = await booked(alice, day, "10:00");
  const [quoteReply, bookReply] = await Promise.all([
    post(provider.token, `/requests/${r3}/quote`, { price: "25.00" }),
    book(carol, day, "10:00"),
  ]);
  const lateBooking =
    bookReply.status === 201 ? text(bookReply.body, "request.id") : null;
  const outcome =
    quoteReply.status !== 200
      ? "quote failed"
      : lateBooking === null
        ? text(bookReply.body, "error.code")
        : await statusOf(lateBooking, carol);
  await step(
    "race: a booking and a quote for the same time",
    200,
    async () => ({ status: 200, body: { outcome } }),
    [["outcome", lateBooking === null ? ERROR_CODE.SLOT_HELD : "rejected"]]
  );
}

// Slot marks: GET /providers/:id/slots marks each slot with the caller's own
// booking at an overlapping time, with any provider. Fresh accounts; times
// inside the slot horizon.
async function slotMarkChecks(): Promise<void> {
  const run = Date.now();
  const categoryId = at(
    list(
      await step("marks: categories", 200, () =>
        api("GET", "/categories", null)
      ),
      "categories"
    ).find((c) => at(c, "name") === "Plumber"),
    "id"
  );
  const register = async (who: string, extra: Json) => {
    const email = `marks-${run}-${who}@test.fixify`;
    const registered = await step(`marks: register ${who}`, 201, () =>
      api("POST", "/auth/register", null, {
        fullName: `Marks ${who}`,
        email,
        phone: "+961 3 999 004",
        password: PASSWORD,
        ...extra,
      })
    );
    // The token from register: a login per account would hit the auth
    // rate limit (20 per 15 minutes) over a whole run.
    return {
      id: text(registered, "user.id"),
      token: text(registered, "token"),
    };
  };
  const asProvider = { becomeProvider: { categoryIds: [categoryId] } };
  const p = await register("provider", asProvider);
  const p2 = await register("provider2", asProvider);
  const c1 = await register("customer1", {});
  const c2 = await register("customer2", {});
  for (const [who, provider] of [
    ["provider", p],
    ["provider2", p2],
  ] as const) {
    await step(`marks: ${who} working hours (07:00-21:00)`, 200, () =>
      api("PUT", "/providers/me/availability", provider.token, {
        availability: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
          weekday,
          startTime: "07:00",
          endTime: "21:00",
        })),
      })
    );
  }
  const slotsAs = async (label: string, token: string) =>
    list(
      await step(label, 200, () =>
        api("GET", `/providers/${p.id}/slots?durationMinutes=60`, token)
      ),
      "slots"
    );
  const marksOf = (slots: unknown[]) =>
    slots.map((slot) => at(slot, "conflictRequestId"));
  const allNull = async (label: string, token: string) => {
    const marks = marksOf(await slotsAs(label, token));
    if (marks.length === 0 || marks.some((mark) => mark !== null)) {
      throw new SmokeFailure(`${label}: expected no marks: ${marks}`);
    }
  };
  const t = text(
    (await slotsAs("marks: P's slots (customer 1)", c1.token))[0],
    "start"
  );
  const bookWithP2 = () =>
    step("marks: customer 1 books provider 2 at P's first slot", 201, () =>
      api("POST", "/requests", c1.token, {
        providerId: p2.id,
        categoryId,
        addressText: "Hamra, marks test",
        requestedStart: t,
        description: "Marks test job",
        estimatedDurationMinutes: 60,
      })
    ).then((body) => text(body, "request.id"));
  // C1: customer 1's pending request with provider 2 marks P's slot at T.
  const pending = await bookWithP2();
  const marked = async (label: string, id: string) => {
    const slots = await slotsAs(label, c1.token);
    const first = slots[0];
    if (
      at(first, "start") !== t ||
      at(first, "conflictRequestId") !== id ||
      !marksOf(slots).includes(null)
    ) {
      throw new SmokeFailure(
        `${label}: expected ${t} marked ${id}: ${JSON.stringify(slots)}`
      );
    }
  };
  await marked("marks: P's slots as customer 1 (pending request)", pending);
  // C2: another customer, and the provider itself, see no marks.
  await allNull("marks: P's slots as customer 2", c2.token);
  await allNull("marks: P's own slots", p.token);
  // C3: cancelled, the mark goes.
  await step("marks: customer 1 cancels", 200, () =>
    api("POST", `/requests/${pending}/cancel`, c1.token, {
      reason: CANCEL_REASON.CHANGED_PLANS,
    })
  );
  await allNull("marks: P's slots as customer 1 after the cancel", c1.token);
  // C4: a booked visit marks it too.
  const booked = await bookWithP2();
  await step("marks: provider 2 quotes", 200, () =>
    api("POST", `/requests/${booked}/quote`, p2.token, { price: "25.00" })
  );
  await step("marks: customer 1 accepts", 200, () =>
    api("POST", `/requests/${booked}/quote/accept`, c1.token)
  );
  await marked("marks: P's slots as customer 1 (booked visit)", booked);
}

async function main(): Promise<void> {
  const { server, log } = await startServer();
  try {
    console.log(
      `smoke: ${BASE} on fixify_verify, AI ${liveAi ? "LIVE" : "off"}\n`
    );
    if (!args["overlap-only"]) await journey();
    await overlapChecks();
    await slotMarkChecks();
    console.log(`\nsmoke: all ${stepNo} steps passed`);
  } catch (err) {
    console.log(
      `\nsmoke: FAILED — ${err instanceof Error ? err.message : String(err)}`
    );
    console.log(`--- server log ---\n${log()}`);
    process.exitCode = 1;
  } finally {
    server.kill();
  }
}

main().catch((err: unknown) => {
  console.log(`smoke: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
