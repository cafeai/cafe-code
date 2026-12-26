import * as Schema from "effect/Schema";
import { ThreadId } from "./baseSchemas.ts";
import { BehaviorDriver } from "./behaviorDriver.ts";
import { RenderPluginVersion } from "./devicePreferences.ts";
export { BehaviorDriver } from "./behaviorDriver.ts";

export const MAX_BEHAVIOR_PLUGIN_BYTES = 256 * 1024;
export const MAX_BEHAVIOR_REGISTRY_BYTES = 1024 * 1024;
export const MAX_BEHAVIOR_PLUGINS = 32;

const localId = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,63}$/u));
export const BehaviorPluginId = localId.check(
  Schema.makeFilter((id) => !/^(?:cafe|core|builtin)(?:-|$)/u.test(id)),
);
export type BehaviorPluginId = typeof BehaviorPluginId.Type;
export const BehaviorPluginVersion = RenderPluginVersion;

const isPluginId = Schema.is(BehaviorPluginId);
export function behaviorDenialId(detail: string): string | null {
  if (!detail.startsWith("policy-denied:")) return null;
  const id = detail.slice("policy-denied:".length);
  return isPluginId(id) ? id : null;
}

// These strings appear in host controls and confirmations. Keep each field
// on one line and reject overrides that can disguise surrounding host text.
const label = (limit: number) =>
  Schema.String.check(
    Schema.isMaxLength(limit),
    Schema.makeFilter(
      (value) =>
        value.trim().length > 0 &&
        value.trim() === value &&
        !/[\p{Cc}\p{Cs}\p{Bidi_Control}\u2028\u2029]/u.test(value),
    ),
  );
export const BehaviorPluginName = label(80);
export const BehaviorPluginDescription = label(512);
export const BehaviorCapability = Schema.Literals([
  "prompts.admit",
  "usage.read",
  "commands.register",
  "panels.open",
  "turns.observe",
  "program.run",
  "terminal.open",
  "providers.register",
]);
export type BehaviorCapability = typeof BehaviorCapability.Type;

export const BehaviorPredicate = Schema.Union([
  Schema.Struct({
    fact: Schema.Literals(["provider", "instance", "model"]),
    op: Schema.Literals(["is", "isNot"]),
    value: label(256),
  }),
  Schema.Struct({
    fact: Schema.Literal("quota"),
    window: Schema.Literals(["primary", "secondary"]),
    limitId: label(128),
    op: Schema.Literals(["gte", "lte"]),
    value: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
    maxAgeSeconds: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 86400 })),
  }),
]);
export type BehaviorPredicate = typeof BehaviorPredicate.Type;

export const BehaviorPolicy = Schema.Struct({
  id: localId,
  operations: Schema.Array(Schema.Literals(["start", "steer"])).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(2),
    Schema.makeFilter((ops) => new Set(ops).size === ops.length),
  ),
  when: Schema.Array(BehaviorPredicate).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
  onUnknown: Schema.Literals(["allow", "deny"]),
});
export type BehaviorPolicy = typeof BehaviorPolicy.Type;

export const BehaviorCommand = Schema.Struct({
  id: localId,
  title: label(100),
  action: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("openPanel"), panelId: localId }),
    Schema.Struct({ kind: Schema.Literal("toggleSidebar") }),
    Schema.Struct({ kind: Schema.Literal("closePanel") }),
    Schema.Struct({ kind: Schema.Literal("invoke") }),
  ]),
});
export type BehaviorCommand = typeof BehaviorCommand.Type;

export const BehaviorBlock = Schema.Union([
  Schema.Struct({ type: Schema.Literal("collection"), collectionId: localId }),
  Schema.Struct({ type: Schema.Literal("program") }),
  Schema.Struct({ type: Schema.Literal("terminal") }),
  Schema.Struct({ type: Schema.Literals(["heading", "text"]), text: label(1024) }),
  Schema.Struct({ type: Schema.Literal("command"), commandId: localId }),
  Schema.Struct({
    type: Schema.Literal("fact"),
    fact: Schema.Literals(["provider", "model", "status"]),
    label: label(80),
  }),
]);
export type BehaviorBlock = typeof BehaviorBlock.Type;

export const BehaviorPanel = Schema.Struct({
  id: localId,
  title: label(100),
  scope: Schema.optionalKey(Schema.Literals(["chat", "workspace"])),
  blocks: Schema.Array(BehaviorBlock).check(Schema.isMinLength(1), Schema.isMaxLength(64)),
});
export type BehaviorPanel = typeof BehaviorPanel.Type;

const transition = Schema.Literals(["upsert", "drop", "ignore"]);
export const BehaviorCollection = Schema.Struct({
  api: Schema.Literal(1),
  id: localId,
  limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 64 })),
  on: Schema.Struct({ completed: transition, interrupted: transition, error: transition }),
  dismiss: localId,
});
export type BehaviorCollection = typeof BehaviorCollection.Type;

export const BehaviorProgram = Schema.Struct({
  api: Schema.Literal(1),
  file: Schema.String.check(Schema.isMaxLength(240), Schema.isPattern(/\.wasm$/u)),
  stateVersion: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 })),
  events: Schema.Array(Schema.Literals(["turn.settled", "turn.reopened"])).check(
    Schema.isMaxLength(2),
    Schema.makeFilter((e) => new Set(e).size === e.length),
  ),
});
export type BehaviorProgram = typeof BehaviorProgram.Type;
export const BehaviorProgramBlock = Schema.Struct({
  type: Schema.Literals(["text", "heading"]),
  text: label(512),
});
export type BehaviorProgramBlock = typeof BehaviorProgramBlock.Type;
export const BehaviorProgramResult = Schema.Struct({
  state: Schema.String.check(Schema.isMaxLength(8192)),
  view: Schema.Array(BehaviorProgramBlock).check(Schema.isMaxLength(16)),
});
export type BehaviorProgramResult = typeof BehaviorProgramResult.Type;

export const BehaviorPlugin = Schema.Struct({
  id: BehaviorPluginId,
  name: BehaviorPluginName,
  version: BehaviorPluginVersion,
  description: Schema.optionalKey(BehaviorPluginDescription),
  capabilities: Schema.Array(BehaviorCapability).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(8),
  ),
  policies: Schema.Array(BehaviorPolicy).check(Schema.isMaxLength(32)),
  commands: Schema.Array(BehaviorCommand).check(Schema.isMaxLength(32)),
  panels: Schema.Array(BehaviorPanel).check(Schema.isMaxLength(16)),
  collections: Schema.optionalKey(
    Schema.Array(BehaviorCollection).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
  ),
  program: Schema.optionalKey(BehaviorProgram),
  drivers: Schema.optionalKey(
    Schema.Array(BehaviorDriver).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
  ),
}).check(
  Schema.makeFilter(
    ({ id, capabilities, policies, commands, panels, collections = [], program, drivers = [] }) => {
      // A grant describes exactly what the revision can do. References stay
      // local and every panel must have a way to open it from the palette.
      const required = new Set<BehaviorCapability>();
      if (policies.length) required.add("prompts.admit");
      if (policies.some((p) => p.when.some((test) => test.fact === "quota")))
        required.add("usage.read");
      if (commands.length) required.add("commands.register");
      if (panels.length) required.add("panels.open");
      if (collections.length || program?.events.length) required.add("turns.observe");
      if (program) required.add("program.run");
      if (drivers.length) {
        required.add("providers.register");
        if (
          id.includes("--") ||
          new Set(drivers.map((d) => d.id)).size !== drivers.length ||
          drivers.some((d) => d.id.split("--", 1)[0] !== id)
        )
          return false;
      }
      if (panels.some((p) => p.blocks.some((b) => b.type === "terminal")))
        required.add("terminal.open");
      if (
        required.size !== capabilities.length ||
        !capabilities.every((cap) => required.delete(cap))
      )
        return false;
      const commandIds = new Set(commands.map((c) => c.id));
      const panelIds = new Set(panels.map((p) => p.id));
      if (
        commandIds.size !== commands.length ||
        panelIds.size !== panels.length ||
        new Set(policies.map((p) => p.id)).size !== policies.length
      )
        return false;
      const reachable = new Set<string>();
      const collectionIds = new Set(collections.map((c) => c.id));
      if (collectionIds.size !== collections.length) return false;
      const shown = new Set<string>();
      let showsProgram = false;
      for (const panel of panels) {
        const workspace = panel.scope === "workspace";
        let terminals = 0;
        let dynamic = 0;
        for (const block of panel.blocks) {
          if (block.type === "terminal" && (workspace || ++terminals > 1)) return false;
          if (block.type === "fact" && workspace) return false;
          if (block.type === "collection") {
            if (!workspace || !collectionIds.has(block.collectionId) || ++dynamic > 1) return false;
            shown.add(block.collectionId);
          }
          if (block.type === "program") {
            if (!workspace || !program || ++dynamic > 1) return false;
            showsProgram = true;
          }
        }
      }
      if (shown.size !== collections.length || (!!program && !showsProgram)) return false;
      for (const { action } of commands) {
        if (action.kind === "invoke" && !program) return false;
        if (action.kind === "openPanel") {
          if (!panelIds.has(action.panelId)) return false;
          reachable.add(action.panelId);
        }
        if (action.kind === "closePanel" && !panels.length) return false;
      }
      return (
        reachable.size === panels.length &&
        panels.every((p) =>
          p.blocks.every((b) => b.type !== "command" || commandIds.has(b.commandId)),
        )
      );
    },
  ),
);
export type BehaviorPlugin = typeof BehaviorPlugin.Type;

export function needsBehaviorRuntime(plugin: BehaviorPlugin): boolean {
  return Boolean(
    plugin.program ||
    plugin.drivers ||
    plugin.collections ||
    plugin.panels.some(
      (p) => p.scope === "workspace" || p.blocks.some((b) => b.type === "terminal"),
    ),
  );
}

export function hasNativeBehavior(plugin: BehaviorPlugin): boolean {
  return (
    plugin.capabilities.includes("terminal.open") ||
    plugin.capabilities.includes("providers.register")
  );
}

const digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));
const generation = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
);
const archiveBase64 = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(Math.ceil(MAX_BEHAVIOR_PLUGIN_BYTES / 3) * 4),
);
const activationId = Schema.String.check(Schema.isUUID(4));
export const BehaviorTarget = Schema.Struct({ id: BehaviorPluginId, digest, activationId });
export type BehaviorTarget = typeof BehaviorTarget.Type;
const sequence = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
);
export const BehaviorLiveView = Schema.Struct({
  ...BehaviorTarget.fields,
  version: generation,
  halted: Schema.Boolean,
  gaps: generation,
  blocks: BehaviorProgramResult.fields.view,
  collections: Schema.Array(
    Schema.Struct({
      id: localId,
      evictions: generation,
      rows: Schema.Array(
        Schema.Struct({
          threadId: ThreadId,
          sequence,
          outcome: Schema.Literals(["interrupted", "completed", "error"]),
        }),
      ).check(Schema.isMaxLength(64)),
    }),
  ).check(Schema.isMaxLength(4)),
});
export type BehaviorLiveView = typeof BehaviorLiveView.Type;
export const BehaviorInvocation = Schema.Union([
  Schema.Struct({
    ...BehaviorTarget.fields,
    kind: Schema.Literal("dismiss"),
    collectionId: localId,
    threadId: ThreadId,
    rowSequence: sequence,
  }),
  Schema.Struct({
    ...BehaviorTarget.fields,
    kind: Schema.Literal("invoke"),
    commandId: localId,
    version: generation,
  }),
  Schema.Struct({ ...BehaviorTarget.fields, kind: Schema.Literal("retry"), version: generation }),
]);
export type BehaviorInvocation = typeof BehaviorInvocation.Type;
export const BehaviorInvocationResult = Schema.Literals([
  "ok",
  "changed",
  "forbidden",
  "busy",
  "failed",
]);
export type BehaviorInvocationResult = typeof BehaviorInvocationResult.Type;
export const BehaviorRevision = Schema.Struct({ digest, plugin: BehaviorPlugin });
export type BehaviorRevision = typeof BehaviorRevision.Type;
export const BehaviorEntry = Schema.Struct({
  ...BehaviorRevision.fields,
  enabled: Schema.Boolean,
  // API 1 servers predating active replacement sent only the global generation.
  activationId: Schema.optionalKey(activationId),
});
export type BehaviorEntry = typeof BehaviorEntry.Type;
export const SuspendedBehaviorPlugin = Schema.Struct({
  id: BehaviorPluginId,
  digest,
  reason: Schema.Literals(["unsupported", "corrupt"]),
  granted: Schema.Boolean,
});
export type SuspendedBehaviorPlugin = typeof SuspendedBehaviorPlugin.Type;
export const BehaviorCatalog = Schema.Struct({
  generation,
  entries: Schema.Array(BehaviorEntry).check(Schema.isMaxLength(MAX_BEHAVIOR_PLUGINS)),
  suspended: Schema.optionalKey(
    Schema.Array(SuspendedBehaviorPlugin).check(Schema.isMaxLength(MAX_BEHAVIOR_PLUGINS)),
  ),
  recovery: Schema.optionalKey(Schema.Boolean),
});
export type BehaviorCatalog = typeof BehaviorCatalog.Type;
export const BehaviorSnapshot = Schema.Struct({
  catalog: BehaviorCatalog,
  canManage: Schema.Boolean,
  runtime: Schema.optionalKey(Schema.Literal(1)),
});
export type BehaviorSnapshot = typeof BehaviorSnapshot.Type;

const runtime = Schema.optionalKey(Schema.Literal(1));
export const BehaviorRequest = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("review"), archiveBase64, runtime }),
  Schema.Struct({ kind: Schema.Literal("install"), archiveBase64, digest, generation, runtime }),
  Schema.Struct({
    kind: Schema.Literal("replaceActive"),
    previousDigest: digest,
    runtime,
    nativeApproval: Schema.optionalKey(digest),
    archiveBase64,
    digest,
    generation,
  }),
  Schema.Struct({
    kind: Schema.Literals(["enable", "disable", "remove"]),
    nativeApproval: Schema.optionalKey(digest),
    runtime,
    id: BehaviorPluginId,
    digest,
    generation,
  }),
  Schema.Struct({ kind: Schema.Literal("disableAll"), generation, runtime }),
]);
export type BehaviorRequest = typeof BehaviorRequest.Type;
export const BehaviorResult = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("review"), revision: BehaviorRevision, generation }),
  Schema.Struct({ kind: Schema.Literal("saved"), catalog: BehaviorCatalog }),
  Schema.Struct({
    kind: Schema.Literal("error"),
    reason: Schema.Literals(["invalid", "changed", "full", "unavailable", "forbidden", "program"]),
  }),
]);
export type BehaviorResult = typeof BehaviorResult.Type;

const contribution = Schema.optionalKey(
  Schema.Struct({
    api: Schema.Literal(1),
    file: Schema.String.check(Schema.isMaxLength(240)),
  }),
);
const { id, name, version, description, capabilities } = BehaviorPlugin.fields;
export const BehaviorManifest = Schema.Struct({
  format: Schema.Literal(3),
  hostApi: Schema.Literal(1),
  id,
  name,
  version,
  description,
  capabilities,
  contributes: Schema.Struct({
    policies: contribution,
    commands: contribution,
    panels: contribution,
    collections: contribution,
    program: Schema.optionalKey(BehaviorProgram),
    drivers: contribution,
  }),
});
export type BehaviorManifest = typeof BehaviorManifest.Type;
