// Both the renderer and the desktop read the same small subset of classic ZIP.
// Files stay in memory. No archive name is ever converted into a filesystem path.
import { MAX_BEHAVIOR_PLUGIN_BYTES, MAX_RENDER_PLUGIN_BYTES } from "@cafecode/contracts";

const maxEntryBytes = 8 * 1024 * 1024;
const visualLimits = { bytes: MAX_RENDER_PLUGIN_BYTES, entries: 256, jsonOnly: false };
const behaviorLimits = { bytes: MAX_BEHAVIOR_PLUGIN_BYTES, entries: 32, jsonOnly: true };
const dataPath =
  /^(?:[a-z0-9][a-z0-9_-]{0,62}\/){0,7}[a-z0-9][a-z0-9_-]{0,62}\.(?:json|webp|css)$/u;
const reserved = /(?:^|\/)(?:com[1-9]|lpt[1-9]|aux|con|nul|prn)(?:\.|\/)/u;
const documentation = /^(?:README(?:\.md)?|LICENSE(?:\.md|\.txt)?|CHANGELOG\.md|\.gitignore)$/u;

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("Invalid visual plugin archive");
}

interface Entry {
  readonly name: string;
  readonly flags: number;
  readonly method: number;
  readonly crc: number;
  readonly compressed: number;
  readonly size: number;
  readonly offset: number;
}

async function view(file: Blob, offset: number, length: number) {
  check(offset >= 0 && length >= 0 && offset + length <= file.size);
  const bytes = await file.slice(offset, offset + length).arrayBuffer();
  check(bytes.byteLength === length);
  return new DataView(bytes);
}

function filename(data: DataView, at: number, length: number) {
  check(length > 0 && length <= 368);
  const bytes = new Uint8Array(data.buffer, at, length);
  // Names are an ASCII protocol. Reject alternate encodings, NULs and separators
  // before normalizing the single enclosing directory used by source downloads.
  check(bytes.every((b) => b >= 0x21 && b <= 0x7e));
  return String.fromCharCode(...bytes);
}

async function directory(file: Blob, limits: typeof visualLimits) {
  check(file.size >= 22 && file.size <= limits.bytes);
  const tailLength = Math.min(file.size, 22 + 0xffff);
  const tail = await view(file, file.size - tailLength, tailLength);
  let end = tailLength - 22;
  while (
    end >= 0 &&
    (tail.getUint32(end, true) !== 0x06054b50 ||
      end + 22 + tail.getUint16(end + 20, true) !== tailLength)
  )
    end--;
  check(end >= 0 && tail.getUint32(end + 4, true) === 0);
  const count = tail.getUint16(end + 10, true);
  const length = tail.getUint32(end + 12, true);
  const offset = tail.getUint32(end + 16, true);
  check(count > 0 && count <= limits.entries && tail.getUint16(end + 8, true) === count);
  check(length <= 1024 * 1024 && offset + length === file.size - tailLength + end);
  const data = await view(file, offset, length);
  const entries: Entry[] = [];
  let cursor = 0;
  let expanded = 0;
  for (let i = 0; i < count; i++) {
    check(data.getUint32(cursor, true) === 0x02014b50 && data.getUint16(cursor + 34, true) === 0);
    const nameLength = data.getUint16(cursor + 28, true);
    const name = filename(data, cursor + 46, nameLength);
    const flags = data.getUint16(cursor + 8, true);
    const method = data.getUint16(cursor + 10, true);
    const size = data.getUint32(cursor + 24, true);
    const compressed = data.getUint32(cursor + 20, true);
    const attributes = data.getUint32(cursor + 38, true);
    const kind = (attributes >>> 16) & 0xf000;
    const folder = name.endsWith("/");
    check(kind === 0 || kind === (folder ? 0x4000 : 0x8000));
    check(!(attributes & 0x10) || folder);
    check((flags & ~0x080e) === 0 && (method === 8 || (method === 0 && compressed === size)));
    expanded += size;
    check(expanded <= limits.bytes && size <= maxEntryBytes && (!folder || !size));
    entries.push({
      name,
      flags,
      method,
      size,
      compressed,
      crc: data.getUint32(cursor + 16, true),
      offset: data.getUint32(cursor + 42, true),
    });
    cursor +=
      46 + nameLength + data.getUint16(cursor + 30, true) + data.getUint16(cursor + 32, true);
  }
  check(cursor === length);
  return { entries: entries.toSorted((a, b) => a.offset - b.offset), offset };
}

const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value;
});

async function readData(file: Blob, entry: Entry, end: number) {
  const { offset, name, compressed, size, method, flags, crc } = entry;
  const header = await view(file, offset, 30 + name.length);
  check(
    header.getUint32(0, true) === 0x04034b50 &&
      header.getUint16(6, true) === flags &&
      header.getUint16(8, true) === method &&
      header.getUint16(26, true) === name.length &&
      filename(header, 30, name.length) === name,
  );
  const start = offset + header.byteLength + header.getUint16(28, true);
  const stop = start + compressed;
  // Reject overlapping, aliased or hidden records. Streaming writers can
  // supply lengths and checksum in a data descriptor after the compressed data.
  const streamed = (flags & 8) !== 0;
  for (const [index, expected] of [crc, compressed, size].entries()) {
    const local = header.getUint32(14 + 4 * index, true);
    check(local === expected || (streamed && local === 0));
  }
  if (streamed) {
    check(end - stop === 12 || end - stop === 16);
    const descriptor = await view(file, stop, end - stop);
    const at = descriptor.byteLength - 12;
    check(!at || descriptor.getUint32(0, true) === 0x08074b50);
    check(
      descriptor.getUint32(at, true) === crc &&
        descriptor.getUint32(at + 4, true) === compressed &&
        descriptor.getUint32(at + 8, true) === size,
    );
  } else {
    check(stop === end);
  }
  let position = start;
  const compressedStream = new ReadableStream<Uint8Array<ArrayBuffer>>({
    async pull(controller) {
      if (position === stop) return controller.close();
      // Bound input per inflate step, even if the declared size was forged.
      const next = Math.min(stop, position + (method === 8 ? 4096 : 131072));
      controller.enqueue(new Uint8Array(await file.slice(position, next).arrayBuffer()));
      position = next;
    },
  });
  const stream =
    method === 8
      ? compressedStream.pipeThrough(new DecompressionStream("deflate-raw"))
      : compressedStream;
  const reader = stream.getReader();
  const result = new Uint8Array(size);
  let used = 0;
  let checksum = 0xffffffff;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      check(used + chunk.value.length <= size);
      result.set(chunk.value, used);
      used += chunk.value.length;
      for (const byte of chunk.value)
        checksum = (checksum >>> 8) ^ crcTable[(checksum ^ byte) & 0xff]!;
    }
  } finally {
    await reader.cancel();
  }
  check(used === size && ~checksum >>> 0 === crc);
  return result;
}

export function readPluginZip(file: Blob) {
  return readArchive(file, visualLimits);
}

export function readBehaviorPluginZip(file: Blob) {
  return readArchive(file, behaviorLimits);
}

async function readArchive(file: Blob, limits: typeof visualLimits) {
  const { entries, offset } = await directory(file, limits);
  check(entries[0]?.offset === 0);
  const roots = entries.filter(({ name }) =>
    /^(?:[A-Za-z0-9][A-Za-z0-9_.-]{0,126}\/)?manifest\.json$/u.test(name),
  );
  check(roots.length === 1);
  const prefix = roots[0]!.name.slice(0, -"manifest.json".length);
  const names = new Set<string>();
  const files = new Map<string, Uint8Array>();
  for (const [i, entry] of entries.entries()) {
    check(entry.name.startsWith(prefix) && !names.has(entry.name));
    names.add(entry.name);
    const name = entry.name.slice(prefix.length);
    const folder = entry.name.endsWith("/");
    const target = folder ? name + "entry.json" : name;
    const doc = documentation.test(name);
    const module = limits === behaviorLimits && target.endsWith(".wasm");
    check(!limits.jsonOnly || doc || target.endsWith(".json") || module);
    // Apply identical path, component and reserved-name checks to modules.
    const checked = module ? target.slice(0, -4) + "json" : target;
    check(doc || (name.length <= 240 && dataPath.test(checked) && !reserved.test(target)));
    if (name === "manifest.json") check(entry.size <= 16384);
    const bytes = await readData(file, entry, entries[i + 1]?.offset ?? offset);
    if (!folder && !doc) files.set(name, bytes);
  }
  return files;
}
