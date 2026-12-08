// Reads an uploaded voice note: AAC audio in an MP4 (.m4a) container, as
// phones record it. Hand-written, no audio library: it walks the MP4 boxes
// only as far as it needs to check the file and read its length. moov may
// come before or after mdat; mdat is skipped by its size, never read.

// ftyp major or compatible brands phones write for an .m4a recording.
const M4A_BRANDS = new Set(["M4A ", "mp42", "isom"]);

interface Box {
  type: string;
  start: number; // first byte after the box header
  end: number;
}

// The boxes laid end to end in [start, end), or null when one is cut short
// or claims to run past the end.
function readBoxes(buf: Buffer, start: number, end: number): Box[] | null {
  const boxes: Box[] = [];
  let offset = start;
  while (offset < end) {
    if (offset + 8 > end) return null;
    let size = buf.readUInt32BE(offset);
    let header = 8;
    if (size === 1) {
      if (offset + 16 > end) return null;
      const large = buf.readBigUInt64BE(offset + 8);
      if (large > BigInt(end - offset)) return null;
      size = Number(large);
      header = 16;
    } else if (size === 0) {
      size = end - offset; // runs to the end of its parent
    }
    if (size < header || offset + size > end) return null;
    boxes.push({
      type: buf.toString("latin1", offset + 4, offset + 8),
      start: offset + header,
      end: offset + size,
    });
    offset += size;
  }
  return boxes;
}

// The one child of this type, or null when there is none, more than one, or
// the children cannot be read.
function onlyChild(buf: Buffer, parent: Box, type: string): Box | null {
  const found = (readBoxes(buf, parent.start, parent.end) ?? []).filter(
    (box) => box.type === type
  );
  return found.length === 1 ? (found[0] ?? null) : null;
}

function hasM4aBrand(buf: Buffer, ftyp: Box): boolean {
  if (ftyp.end - ftyp.start < 8) return false;
  const brands = [buf.toString("latin1", ftyp.start, ftyp.start + 4)];
  for (let at = ftyp.start + 8; at + 4 <= ftyp.end; at += 4) {
    brands.push(buf.toString("latin1", at, at + 4));
  }
  return brands.some((brand) => M4A_BRANDS.has(brand));
}

// mvhd: version, flags, then (v0) 32-bit or (v1) 64-bit times, the timescale
// and the duration in timescale units.
function movieSeconds(buf: Buffer, mvhd: Box): number | null {
  const version = buf[mvhd.start];
  let timescale: number;
  let duration: number;
  if (version === 0 && mvhd.end - mvhd.start >= 20) {
    timescale = buf.readUInt32BE(mvhd.start + 12);
    duration = buf.readUInt32BE(mvhd.start + 16);
    if (duration === 0xffffffff) return null; // unknown length
  } else if (version === 1 && mvhd.end - mvhd.start >= 32) {
    timescale = buf.readUInt32BE(mvhd.start + 20);
    duration = Number(buf.readBigUInt64BE(mvhd.start + 24));
  } else {
    return null;
  }
  return timescale === 0 ? null : duration / timescale;
}

// The single track is sound (hdlr "soun") stored as AAC (stsd entry "mp4a").
function isAacSoundTrack(buf: Buffer, trak: Box): boolean {
  const mdia = onlyChild(buf, trak, "mdia");
  const hdlr = mdia && onlyChild(buf, mdia, "hdlr");
  const minf = mdia && onlyChild(buf, mdia, "minf");
  const stbl = minf && onlyChild(buf, minf, "stbl");
  const stsd = stbl && onlyChild(buf, stbl, "stsd");
  if (!hdlr || !stsd) return false;
  if (hdlr.end - hdlr.start < 12 || stsd.end - stsd.start < 16) return false;
  return (
    buf.toString("latin1", hdlr.start + 8, hdlr.start + 12) === "soun" &&
    buf.readUInt32BE(stsd.start + 4) >= 1 &&
    buf.toString("latin1", stsd.start + 12, stsd.start + 16) === "mp4a"
  );
}

// The recording's length in seconds, or null when the bytes are not an .m4a
// file holding exactly one AAC audio track.
export function readM4aSeconds(buf: Buffer): number | null {
  const boxes = readBoxes(buf, 0, buf.length);
  const ftyp = boxes?.[0];
  if (!boxes || !ftyp || ftyp.type !== "ftyp" || !hasM4aBrand(buf, ftyp)) {
    return null;
  }
  const moovs = boxes.filter((box) => box.type === "moov");
  const moov = moovs.length === 1 ? moovs[0] : undefined;
  const mvhd = moov && onlyChild(buf, moov, "mvhd");
  const trak = moov && onlyChild(buf, moov, "trak");
  if (!mvhd || !trak || !isAacSoundTrack(buf, trak)) return null;
  return movieSeconds(buf, mvhd);
}
