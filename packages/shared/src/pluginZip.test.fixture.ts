// Test-only ZIP producer, independent of the production reader.
import * as Schema from "effect/Schema";
import { zipSync } from "fflate";

const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
export function pluginZip(entries: Readonly<Record<string, unknown>>, level: 0 | 6 = 6) {
  const files = Object.fromEntries(
    Object.entries(entries).map(([name, value]) => [
      name,
      value instanceof Uint8Array
        ? value
        : new TextEncoder().encode(typeof value === "string" ? value : encode(value)),
    ]),
  );
  return new Uint8Array(zipSync(files, { level, mtime: 946684800000 }));
}

export function meterZip(
  id: string,
  name: string,
  layers: unknown,
  extra: Record<string, unknown> = {},
) {
  return pluginZip({
    "manifest.json": {
      format: 2,
      visualApi: 1,
      version: "1.0.0",
      id,
      name,
      contributes: { progressFill: "layers.json" },
      ...extra,
    },
    "layers.json": layers,
  });
}
