import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

// One invalidation slot per live subscriber. Subscribe before reading and
// fence a slow daemon response if the chat or runtime changed in flight.
export const subscribeProviderReport = <Report>(
  read: Effect.Effect<{ readonly report: Report | null }>,
  invalidations: readonly Stream.Stream<unknown>[],
) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const queue = yield* Queue.sliding<void>(1);
      yield* Effect.addFinalizer(() => Queue.shutdown(queue));
      let generation = 0;
      for (const source of invalidations)
        yield* Stream.runForEach(source, () =>
          Effect.sync(() => {
            generation++;
          }).pipe(Effect.andThen(Queue.offer(queue, undefined))),
        ).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Queue.offer(queue, undefined);
      return Stream.fromQueue(queue).pipe(
        Stream.mapEffect(() =>
          Effect.gen(function* () {
            const started = generation;
            const result = yield* read.pipe(
              Effect.timeout(5_000),
              Effect.catchCause(() => Effect.succeed({ report: null })),
            );
            return started === generation ? result : { report: null };
          }),
        ),
        Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b)),
      );
    }),
  );
