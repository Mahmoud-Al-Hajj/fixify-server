import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { readM4aSeconds } from "./m4a";

// MP4 boxes built by hand: a 32-bit size, a four-letter type, the payload.
function box(type: string, ...payload: Buffer[]): Buffer {
  const body = Buffer.concat(payload);
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + body.length, 0);
  header.write(type, 4, "latin1");
  return Buffer.concat([header, body]);
}

const ascii = (text: string) => Buffer.from(text, "latin1");
const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};
const u64 = (n: number) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(n));
  return b;
};

const ftyp = (major = "M4A ", ...compatible: string[]) =>
  box("ftyp", ascii(major), u32(0), ...compatible.map(ascii));

// version 0: flags, creation, modification, timescale, duration, rest.
const mvhd = (timescale: number, duration: number) =>
  box("mvhd", u32(0), u32(0), u32(0), u32(timescale), u32(duration));

const mvhdV1 = (timescale: number, duration: number) =>
  box(
    "mvhd",
    Buffer.from([1, 0, 0, 0]),
    u64(0),
    u64(0),
    u32(timescale),
    u64(duration)
  );

const trak = (handler = "soun", codec = "mp4a") =>
  box(
    "trak",
    box(
      "mdia",
      box("hdlr", u32(0), u32(0), ascii(handler), u32(0)),
      box(
        "minf",
        box("stbl", box("stsd", u32(0), u32(1), box(codec, Buffer.alloc(28))))
      )
    )
  );

const mdat = box("mdat", Buffer.alloc(64));

test("an AAC .m4a reads as its length in seconds", () => {
  const file = Buffer.concat([
    ftyp(),
    box("moov", mvhd(44100, 44100 * 42), trak()),
    mdat,
  ]);
  assert.equal(readM4aSeconds(file), 42);
});

test("a version 1 mvhd and moov after mdat (as phones write it) are read", () => {
  const file = Buffer.concat([
    ftyp(),
    mdat,
    box("moov", mvhdV1(1000, 7930), trak()),
  ]);
  assert.equal(readM4aSeconds(file), 7.93);
});

test("a 64-bit box size is followed", () => {
  const payload = Buffer.alloc(32);
  const header = Buffer.concat([u32(1), ascii("mdat"), u64(16 + 32)]);
  const file = Buffer.concat([
    ftyp(),
    header,
    payload,
    box("moov", mvhd(1000, 5000), trak()),
  ]);
  assert.equal(readM4aSeconds(file), 5);
});

test("an accepted brand may be a compatible brand only", () => {
  const file = Buffer.concat([
    ftyp("abcd", "abcd", "isom"),
    box("moov", mvhd(1000, 5000), trak()),
  ]);
  assert.equal(readM4aSeconds(file), 5);
});

test("anything that is not one AAC audio track is refused", () => {
  const moov = box("moov", mvhd(1000, 5000), trak());
  const refused: Record<string, Buffer> = {
    "not an MP4 (a JPEG)": Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]),
    "ftyp not first": Buffer.concat([moov, ftyp()]),
    "unknown brand": Buffer.concat([ftyp("qt  ", "qt  "), moov]),
    "a video track": Buffer.concat([
      ftyp("isom"),
      box("moov", mvhd(1000, 5000), trak("vide", "avc1")),
    ]),
    "two tracks": Buffer.concat([
      ftyp(),
      box("moov", mvhd(1000, 5000), trak(), trak()),
    ]),
    "sound that is not AAC": Buffer.concat([
      ftyp(),
      box("moov", mvhd(1000, 5000), trak("soun", "Opus")),
    ]),
    "no moov": Buffer.concat([ftyp(), mdat]),
    "timescale 0": Buffer.concat([ftyp(), box("moov", mvhd(0, 5000), trak())]),
    "a box running past the end": Buffer.concat([ftyp(), moov]).subarray(0, -3),
    "a truncated mvhd": Buffer.concat([
      ftyp(),
      box("moov", box("mvhd", u32(0), u32(0)), trak()),
    ]),
    empty: Buffer.alloc(0),
  };
  for (const [name, file] of Object.entries(refused)) {
    assert.equal(readM4aSeconds(file), null, name);
  }
});

// Real phone recordings, the replay's voice fixtures.
test("every fixture voice note reads as 1 to 60 seconds", () => {
  const dir = path.join(__dirname, "../../fixtures/diagnosis/audio");
  const clips = readdirSync(dir).filter((name) => name.endsWith(".m4a"));
  assert.ok(clips.length > 0);
  for (const name of clips) {
    const seconds = readM4aSeconds(readFileSync(path.join(dir, name)));
    assert.ok(
      seconds !== null && seconds >= 1 && seconds <= 60,
      `${name}: ${seconds}`
    );
  }
});
