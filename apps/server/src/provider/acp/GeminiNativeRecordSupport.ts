// Native filesystem identities, descriptor-relative reads and SQLite's read-only WAL view
// are required here. The Effect filesystem has no bigint inode or O_NOFOLLOW interface.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import type { BigIntStats } from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { lstat, realpath } from "node:fs/promises";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { normalize } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
export const defaultMaxDbLength = 1024 * 1024 + 64 * 1024;

export interface LengthDelimitedField {
  readonly field: number;
  readonly bytes: Uint8Array;
}

export function unavailable(message = "Gemini native record evidence unavailable."): never {
  throw new Error(message);
}

export function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

export function sameContents(a: BigIntStats, b: BigIntStats): boolean {
  return sameFile(a, b) && a.size === b.size && a.ctimeNs === b.ctimeNs;
}

export const owned = (s: BigIntStats): boolean =>
  // The configured Windows home inherits the provider account's user ACL.
  process.platform === "win32" ||
  (process.getuid !== undefined && s.uid === BigInt(process.getuid()) && (s.mode & 0o022n) === 0n);

export async function fileStat(path: string): Promise<BigIntStats | undefined> {
  try {
    const file = await lstat(path, { bigint: true });
    if (
      !file.isFile() ||
      file.isSymbolicLink() ||
      file.nlink !== 1n ||
      !owned(file) ||
      (await realpath(path)) !== path
    )
      return unavailable();
    return file;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

export async function directoryStat(path: string): Promise<BigIntStats> {
  const directory = await lstat(path, { bigint: true });
  if (
    !directory.isDirectory() ||
    directory.isSymbolicLink() ||
    !owned(directory) ||
    (await realpath(path)) !== path
  )
    return unavailable();
  return directory;
}

// Keep SQLite's own locking and transaction snapshot when an existing WAL is live.
// With no sidecars, an immutable read prevents even SQLite from creating them.
// File/sidecar replacement invalidates the whole result. Never open/close an
// independent descriptor to an inode on which SQLite might hold POSIX locks.
export async function withDatabase<A>(
  path: string,
  tables: readonly string[],
  read: (database: DatabaseSync) => A,
  maxLength = defaultMaxDbLength,
): Promise<A> {
  const names = ["", "-wal", "-shm", "-journal"].map((suffix) => path + suffix);
  const before = await Promise.all(names.map(fileStat));
  const [main, wal, shm, journal] = before;
  if (!main || journal || Boolean(wal) !== Boolean(shm)) return unavailable();
  const uri = pathToFileURL(path);
  uri.searchParams.set("mode", "ro");
  if (!wal) uri.searchParams.set("immutable", "1");
  const db = new DatabaseSync(uri.href, {
    readOnly: true,
    allowExtension: false,
    defensive: true,
    timeout: 0,
  });
  let result: A;
  try {
    // SQLite's own canonical path is another check at its native open boundary.
    const filename = db.location();
    if (!filename || normalize(filename) !== path) return unavailable();
    db.limits.length = maxLength;
    db.limits.attach = 0;
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN");
    const table = db.prepare(
      "SELECT type FROM pragma_table_list(?) WHERE schema = 'main' AND name = ?",
    );
    if (!tables.every((name) => table.get(name, name)?.type === "table")) return unavailable();
    result = read(db);
    db.exec("COMMIT");
  } finally {
    db.close();
  }
  const after = await Promise.all(names.map(fileStat));
  if (
    before.some((original, index) => {
      const current = after[index];
      if (!original || !current) return original !== current;
      return !(index === 0 && !wal ? sameContents : sameFile)(original, current);
    })
  )
    return unavailable();
  return result;
}

// Read bounded protobuf wire fields. Unknown fields are skipped by wire type.
// Duplicate singulars, malformed lengths, groups and unsupported encodings
// fail closed so corrupt data cannot manufacture a native identity.
function scanProtobuf(
  bytes: Uint8Array,
  maxFields: number,
  onField: (field: number, wire: number, data: Uint8Array | undefined) => void,
): void {
  let pos = 0;
  const varint = (limit: number): number => {
    let value = 0;
    for (let i = 0; i < limit; i++) {
      const byte = bytes[pos++];
      if (byte === undefined) return unavailable();
      if (limit === 5) value += (byte & 127) * 2 ** (7 * i);
      if (byte < 128) return value;
    }
    return unavailable();
  };
  for (let count = 0; pos < bytes.length; count++) {
    if (count >= maxFields) return unavailable();
    const key = varint(5);
    const field = Math.floor(key / 8);
    if (field < 1 || field > 0x1fffffff) return unavailable();
    const wire = key % 8;
    switch (wire) {
      case 0:
        varint(10);
        onField(field, wire, undefined);
        break;
      case 1:
        if (pos + 8 > bytes.length) return unavailable();
        pos += 8;
        onField(field, wire, undefined);
        break;
      case 2: {
        const length = varint(5);
        if (pos + length > bytes.length) return unavailable();
        const slice = bytes.subarray(pos, pos + length);
        pos += length;
        onField(field, wire, slice);
        break;
      }
      case 5:
        if (pos + 4 > bytes.length) return unavailable();
        pos += 4;
        onField(field, wire, undefined);
        break;
      default:
        return unavailable();
    }
    if (pos > bytes.length) return unavailable();
  }
}

export function byteFields(bytes: Uint8Array, wanted: number, maxFields = 1024): Uint8Array[] {
  const fields: Uint8Array[] = [];
  scanProtobuf(bytes, maxFields, (field, wire, data) => {
    if (field === wanted) {
      if (wire !== 2 || !data) unavailable();
      fields.push(data);
    }
  });
  return fields;
}

export function lengthDelimitedFields(bytes: Uint8Array, maxFields = 1024): LengthDelimitedField[] {
  const fields: LengthDelimitedField[] = [];
  scanProtobuf(bytes, maxFields, (field, wire, data) => {
    if (wire === 2 && data) fields.push({ field, bytes: data });
  });
  return fields;
}

export function single(bytes: Uint8Array, field: number): Uint8Array {
  const entries = byteFields(bytes, field);
  return entries.length === 1 && entries[0] ? entries[0] : unavailable();
}

export function decodeUtf8Field(bytes: Uint8Array, limit: number): string {
  if (bytes.length > limit) return unavailable();
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

export function stringField(bytes: Uint8Array, field: number, limit: number): string {
  return decodeUtf8Field(single(bytes, field), limit);
}

export function readToolCallId(metadata: Uint8Array, expectedToolName: string): string | undefined {
  try {
    const call = single(metadata, 4);
    return stringField(call, 2, 64) === expectedToolName ? stringField(call, 1, 512) : undefined;
  } catch {
    return undefined;
  }
}
