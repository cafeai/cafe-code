import {
  MAX_INSTALLED_RENDER_PLUGINS,
  MAX_INLINE_RENDER_PLUGIN_BYTES,
  RenderPluginId,
} from "@cafecode/contracts";
import * as Schema from "effect/Schema";

// Private backend ↔ desktop protocol. No file paths, arbitrary preference
// patches, bearer credentials or plugin bodies in the reply direction.
const digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));
// Transport only. Desktop decodes canonical base64 and validates the ZIP
// independently before admitting any library edit.
export const pluginArchivePattern = /^UEsDB[A-Za-z0-9+/]+={0,2}$/u;
const archive = Schema.String.check(
  Schema.isMaxLength(MAX_INLINE_RENDER_PLUGIN_BYTES),
  Schema.isPattern(pluginArchivePattern),
);
const sequence = Schema.Int.check(Schema.isGreaterThan(0));
const command = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("list") }),
  Schema.Struct({
    kind: Schema.Literal("install"),
    id: RenderPluginId,
    archiveBase64: archive,
    replaceSha256: Schema.optionalKey(digest),
  }),
  Schema.Struct({
    kind: Schema.Literal("setEnabled"),
    id: RenderPluginId,
    sha256: digest,
    enabled: Schema.Boolean,
  }),
  Schema.Struct({ kind: Schema.Literal("remove"), id: RenderPluginId, sha256: digest }),
]);
export type DesktopPluginCommand = typeof command.Type;
export const DesktopPluginRequest = Schema.Struct({ sequence, command });

const summary = Schema.Struct({
  id: RenderPluginId,
  name: Schema.String.check(Schema.isMaxLength(64)),
  version: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(29))),
  description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(240))),
  sha256: digest,
  enabled: Schema.Boolean,
  darkTheme: Schema.Boolean,
  progressLayers: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 16 })),
});
const result = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("library"),
    plugins: Schema.Array(summary).check(Schema.isMaxLength(MAX_INSTALLED_RENDER_PLUGINS)),
    unreadable: Schema.Int.check(
      Schema.isBetween({ minimum: 0, maximum: MAX_INSTALLED_RENDER_PLUGINS }),
    ),
  }),
  Schema.Struct({
    kind: Schema.Literal("saved"),
    id: RenderPluginId,
    installed: Schema.Boolean,
    enabled: Schema.Boolean,
    sha256: digest,
  }),
  Schema.Struct({
    kind: Schema.Literal("error"),
    reason: Schema.Literals([
      "invalid",
      "missing",
      "changed",
      "full",
      "incompatible",
      "unavailable",
    ]),
  }),
]);
export type DesktopPluginResult = typeof result.Type;
export const DesktopPluginResponse = Schema.Struct({ sequence, result });
export type DesktopPluginHandler = (
  command: DesktopPluginCommand,
) => import("effect/Effect").Effect<DesktopPluginResult>;

const encodeFrame = Schema.encodeSync(
  Schema.fromJsonString(Schema.Union([DesktopPluginRequest, DesktopPluginResponse])),
);
export function pluginFrame(
  value: typeof DesktopPluginRequest.Type | typeof DesktopPluginResponse.Type,
): Uint8Array {
  return new TextEncoder().encode(encodeFrame(value) + "\n");
}

// Base64 needs no escaping. The remaining identifiers and sequence are bounded.
export const MAX_PLUGIN_FRAME_BYTES = MAX_INLINE_RENDER_PLUGIN_BYTES + 1024;

export function makePluginFrameDecoder<T>(schema: Schema.Codec<T>) {
  const decode = Schema.decodeUnknownSync(Schema.fromJsonString(schema));
  const initial = new Uint8Array(8192);
  let buffer = initial;
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  let used = 0;
  return (chunk: Uint8Array): T[] => {
    const frames: T[] = [];
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline;
      const required = used + end - start;
      if (required > MAX_PLUGIN_FRAME_BYTES) throw new Error("Oversized plugin frame");
      if (required > buffer.length) {
        const larger = new Uint8Array(
          Math.min(MAX_PLUGIN_FRAME_BYTES, Math.max(required, buffer.length * 2)),
        );
        larger.set(buffer.subarray(0, used));
        buffer = larger;
      }
      buffer.set(chunk.subarray(start, end), used);
      used += end - start;
      if (newline < 0) break;
      const json = utf8.decode(buffer.subarray(0, used));
      used = 0;
      buffer = initial;
      frames.push(decode(json, { onExcessProperty: "error" }));
      start = end + 1;
    }
    return frames;
  };
}
