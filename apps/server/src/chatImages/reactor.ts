import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ChatImages } from "./service.ts";

const VIDEO_SWEEP_DELAY = "30 seconds";
const VIDEO_SWEEP_INTERVAL = "5 minutes";

/** This subscriber never does image or video I/O on the provider ingestion path. */
export const ChatImagePublicationLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const engine = yield* OrchestrationEngineService;
    const images = yield* ChatImages;
    const queue = yield* Queue.dropping<{ threadId: string; messageId: string }>(64);
    yield* Effect.forkScoped(
      Stream.runForEach(engine.streamDomainEvents, (event) => {
        if (
          event.type !== "thread.message-sent" ||
          event.payload.role !== "assistant" ||
          event.payload.streaming
        )
          return Effect.void;
        return Queue.offer(queue, event.payload).pipe(Effect.asVoid);
      }),
    );
    yield* Effect.forkScoped(
      Effect.forever(
        Effect.gen(function* () {
          const item = yield* Queue.take(queue);
          yield* images
            .publish(item.threadId, item.messageId)
            .pipe(Effect.catch(() => Effect.logWarning("chat image publication unavailable")));
          yield* images
            .publishVideos(item.threadId, item.messageId)
            .pipe(Effect.catch(() => Effect.logWarning("chat video publication unavailable")));
        }),
      ),
    );
    // Permanent deletion sweeps at once. This pass covers rewinds and files
    // left by a stopped process, after startup has had time to settle.
    yield* Effect.forkScoped(
      Effect.sleep(VIDEO_SWEEP_DELAY).pipe(
        Effect.andThen(
          Effect.forever(
            images.sweepVideos.pipe(
              Effect.catch(() => Effect.logWarning("chat video cleanup remains pending")),
              Effect.andThen(Effect.sleep(VIDEO_SWEEP_INTERVAL)),
            ),
          ),
        ),
      ),
    );
  }),
);
