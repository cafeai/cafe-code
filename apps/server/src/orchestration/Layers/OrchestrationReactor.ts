import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import {
  OrchestrationReactor,
  type OrchestrationReactorShape,
} from "../Services/OrchestrationReactor.ts";
import { CheckpointReactor } from "../Services/CheckpointReactor.ts";
import { ProviderCommandReactor } from "../Services/ProviderCommandReactor.ts";
import { ProviderRuntimeIngestionService } from "../Services/ProviderRuntimeIngestion.ts";
import { ThreadDeletionReactor } from "../Services/ThreadDeletionReactor.ts";
import { FollowUpQueueReactor } from "../Services/FollowUpQueueReactor.ts";
import { NotificationCoordinator } from "../../notifications/NotificationCoordinator.ts";
import { WebPushNotifications } from "../../notifications/WebPushNotifications.ts";

export const makeOrchestrationReactor = Effect.gen(function* () {
  const providerRuntimeIngestion = yield* ProviderRuntimeIngestionService;
  const providerCommandReactor = yield* ProviderCommandReactor;
  const checkpointReactor = yield* CheckpointReactor;
  const threadDeletionReactor = yield* ThreadDeletionReactor;
  const followUpQueueReactor = yield* FollowUpQueueReactor;
  const webPushNotifications = yield* WebPushNotifications;
  const notificationCoordinator = yield* Effect.serviceOption(NotificationCoordinator);

  const start: OrchestrationReactorShape["start"] = Effect.fn("start")(function* () {
    // Starting ingestion releases a provider daemon's unread journal. Checkpoint
    // capture watches the same live stream and never replays it, so it must
    // already be subscribed or a turn that finished during the restart loses its
    // completion checkpoint.
    yield* checkpointReactor.start();
    yield* providerRuntimeIngestion.start();
    yield* providerCommandReactor.start();
    yield* threadDeletionReactor.start();
    yield* followUpQueueReactor.start();
    if (Option.isSome(notificationCoordinator)) {
      yield* webPushNotifications.startSessionReconciliation();
      yield* notificationCoordinator.value.start();
    } else {
      yield* webPushNotifications.start();
    }
  });

  return {
    start,
  } satisfies OrchestrationReactorShape;
});

export const OrchestrationReactorLive = Layer.effect(
  OrchestrationReactor,
  makeOrchestrationReactor,
);
