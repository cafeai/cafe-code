import * as Schema from "effect/Schema";

// Desktop only. Review and item IDs are opaque references into one native
// document's in-memory inventory. No path, SQL or confirmation flag crosses in.
const StorageId = Schema.String.check(Schema.isMaxLength(128));
const StorageSize = Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0));
const StorageScan = Schema.Literals(["quick", "files", "duplicates"]);
export const StorageRequest = Schema.Struct({ scan: StorageScan });
export type StorageRequest = typeof StorageRequest.Type;

export const StorageWorkspace = Schema.Struct({
  id: StorageId,
  title: Schema.String,
  status: Schema.Literals(["current", "archived", "trash", "busy", "retained", "unknown"]),
  bytes: StorageSize,
  files: StorageSize,
  partial: Schema.Boolean,
});
export type StorageWorkspace = typeof StorageWorkspace.Type;

export const StorageCandidate = Schema.Struct({
  id: StorageId,
  kind: Schema.Literals(["artifact", "duplicate", "log"]),
  workspaceId: Schema.NullOr(StorageId),
  label: Schema.String,
  bytes: StorageSize,
  files: StorageSize,
});
export type StorageCandidate = typeof StorageCandidate.Type;

export const StorageMaintenance = Schema.Struct({
  kind: Schema.Literals(["index", "compact", "journal"]),
  count: StorageSize,
  bytes: StorageSize,
});
export type StorageMaintenance = typeof StorageMaintenance.Type;

export const StorageOverview = Schema.Struct({
  profile: Schema.Literals(["debug", "production"]),
  scannedAt: StorageSize,
  scan: StorageScan,
  databaseBytes: StorageSize,
  walBytes: StorageSize,
  attachmentBytes: Schema.NullOr(StorageSize),
  logBytes: Schema.NullOr(StorageSize),
  logBudgetBytes: StorageSize,
  freeBytes: Schema.NullOr(StorageSize),
  volumeBytes: Schema.NullOr(StorageSize),
  workspaces: Schema.Array(StorageWorkspace),
  candidates: Schema.Array(StorageCandidate),
  partial: Schema.Boolean,
  maintenance: Schema.Array(StorageMaintenance),
  reviewId: StorageId,
});
export type StorageOverview = typeof StorageOverview.Type;

export const StorageAction = Schema.Struct({
  reviewId: StorageId,
  kind: Schema.Literals(["reveal", "trash", "index", "compact", "journal"]),
  id: StorageId,
});
export type StorageAction = typeof StorageAction.Type;

export const StorageActionResult = Schema.Struct({
  status: Schema.Literals(["done", "cancelled", "stale", "failed", "busy", "partial"]),
  bytes: StorageSize,
  count: StorageSize,
});
export type StorageActionResult = typeof StorageActionResult.Type;
