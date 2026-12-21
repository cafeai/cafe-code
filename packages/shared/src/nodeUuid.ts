import { randomUUID } from "node:crypto";
import * as Effect from "effect/Effect";

// Each execution must draw fresh OS randomness, including inside retried effects.
// Keep this node-only so Electron's renderer never needs a native crypto bridge.
export const nextUUIDv4 = Effect.sync((): string => randomUUID());
