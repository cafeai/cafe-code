import type { ChatVideoMetadata } from "@cafecode/contracts";

/** Read up to `length` bytes at `offset`, shorter only at end of file. */
export type ReadAt = (offset: number, length: number) => Promise<Uint8Array>;
type VideoHeader = Pick<ChatVideoMetadata, "mimeType" | "width" | "height">;

// Container structure is untrusted input. Every element visited costs one
// small positional read, so a crafted file cannot buy unbounded work.
const MAX_ELEMENTS = 16_384;
const MAX_SIDE = 16_384;

interface Reader {
  readonly at: ReadAt;
  remaining: number;
}

const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const ascii = (bytes: Uint8Array) => String.fromCharCode(...bytes);
function visit(reader: Reader) {
  if (reader.remaining-- <= 0) throw new Error("video structure too large");
}
async function exact(reader: Reader, offset: number, length: number): Promise<Uint8Array> {
  const bytes = await reader.at(offset, length);
  if (bytes.byteLength !== length) throw new Error("truncated video");
  return bytes;
}
function admitted(
  mimeType: VideoHeader["mimeType"],
  width: number,
  height: number,
): VideoHeader | null {
  const [w, h] = [Math.round(width), Math.round(height)];
  return w >= 1 && h >= 1 && w <= MAX_SIDE && h <= MAX_SIDE
    ? { mimeType, width: w, height: h }
    : null;
}

// ISO base media / QuickTime -------------------------------------------------

interface Box {
  readonly type: string;
  readonly start: number;
  readonly end: number;
}

/** A box may not extend past its parent, so a partly written file is refused
 * instead of being published as a clip that stops halfway. */
async function* boxes(reader: Reader, start: number, end: number): AsyncGenerator<Box> {
  let offset = start;
  while (offset + 8 <= end) {
    visit(reader);
    const header = await exact(reader, offset, 8);
    let size = view(header).getUint32(0);
    let headerBytes = 8;
    if (size === 1) {
      size = Number(view(await exact(reader, offset + 8, 8)).getBigUint64(0));
      headerBytes = 16;
    } else if (size === 0) size = end - offset;
    if (!Number.isSafeInteger(size) || size < headerBytes || size > end - offset)
      throw new Error("invalid video box");
    yield { type: ascii(header.subarray(4)), start: offset + headerBytes, end: offset + size };
    offset += size;
  }
}
async function childBox(reader: Reader, parent: Box, type: string): Promise<Box | null> {
  for await (const box of boxes(reader, parent.start, parent.end))
    if (box.type === type) return box;
  return null;
}

async function trackSize(reader: Reader, track: Box) {
  const media = await childBox(reader, track, "mdia");
  const handler = media && (await childBox(reader, media, "hdlr"));
  if (!handler || ascii(await exact(reader, handler.start + 8, 4)) !== "vide") return null;
  const header = await childBox(reader, track, "tkhd");
  if (!header) return null;
  // Version 1 widens three timestamps/durations from 32 to 64 bits.
  const wide = (await exact(reader, header.start, 1))[0] === 1 ? 12 : 0;
  const fields = view(await exact(reader, header.start + 40 + wide, 44));
  const [width, height] = [fields.getUint32(36) / 65_536, fields.getUint32(40) / 65_536];
  // Phones store upright clips as sideways pixels plus a quarter-turn matrix.
  const quarterTurn = fields.getInt32(0) === 0 && fields.getInt32(16) === 0;
  return quarterTurn ? { width: height, height: width } : { width, height };
}

async function parseIsoMedia(reader: Reader, size: number): Promise<VideoHeader | null> {
  let mimeType: VideoHeader["mimeType"] | undefined;
  let movie: Box | undefined;
  // Walk to the end even after `moov`, which proves later boxes are complete.
  for await (const box of boxes(reader, 0, size)) {
    if (!mimeType) {
      if (box.type !== "ftyp") return null;
      const brand = ascii(await exact(reader, box.start, 4));
      mimeType = brand === "qt  " ? "video/quicktime" : "video/mp4";
    } else if (box.type === "moov") movie ??= box;
  }
  if (!mimeType || !movie) return null;
  for await (const track of boxes(reader, movie.start, movie.end)) {
    if (track.type !== "trak") continue;
    const dimensions = await trackSize(reader, track);
    if (dimensions) return admitted(mimeType, dimensions.width, dimensions.height);
  }
  return null;
}

// WebM -----------------------------------------------------------------------

const EBML = 0x1a45dfa3;
const DOC_TYPE = 0x4282;
const SEGMENT = 0x18538067;
const TRACKS = 0x1654ae6b;
const TRACK_ENTRY = 0xae;
const TRACK_TYPE = 0x83;
const VIDEO = 0xe0;

interface Element {
  readonly id: number;
  readonly start: number;
  readonly end: number;
}

function vintLength(first: number) {
  const length = Math.clz32(first) - 23;
  if (length > 8) throw new Error("invalid video element");
  return length;
}

async function* elements(reader: Reader, start: number, end: number): AsyncGenerator<Element> {
  let offset = start;
  while (offset < end) {
    visit(reader);
    const head = await reader.at(offset, Math.min(12, end - offset));
    const idLength = vintLength(head[0] ?? 0);
    const sizeLength = vintLength(head[idLength] ?? 0);
    if (idLength > 4 || head.byteLength < idLength + sizeLength)
      throw new Error("invalid video element");
    let id = 0;
    for (const byte of head.subarray(0, idLength)) id = id * 256 + byte;
    let size = head[idLength]! & (0xff >> sizeLength);
    let unknown = size === 0xff >> sizeLength;
    for (const byte of head.subarray(idLength + 1, idLength + sizeLength)) {
      size = size * 256 + byte;
      unknown &&= byte === 0xff;
    }
    const body = offset + idLength + sizeLength;
    // Live recorders leave the segment size unknown. Only that outer element
    // may run to the end of the file; nested unknown sizes stay unsupported.
    if (unknown && id !== SEGMENT) throw new Error("unsupported video element");
    const next = unknown ? end : body + size;
    if (!Number.isSafeInteger(next) || next > end) throw new Error("truncated video");
    yield { id, start: body, end: next };
    offset = next;
  }
}

async function unsigned(reader: Reader, element: Element) {
  const length = element.end - element.start;
  if (length > 6) throw new Error("invalid video number");
  let value = 0;
  for (const byte of await exact(reader, element.start, length)) value = value * 256 + byte;
  return value;
}

async function parseWebm(reader: Reader, size: number): Promise<VideoHeader | null> {
  let webm = false;
  for await (const outer of elements(reader, 0, size)) {
    if (outer.id === EBML) {
      for await (const item of elements(reader, outer.start, outer.end))
        if (item.id === DOC_TYPE && item.end - item.start === 4)
          webm = ascii(await exact(reader, item.start, 4)) === "webm";
      if (!webm) return null;
    } else if (outer.id === SEGMENT && webm) {
      for await (const item of elements(reader, outer.start, outer.end)) {
        if (item.id !== TRACKS) continue;
        for await (const track of elements(reader, item.start, item.end)) {
          if (track.id !== TRACK_ENTRY) continue;
          let type = 0;
          const picture = new Map<number, number>();
          for await (const field of elements(reader, track.start, track.end)) {
            if (field.id === TRACK_TYPE) type = await unsigned(reader, field);
            if (field.id !== VIDEO) continue;
            for await (const property of elements(reader, field.start, field.end))
              if ([0xb0, 0xba, 0x54b0, 0x54ba, 0x54b2].includes(property.id))
                picture.set(property.id, await unsigned(reader, property));
          }
          if (type !== 1) continue;
          // Display dimensions are pixels only while their unit is zero.
          const inPixels = !picture.get(0x54b2);
          const width = (inPixels && picture.get(0x54b0)) || picture.get(0xb0) || 0;
          const height = (inPixels && picture.get(0x54ba)) || picture.get(0xba) || 0;
          return admitted("video/webm", width, height);
        }
        return null;
      }
    }
  }
  return null;
}

/**
 * Identify an MP4, QuickTime or WebM video from its structure and read its
 * displayed size. File names are never trusted. This does not decode frames:
 * the viewer's own media stack decides whether it can play the codec.
 */
export async function parseVideoContainer(at: ReadAt, size: number): Promise<VideoHeader | null> {
  const reader: Reader = { at, remaining: MAX_ELEMENTS };
  try {
    const magic = view(await exact(reader, 0, 8));
    return magic.getUint32(0) === EBML
      ? await parseWebm(reader, size)
      : await parseIsoMedia(reader, size);
  } catch {
    return null;
  }
}
