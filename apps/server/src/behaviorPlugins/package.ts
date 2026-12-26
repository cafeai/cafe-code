import { createHash } from "node:crypto";
import {
  BehaviorEntry,
  BehaviorPlugin,
  BehaviorManifest,
  type BehaviorRevision,
  MAX_BEHAVIOR_PLUGIN_BYTES,
} from "@cafecode/contracts";
import { readBehaviorPluginZip } from "@cafecode/shared/renderPlugins";
import * as Schema from "effect/Schema";
import { readBehaviorDocument } from "./document.ts";
import { validateBehaviorModule } from "./wasm.ts";

const strict = { onExcessProperty: "error" } as const;
const decodeManifest = Schema.decodeUnknownSync(BehaviorManifest);
const decodePlugin = Schema.decodeUnknownSync(BehaviorPlugin);
const encodeEntry = Schema.encodeSync(Schema.fromJsonString(BehaviorEntry));

function invalid(): never {
  throw new Error("Invalid behavior plugin package");
}

export interface ReviewedPackage {
  readonly archive: Uint8Array;
  /** Never exposed through the catalog. An approved host takes a private copy. */
  readonly module?: Uint8Array;
  readonly revision: BehaviorRevision;
  readonly size: number;
}

export function behaviorDigest(archive: Uint8Array) {
  return createHash("sha256").update(archive).digest("hex");
}

export async function readBehaviorPackage(bytes: Uint8Array): Promise<ReviewedPackage> {
  try {
    if (bytes.byteLength > MAX_BEHAVIOR_PLUGIN_BYTES) invalid();
    // Snapshot once before any awaits. Hash and store exactly the bytes
    // examined by the ZIP reader even if the input buffer is later reused.
    const archive = new Uint8Array(bytes);
    const files = await readBehaviorPluginZip(new Blob([archive]));
    let expanded = 0;
    function take(path: string) {
      const bytes = files.get(path);
      if (!bytes || !path.endsWith(".json")) invalid();
      files.delete(path);
      expanded += bytes.byteLength;
      return readBehaviorDocument(bytes);
    }
    const {
      contributes,
      format: _format,
      hostApi: _hostApi,
      ...metadata
    } = decodeManifest(take("manifest.json"), strict);
    function resolve(reference: typeof contributes.commands): unknown {
      if (!reference) return [];
      const entries = take(reference.file);
      if (!Array.isArray(entries) || !entries.length) invalid();
      return entries;
    }
    let module: Uint8Array | undefined;
    if (contributes.program) {
      module = files.get(contributes.program.file);
      if (!module) invalid();
      validateBehaviorModule(module);
      expanded += module.byteLength;
      files.delete(contributes.program.file);
    }
    const plugin = decodePlugin(
      {
        ...metadata,
        policies: resolve(contributes.policies),
        commands: resolve(contributes.commands),
        panels: resolve(contributes.panels),
        ...(contributes.collections ? { collections: resolve(contributes.collections) } : {}),
        ...(contributes.drivers ? { drivers: resolve(contributes.drivers) } : {}),
        ...(contributes.program ? { program: contributes.program } : {}),
      },
      strict,
    );
    if (files.size !== 0) invalid();

    const digest = behaviorDigest(archive);
    const revision = { digest, plugin };
    // Retain the original API 1 package budget. Host-issued activation IDs
    // have a separate fixed bound of one UUID per plugin (32 in total).
    const size = Math.max(
      archive.length,
      expanded,
      Buffer.byteLength(encodeEntry({ ...revision, enabled: false })),
    );
    return { archive, revision, size, ...(module ? { module } : {}) };
  } catch {
    // A validation failure can include arbitrary user data. The offline
    // validator and the server report a fixed error for every such failure.
    return invalid();
  }
}

export async function parseBehaviorPlugin(file: Blob): Promise<BehaviorRevision> {
  if (file.size > MAX_BEHAVIOR_PLUGIN_BYTES) invalid();
  return (await readBehaviorPackage(new Uint8Array(await file.arrayBuffer()))).revision;
}
