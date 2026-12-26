import {
  BehaviorCollection,
  BehaviorDriver,
  BehaviorManifest,
  BehaviorPlugin,
  MAX_BEHAVIOR_PLUGIN_BYTES,
} from "@cafecode/contracts";
import * as Console from "effect/Console";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Argument, Command } from "effect/unstable/cli";

import { CollectionSimulation, simulateCollection } from "../behaviorPlugins/collections.ts";
import { readBehaviorDocument } from "../behaviorPlugins/document.ts";
import { readBehaviorPackage } from "../behaviorPlugins/package.ts";
import { BehaviorProgramRequest, runBehaviorModule } from "../behaviorPlugins/wasm.ts";

export class PluginValidationError extends Data.TaggedError("PluginValidationError")<{
  readonly message: string;
}> {
  // The CLI prints the fixed, path-free message once. Do not add a stack.
  override readonly [Runtime.errorReported] = true;
}

const readInput = (path: string, kind: "plugin ZIP" | "simulation fixture") =>
  Effect.gen(function* () {
    const unreadable = new PluginValidationError({ message: `Could not read the ${kind}.` });
    const tooLarge = new PluginValidationError({
      message: `The ${kind} exceeds the ${MAX_BEHAVIOR_PLUGIN_BYTES / 1024} KiB limit.`,
    });
    const fs = yield* FileSystem.FileSystem;
    const info = yield* fs.stat(path).pipe(Effect.mapError(() => unreadable));
    if (info.type !== "File") return yield* unreadable;
    if (info.size > BigInt(MAX_BEHAVIOR_PLUGIN_BYTES)) return yield* tooLarge;
    // Bound the actual read too. The file may be replaced or grow after stat.
    const chunks = yield* fs.stream(path, { bytesToRead: MAX_BEHAVIOR_PLUGIN_BYTES + 1 }).pipe(
      Stream.runCollect,
      Effect.mapError(() => unreadable),
    );
    const bytes = Buffer.concat(chunks);
    if (bytes.length > MAX_BEHAVIOR_PLUGIN_BYTES) return yield* tooLarge;
    if (BigInt(bytes.length) !== info.size) return yield* unreadable;
    return bytes;
  });

const validate = (path: string) =>
  Effect.gen(function* () {
    const bytes = yield* readInput(path, "plugin ZIP");
    const {
      revision: { digest, plugin },
    } = yield* Effect.tryPromise({
      try: () => readBehaviorPackage(bytes),
      catch: () =>
        new PluginValidationError({
          message:
            "Invalid format 3 plugin ZIP. Check the manifest, capabilities and contributions.",
        }),
    });
    yield* Console.log(
      [
        `Valid behavior plugin ${plugin.id} ${plugin.version}`,
        `SHA-256  ${digest}`,
        `Capabilities  ${plugin.capabilities.join(", ")}`,
        `Policies  ${plugin.policies.length}    Commands  ${plugin.commands.length}    Panels  ${plugin.panels.length}`,
        `Collections  ${plugin.collections?.length ?? 0}    Programs  ${plugin.program ? 1 : 0}    Drivers  ${plugin.drivers?.length ?? 0}`,
      ].join("\n"),
    );
  }).pipe(Effect.tapError((error) => Console.error(error.message)));

const validateCommand = Command.make("validate", {
  zip: Argument.string("zip").pipe(
    Argument.withDescription("Path to a format 3 behavior plugin ZIP."),
  ),
}).pipe(
  Command.withDescription("Validate a behavior plugin offline without installing or enabling it."),
  Command.withHandler(({ zip }) => validate(zip)),
);

// Generate authoring schemas from the same definitions that gate review.
// The validator additionally checks archive paths and cross-file references.
const encodeDocument = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeProgramFixture = Schema.decodeUnknownSync(BehaviorProgramRequest);
const decodeFixture = Schema.decodeUnknownSync(CollectionSimulation);
const simulateCommand = Command.make("simulate", {
  fixture: Argument.string("fixture").pipe(
    Argument.withDescription("Path to a collection rule and synthetic inputs in JSON."),
  ),
}).pipe(
  Command.withDescription("Replay a collection fixture offline without opening a Cafe profile."),
  Command.withHandler(({ fixture }) =>
    Effect.gen(function* () {
      const bytes = yield* readInput(fixture, "simulation fixture");
      const simulation = yield* Effect.try({
        try: () => decodeFixture(readBehaviorDocument(bytes), { onExcessProperty: "error" }),
        catch: () =>
          new PluginValidationError({
            message: "Invalid collection fixture. Check the plugins schema simulation output.",
          }),
      });
      yield* Console.log(encodeDocument(simulateCollection(simulation)));
    }).pipe(Effect.tapError((error) => Console.error(error.message))),
  ),
);

// Never run code in the validator. An author must explicitly select a
// single bounded step and provide its complete synthetic input and state.
const runStep = Command.make("run-step", {
  zip: Argument.string("zip"),
  fixture: Argument.string("fixture"),
}).pipe(
  Command.withDescription("Run one isolated WebAssembly step with a synthetic JSON fixture."),
  Command.withHandler(({ zip, fixture }) =>
    Effect.gen(function* () {
      const archive = yield* readInput(zip, "plugin ZIP");
      const bytes = yield* readInput(fixture, "simulation fixture");
      const result = yield* Effect.tryPromise({
        try: async (signal) => {
          const request = decodeProgramFixture(readBehaviorDocument(bytes), {
            onExcessProperty: "error",
          });
          const {
            revision: { plugin },
            module,
          } = await readBehaviorPackage(archive);
          const { input } = request;
          if (
            !module ||
            !plugin.program ||
            (input.type === "command" &&
              !plugin.commands.some((c) => c.id === input.id && c.action.kind === "invoke")) ||
            ((input.type === "turn.settled" || input.type === "turn.reopened") &&
              !plugin.program.events.includes(input.type)) ||
            (input.type === "gap" && !plugin.program.events.length) ||
            (input.type === "initialize" && request.state !== "") ||
            (input.type === "migrate" && input.fromVersion > plugin.program.stateVersion)
          )
            throw new Error("Unsupported input");
          return runBehaviorModule(module, request, signal);
        },
        catch: () =>
          new PluginValidationError({
            message: "Program step failed. Check the plugin ZIP and the program-input schema.",
          }),
      });
      yield* Console.log(encodeDocument(result));
    }).pipe(Effect.tapError((error) => Console.error(error.message))),
  ),
);

const schemaCommand = Command.make("schema", {
  part: Argument.choice("part", [
    "manifest",
    "commands",
    "panels",
    "policies",
    "simulation",
    "collections",
    "drivers",
    "program-input",
  ]),
}).pipe(
  Command.withDescription("Print the JSON Schema for a behavior plugin file."),
  Command.withHandler(({ part }) => {
    const schema =
      part === "manifest"
        ? BehaviorManifest
        : part === "program-input"
          ? BehaviorProgramRequest
          : part === "simulation"
            ? CollectionSimulation
            : part === "collections"
              ? Schema.Array(BehaviorCollection).check(Schema.isMinLength(1), Schema.isMaxLength(4))
              : part === "drivers"
                ? Schema.Array(BehaviorDriver).check(Schema.isMinLength(1), Schema.isMaxLength(4))
                : BehaviorPlugin.fields[part].check(Schema.isMinLength(1));
    const document = Schema.toJsonSchemaDocument(schema);
    const output = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      ...document.schema,
      $defs: document.definitions,
    };
    return Console.log(encodeDocument(output));
  }),
);

export const pluginsCommand = Command.make("plugins").pipe(
  Command.withDescription("Inspect Cafe Code plugins."),
  Command.withSubcommands([validateCommand, schemaCommand, simulateCommand, runStep]),
);
