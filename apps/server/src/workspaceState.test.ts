import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type WorkspaceDeskState,
} from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { describe, expect, it } from "vitest";

import { SqlitePersistenceMemory } from "./persistence/Layers/Sqlite.ts";
import { ServerClientSettingsService } from "./serverClientSettings.ts";
import { DEFAULT_CLIENT_SETTINGS } from "@cafecode/contracts/settings";
import * as Stream from "effect/Stream";
import { WorkspaceStateLive, WorkspaceStateService } from "./workspaceState.ts";

const StubServerClientSettings = Layer.mock(ServerClientSettingsService)({
  getSettings: Effect.succeed(DEFAULT_CLIENT_SETTINGS),
  updateSettings: () => Effect.succeed(DEFAULT_CLIENT_SETTINGS),
  streamChanges: Stream.empty,
});

const TestLayer = WorkspaceStateLive.pipe(
  Layer.provideMerge(StubServerClientSettings),
  Layer.provideMerge(SqlitePersistenceMemory),
);

const runTest = <A, E>(effect: Effect.Effect<A, E, WorkspaceStateService | SqlClient.SqlClient>) =>
  Effect.runPromise(effect.pipe(Effect.provide(TestLayer)));

describe("WorkspaceStateService (Migration 115)", () => {
  it("applies atomic preferences, project order/hidden/grouping, model prefs, pricing, and dismissals without races", async () => {
    await runTest(
      Effect.gen(function* () {
        const ws = yield* WorkspaceStateService;
        const initial = yield* ws.getState;
        expect(initial.revision).toBeGreaterThanOrEqual(0);
        expect(initial.desk).toBeNull();

        const afterPref = yield* ws.updatePreferences({
          patch: {
            sidebarProjectGroupingMode: "separate",
            sidebarProjectSortOrder: "manual",
            sidebarThreadSortOrder: "created_at",
          },
        });
        expect(afterPref.preferences).toEqual({
          sidebarProjectGroupingMode: "separate",
          sidebarProjectSortOrder: "manual",
          sidebarThreadSortOrder: "created_at",
        });

        const p1 = ProjectId.make("proj-1");
        const p2 = ProjectId.make("proj-2");
        const afterOrder = yield* ws.setProjectOrder({ projectIds: [p2, p1] });
        expect(afterOrder.projectOrder).toEqual([p2, p1]);

        // Two concurrent independent project hides must both survive (no blob race).
        yield* Effect.all(
          [
            ws.setProjectHidden({ projectKey: "key-a", hidden: true }),
            ws.setProjectHidden({ projectKey: "key-b", hidden: true }),
          ],
          { concurrency: "unbounded" },
        );
        const afterHides = yield* ws.getState;
        expect([...afterHides.hiddenSidebarProjectKeys].toSorted()).toEqual(["key-a", "key-b"]);

        yield* ws.setProjectHidden({ projectKey: "key-a", hidden: false });
        expect((yield* ws.getState).hiddenSidebarProjectKeys).toEqual(["key-b"]);

        yield* ws.setProjectGroupingOverride({ projectKey: "repo-x", mode: "repository" });
        expect((yield* ws.getState).sidebarProjectGroupingOverrides).toEqual({
          "repo-x": "repository",
        });
        yield* ws.setProjectGroupingOverride({ projectKey: "repo-x", mode: null });
        expect((yield* ws.getState).sidebarProjectGroupingOverrides).toEqual({});

        const instanceId = ProviderInstanceId.make("codex");
        yield* ws.toggleModelFavorite({ provider: instanceId, model: "gpt-5.4", favorite: true });
        expect((yield* ws.getState).favorites).toEqual([
          { provider: instanceId, model: "gpt-5.4" },
        ]);
        yield* ws.toggleModelFavorite({ provider: instanceId, model: "gpt-5.4", favorite: false });
        expect((yield* ws.getState).favorites).toEqual([]);

        yield* ws.setProviderModelPreferences({
          instanceId,
          hiddenModels: ["old-model"],
          modelOrder: ["gpt-5.4", "gpt-5.3"],
        });
        expect((yield* ws.getState).providerModelPreferences[instanceId]).toEqual({
          hiddenModels: ["old-model"],
          modelOrder: ["gpt-5.4", "gpt-5.3"],
        });

        yield* ws.setModelPricingOverride({
          modelKey: "codex:gpt-5.4",
          override: { input: 2.5, output: 10, cachedInput: 0.25, cacheWrite: 3 },
        });
        expect((yield* ws.getState).modelPricingOverrides["codex:gpt-5.4"]).toEqual({
          input: 2.5,
          output: 10,
          cachedInput: 0.25,
          cacheWrite: 3,
        });

        yield* ws.dismissErrors({
          dismissals: [
            {
              environmentId: EnvironmentId.make("env-1"),
              threadId: ThreadId.make("t-1"),
              turnId: null,
              observedAt: "2026-01-01T00:00:00.000Z",
            },
          ],
        });
        expect((yield* ws.getState).dismissedTaskAtriumErrors).toHaveLength(1);

        yield* ws.dismissProviderUpdate({ key: "codex:1.2.3" });
        expect((yield* ws.getState).dismissedProviderUpdateNotificationKeys).toEqual([
          "codex:1.2.3",
        ]);
      }),
    );
  });

  it("persists server-synced Desk with optimistic revision concurrency and structure validation", async () => {
    await runTest(
      Effect.gen(function* () {
        const ws = yield* WorkspaceStateService;
        const t1 = ThreadId.make("thread-1");
        const t2 = ThreadId.make("thread-2");

        const firstDesk: WorkspaceDeskState = {
          revision: 1,
          nextId: 3,
          groups: {
            g1: { id: "g1", name: "Main", threadIds: [t1] },
            g2: { id: "g2", name: "Side", threadIds: [t2] },
          },
          layout: {
            kind: "split",
            id: "s1",
            axis: "x",
            ratio: 0.5,
            children: [
              { kind: "leaf", groupId: "g1" },
              { kind: "leaf", groupId: "g2" },
            ],
          },
        };

        const saved = yield* ws.updateDesk({ desk: firstDesk });
        expect(saved.desk?.revision).toBe(1);
        expect(saved.desk?.groups.g1?.threadIds).toEqual([t1]);
        expect(saved.desk?.pinnedSubagentIds).toBeUndefined();

        // Neither duplicate nor detached pins can consume a revision or
        // grant a future tab an implicit pin when its ID is later opened.
        for (const pinnedSubagentIds of [[t1, t1], [ThreadId.make("unopened")]]) {
          const invalid = yield* Effect.exit(
            ws.updateDesk({ desk: { ...firstDesk, pinnedSubagentIds }, expectedRevision: 1 }),
          );
          expect(invalid._tag).toBe("Failure");
        }

        // Stale expectedRevision must be rejected.
        const conflictExit = yield* Effect.exit(
          ws.updateDesk({
            desk: { ...firstDesk, revision: 2 },
            expectedRevision: 0,
          }),
        );
        expect(conflictExit._tag).toBe("Failure");

        // Duplicate threadId across panes must be rejected.
        const dupExit = yield* Effect.exit(
          ws.updateDesk({
            desk: {
              ...firstDesk,
              groups: {
                g1: { id: "g1", name: "Main", threadIds: [t1] },
                g2: { id: "g2", name: "Side", threadIds: [t1] },
              },
            },
            expectedRevision: 1,
          }),
        );
        expect(dupExit._tag).toBe("Failure");

        // Matching expectedRevision succeeds and increments revision cleanly.
        const updated = yield* ws.updateDesk({
          desk: {
            ...firstDesk,
            pinnedSubagentIds: [t2],
            groups: {
              g1: { id: "g1", name: "Work", threadIds: [t1] },
              g2: { id: "g2", name: "Side", threadIds: [t2] },
            },
          },
          expectedRevision: 1,
        });
        expect(updated.desk?.revision).toBe(2);
        expect(updated.desk?.groups.g1?.name).toBe("Work");
        expect((yield* ws.getState).desk?.pinnedSubagentIds).toEqual([t2]);
      }),
    );
  });
});
