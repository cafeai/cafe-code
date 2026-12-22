import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { WebPushNotificationsTest } from "../../notifications/WebPushNotifications.ts";
import { CheckpointReactor } from "../Services/CheckpointReactor.ts";
import { FollowUpQueueReactor } from "../Services/FollowUpQueueReactor.ts";
import { OrchestrationReactor } from "../Services/OrchestrationReactor.ts";
import { ProviderCommandReactor } from "../Services/ProviderCommandReactor.ts";
import { ProviderRuntimeIngestionService } from "../Services/ProviderRuntimeIngestion.ts";
import { ThreadDeletionReactor } from "../Services/ThreadDeletionReactor.ts";
import { OrchestrationReactorLive } from "./OrchestrationReactor.ts";

it.effect("subscribes checkpoint capture before ingestion releases unread provider events", () => {
  const started: string[] = [];
  const record = (name: string) => ({
    start: () => Effect.sync(() => void started.push(name)),
    drain: Effect.void,
  });
  const reactors = Layer.mergeAll(
    Layer.succeed(CheckpointReactor, record("checkpoint")),
    Layer.succeed(ProviderRuntimeIngestionService, {
      ...record("ingestion"),
      retireThreadForHardDelete: () => Effect.void,
      completeThreadHardDelete: () => Effect.void,
    }),
    Layer.succeed(ProviderCommandReactor, record("commands")),
    Layer.succeed(ThreadDeletionReactor, record("deletion")),
    Layer.succeed(FollowUpQueueReactor, {
      ...record("queue"),
      requestEvaluation: () => Effect.void,
      setEditHold: () => Effect.void,
      releaseConnectionEditHolds: () => Effect.void,
      clearThreadEditHolds: () => Effect.void,
    }),
    WebPushNotificationsTest,
  );
  return Effect.gen(function* () {
    yield* (yield* OrchestrationReactor).start();
    // Recovery commands follow both consumers; nothing may be sent to a
    // provider while its events could still go unrecorded.
    assert.deepEqual(started.slice(0, 3), ["checkpoint", "ingestion", "commands"]);
  }).pipe(Effect.provide(OrchestrationReactorLive.pipe(Layer.provide(reactors))));
});
