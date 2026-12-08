import { test } from "node:test";
import assert from "node:assert/strict";
import { MESSAGE_SENDER } from "../../../constants/message-sender";
import {
  buildContent,
  photosInContentOrder,
  type PromptAudio,
  type PromptPhoto,
} from "./diagnosis-prompt";

const photo = (messageId: number, data: string): PromptPhoto => ({
  messageId,
  mimeType: "image/jpeg",
  data,
});

const clip = (messageId: number, data: string): PromptAudio => ({
  messageId,
  mimeType: "audio/m4a",
  data,
});

test("each message's text comes before its own photos, in message order", () => {
  const content = buildContent(
    [
      { id: 1, sender: MESSAGE_SENDER.CUSTOMER, body: "water under the sink" },
      { id: 2, sender: MESSAGE_SENDER.CUSTOMER, body: "and the tap drips" },
    ],
    [photo(2, "C"), photo(1, "A"), photo(1, "B")],
    []
  );
  assert.deepEqual(content, [
    { type: "text", text: "Customer message 1:\nwater under the sink" },
    { type: "image", data: "A", mime_type: "image/jpeg" },
    { type: "image", data: "B", mime_type: "image/jpeg" },
    { type: "text", text: "Customer message 2:\nand the tap drips" },
    { type: "image", data: "C", mime_type: "image/jpeg" },
  ]);
});

// A diagnosis's photoIndex N is read back as the Nth photo of this order.
test("photosInContentOrder is the order buildContent sends the images", () => {
  const messages = [
    { id: 1, sender: MESSAGE_SENDER.CUSTOMER, body: "water under the sink" },
    { id: 2, sender: MESSAGE_SENDER.AI, body: "A photo would help." },
    { id: 3, sender: MESSAGE_SENDER.CUSTOMER, body: null },
  ];
  const photos = [photo(3, "C"), photo(1, "A"), photo(9, "X"), photo(1, "B")];
  const sent = buildContent(messages, photos, [clip(3, "V")]).flatMap((part) =>
    part.type === "image" ? [part.data] : []
  );
  assert.deepEqual(sent, ["A", "B", "C"]);
  assert.deepEqual(
    photosInContentOrder(messages, photos).map((p) => p.data),
    sent
  );
});

test("a message with no text is marked as photo only", () => {
  const content = buildContent(
    [
      { id: 1, sender: MESSAGE_SENDER.CUSTOMER, body: null },
      { id: 2, sender: MESSAGE_SENDER.CUSTOMER, body: "  " },
    ],
    [photo(1, "A"), photo(2, "B")],
    []
  );
  assert.deepEqual(content, [
    { type: "text", text: "Customer message 1: (photo only)" },
    { type: "image", data: "A", mime_type: "image/jpeg" },
    { type: "text", text: "Customer message 2: (photo only)" },
    { type: "image", data: "B", mime_type: "image/jpeg" },
  ]);
});

test("earlier AI notes are included and not counted as customer messages", () => {
  const content = buildContent(
    [
      { id: 1, sender: MESSAGE_SENDER.CUSTOMER, body: "something leaks" },
      {
        id: 2,
        sender: MESSAGE_SENDER.AI,
        body: "A photo of the pipe joint would help.",
      },
      { id: 3, sender: MESSAGE_SENDER.CUSTOMER, body: "here is the joint" },
    ],
    [photo(3, "A")],
    []
  );
  assert.deepEqual(content, [
    { type: "text", text: "Customer message 1:\nsomething leaks" },
    {
      type: "text",
      text: "Earlier assistant note (previous analysis):\nA photo of the pipe joint would help.",
    },
    { type: "text", text: "Customer message 2:\nhere is the joint" },
    { type: "image", data: "A", mime_type: "image/jpeg" },
  ]);
});

test("a voice-only message is labelled as a voice note, before its clip", () => {
  const content = buildContent(
    [{ id: 1, sender: MESSAGE_SENDER.CUSTOMER, body: null }],
    [],
    [clip(1, "V")]
  );
  assert.deepEqual(content, [
    { type: "text", text: "Customer message 1: (voice note)" },
    { type: "audio", data: "V", mime_type: "audio/m4a" },
  ]);
});

test("a message's text comes first, then its voice note, then its photos", () => {
  const content = buildContent(
    [{ id: 1, sender: MESSAGE_SENDER.CUSTOMER, body: "the sink drips" }],
    [photo(1, "A")],
    [clip(1, "V")]
  );
  assert.deepEqual(content, [
    { type: "text", text: "Customer message 1:\nthe sink drips" },
    { type: "audio", data: "V", mime_type: "audio/m4a" },
    { type: "image", data: "A", mime_type: "image/jpeg" },
  ]);
});

// A turn whose only file is missing on disk sends nothing, so it is left out
// and the next message keeps the next number.
test("a customer message with nothing to send is left out and not counted", () => {
  const content = buildContent(
    [
      { id: 1, sender: MESSAGE_SENDER.CUSTOMER, body: null },
      { id: 2, sender: MESSAGE_SENDER.CUSTOMER, body: "the sink drips" },
    ],
    [],
    []
  );
  assert.deepEqual(content, [
    { type: "text", text: "Customer message 1:\nthe sink drips" },
  ]);
});

test("an AI note never carries a voice note", () => {
  const content = buildContent(
    [{ id: 1, sender: MESSAGE_SENDER.AI, body: "A photo would help." }],
    [],
    [clip(1, "V")]
  );
  assert.deepEqual(content, [
    {
      type: "text",
      text: "Earlier assistant note (previous analysis):\nA photo would help.",
    },
  ]);
});
