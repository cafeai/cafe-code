import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Scope from "effect/Scope";
import { afterEach, describe, expect, it } from "vitest";

import { CheckpointReactor } from "../Services/CheckpointReactor.ts";
import { ProviderCommandReactor } from "../Services/ProviderCommandReactor.ts";
import { ProviderRuntimeIngestionService } from "../Services/ProviderRuntimeIngestion.ts";
import { ThreadDeletionReactor } from "../Services/ThreadDeletionReactor.ts";
import { FollowUpQueueReactor } from "../Services/FollowUpQueueReactor.ts";
import { OrchestrationReactor } from "../Services/OrchestrationReactor.ts";
import { WebPushNotifications } from "../../notifications/WebPushNotifications.ts";
import { makeOrchestrationReactor } from "./OrchestrationReactor.ts";

describe("OrchestrationReactor", () => {
  let runtime: ManagedRuntime.ManagedRuntime<OrchestrationReactor, never> | null = null;

  afterEach(async () => {
    if (runtime) {
      await runtime.dispose();
    }
    runtime = null;
  });

  it("starts provider ingestion, provider command, checkpoint, and thread deletion reactors", async () => {
    const started: string[] = [];

    runtime = ManagedRuntime.make(
      Layer.effect(OrchestrationReactor, makeOrchestrationReactor).pipe(
        Layer.provideMerge(
          Layer.succeed(ProviderRuntimeIngestionService, {
            start: () => {
              started.push("provider-runtime-ingestion");
              return Effect.void;
            },
            drain: Effect.void,
            retireThreadForHardDelete: () => Effect.void,
            completeThreadHardDelete: () => Effect.void,
          }),
        ),
        Layer.provideMerge(
          Layer.succeed(ProviderCommandReactor, {
            start: () => {
              started.push("provider-command-reactor");
              return Effect.void;
            },
            drain: Effect.void,
          }),
        ),
        Layer.provideMerge(
          Layer.succeed(CheckpointReactor, {
            start: () => {
              started.push("checkpoint-reactor");
              return Effect.void;
            },
            drain: Effect.void,
          }),
        ),
        Layer.provideMerge(
          Layer.succeed(ThreadDeletionReactor, {
            start: () => {
              started.push("thread-deletion-reactor");
              return Effect.void;
            },
            drain: Effect.void,
          }),
        ),
        Layer.provideMerge(
          Layer.succeed(FollowUpQueueReactor, {
            start: () => {
              started.push("follow-up-queue-reactor");
              return Effect.void;
            },
            drain: Effect.void,
            requestEvaluation: () => Effect.void,
            setEditHold: () => Effect.void,
            releaseConnectionEditHolds: () => Effect.void,
            clearThreadEditHolds: () => Effect.void,
          }),
        ),
        Layer.provideMerge(
          Layer.succeed(WebPushNotifications, {
            getPublicKey: () => Effect.succeed("test-vapid-public-key"),
            saveSubscription: () => Effect.void,
            updateSubscriptionLocale: () => Effect.void,
            removeSubscription: () => Effect.void,
            notifyThreadDirect: () => Effect.void,
            startSessionReconciliation: () => Effect.void,
            start: () => {
              started.push("web-push-notifications");
              return Effect.void;
            },
          }),
        ),
      ),
    );

    const reactor = await runtime!.runPromise(Effect.service(OrchestrationReactor));
    const scope = await Effect.runPromise(Scope.make("sequential"));
    await Effect.runPromise(reactor.start().pipe(Scope.provide(scope)));

    expect(started).toEqual([
      "provider-runtime-ingestion",
      "provider-command-reactor",
      "checkpoint-reactor",
      "thread-deletion-reactor",
      "follow-up-queue-reactor",
      "web-push-notifications",
    ]);

    await Effect.runPromise(Scope.close(scope, Exit.void));
  });
});
