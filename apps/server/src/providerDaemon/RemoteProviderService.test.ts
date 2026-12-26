// @effect-diagnostics nodeBuiltinImport:off
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as path from "node:path";

import {
  CommandId,
  EventId,
  PROVIDER_DAEMON_EVENTS_PATH,
  PROVIDER_DAEMON_HEALTH_PATH,
  PROVIDER_DAEMON_RPC_PATH,
  ProviderDaemonRpcRequest,
  ProviderInstanceId,
  ProviderDriverKind,
  SubagentRuntimeId,
  ThreadId,
  TurnId,
  type DrainingProviderDaemonClientConfig,
  type ProviderDaemonClientConfig,
  type ProviderDaemonHealth,
  type ProviderRuntimeEvent,
  type ProviderSession,
  type ProviderSessionStartInput,
} from "@cafecode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { expect, vi } from "vitest";
import { ProviderDaemonHttpStatusError } from "@cafecode/shared/providerDaemonHttp";
import {
  resetProviderPipelineDiagnosticsForTest,
  snapshotProviderPipelineDiagnostics,
} from "@cafecode/shared/providerPipelineDiagnostics";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { ServerConfig } from "../config.ts";
import { ProviderSessionRuntimeRepository } from "../persistence/Services/ProviderSessionRuntime.ts";
import { ProviderSessionRuntimeRepositoryLive } from "../persistence/Layers/ProviderSessionRuntime.ts";
import { SqlitePersistenceTest } from "../persistence/Sqlite.test.fixture.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import {
  attachProviderDaemonRuntimeEventCursor,
  readProviderDaemonRuntimeEventCursor,
  rewindProviderDaemonCursorForReplay,
} from "./ProviderDaemonRuntimeCursor.ts";
import {
  RemoteProviderServiceLive,
  attachCommandIdToMutatingProviderDaemonRequest,
  providerDaemonCompactionRequest,
  providerDaemonConversationRollbackRequest,
  requestProviderDaemonConversationRollback,
  guardRemoteProviderThreadOperation,
  guardRemoteCodexContextWindowStart,
  guardRemoteCodexFailedRootRestart,
  guardRemoteCodexPhasedRecovery,
  isRetryableProviderDaemonControlError,
  isUnsupportedRemoteMethodError,
  isVoidProviderDaemonRpcMethod,
  ProviderDaemonRpcResponseError,
  ProviderDaemonAuthenticationError,
  ProviderDaemonSessionInventoryUnavailableError,
  PROVIDER_DAEMON_AUTHENTICATION_RETRY_MS,
  providerDaemonReplayCursorForHealth,
  providerDaemonRequestThreadIds,
  remoteProviderCursorProjectorForConfig,
  requestProviderDaemonRpcJsonWithStableRetry,
  recoverRemoteSessionInventory,
  retryRemoteProviderEventStream,
  resolveProviderDaemonReplayCursor,
  toRemoteRequestError,
} from "./RemoteProviderService.ts";
import {
  PROVIDER_DAEMON_RUNTIME_CURSOR_PROJECTOR,
  PROVIDER_SUPERVISOR_RUNTIME_CURSOR_PROJECTOR,
} from "./ProviderDaemonRuntimeCursor.ts";
import {
  ProviderAdapterRequestError,
  ProviderAdapterRewindOutcomeUnknownError,
} from "../provider/Errors.ts";

class RemoteHealthFixtureFailure extends Data.TaggedError("RemoteHealthFixtureFailure")<{
  readonly message: string;
}> {
  override name = "Error";
}

const rewindIdentity = {
  threadId: ThreadId.make("rewind-thread"),
  operationId: "2d157a02-7309-45ee-8b1c-4bf5da146a51",
};
const rewindRequests = [
  {
    method: "prepareConversationRollback",
    payload: {
      ...rewindIdentity,
      numTurns: 2,
      firstRemovedTurnId: TurnId.make("removed-turn"),
      retainedTurnCount: 1,
      expectedControlSequence: 7,
    },
  },
  { method: "commitConversationRollback", payload: rewindIdentity },
  { method: "finishConversationRollback", payload: { ...rewindIdentity, outcome: "aborted" } },
  {
    method: "finishConversationRollback",
    payload: {
      ...rewindIdentity,
      outcome: "committed",
      completionCommandId: "rewind-completion",
    },
  },
] as const;
const rewindConfig = { httpBaseUrl: "http://127.0.0.1:3774", token: "synthetic-test-capability" };
const encodeRpcRequest = Schema.encodeSync(ProviderDaemonRpcRequest);

describe("RemoteProviderService", () => {
  it.each(["subagent-concurrency-active", "codex-context-window-active"] as const)(
    "preserves the finite %s refusal only for an exact startSession request error",
    (refusal) => {
      const response = new ProviderDaemonRpcResponseError(
        "ProviderAdapterRequestError",
        "Synthetic fixed refusal",
        refusal,
      );
      const accepted = toRemoteRequestError("startSession", response);
      assert.equal(accepted.remoteErrorTag, refusal);
      assert.strictEqual(accepted.cause, response);
      // Other methods and outer error classes cannot borrow the optional
      // start-only admission fact, including paid turn submission and rewind.
      for (const method of [
        "sendTurn",
        "steerTurn",
        "stopSession",
        "prepareConversationRollback",
        "getCapabilities",
      ]) {
        assert.equal(
          toRemoteRequestError(method, response).remoteErrorTag,
          "ProviderAdapterRequestError",
        );
      }
      const foreign = new ProviderDaemonRpcResponseError(
        "ProviderUnsupportedError",
        "Synthetic refusal",
        refusal,
      );
      assert.equal(
        toRemoteRequestError("startSession", foreign).remoteErrorTag,
        "ProviderUnsupportedError",
      );
      const legacy = new ProviderDaemonRpcResponseError("ProviderAdapterRequestError", refusal);
      assert.equal(
        toRemoteRequestError("startSession", legacy).remoteErrorTag,
        "ProviderAdapterRequestError",
      );
      for (const method of ["startSession", "sendTurn", "steerTurn", "stopSession"]) {
        const unqualifiedOuter = new ProviderDaemonRpcResponseError(
          refusal,
          "Synthetic finite spelling",
        );
        assert.equal(
          toRemoteRequestError(method, unqualifiedOuter).remoteErrorTag,
          "ProviderAdapterRequestError",
        );
      }
      let getterReads = 0;
      const accessor = new ProviderDaemonRpcResponseError(
        "ProviderAdapterRequestError",
        "Synthetic refusal",
      );
      Object.defineProperty(accessor, "sessionReconfigurationRefusal", {
        get: () => {
          getterReads += 1;
          return refusal;
        },
      });
      assert.equal(
        toRemoteRequestError("startSession", accessor).remoteErrorTag,
        "ProviderAdapterRequestError",
      );
      const inherited = new ProviderDaemonRpcResponseError(
        "ProviderAdapterRequestError",
        "Synthetic refusal",
      );
      Object.setPrototypeOf(
        inherited,
        Object.create(Object.getPrototypeOf(inherited), {
          sessionReconfigurationRefusal: { value: refusal },
        }),
      );
      assert.equal(
        toRemoteRequestError("startSession", inherited).remoteErrorTag,
        "ProviderAdapterRequestError",
      );
      const outerAccessor = new ProviderDaemonRpcResponseError(
        "ProviderAdapterRequestError",
        "Synthetic refusal",
        refusal,
      );
      Object.defineProperty(outerAccessor, "remoteErrorTag", {
        get: () => {
          getterReads += 1;
          return "ProviderAdapterRequestError";
        },
      });
      assert.equal(
        toRemoteRequestError("startSession", outerAccessor).remoteErrorTag,
        "ProviderAdapterRequestError",
      );
      assert.equal(getterReads, 0);
      // A plain received error carrying similarly named fields is not an
      // authenticated decoded RPC response and grants no semantic authority.
      const untyped = Object.assign(new Error("Synthetic refusal"), {
        remoteErrorTag: "ProviderAdapterRequestError",
        sessionReconfigurationRefusal: refusal,
      });
      assert.equal(toRemoteRequestError("startSession", untyped).remoteErrorTag, undefined);
      for (const malformed of ["unrecognized-refusal", "", null, true, { code: refusal }]) {
        const malformedResponse = new ProviderDaemonRpcResponseError(
          "ProviderAdapterRequestError",
          "Synthetic fixed refusal",
          malformed as never,
        );
        assert.equal(
          toRemoteRequestError("startSession", malformedResponse).remoteErrorTag,
          "ProviderAdapterRequestError",
        );
      }
    },
  );

  it("preserves retirement refusal only from a decoded response to a complete cold send", () => {
    const request = {
      method: "sendTurn" as const,
      payload: {
        threadId: ThreadId.make("retirement-refusal-thread"),
        input: "Continue existing work.",
        expectedFailedRoot: {
          turnId: TurnId.make("retirement-refusal-turn"),
          providerThreadId: "retirement-private-history",
          subagentRuntimeId: SubagentRuntimeId.make("00000000-0000-4000-8000-000000000188"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          observedAt: "2026-10-19T01:00:00.000Z",
          restartSession: true as const,
        },
      },
    };
    const reasons = [
      "invalid-request",
      "owner-changed",
      "native-context-unavailable",
      "history-unavailable",
      "compaction-pending",
      "root-start-pending",
      "closed",
      "root-proof-changed",
      "notifications-pending",
    ] as const;
    for (const reason of reasons) {
      const response = new ProviderDaemonRpcResponseError(
        "ProviderAdapterRequestError",
        "Fixed refusal.",
        undefined,
        reason,
      );
      const accepted = toRemoteRequestError("sendTurn", response, request);
      assert.equal(accepted.failedRootRetirementRefusal, reason);
      assert.equal(accepted.remoteErrorTag, "ProviderAdapterRequestError");
      assert.strictEqual(accepted.cause, response);
      // The actual request, rather than a matching method name, must carry the
      // complete cold-recovery identity. Legacy ordinary sends remain unknown.
      for (const unqualified of [
        undefined,
        { method: "stopSession" as const, payload: { threadId: request.payload.threadId } },
        {
          ...request,
          payload: { threadId: request.payload.threadId, input: request.payload.input },
        },
        {
          ...request,
          payload: {
            ...request.payload,
            expectedFailedRoot: {
              ...request.payload.expectedFailedRoot,
              restartSession: undefined,
            },
          },
        },
        {
          ...request,
          payload: {
            ...request.payload,
            expectedFailedRoot: {
              ...request.payload.expectedFailedRoot,
              providerInstanceId: undefined,
            },
          },
        },
        {
          ...request,
          payload: {
            ...request.payload,
            expectedFailedRoot: { ...request.payload.expectedFailedRoot, observedAt: undefined },
          },
        },
      ]) {
        assert.equal(
          toRemoteRequestError("sendTurn", response, unqualified).failedRootRetirementRefusal,
          undefined,
        );
      }
      for (const method of ["startSession", "steerTurn", "stopSession", "getCapabilities"])
        assert.equal(
          toRemoteRequestError(method, response, request).failedRootRetirementRefusal,
          undefined,
        );
      const wrongOuter = new ProviderDaemonRpcResponseError(
        "ProviderUnsupportedError",
        "Fixed refusal.",
        undefined,
        reason,
      );
      assert.equal(
        toRemoteRequestError("sendTurn", wrongOuter, request).failedRootRetirementRefusal,
        undefined,
      );
      const unauthorized = Object.assign(new ProviderDaemonAuthenticationError(401), {
        failedRootRetirementRefusal: reason,
      });
      assert.equal(
        toRemoteRequestError("sendTurn", unauthorized, request).failedRootRetirementRefusal,
        undefined,
      );
      const legacy = new ProviderDaemonRpcResponseError("ProviderAdapterRequestError", reason);
      assert.equal(
        toRemoteRequestError("sendTurn", legacy, request).failedRootRetirementRefusal,
        undefined,
      );
      const plain = Object.assign(new Error("Fixed refusal."), {
        remoteErrorTag: "ProviderAdapterRequestError",
        failedRootRetirementRefusal: reason,
      });
      assert.equal(
        toRemoteRequestError("sendTurn", plain, request).failedRootRetirementRefusal,
        undefined,
      );
      // Native tags/prose, transport failures and an inherited/accessor field
      // are not an authenticated finite pre-input witness.
      const tagOnly = new ProviderDaemonRpcResponseError(reason, "Fixed refusal.");
      assert.equal(
        toRemoteRequestError("sendTurn", tagOnly, request).failedRootRetirementRefusal,
        undefined,
      );
      let getterReads = 0;
      const accessor = new ProviderDaemonRpcResponseError(
        "ProviderAdapterRequestError",
        "Fixed refusal.",
      );
      Object.defineProperty(accessor, "failedRootRetirementRefusal", {
        get: () => {
          getterReads += 1;
          return reason;
        },
      });
      assert.equal(
        toRemoteRequestError("sendTurn", accessor, request).failedRootRetirementRefusal,
        undefined,
      );
      const outerAccessor = new ProviderDaemonRpcResponseError(
        "ProviderAdapterRequestError",
        "Fixed refusal.",
        undefined,
        reason,
      );
      Object.defineProperty(outerAccessor, "remoteErrorTag", {
        get: () => {
          getterReads += 1;
          return "ProviderAdapterRequestError";
        },
      });
      assert.equal(
        toRemoteRequestError("sendTurn", outerAccessor, request).failedRootRetirementRefusal,
        undefined,
      );
      const inherited = new ProviderDaemonRpcResponseError(
        "ProviderAdapterRequestError",
        "Fixed refusal.",
      );
      Object.setPrototypeOf(
        inherited,
        Object.create(Object.getPrototypeOf(inherited), {
          failedRootRetirementRefusal: { value: reason },
        }),
      );
      assert.equal(
        toRemoteRequestError("sendTurn", inherited, request).failedRootRetirementRefusal,
        undefined,
      );
      let proxyReads = 0;
      const proxy = new Proxy(response, {
        get: () => {
          proxyReads += 1;
          throw Error("Must not inspect proxy.");
        },
        getOwnPropertyDescriptor: () => {
          proxyReads += 1;
          throw Error("Must not inspect proxy.");
        },
        getPrototypeOf: () => {
          proxyReads += 1;
          throw Error("Must not inspect proxy.");
        },
      });
      assert.equal(
        toRemoteRequestError("sendTurn", proxy, request).failedRootRetirementRefusal,
        undefined,
      );
      const revoked = Proxy.revocable(response, {});
      revoked.revoke();
      assert.equal(
        toRemoteRequestError("sendTurn", revoked.proxy, request).failedRootRetirementRefusal,
        undefined,
      );
      assert.equal(proxyReads, 0);
      assert.equal(getterReads, 0);
      for (const malformed of [null, false, 7, {}, [], "unknown", `${reason} `]) {
        const invalid = new ProviderDaemonRpcResponseError(
          "ProviderAdapterRequestError",
          "Fixed refusal.",
          undefined,
          malformed as never,
        );
        assert.equal(
          toRemoteRequestError("sendTurn", invalid, request).failedRootRetirementRefusal,
          undefined,
        );
      }
    }
  });

  it("preserves startupFailureCategory only from an own decoded sendTurn or startSession RPC error", () => {
    const validResponse = new ProviderDaemonRpcResponseError(
      "ProviderAdapterValidationError",
      "Validation failed.",
      undefined,
      undefined,
      "image-attachment-too-large",
    );
    assert.equal(
      toRemoteRequestError("sendTurn", validResponse).startupFailureCategory,
      "image-attachment-too-large",
    );
    assert.equal(
      toRemoteRequestError("startSession", validResponse).startupFailureCategory,
      "image-attachment-too-large",
    );
    assert.equal(
      toRemoteRequestError("steerTurn", validResponse).startupFailureCategory,
      undefined,
    );

    const foreignTag = new ProviderDaemonRpcResponseError(
      "ProviderValidationError",
      "Validation failed.",
      undefined,
      undefined,
      "image-attachment-too-large",
    );
    assert.equal(toRemoteRequestError("sendTurn", foreignTag).startupFailureCategory, undefined);

    let getterReads = 0;
    const accessor = new ProviderDaemonRpcResponseError(
      "ProviderAdapterValidationError",
      "Validation failed.",
    );
    Object.defineProperty(accessor, "startupFailureCategory", {
      get: () => {
        getterReads += 1;
        return "image-attachment-too-large";
      },
    });
    assert.equal(toRemoteRequestError("sendTurn", accessor).startupFailureCategory, undefined);

    const inherited = new ProviderDaemonRpcResponseError(
      "ProviderAdapterValidationError",
      "Validation failed.",
    );
    Object.setPrototypeOf(
      inherited,
      Object.create(Object.getPrototypeOf(inherited), {
        startupFailureCategory: { value: "image-attachment-too-large" },
      }),
    );
    assert.equal(toRemoteRequestError("sendTurn", inherited).startupFailureCategory, undefined);
    assert.equal(getterReads, 0);
  });

  it.effect(
    "cold failed-root RPC requires the exact authenticated owner capability and complete failure identity before delivery",
    () =>
      Effect.gen(function* () {
        const account = ProviderInstanceId.make("exact-cold-recovery-owner");
        const request = {
          threadId: ThreadId.make("cold-recovery-remote-thread"),
          input: "Continue existing work.",
          expectedFailedRoot: {
            turnId: TurnId.make("exact-remote-failed-root"),
            providerThreadId: "same-private-native-history",
            subagentRuntimeId: SubagentRuntimeId.make("00000000-0000-4000-8000-000000000088"),
            providerInstanceId: account,
            observedAt: "2026-10-14T06:00:00.000Z",
            restartSession: true as const,
          },
        };
        let deliveries = 0;
        const observed: ProviderInstanceId[] = [];
        const delivery = Effect.sync(() => ++deliveries);
        for (const capability of [false, undefined, "true"] as const) {
          const outcome = yield* guardRemoteCodexFailedRootRestart({
            request,
            readCapabilities: (owner) =>
              Effect.sync(() => {
                observed.push(owner);
                return {
                  sessionModelSwitch: "in-session" as const,
                  liveSteer: "supported" as const,
                  ...(capability === undefined
                    ? {}
                    : { codexFailedRootRestart: capability as boolean }),
                };
              }),
            effect: delivery,
          }).pipe(Effect.exit);
          assert.equal(Exit.isFailure(outcome), true);
          assert.equal(deliveries, 0);
        }
        assert.deepEqual(observed, [account, account, account]);
        const unavailable = yield* guardRemoteCodexFailedRootRestart({
          request,
          readCapabilities: () => Effect.die("Synthetic authenticated-owner inventory unavailable"),
          effect: delivery,
        }).pipe(Effect.exit);
        assert.equal(Exit.isFailure(unavailable), true);
        assert.equal(deliveries, 0);
        for (const expected of [
          { ...request.expectedFailedRoot, providerInstanceId: undefined },
          { ...request.expectedFailedRoot, observedAt: undefined },
        ]) {
          const malformed = yield* guardRemoteCodexFailedRootRestart({
            request: { ...request, expectedFailedRoot: expected },
            readCapabilities: () => Effect.die("An incomplete owner must not be probed"),
            effect: delivery,
          }).pipe(Effect.exit);
          assert.equal(Exit.isFailure(malformed), true);
          assert.equal(deliveries, 0);
        }
        yield* guardRemoteCodexFailedRootRestart({
          request,
          readCapabilities: (owner) =>
            Effect.sync(() => {
              assert.equal(owner, account);
              return {
                sessionModelSwitch: "in-session" as const,
                liveSteer: "supported" as const,
                codexFailedRootRestart: true,
              };
            }),
          effect: delivery,
        });
        assert.equal(deliveries, 1);
        // Legacy explicit sends without a restart request remain ordinary
        // commands; they cannot be silently upgraded into cold recovery.
        yield* guardRemoteCodexFailedRootRestart({
          request: { ...request, expectedFailedRoot: undefined },
          readCapabilities: () => Effect.die("Ordinary send must not probe restart capability"),
          effect: delivery,
        });
        assert.equal(deliveries, 2);
      }),
  );
  it.effect(
    "requires exact authenticated context support before numeric or Reset reconfiguration delivery",
    () =>
      Effect.gen(function* () {
        const account = ProviderInstanceId.make("synthetic-context-owner");
        const base: ProviderSessionStartInput = {
          threadId: ThreadId.make("synthetic-context-thread"),
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: account,
          runtimeMode: "full-access",
        };
        const observed: Array<ProviderInstanceId> = [];
        let deliveries = 0;
        const delivery = Effect.sync(() => ++deliveries);
        for (const capability of [false, undefined, "true"] as const) {
          for (const policy of [
            { codexContextWindowOverride: 500_000 },
            { codexContextWindowOverride: null, requireIdleForCodexContextWindowChange: true },
          ] as const) {
            const result = yield* guardRemoteCodexContextWindowStart({
              request: { ...base, ...policy },
              readCapabilities: (instanceId) =>
                Effect.sync(() => {
                  observed.push(instanceId);
                  return {
                    sessionModelSwitch: "in-session" as const,
                    liveSteer: "unsupported" as const,
                    ...(capability !== undefined
                      ? { codexContextWindow: capability as boolean }
                      : {}),
                  };
                }),
              effect: delivery,
            }).pipe(Effect.result);
            assert.equal(result._tag, "Failure");
            assert.equal(deliveries, 0);
          }
        }
        assert.deepEqual(observed, Array(6).fill(account));
        const qualified = yield* guardRemoteCodexContextWindowStart({
          request: { ...base, codexContextWindowOverride: 500_000 },
          readCapabilities: (instanceId) =>
            Effect.sync(() => {
              assert.equal(instanceId, account);
              return {
                sessionModelSwitch: "in-session" as const,
                liveSteer: "unsupported" as const,
                codexContextWindow: true,
                codexContextCompaction: true,
              };
            }),
          effect: delivery,
        });
        assert.equal(qualified, 1);
        // A context-only legacy owner may understand the number but cannot
        // prove that this opening pairs the automatic-compaction request.
        for (const paired of [undefined, false, "true"] as const) {
          const refused = yield* guardRemoteCodexContextWindowStart({
            request: { ...base, codexContextWindowOverride: 800_000 },
            readCapabilities: () =>
              Effect.succeed({
                sessionModelSwitch: "in-session" as const,
                liveSteer: "supported" as const,
                codexContextWindow: true,
                ...(paired === undefined ? {} : { codexContextCompaction: paired as boolean }),
              }),
            effect: delivery,
          }).pipe(Effect.result);
          assert.equal(refused._tag, "Failure");
          assert.equal(deliveries, 1);
        }
        for (const request of [
          { ...base, providerInstanceId: undefined, codexContextWindowOverride: 500_000 },
          {
            ...base,
            provider: ProviderDriverKind.make("claudeAgent"),
            codexContextWindowOverride: 500_000,
          },
        ]) {
          const result = yield* guardRemoteCodexContextWindowStart({
            request,
            readCapabilities: () => Effect.die(new Error("Unbound policy must not read an owner.")),
            effect: delivery,
          }).pipe(Effect.result);
          assert.equal(result._tag, "Failure");
        }
        assert.equal(deliveries, 1);
        yield* guardRemoteCodexContextWindowStart({
          request: { ...base, codexContextWindowOverride: null },
          readCapabilities: () =>
            Effect.die(new Error("Native inheritance must not probe a legacy owner.")),
          effect: delivery,
        });
        assert.equal(deliveries, 2);
      }),
  );

  it("binds stable rewind command identities to their phase and finish outcome", () => {
    const ids = new Set<string>();
    for (const input of rewindRequests) {
      const request = providerDaemonConversationRollbackRequest(input);
      assert.deepEqual(request, providerDaemonConversationRollbackRequest(input));
      assert.deepEqual(attachCommandIdToMutatingProviderDaemonRequest(request), request);
      assert.doesNotThrow(() => encodeRpcRequest(request));
      assert.deepEqual(providerDaemonRequestThreadIds(request), [rewindIdentity.threadId]);
      assert.isTrue(isVoidProviderDaemonRpcMethod(request.method));
      ids.add(request.commandId!);
    }
    assert.equal(ids.size, 4);
  });

  it.each(rewindRequests)(
    "replays $method only with the same exact phase bytes after reset",
    async (request) => {
      const bodies: Array<string | undefined> = [];
      await requestProviderDaemonConversationRollback(
        rewindConfig,
        request,
        async (_config, _path, options) => {
          bodies.push(options?.body);
          if (bodies.length === 1)
            throw Object.assign(new Error("private-transport-details"), { code: "ECONNRESET" });
          return { statusCode: 200, body: '{"ok":true,"value":null}' };
        },
      );
      assert.equal(bodies.length, 2);
      assert.equal(bodies[0], bodies[1]);
      assert.equal(
        JSON.parse(bodies[0]!).commandId,
        providerDaemonConversationRollbackRequest(request).commandId,
      );
    },
  );

  it.each([
    ["malformed envelope", { statusCode: 200, body: "private-provider-response" }],
    ["absent acknowledgement", { statusCode: 200, body: '{"ok":true}' }],
    [
      "invalid void value",
      { statusCode: 200, body: '{"ok":true,"value":"private-provider-response"}' },
    ],
    ["unsuccessful status", { statusCode: 503, body: '{"ok":true,"value":null}' }],
    [
      "provider mutation uncertainty",
      {
        statusCode: 200,
        body: '{"ok":false,"error":{"tag":"ProviderAdapterRewindOutcomeUnknownError","message":"private-provider-response"}}',
      },
    ],
    [
      "ledger in progress",
      {
        statusCode: 200,
        body: '{"ok":false,"error":{"tag":"ProviderDaemonCommandAlreadyRunning","message":"private-provider-response"}}',
      },
    ],
    [
      "ledger identity conflict",
      {
        statusCode: 200,
        body: '{"ok":false,"error":{"tag":"ProviderDaemonCommandIdentityMismatch","message":"private-provider-response"}}',
      },
    ],
    [
      "unknown server error",
      {
        statusCode: 500,
        body: '{"ok":false,"error":{"tag":"UnexpectedFailure","message":"private-provider-response"}}',
      },
    ],
  ] as const)("keeps %s rewind outcome unknown and redacted", async (_scenario, response) => {
    let attempts = 0;
    const error = await requestProviderDaemonConversationRollback(
      rewindConfig,
      rewindRequests[1],
      async () => {
        attempts += 1;
        return response;
      },
    ).catch((cause: unknown) => cause);
    assert.instanceOf(error, ProviderAdapterRewindOutcomeUnknownError);
    assert.equal(attempts, 1);
    assert.notProperty(error, "cause");
    assert.notInclude(JSON.stringify(error), "private-provider-response");
  });

  it("keeps exhausted transport retries unknown without exposing socket or capability data", async () => {
    let attempts = 0;
    const error = await requestProviderDaemonConversationRollback(
      rewindConfig,
      rewindRequests[1],
      async () => {
        attempts += 1;
        throw Object.assign(new Error("private-provider-socket-and-capability"), {
          code: "ECONNRESET",
        });
      },
    ).catch((cause: unknown) => cause);
    assert.instanceOf(error, ProviderAdapterRewindOutcomeUnknownError);
    assert.equal(attempts, 2);
    assert.notInclude(String(error), "private-provider");
  });

  it("does not treat authentication after a lost response as a definite rewind refusal", async () => {
    let attempts = 0;
    let bodyReads = 0;
    const error = await requestProviderDaemonConversationRollback(
      rewindConfig,
      rewindRequests[1],
      async () => {
        if (++attempts === 1) throw Object.assign(new Error("response lost"), { code: "EPIPE" });
        return {
          statusCode: 403,
          get body() {
            bodyReads += 1;
            return "private-provider-response";
          },
        };
      },
    ).catch((cause: unknown) => cause);
    assert.instanceOf(error, ProviderAdapterRewindOutcomeUnknownError);
    assert.equal(attempts, 2);
    assert.equal(bodyReads, 0);
  });

  it("preserves recognized definitive rewind refusal tags without native diagnostics", async () => {
    const error = await requestProviderDaemonConversationRollback(
      rewindConfig,
      rewindRequests[0],
      async () => ({
        statusCode: 200,
        body: JSON.stringify({
          ok: false,
          error: { tag: "ProviderAdapterValidationError", message: "private-checkpoint-path" },
        }),
      }),
    ).catch((cause: unknown) => cause);
    assert.instanceOf(error, ProviderAdapterRequestError);
    assert.equal(error.remoteErrorTag, "ProviderAdapterValidationError");
    assert.notInclude(JSON.stringify(error), "private-checkpoint-path");
  });

  it("rejects malformed local rewind identity without submitting an RPC", async () => {
    let attempts = 0;
    const request = {
      ...rewindRequests[1],
      payload: { ...rewindIdentity, operationId: "not-a-uuid" },
    };
    const error = await requestProviderDaemonConversationRollback(
      rewindConfig,
      request,
      async () => {
        attempts += 1;
        return { statusCode: 200, body: '{"ok":true,"value":null}' };
      },
    ).catch((cause: unknown) => cause);
    assert.equal(attempts, 0);
    assert.notInstanceOf(error, ProviderAdapterRewindOutcomeUnknownError);
  });
  it.each([401, 403] as const)(
    "rejects HTTP %s before reading the RPC body without retrying",
    async (status) => {
      let attempts = 0;
      let bodyReads = 0;
      const error = await requestProviderDaemonRpcJsonWithStableRetry(
        {
          httpBaseUrl: "http://127.0.0.1:3774",
          token: "synthetic-secret-capability-never-in-errors",
        },
        {
          method: "restartProviderRuntime",
          payload: { instanceId: ProviderInstanceId.make("codex") },
        },
        async () => {
          attempts += 1;
          return {
            statusCode: status,
            get body(): string {
              bodyReads += 1;
              throw new Error("synthetic-private-body-must-not-be-decoded");
            },
          };
        },
      ).catch((cause: unknown) => cause);

      assert.instanceOf(error, ProviderDaemonAuthenticationError);
      assert.equal(error.statusCode, status);
      assert.equal(attempts, 1);
      assert.equal(bodyReads, 0);
      assert.notInclude(String(error), "synthetic-secret");
      assert.notInclude(JSON.stringify(error), "synthetic-private");
      assert.isFalse(isRetryableProviderDaemonControlError(error));
    },
  );

  it("preserves non-auth HTTP responses for existing envelope handling", async () => {
    const response = { statusCode: 503, body: '{"ok":false}' };
    assert.strictEqual(
      await requestProviderDaemonRpcJsonWithStableRetry(
        { httpBaseUrl: "http://127.0.0.1:3774", token: "synthetic-test-capability" },
        { method: "listSessions", payload: {} },
        async () => response,
      ),
      response,
    );
  });

  it("normalizes stream authentication status into a fixed typed error and numeric diagnostics", () => {
    resetProviderPipelineDiagnosticsForTest();
    const error = toRemoteRequestError("streamEvents", new ProviderDaemonHttpStatusError(403));
    assert.equal(error.remoteErrorTag, "ProviderDaemonAuthenticationError");
    assert.instanceOf(error.cause, ProviderDaemonAuthenticationError);
    assert.equal(error.cause.statusCode, 403);
    assert.equal(snapshotProviderPipelineDiagnostics().backendBridge.authenticationFailureCount, 1);
    assert.equal(
      snapshotProviderPipelineDiagnostics().backendBridge.lastAuthenticationFailureStatus,
      403,
    );
  });

  it.effect("does not convert an authentication failure into authoritative empty inventory", () =>
    Effect.gen(function* () {
      const error = toRemoteRequestError(
        "listSessions",
        new ProviderDaemonAuthenticationError(401),
      );
      let reconciliationRan = false;
      const exit = yield* recoverRemoteSessionInventory(Effect.fail(error)).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            reconciliationRan = true;
          }),
        ),
        Effect.exit,
      );
      assert.isTrue(Exit.isFailure(exit));
      if (Exit.isFailure(exit)) {
        assert.equal(exit.cause.reasons.find(Cause.isDieReason)?.defect, error);
      }
      assert.isFalse(reconciliationRan);
      assert.deepEqual(yield* recoverRemoteSessionInventory(Effect.succeed([])), []);
    }),
  );

  for (const [scenario, failure] of [
    [
      "timeout",
      Object.assign(new Error("timed out at /private/provider-secret.sock"), {
        code: "ETIMEDOUT",
      }),
    ],
    ["HTTP 500", new ProviderDaemonHttpStatusError(500)],
    [
      "malformed response",
      new Error('Cannot decode {"token":"provider-secret-capability","body":"private-output"}'),
    ],
    [
      "provider RPC failure",
      new ProviderDaemonRpcResponseError("ProviderInternalError", "private-output"),
    ],
  ] as const) {
    it.effect(`keeps ${scenario} inventory failure inconclusive and redacted`, () =>
      Effect.gen(function* () {
        const error = toRemoteRequestError("listSessions", failure);
        let reconciliationRan = false;
        const exit = yield* recoverRemoteSessionInventory(Effect.fail(error)).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              reconciliationRan = true;
            }),
          ),
          Effect.exit,
        );
        assert.isFalse(reconciliationRan);
        assert.isTrue(Exit.isFailure(exit));
        if (Exit.isFailure(exit)) {
          const defect = exit.cause.reasons.find(Cause.isDieReason)?.defect;
          assert.instanceOf(defect, ProviderDaemonSessionInventoryUnavailableError);
          assert.notProperty(defect, "cause");
          assert.notInclude(Cause.pretty(exit.cause), "provider-secret");
          assert.notInclude(Cause.pretty(exit.cause), "private-output");
        }
        const observation = yield* recoverRemoteSessionInventory(Effect.fail(error)).pipe(
          Effect.map(() => "authoritative" as const),
          Effect.catchCause(() => Effect.succeed("unknown" as const)),
        );
        assert.equal(observation, "unknown");
      }),
    );
  }

  it.effect("preserves successful empty and nonempty session inventory", () =>
    Effect.gen(function* () {
      const sessions = [{ threadId: "thread-still-running", activeTurnId: "turn-active" }];
      assert.deepEqual(yield* recoverRemoteSessionInventory(Effect.succeed([])), []);
      assert.strictEqual(yield* recoverRemoteSessionInventory(Effect.succeed(sessions)), sessions);
    }),
  );

  it.effect("retries rejected immutable stream credentials only after the bounded auth delay", () =>
    Effect.scoped(
      Effect.gen(function* () {
        resetProviderPipelineDiagnosticsForTest();
        let attempts = 0;
        const firstAttempt = yield* Deferred.make<void>();
        yield* retryRemoteProviderEventStream({
          afterCursor: () => 17,
          read: Effect.gen(function* () {
            attempts += 1;
            yield* Deferred.succeed(firstAttempt, undefined);
            return yield* Effect.fail(
              toRemoteRequestError("streamEvents", new ProviderDaemonHttpStatusError(401)),
            );
          }),
        }).pipe(Effect.forkScoped);
        yield* Deferred.await(firstAttempt);
        yield* TestClock.adjust(PROVIDER_DAEMON_AUTHENTICATION_RETRY_MS - 1);
        assert.equal(attempts, 1);
        assert.equal(
          snapshotProviderPipelineDiagnostics().backendBridge.authenticationRetryDelayMs,
          PROVIDER_DAEMON_AUTHENTICATION_RETRY_MS,
        );
        yield* TestClock.adjust(1);
        assert.equal(attempts, 2);
        assert.equal(
          snapshotProviderPipelineDiagnostics().backendBridge.authenticationFailureCount,
          2,
        );
      }),
    ),
  );

  it.effect(
    "keeps ordinary stream reconnect timing even when error text mentions authentication",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let attempts = 0;
          const firstAttempt = yield* Deferred.make<void>();
          yield* retryRemoteProviderEventStream({
            afterCursor: () => 17,
            read: Effect.gen(function* () {
              attempts += 1;
              yield* Deferred.succeed(firstAttempt, undefined);
              return yield* Effect.fail(
                toRemoteRequestError(
                  "streamEvents",
                  new Error("authentication HTTP 401 text is not status evidence"),
                ),
              );
            }),
          }).pipe(Effect.forkScoped);
          yield* Deferred.await(firstAttempt);
          yield* TestClock.adjust(499);
          assert.equal(attempts, 1);
          yield* TestClock.adjust(1);
          assert.equal(attempts, 2);
        }),
      ),
  );

  it.each([
    { code: "ECONNRESET", message: "socket hang up" },
    { code: "EPIPE", message: "write EPIPE" },
  ])("retries one reset with the identical durable command identity: $code", async (fixture) => {
    const bodies: string[] = [];
    const requestJson = async (
      _endpoint: Parameters<typeof requestProviderDaemonRpcJsonWithStableRetry>[0],
      _path: string,
      options: { readonly body?: string } = {},
    ) => {
      bodies.push(options.body ?? "");
      if (bodies.length === 1) {
        throw Object.assign(new Error(fixture.message), { code: fixture.code });
      }
      return { statusCode: 200, body: '{"ok":true}' };
    };

    await requestProviderDaemonRpcJsonWithStableRetry(
      {
        httpBaseUrl: "http://127.0.0.1:3774",
        token: "provider-daemon-test-token-000000000000000000000000",
      },
      {
        method: "restartProviderRuntime",
        payload: { instanceId: ProviderInstanceId.make("codex") },
      },
      requestJson,
    );

    assert.equal(bodies.length, 2);
    assert.equal(bodies[0], bodies[1]);
    const decoded = JSON.parse(bodies[0] ?? "null") as { readonly commandId?: unknown };
    assert.equal(typeof decoded.commandId, "string");
  });

  it("never records or transport-replays a Computer Use reset after an uncertain response", async () => {
    const request = {
      method: "computerUse",
      payload: {
        action: "clear",
        threadId: ThreadId.make("chat"),
        instanceId: ProviderInstanceId.make("codex"),
        runtimeId: SubagentRuntimeId.make(randomUUID()),
        revision: randomUUID(),
      },
    } satisfies ProviderDaemonRpcRequest;
    assert.deepEqual(attachCommandIdToMutatingProviderDaemonRequest(request), request);
    const send = vi.fn(async () => {
      throw Object.assign(new Error("synthetic reset"), { code: "ECONNRESET" });
    });
    await expect(
      requestProviderDaemonRpcJsonWithStableRetry(
        { httpBaseUrl: "http://127.0.0.1:3774", token: "synthetic-test-capability" },
        request,
        send,
      ),
    ).rejects.toThrow("synthetic reset");
    assert.equal(send.mock.calls.length, 1);
  });

  it("never transport-replays private recovery requests after a reset", async () => {
    const config = { httpBaseUrl: "http://127.0.0.1:3774", token: "synthetic-test-capability" };
    const request = { threadId: ThreadId.make("thread-private"), input: "private prompt" };
    const secret = "a".repeat(64);
    const commitment = "b".repeat(64);
    const requests = [
      {
        method: "prepareFailedRootRecovery" as const,
        payload: { attemptId: "attempt", preparationSequence: 0, request },
      },
      {
        method: "readFailedRootRecovery" as const,
        payload: {
          threadId: request.threadId,
          attemptId: "attempt",
          requestCommitment: commitment,
        },
      },
      {
        method: "cancelFailedRootRecovery" as const,
        payload: {
          threadId: request.threadId,
          attemptId: "attempt",
          requestCommitment: commitment,
        },
      },
      {
        method: "sendTurn" as const,
        payload: {
          ...request,
          preparedFailedRootRecovery: {
            attemptId: "attempt",
            preparationSequence: 0,
            requestCommitment: commitment,
            permit: secret,
          },
        },
      },
    ];
    for (const item of requests) {
      let calls = 0;
      let observed: unknown;
      try {
        await requestProviderDaemonRpcJsonWithStableRetry(config, item, async () => {
          calls++;
          throw Object.assign(new Error("synthetic reset"), { code: "ECONNRESET" });
        });
      } catch (error) {
        observed = error;
      }
      assert.instanceOf(observed, Error);
      assert.equal(calls, 1);
    }
  });

  it.effect("refuses phased recovery before delivery without the exact advertised capability", () =>
    Effect.gen(function* () {
      const account = ProviderInstanceId.make("exact-private-account");
      const request = {
        threadId: ThreadId.make("exact-private-thread"),
        expectedFailedRoot: {
          turnId: TurnId.make("exact-private-root"),
          providerThreadId: "exact-history",
          subagentRuntimeId: SubagentRuntimeId.make("00000000-0000-4000-8000-000000000088"),
          providerInstanceId: account,
          observedAt: "2026-10-14T06:00:00.000Z",
          restartSession: true as const,
        },
      };
      let calls = 0;
      const delivered = Effect.sync(() => ++calls);
      for (const value of [undefined, false] as const) {
        const result = yield* Effect.exit(
          guardRemoteCodexPhasedRecovery({
            request,
            readCapabilities: (owner) => {
              assert.equal(owner, account);
              return Effect.succeed({
                sessionModelSwitch: "in-session" as const,
                liveSteer: "supported" as const,
                ...(value === undefined ? {} : { codexPhasedFailedRootRecovery: value }),
              });
            },
            effect: delivered,
          }),
        );
        assert.isTrue(Exit.isFailure(result));
      }
      assert.equal(calls, 0);
      yield* guardRemoteCodexPhasedRecovery({
        request,
        readCapabilities: () =>
          Effect.succeed({
            sessionModelSwitch: "in-session" as const,
            liveSteer: "supported" as const,
            codexPhasedFailedRootRecovery: true,
          }),
        effect: delivered,
      });
      assert.equal(calls, 1);
    }),
  );

  it("does not retry timeouts or failures that are not connection resets", async () => {
    let attempts = 0;
    const requestJson = async () => {
      attempts += 1;
      throw Object.assign(new Error("provider daemon request timed out"), { code: "ETIMEDOUT" });
    };

    let observedError: unknown;
    try {
      await requestProviderDaemonRpcJsonWithStableRetry(
        {
          httpBaseUrl: "http://127.0.0.1:3774",
          token: "provider-daemon-test-token-000000000000000000000000",
        },
        { method: "listSessions", payload: {} },
        requestJson,
      );
    } catch (cause) {
      observedError = cause;
    }

    assert.equal(attempts, 1);
    assert.instanceOf(observedError, Error);
    assert.match(observedError.message, /timed out/u);
    assert.isFalse(
      isRetryableProviderDaemonControlError(
        Object.assign(new Error("provider daemon request timed out"), { code: "ETIMEDOUT" }),
      ),
    );
  });
  it("never replays native login or attestation consent after a lost acknowledgement", async () => {
    const input = {
      instanceId: ProviderInstanceId.make("axiom-fixture"),
      threadId: ThreadId.make("fixture-thread"),
      runtimeId: SubagentRuntimeId.make("10000000-0000-4000-8000-000000000001"),
      modelId: "model",
      configurationKey: "a".repeat(64),
      acceptOutdatedTee: true,
    };
    const requests = [
      { method: "loginProvider", payload: { instanceId: input.instanceId } },
      { method: "refreshSecurity", payload: input },
      {
        method: "manageMcp",
        payload: { ...input, expectedRevision: 1, action: { kind: "test", name: "fixture" } },
      },
    ] as const;
    for (const request of requests) {
      let attempts = 0;
      const reset = Object.assign(new Error("synthetic lost acknowledgement"), {
        code: "ECONNRESET",
      });
      let observed: unknown;
      try {
        await requestProviderDaemonRpcJsonWithStableRetry(
          rewindConfig,
          request,
          async (_config, _path, options = {}) => {
            attempts++;
            assert.notProperty(JSON.parse(options.body ?? "null"), "commandId");
            throw reset;
          },
        );
      } catch (error) {
        observed = error;
      }
      assert.equal(attempts, 1);
      assert.strictEqual(observed, reset);
    }
  });

  it("adds commandId to restartProviderRuntime daemon RPC requests", () => {
    const request = attachCommandIdToMutatingProviderDaemonRequest({
      method: "restartProviderRuntime",
      payload: {
        instanceId: ProviderInstanceId.make("codex"),
      },
    });

    assert.equal(request.method, "restartProviderRuntime");
    const commandId = request.commandId;
    assert.equal(typeof commandId, "string");
    if (commandId === undefined) {
      throw new Error("restartProviderRuntime request did not receive commandId");
    }
    assert.isAtLeast(commandId.length, 16);
  });

  it("keeps short compaction command ids valid, idempotent, and scoped to their thread", () => {
    const input = {
      threadId: ThreadId.make("thread-1"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      operationId: CommandId.make("a"),
    };
    const request = providerDaemonCompactionRequest(input);
    assert.doesNotThrow(() => Schema.encodeSync(ProviderDaemonRpcRequest)(request));
    assert.deepEqual(
      attachCommandIdToMutatingProviderDaemonRequest(request),
      providerDaemonCompactionRequest(input),
    );
    assert.deepEqual(providerDaemonRequestThreadIds(request), [input.threadId]);
    assert.isTrue(isVoidProviderDaemonRpcMethod(request.method));
    assert.notEqual(
      providerDaemonCompactionRequest({ ...input, operationId: CommandId.make("b") }).commandId,
      request.commandId,
    );
  });

  it("adds commandId to goal mutation daemon RPC requests", () => {
    const request = attachCommandIdToMutatingProviderDaemonRequest({
      method: "setGoal",
      payload: {
        threadId: ThreadId.make("thread-1"),
        objective: "Finish the proof",
        status: "active",
        tokenBudget: null,
      },
    });

    assert.equal(request.method, "setGoal");
    assert.equal(typeof request.commandId, "string");
  });

  it("treats provider-native fork creation and cleanup as durable mutations", () => {
    const request = attachCommandIdToMutatingProviderDaemonRequest({
      method: "forkSession",
      payload: {
        operationId: "cmd-native-fork",
        sourceThreadId: ThreadId.make("thread-source"),
        targetThreadId: ThreadId.make("thread-target"),
        title: "Native fork",
      },
    });

    assert.equal(request.method, "forkSession");
    assert.equal(typeof request.commandId, "string");
    assert.isFalse(isVoidProviderDaemonRpcMethod("forkSession"));
    assert.isTrue(isVoidProviderDaemonRpcMethod("discardSessionFork"));
  });

  it("does not add commandId to read-only daemon RPC requests", () => {
    const request = attachCommandIdToMutatingProviderDaemonRequest({
      method: "listSessions",
      payload: {},
    });

    assert.equal(request.method, "listSessions");
    assert.isFalse("commandId" in request);

    const subagentDetailRequest = attachCommandIdToMutatingProviderDaemonRequest({
      method: "readSubagentDetail",
      payload: {
        threadId: ThreadId.make("thread-1"),
        turnId: TurnId.make("turn-1"),
        subagentId: "provider-child-1",
      },
    });
    assert.equal(subagentDetailRequest.method, "readSubagentDetail");
    assert.isFalse("commandId" in subagentDetailRequest);
    assert.isFalse(isVoidProviderDaemonRpcMethod("readSubagentDetail"));
  });

  it("does not treat restartProviderRuntime as a void daemon RPC", () => {
    assert.isFalse(isVoidProviderDaemonRpcMethod("restartProviderRuntime"));
    assert.isTrue(isVoidProviderDaemonRpcMethod("stopSession"));
    assert.isTrue(isVoidProviderDaemonRpcMethod("quiesceThreadForHardDelete"));
    assert.isTrue(isVoidProviderDaemonRpcMethod("rollbackConversation"));
  });

  it("makes hard-delete quiescence an idempotent daemon mutation", () => {
    const request = attachCommandIdToMutatingProviderDaemonRequest({
      method: "quiesceThreadForHardDelete",
      payload: { threadId: ThreadId.make("thread-permanent-delete") },
    });

    assert.equal(request.method, "quiesceThreadForHardDelete");
    assert.equal(typeof request.commandId, "string");
  });

  it.effect("rejects a retired fork source or target before evaluating the remote mutation", () =>
    Effect.gen(function* () {
      const sourceThreadId = ThreadId.make("thread-remote-fork-source");
      const targetThreadId = ThreadId.make("thread-remote-fork-target");
      const request = {
        method: "forkSession",
        payload: {
          operationId: "cmd-remote-retired-fork",
          sourceThreadId,
          targetThreadId,
          title: "Retired target",
        },
      } as const;
      assert.deepEqual(providerDaemonRequestThreadIds(request), [sourceThreadId, targetThreadId]);

      let evaluatedMutationCount = 0;
      const mutation = Effect.sync(() => {
        evaluatedMutationCount += 1;
      });
      const targetRetiredExit = yield* guardRemoteProviderThreadOperation({
        retiredThreadIds: new Set([String(targetThreadId)]),
        operation: "ProviderDaemonRemoteProviderService.forkSession",
        threadIds: providerDaemonRequestThreadIds(request),
        effect: mutation,
      }).pipe(Effect.exit);
      const sourceRetiredExit = yield* guardRemoteProviderThreadOperation({
        retiredThreadIds: new Set([String(sourceThreadId)]),
        operation: "ProviderDaemonRemoteProviderService.forkSession",
        threadIds: providerDaemonRequestThreadIds(request),
        effect: mutation,
      }).pipe(Effect.exit);

      assert.isTrue(Exit.isFailure(targetRetiredExit));
      assert.isTrue(Exit.isFailure(sourceRetiredExit));
      assert.equal(evaluatedMutationCount, 0);

      yield* guardRemoteProviderThreadOperation({
        retiredThreadIds: new Set(),
        operation: "ProviderDaemonRemoteProviderService.forkSession",
        threadIds: providerDaemonRequestThreadIds(request),
        effect: mutation,
      });
      assert.equal(evaluatedMutationCount, 1);
    }),
  );

  it("uses a separate cursor for daemon to supervisor event bridging", () => {
    assert.equal(
      remoteProviderCursorProjectorForConfig({ providerDaemon: {} }),
      PROVIDER_DAEMON_RUNTIME_CURSOR_PROJECTOR,
    );
    assert.equal(
      remoteProviderCursorProjectorForConfig({ providerSupervisor: {} }),
      PROVIDER_SUPERVISOR_RUNTIME_CURSOR_PROJECTOR,
    );
  });

  it("resumes at the exact durable cursor when daemon health proves the runtime is idle", () => {
    assert.equal(
      providerDaemonReplayCursorForHealth({
        persistedCursor: 44_289_959,
        activeSessionCount: 0,
      }),
      44_289_959,
    );
  });

  it("retains the bounded overlap while daemon sessions are active", () => {
    assert.equal(
      providerDaemonReplayCursorForHealth({
        persistedCursor: 44_289_959,
        activeSessionCount: 2,
      }),
      44_288_959,
    );
  });

  it("fails closed to the bounded overlap when daemon health is inconclusive", () => {
    assert.equal(
      providerDaemonReplayCursorForHealth({
        persistedCursor: 44_289_959,
        activeSessionCount: undefined,
      }),
      44_288_959,
    );
    assert.equal(
      providerDaemonReplayCursorForHealth({
        persistedCursor: 500,
        activeSessionCount: undefined,
      }),
      0,
    );
  });

  it.effect("executes the production Effect recovery path for inconclusive health", () =>
    Effect.gen(function* () {
      const cursor = yield* resolveProviderDaemonReplayCursor({
        persistedCursor: 44_289_959,
        projector: PROVIDER_DAEMON_RUNTIME_CURSOR_PROJECTOR,
        health: Effect.fail(
          new RemoteHealthFixtureFailure({ message: "synthetic health failure" }),
        ),
      });

      assert.equal(cursor, 44_288_959);
    }),
  );

  it("retains a typed remote RPC error tag on adapter request errors", () => {
    const error = toRemoteRequestError(
      "getInstanceInfo",
      new ProviderDaemonRpcResponseError(
        "ProviderUnsupportedError",
        "ProviderUnsupportedError: provider instance is not configured",
      ),
    );

    assert.equal(error.remoteErrorTag, "ProviderUnsupportedError");
    assert.include(error.detail, "provider instance is not configured");
  });

  it("only classifies decode-refusal validation errors or HTTP 400 as unsupported remote methods", () => {
    const retiringError = toRemoteRequestError(
      "getSession",
      new ProviderDaemonRpcResponseError(
        "ProviderValidationError",
        "ProviderValidationError: Provider daemon is retiring.",
      ),
    );
    const retiredThreadError = toRemoteRequestError(
      "getSession",
      new ProviderDaemonRpcResponseError(
        "ProviderValidationError",
        "ProviderValidationError: Thread 'thread-1' is permanently retired and cannot accept provider work.",
      ),
    );
    const prefixedDecodeRefusalError = toRemoteRequestError(
      "getSession",
      new ProviderDaemonRpcResponseError(
        "ProviderValidationError",
        "ProviderValidationError: Provider request is unavailable or invalid.",
      ),
    );
    const bareDecodeRefusalError = toRemoteRequestError(
      "getSession",
      new ProviderDaemonRpcResponseError(
        "ProviderValidationError",
        "Provider request is unavailable or invalid.",
      ),
    );
    const badRequestError = toRemoteRequestError(
      "getSession",
      new ProviderDaemonHttpStatusError(400),
    );

    assert.isFalse(isUnsupportedRemoteMethodError(retiringError));
    assert.isFalse(isUnsupportedRemoteMethodError(retiredThreadError));
    assert.isTrue(isUnsupportedRemoteMethodError(prefixedDecodeRefusalError));
    assert.isTrue(isUnsupportedRemoteMethodError(bareDecodeRefusalError));
    assert.isTrue(isUnsupportedRemoteMethodError(badRequestError));
  });

  const handoffs = [
    {
      finish: "stop",
      name: "multiplexes primary and draining daemons across listSessions, RPC routing, idle start retirement, restart refresh, and clean ENOENT detach",
    },
    {
      finish: "codex",
      name: "moves a quiet draining Codex root only after its exact native tree is idle",
    },
    {
      finish: "switch-root",
      name: "stops only the exact busy draining Codex root before an explicit account switch",
    },
    {
      finish: "switch-child",
      name: "stops the exact draining Codex tree with a live child before an explicit account switch",
    },
    { finish: "legacy", name: "keeps stale draining owners without desktop process evidence" },
    { finish: "fresh", name: "starts a new chat after a silent drain exit on first lookup" },
    { finish: "cached", name: "finds a replacement session after its cached owner exits" },
    { finish: "list", name: "unblocks session inventory after a silent drain exit" },
    { finish: "stream", name: "detaches an exited daemon in the background without another send" },
    { finish: "pending", name: "ignores an old inventory reply arriving after drain exit" },
  ] as const;
  for (const { finish, name } of handoffs) {
    const explicitSwitch = finish === "switch-root" || finish === "switch-child";
    const exerciseLiveHandoff = finish === "stop" || finish === "codex" || explicitSwitch;
    if (!exerciseLiveHandoff && process.platform === "win32") continue;
    it.effect(name, () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const outerScope = yield* Effect.scope;
        // The live handoff cases exercise real IPC on every host. Windows
        // listeners use per-test named pipes, whose names retire on close.
        // Only the POSIX cases below observe a socket file or native PID.
        const endpointPrefix =
          process.platform === "win32"
            ? "\\\\.\\pipe\\cafe-rps-" + randomUUID()
            : yield* fileSystem.makeTempDirectoryScoped({
                directory: "/tmp",
                prefix: "cafe-rps-",
              });
        const primaryId = "aaaaaaaaaaaaaaaa";
        const drainingId = "bbbbbbbbbbbbbbbb";
        const drainingPid = 1_234_567;
        const attested = !exerciseLiveHandoff && finish !== "legacy";
        const streamFinished = yield* Deferred.make<void>();
        const log = Logger.make<unknown, void>(({ message }) => {
          if (
            Array.isArray(message) &&
            message[0] === "draining provider daemon event stream completed"
          ) {
            Deferred.doneUnsafe(streamFinished, Effect.void);
          }
        });
        const heldReply = yield* Deferred.make<() => void>();
        let holdInventory = false;
        let processState: "present" | "unknown" | "exited" = "present";
        if (attested) {
          // The scope owns the observer until after the bridge fibers have joined.
          const observe = yield* Effect.acquireRelease(
            Effect.sync(() => vi.spyOn(process, "kill")),
            (spy) => Effect.sync(() => spy.mockRestore()),
          );
          observe.mockImplementation((pid, signal) => {
            if (pid !== drainingPid || signal !== 0) throw new Error("Unexpected process probe");
            if (processState === "present") return true;
            throw Object.assign(new Error("Synthetic process observation"), {
              code: processState === "exited" ? "ESRCH" : "EPERM",
            });
          });
        }
        const ipcEndpoint = (id: string) =>
          process.platform === "win32"
            ? endpointPrefix + "-" + id
            : path.join(endpointPrefix, "d-" + id + ".sock");
        const primarySocket = ipcEndpoint(primaryId);
        const drainingSocket = ipcEndpoint(drainingId);
        const token = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

        const threadPrimary = ThreadId.make("thread-rps-primary");
        const threadDrainBusy = ThreadId.make("thread-rps-drain-busy");
        const threadDrainIdle = ThreadId.make("thread-rps-drain-idle");
        const threadDrainOther = ThreadId.make("thread-rps-drain-other");
        const codexInstance = ProviderInstanceId.make("codex");
        const claudeInstance = ProviderInstanceId.make("claudeAgent");
        const claudeRuntimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000d20");
        const codexRuntimeId = SubagentRuntimeId.make("00000000-0000-4000-8000-000000000d22");
        const idleRequests: unknown[] = [];
        const switchPayloads: unknown[] = [];
        let codexChildActive = finish !== "switch-root";

        const primarySessions = new Map<ThreadId, ProviderSession>([
          [
            threadPrimary,
            {
              provider: ProviderDriverKind.make("codex"),
              providerInstanceId: codexInstance,
              status: "ready",
              runtimeMode: "full-access",
              threadId: threadPrimary,
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
            },
          ],
        ]);
        const drainingSessions = new Map<ThreadId, ProviderSession>([
          [
            threadDrainBusy,
            {
              provider: ProviderDriverKind.make("codex"),
              providerInstanceId: codexInstance,
              status: "running",
              runtimeMode: "full-access",
              threadId: threadDrainBusy,
              subagentRuntimeId: codexRuntimeId,
              activeTurnId: TurnId.make("turn-busy-1"),
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
            },
          ],
          [
            threadDrainIdle,
            {
              provider: ProviderDriverKind.make("claudeAgent"),
              providerInstanceId: claudeInstance,
              subagentRuntimeId: claudeRuntimeId,
              status: "ready",
              runtimeMode: "full-access",
              threadId: threadDrainIdle,
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
            },
          ],
          [
            threadDrainOther,
            {
              provider: ProviderDriverKind.make("claudeAgent"),
              providerInstanceId: claudeInstance,
              subagentRuntimeId: SubagentRuntimeId.make("00000000-0000-4000-8000-000000000d21"),
              status: "running",
              runtimeMode: "full-access",
              threadId: threadDrainOther,
              activeTurnId: TurnId.make("turn-other-1"),
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
            },
          ],
        ]);

        const primaryCalls: string[] = [];
        const drainingCalls: string[] = [];
        const callOrder: string[] = [];

        const makeFakeIpcDaemon = (kind: "primary" | "draining", socketPath: string) => {
          const sessions = kind === "primary" ? primarySessions : drainingSessions;
          const calls = kind === "primary" ? primaryCalls : drainingCalls;
          const server = http.createServer((request, response) => {
            if (request.headers.authorization !== `Bearer ${token}`) {
              response.writeHead(401);
              response.end();
              return;
            }
            const url = new URL(request.url ?? "/", "http://provider-daemon.local");
            if (url.pathname === PROVIDER_DAEMON_EVENTS_PATH && request.method === "GET") {
              response.writeHead(200, { "content-type": "application/x-ndjson" });
              return;
            }
            if (url.pathname === PROVIDER_DAEMON_HEALTH_PATH && request.method === "GET") {
              const health: ProviderDaemonHealth = {
                ok: true,
                mode: "provider-daemon",
                daemonId: kind === "primary" ? primaryId : drainingId,
                draining: kind === "draining",
                pid: kind === "primary" ? process.pid : drainingPid,
                ppid: process.ppid,
                version: "0.0.0-test",
                startedAt: "2026-01-01T00:00:00.000Z",
                activeSessionCount: sessions.size,
                configuredInstanceCount: 2,
                eventCursor: 0,
                transport: "ipc",
              };
              response.writeHead(200, { "content-type": "application/json" });
              response.end(JSON.stringify(health));
              return;
            }
            if (url.pathname === PROVIDER_DAEMON_RPC_PATH && request.method === "POST") {
              const chunks: Buffer[] = [];
              request.on("data", (chunk: Buffer) => chunks.push(chunk));
              request.on("end", () => {
                const rpcReq = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
                  readonly method: string;
                  readonly payload: Record<string, unknown>;
                };
                calls.push(rpcReq.method);
                callOrder.push(`${kind}:${rpcReq.method}`);
                if (
                  explicitSwitch &&
                  (rpcReq.method === "stopSession" || rpcReq.method === "startSession")
                )
                  switchPayloads.push(rpcReq.payload);
                let value: unknown = null;
                if (rpcReq.method === "listSessions") {
                  value = Array.from(sessions.values());
                } else if (rpcReq.method === "getSession") {
                  const tid = rpcReq.payload.threadId as ThreadId;
                  value = sessions.get(tid) ?? null;
                } else if (rpcReq.method === "startSession") {
                  const tid = rpcReq.payload.threadId as ThreadId;
                  const created: ProviderSession = {
                    provider: rpcReq.payload.provider as ProviderDriverKind,
                    providerInstanceId: rpcReq.payload.providerInstanceId as ProviderInstanceId,
                    status: "ready",
                    runtimeMode: "full-access",
                    threadId: tid,
                    createdAt: "2026-01-01T00:00:00.000Z",
                    updatedAt: "2026-01-01T00:00:00.000Z",
                  };
                  sessions.set(tid, created);
                  value = created;
                } else if (rpcReq.method === "sendTurn") {
                  value = {
                    threadId: rpcReq.payload.threadId,
                    turnId: TurnId.make(`turn-${kind}`),
                  };
                } else if (rpcReq.method === "reapIdleCodexSession") {
                  idleRequests.push(rpcReq);
                  const tid = rpcReq.payload.threadId as ThreadId;
                  const owner = sessions.get(tid);
                  value =
                    !codexChildActive &&
                    owner?.status === "ready" &&
                    owner.providerInstanceId === rpcReq.payload.providerInstanceId &&
                    owner.subagentRuntimeId === rpcReq.payload.runtimeId &&
                    sessions.delete(tid);
                } else if (rpcReq.method === "reapIdleClaudeSession") {
                  const tid = rpcReq.payload.threadId as ThreadId;
                  value = sessions.delete(tid);
                } else if (rpcReq.method === "stopSession") {
                  const tid = rpcReq.payload.threadId as ThreadId;
                  sessions.delete(tid);
                } else if (rpcReq.method === "restartProviderRuntime") {
                  const inst = rpcReq.payload.instanceId as ProviderInstanceId;
                  let stopped = 0;
                  for (const [tid, s] of sessions) {
                    if (s.providerInstanceId === inst) {
                      sessions.delete(tid);
                      stopped += 1;
                    }
                  }
                  value = {
                    provider: inst === claudeInstance ? "claudeAgent" : "codex",
                    instanceId: inst,
                    stoppedSessionCount: stopped,
                  };
                }
                response.writeHead(200, { "content-type": "application/json" });
                const payload = JSON.stringify({ ok: true, value });
                if (holdInventory && kind === "draining" && rpcReq.method === "listSessions") {
                  holdInventory = false;
                  Deferred.doneUnsafe(
                    heldReply,
                    Effect.succeed(() => response.end(payload)),
                  );
                  return;
                }
                response.end(payload);
              });
              return;
            }
            response.writeHead(404);
            response.end();
          });
          let closing: Promise<void> | undefined;
          const close = Effect.promise(
            () =>
              (closing ??= new Promise<void>((resolve) => {
                server.close(() => resolve());
                server.closeAllConnections();
              })),
          ).pipe(Effect.uninterruptible);
          return { server, socketPath, close };
        };

        const primaryDaemon = makeFakeIpcDaemon("primary", primarySocket);
        const drainingDaemon = makeFakeIpcDaemon("draining", drainingSocket);
        for (const entry of [primaryDaemon, drainingDaemon]) {
          yield* Scope.addFinalizer(outerScope, entry.close);
          yield* Effect.promise(
            () =>
              new Promise<void>((resolve, reject) => {
                entry.server.once("error", reject);
                entry.server.listen(entry.socketPath, resolve);
              }),
          ).pipe(Effect.uninterruptible);
        }

        const primaryConfig: ProviderDaemonClientConfig = {
          daemonId: primaryId,
          httpBaseUrl: "http://provider-daemon.local",
          transport: "ipc",
          socketPath: primarySocket,
          token,
        };
        const drainingConfig: DrainingProviderDaemonClientConfig = {
          daemonId: drainingId,
          ...(attested ? { drainingPid } : {}),
          httpBaseUrl: "http://provider-daemon.local",
          transport: "ipc",
          socketPath: drainingSocket,
          token,
        };

        const configLayer = Layer.effect(
          ServerConfig,
          Effect.gen(function* () {
            const base = yield* ServerConfig;
            return {
              ...base,
              providerDaemon: primaryConfig,
              drainingProviderDaemons: [drainingConfig],
            };
          }),
        ).pipe(
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "cafe-rps-config-" })),
        );

        const remoteLayer = RemoteProviderServiceLive.pipe(
          Layer.provide(configLayer),
          Layer.provideMerge(ProviderSessionRuntimeRepositoryLive),
          Layer.provide(SqlitePersistenceTest),
        );

        if (finish === "codex" || explicitSwitch) {
          return yield* Effect.gen(function* () {
            const provider = yield* ProviderService;
            yield* provider.startEventDelivery!;
            const repository = yield* ProviderSessionRuntimeRepository;
            const threadId = threadDrainBusy;
            const destination = ProviderInstanceId.make("codex-replacement");
            const start: ProviderSessionStartInput = {
              threadId,
              provider: ProviderDriverKind.make("codex"),
              providerInstanceId: destination,
              ...(explicitSwitch
                ? { modelSelection: { instanceId: destination, model: "gpt-5.4" } }
                : {}),
              runtimeMode: "full-access",
            };
            const quiet: ProviderSession = {
              threadId,
              provider: ProviderDriverKind.make("codex"),
              providerInstanceId: codexInstance,
              status: "ready",
              runtimeMode: "full-access",
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:01:00.000Z",
            };
            const lastSeenAt = "2026-01-01T00:02:00.000Z";
            const resumeCursor = explicitSwitch ? { threadId: "synthetic-original-history" } : null;
            yield* repository.upsert({
              threadId,
              providerName: "codex",
              providerInstanceId: codexInstance,
              adapterKey: "codex",
              runtimeMode: "full-access",
              status: "running",
              lastSeenAt,
              resumeCursor,
              runtimePayload: { subagentRuntimeId: codexRuntimeId },
            });
            if (explicitSwitch) {
              // The child case deliberately leaves the fake native idle check
              // refusing, even though its root has already become ready.
              const previous: ProviderSession = {
                ...(finish === "switch-root" ? drainingSessions.get(threadId)! : quiet),
                subagentRuntimeId: codexRuntimeId,
                resumeCursor,
              };
              const changed = { ...previous, subagentRuntimeId: claudeRuntimeId };
              // An identical runtime id cannot excuse a different driver or
              // account. For the runtime, require agreement among all three
              // witnesses: captured owner, live inventory and durable binding.
              for (const [captured, live] of [
                [{ ...previous, provider: ProviderDriverKind.make("claudeAgent") }, previous],
                [{ ...previous, providerInstanceId: claudeInstance }, previous],
                [changed, previous],
                [previous, changed],
                [changed, changed],
              ] as const) {
                drainingSessions.set(threadId, live);
                callOrder.length = 0;
                const refused = yield* provider
                  .startSession(threadId, start, captured)
                  .pipe(Effect.flip);
                assert.equal(refused._tag, "ProviderValidationError");
                assert.deepEqual(callOrder, ["draining:listSessions"]);
                assert.strictEqual(drainingSessions.get(threadId), live);
                assert.isFalse(primarySessions.has(threadId));
              }

              drainingSessions.set(threadId, previous);
              callOrder.length = 0;
              const moved = yield* provider.startSession(threadId, start, previous);
              assert.equal(moved.providerInstanceId, destination);
              assert.isFalse(drainingSessions.has(threadId));
              assert.isTrue(drainingSessions.has(threadDrainOther));
              assert.isFalse(provider.isSessionDraining?.(threadId));
              // Only the backend sees the previous owner. Its cursor and
              // session metadata must never reach the destination account.
              assert.deepEqual(switchPayloads, [{ threadId }, start]);
              const turn = yield* provider.sendTurn({
                threadId,
                input: "continue",
                attachments: [],
              });
              assert.equal(turn.turnId, TurnId.make("turn-primary"));
              assert.deepEqual(callOrder, [
                "draining:listSessions",
                "draining:stopSession",
                "primary:startSession",
                "primary:sendTurn",
              ]);
              return;
            }
            // Neither an old daemon without generation evidence nor a stale
            // inventory entry may retire the current owner or start a rival.
            for (const inventory of [
              quiet,
              { ...quiet, subagentRuntimeId: claudeRuntimeId },
              { ...quiet, subagentRuntimeId: codexRuntimeId, providerInstanceId: claudeInstance },
            ]) {
              drainingSessions.set(threadId, inventory);
              callOrder.length = 0;
              const refused = yield* provider.startSession(threadId, start).pipe(Effect.flip);
              assert.equal(refused._tag, "ProviderValidationError");
              assert.deepEqual(callOrder, ["draining:listSessions"]);
            }

            drainingSessions.set(threadId, { ...quiet, subagentRuntimeId: codexRuntimeId });
            callOrder.length = 0;
            const busy = yield* provider.startSession(threadId, start).pipe(Effect.flip);
            assert.equal(busy._tag, "ProviderValidationError");
            assert.deepEqual(callOrder, ["draining:listSessions", "draining:reapIdleCodexSession"]);
            const request = Schema.decodeUnknownSync(ProviderDaemonRpcRequest)(idleRequests[0]);
            assert.deepEqual(request.payload, {
              threadId,
              providerInstanceId: codexInstance,
              runtimeId: codexRuntimeId,
              observedLastSeenAt: lastSeenAt,
            });
            assert.isFalse(primarySessions.has(threadId));
            assert.equal(
              Option.getOrThrow(yield* provider.getSession!(threadId)).subagentRuntimeId,
              codexRuntimeId,
            );
            assert.equal(callOrder.at(-1), "draining:getSession");
            assert.isTrue(provider.isSessionDraining?.(threadId));

            // Only a new start after the child exits may transfer ownership.
            codexChildActive = false;
            callOrder.length = 0;
            const moved = yield* provider.startSession(threadId, start);
            assert.equal(moved.providerInstanceId, start.providerInstanceId);
            assert.isFalse(drainingSessions.has(threadId));
            assert.isFalse(provider.isSessionDraining?.(threadId));
            assert.deepEqual(callOrder, [
              "draining:listSessions",
              "draining:reapIdleCodexSession",
              "primary:startSession",
            ]);
            const turn = yield* provider.sendTurn({ threadId, input: "continue", attachments: [] });
            assert.equal(turn.turnId, TurnId.make("turn-primary"));
            assert.equal(callOrder.at(-1), "primary:sendTurn");
          }).pipe(Effect.provide(remoteLayer));
        }

        if (finish !== "stop") {
          return yield* Effect.gen(function* () {
            const provider = yield* ProviderService;
            yield* provider.startEventDelivery!;
            const fresh = ThreadId.make("thread-rps-after-drain");
            const cached = yield* provider.getSession!(threadDrainBusy);
            assert.equal(Option.getOrThrow(cached).activeTurnId, TurnId.make("turn-busy-1"));

            // A final inventory reply can still be in flight when the daemon
            // reaps its sessions and unlinks the listener without session.exited.
            if (finish === "pending") {
              holdInventory = true;
              const pending = yield* provider.listSessions().pipe(Effect.forkScoped);
              const release = yield* Deferred.await(heldReply);
              yield* Effect.gen(function* () {
                yield* Effect.promise(() => fs.unlink(drainingSocket));
                processState = "exited";
                assert.isTrue(Option.isNone(yield* provider.getSession!(fresh)));
              }).pipe(Effect.ensuring(Effect.sync(release)));
              const late = yield* Fiber.join(pending);
              assert.deepEqual(
                late.map((session) => session.threadId),
                [threadPrimary],
              );
            } else {
              drainingSessions.clear();
              yield* drainingDaemon.close;
              // Socket absence cannot disown a live, uncertain or unverified process.
              assert.isTrue(Exit.isFailure(yield* Effect.exit(provider.getSession!(fresh))));
              processState = "unknown";
              assert.isTrue(Exit.isFailure(yield* Effect.exit(provider.listSessions())));
              // A failed mutation must never be redirected to the primary.
              callOrder.length = 0;
              const refused = yield* Effect.exit(
                provider.sendTurn({
                  threadId: threadDrainBusy,
                  input: "cannot be replayed",
                  attachments: [],
                }),
              );
              assert.isTrue(Exit.isFailure(refused));
              assert.deepEqual(callOrder, []);
              processState = "exited";
              if (finish === "legacy") {
                assert.isTrue(
                  Exit.isFailure(yield* Effect.exit(provider.getSession!(threadDrainBusy))),
                );
                return;
              }
              callOrder.length = 0;
              if (finish === "stream") {
                // Only the subscription is active. Require it to observe the
                // exit by itself before any inventory call can help it.
                yield* Deferred.await(streamFinished);
                processState = "present";
              } else if (finish === "cached") {
                const replacement = {
                  ...Option.getOrThrow(cached),
                  activeTurnId: TurnId.make("replacement"),
                };
                primarySessions.set(threadDrainBusy, replacement);
                assert.deepEqual(
                  Option.getOrThrow(yield* provider.getSession!(threadDrainBusy)),
                  replacement,
                );
                assert.deepEqual(callOrder, ["primary:getSession"]);
              } else if (finish === "fresh") {
                assert.isTrue(Option.isNone(yield* provider.getSession!(fresh)));
                assert.deepEqual(callOrder, ["primary:getSession"]);
              }
            }
            const remaining = yield* provider.listSessions();
            assert.sameMembers(
              remaining.map((session) => session.threadId),
              finish === "cached" ? [threadPrimary, threadDrainBusy] : [threadPrimary],
            );
            callOrder.length = 0;
            yield* provider.startSession(fresh, {
              provider: ProviderDriverKind.make("codex"),
              providerInstanceId: codexInstance,
              threadId: fresh,
              cwd: "/tmp/project",
              runtimeMode: "full-access",
            });
            const turn = yield* provider.sendTurn({
              threadId: fresh,
              input: "first message",
              attachments: [],
            });
            assert.equal(turn.turnId, TurnId.make("turn-primary"));
            assert.deepEqual(callOrder, ["primary:startSession", "primary:sendTurn"]);
          }).pipe(
            Effect.provide(
              Layer.provide(remoteLayer, Logger.layer([log], { mergeWithExisting: false })),
            ),
          );
        }

        yield* Effect.gen(function* () {
          const provider = yield* ProviderService;
          yield* provider.startEventDelivery!;

          // 1. listSessions merges primary + draining sessions.
          const initialSessions = yield* provider.listSessions();
          assert.sameMembers(
            initialSessions.map((s) => s.threadId),
            [threadPrimary, threadDrainBusy, threadDrainIdle, threadDrainOther],
          );

          // 1b. getSession finds both hydrated and un-hydrated sessions on a non-retired draining daemon.
          callOrder.length = 0;
          assert.equal(
            Option.getOrUndefined(yield* provider.getSession!(threadDrainBusy))?.activeTurnId,
            TurnId.make("turn-busy-1"),
          );
          assert.deepEqual(callOrder, ["draining:getSession"]);

          const unhydratedDrainingThread = ThreadId.make("thread-rps-drain-unhydrated");
          drainingSessions.set(unhydratedDrainingThread, {
            provider: ProviderDriverKind.make("codex"),
            providerInstanceId: codexInstance,
            status: "running",
            activeTurnId: TurnId.make("turn-unhydrated"),
            runtimeMode: "full-access",
            threadId: unhydratedDrainingThread,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          });
          callOrder.length = 0;
          const foundUnhydrated = yield* provider.getSession!(unhydratedDrainingThread);
          assert.isTrue(Option.isSome(foundUnhydrated));
          assert.equal(
            Option.getOrThrow(foundUnhydrated).activeTurnId,
            TurnId.make("turn-unhydrated"),
          );
          assert.deepEqual(callOrder, ["primary:getSession", "draining:getSession"]);
          drainingSessions.delete(unhydratedDrainingThread);

          // A stale sweep reaches the draining owner, which now has work.
          // Refusal must preserve the route used by the next real turn.
          const target = {
            threadId: threadDrainBusy,
            providerInstanceId: codexInstance,
            runtimeId: codexRuntimeId,
            observedLastSeenAt: "2026-01-01T00:00:00.000Z",
          };
          callOrder.length = 0;
          assert.isFalse(yield* provider.reapIdleCodexSession!(target));
          assert.deepEqual(callOrder, ["draining:reapIdleCodexSession"]);
          const request = Schema.decodeUnknownSync(ProviderDaemonRpcRequest)(idleRequests[0]);
          assert.equal(request.method, "reapIdleCodexSession");
          assert.deepEqual(request.payload, target);
          assert.isTrue("commandId" in request && typeof request.commandId === "string");
          assert.deepEqual(providerDaemonRequestThreadIds(request), [threadDrainBusy]);

          // 2. Active draining thread routes sendTurn to draining daemon; new start goes to primary.
          callOrder.length = 0;
          const busyTurn = yield* provider.sendTurn({
            threadId: threadDrainBusy,
            input: "continue draining",
            attachments: [],
          });
          assert.equal(busyTurn.turnId, TurnId.make("turn-draining"));
          assert.deepEqual(callOrder, ["draining:sendTurn"]);

          const freshThread = ThreadId.make("thread-rps-fresh");
          callOrder.length = 0;
          yield* provider.startSession(freshThread, {
            provider: ProviderDriverKind.make("codex"),
            providerInstanceId: codexInstance,
            threadId: freshThread,
            cwd: "/tmp/project",
            runtimeMode: "full-access",
          });
          assert.deepEqual(callOrder, ["primary:startSession"]);

          // 3. startSession for an idle session on draining reaps draining first, then starts on primary.
          callOrder.length = 0;
          yield* provider.startSession(threadDrainIdle, {
            provider: ProviderDriverKind.make("claudeAgent"),
            providerInstanceId: claudeInstance,
            threadId: threadDrainIdle,
            cwd: "/tmp/project",
            runtimeMode: "full-access",
          });
          assert.equal(callOrder[0], "draining:listSessions");
          assert.equal(callOrder[1], "draining:reapIdleClaudeSession");
          assert.equal(callOrder[2], "primary:startSession");

          // 4. restartProviderRuntime(codex) stops codex on both while keeping claude on draining.
          const restarted = yield* provider.restartProviderRuntime({ instanceId: codexInstance });
          assert.equal(restarted.stoppedSessionCount, 3);
          callOrder.length = 0;
          const otherTurn = yield* provider.sendTurn({
            threadId: threadDrainOther,
            input: "still owned by draining claude",
            attachments: [],
          });
          assert.equal(otherTurn.turnId, TurnId.make("turn-draining"));
          assert.deepEqual(callOrder, ["draining:sendTurn"]);

          // 5. Legacy clean disconnect after explicit Stop still detaches.
          yield* provider.stopSession({ threadId: threadDrainOther });
          yield* drainingDaemon.close;
          const remaining = yield* provider.listSessions();
          assert.sameMembers(
            remaining.map((session) => session.threadId),
            [threadDrainIdle],
          );
        }).pipe(Effect.provide(remoteLayer));
      }).pipe(Effect.scoped, TestClock.withLive, Effect.provide(NodeServices.layer)),
    );
  }

  it.effect("leaves unread daemon events in the journal until the durable consumer is ready", () =>
    Effect.gen(function* () {
      const token = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
      const eventCount = 40;
      const journal = Array.from({ length: eventCount }, (_, index) => ({
        cursor: index + 1,
        emittedAt: "2026-01-01T00:00:00.000Z",
        event: {
          type: "runtime.warning",
          eventId: `event-unread-${index + 1}`,
          provider: "codex",
          threadId: "thread-unread",
          createdAt: "2026-01-01T00:00:00.000Z",
          payload: { message: "unread" },
        },
      }));
      const eventRequests: Array<string | null> = [];
      const server = yield* Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<http.Server>((resolve, reject) => {
              const listener = http.createServer((request, response) => {
                const url = new URL(request.url ?? "/", "http://127.0.0.1");
                if (request.headers.authorization !== `Bearer ${token}`) {
                  response.writeHead(401).end();
                } else if (url.pathname === PROVIDER_DAEMON_EVENTS_PATH) {
                  const after = Number(url.searchParams.get("after"));
                  eventRequests.push(url.searchParams.get("after"));
                  // Like the real journal, replay then stay open for live events.
                  response.writeHead(200, { "content-type": "application/x-ndjson" });
                  for (const record of journal) {
                    if (record.cursor > after) response.write(`${JSON.stringify(record)}\n`);
                  }
                } else {
                  response.writeHead(404).end();
                }
              });
              listener.once("error", reject);
              listener.listen(0, "127.0.0.1", () => resolve(listener));
            }),
        ),
        (listener) =>
          Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                listener.close(() => resolve());
                listener.closeAllConnections();
              }),
          ),
      );
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("Expected a TCP port");
      const providerDaemon: ProviderDaemonClientConfig = {
        daemonId: "cccccccccccccccc",
        httpBaseUrl: `http://127.0.0.1:${address.port}`,
        token,
      };
      const configLayer = Layer.effect(
        ServerConfig,
        Effect.map(ServerConfig, (base) => ({ ...base, providerDaemon })),
      ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "cafe-rps-unread-" })));

      yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        // Usage and notification consumers attach with their layers, long before
        // ingestion has hydrated. Their presence must not count as delivery.
        const auxiliary: string[] = [];
        yield* Stream.runForEach(provider.streamEvents, (event) =>
          Effect.sync(() => auxiliary.push(event.eventId)),
        ).pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Effect.sleep("300 millis");
        assert.deepEqual(eventRequests, []);

        const recorded = yield* Stream.runCollect(
          provider.streamEvents.pipe(Stream.take(eventCount)),
        ).pipe(Effect.forkScoped({ startImmediately: true }));
        yield* provider.startEventDelivery!;
        const events = yield* Fiber.join(recorded).pipe(Effect.timeout("10 seconds"));
        assert.deepEqual(
          events.map((event) => readProviderDaemonRuntimeEventCursor(event)),
          journal.map((record) => record.cursor),
        );
        assert.deepEqual(eventRequests, ["0"]);
        assert.isAbove(auxiliary.length, 0);
      }).pipe(
        Effect.provide(
          RemoteProviderServiceLive.pipe(
            Layer.provide(configLayer),
            Layer.provide(SqlitePersistenceTest),
          ),
        ),
      );
    }).pipe(Effect.scoped, TestClock.withLive, Effect.provide(NodeServices.layer)),
  );

  it("attaches a non-enumerable provider daemon cursor to runtime events", () => {
    const event: ProviderRuntimeEvent = {
      type: "runtime.warning",
      eventId: EventId.make("event-cursor-test"),
      provider: ProviderDriverKind.make("codex"),
      threadId: ThreadId.make("thread-cursor-test"),
      createdAt: "2026-01-01T00:00:00.000Z",
      payload: {
        message: "warning",
      },
    };
    const withCursor = attachProviderDaemonRuntimeEventCursor(event, 42);

    assert.equal(readProviderDaemonRuntimeEventCursor(withCursor), 42);
    assert.isFalse(JSON.stringify(withCursor).includes("cafecodeProviderDaemonCursor"));
  });

  it("rewinds persisted cursors by a bounded replay overlap", () => {
    assert.equal(rewindProviderDaemonCursorForReplay(2_500, 1_000), 1_500);
    assert.equal(rewindProviderDaemonCursorForReplay(20, 1_000), 0);
    assert.equal(rewindProviderDaemonCursorForReplay(Number.NaN, 1_000), 0);
  });
});
