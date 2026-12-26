import * as Schema from "effect/Schema";
import { PROVIDER_DISPLAY_NAMES } from "./model.ts";
import { isRetiredProviderDriverKind } from "./providerInstance.ts";

const reserved = new Set([
  ...Object.keys(PROVIDER_DISPLAY_NAMES).map((id) => id.toLowerCase()),
  "axiom",
  "claude",
  "glide",
  "cursor",
  "constructor",
  "prototype",
  "tostring",
  "valueof",
]);

const text = (max: number) =>
  Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(max),
    Schema.makeFilter(
      (value) => value.trim() === value && !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(value),
    ),
  );

const Model = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._:+/-]{0,127}$/u)),
  name: text(80),
});

// Approval is for a fixed, installed executable and literal arguments. A bare
// command can resolve to a different program in the assigned workspace. Refuse
// UNC, drive-relative, device paths and traversal even while inspecting a ZIP
// uploaded to a host with a different operating system.
export const BehaviorDriver = Schema.Struct({
  id: Schema.String.check(
    Schema.isPattern(/^[a-z][a-z0-9-]{0,63}$/u),
    Schema.makeFilter(
      (id) =>
        !reserved.has(id.split("--", 1)[0] ?? id) &&
        !isRetiredProviderDriverKind(id) &&
        !/^(?:cafe|core|builtin)(?:-|$)/u.test(id),
    ),
  ),
  name: text(80),
  protocol: Schema.Literal("acp"),
  executable: text(1024).check(
    Schema.makeFilter(
      (path) =>
        /^(?:\/(?!\/)|[A-Za-z]:[\\/])[^\\/]/u.test(path) &&
        (path.startsWith("/") || /^[A-Za-z]:[^:]+\.(?:exe|com)$/iu.test(path)) &&
        !/(?:^|[\\/])\.{1,2}(?:[\\/]|$)|[\\/]$/u.test(path),
    ),
  ),
  args: Schema.Array(text(256)).check(Schema.isMaxLength(16)),
  models: Schema.Array(Model).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(64),
    Schema.makeFilter((models) => new Set(models.map((model) => model.id)).size === models.length),
  ),
});
export type BehaviorDriver = typeof BehaviorDriver.Type;
