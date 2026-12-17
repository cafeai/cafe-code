import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";

import {
  ServerProvider,
  ServerProviderAccountRateLimitSnapshot,
  ServerProviderSandbox,
  ServerRuntimeLayerDiagnosticsResult,
} from "./server.ts";

const decodeServerProvider = Schema.decodeUnknownSync(ServerProvider);
const encodeServerProvider = Schema.encodeSync(ServerProvider);
const decodeRuntimeLayerDiagnostics = Schema.decodeUnknownSync(ServerRuntimeLayerDiagnosticsResult);
const PIPELINE_SENTINEL = "SECRET_PROMPT_MUST_NOT_SURVIVE";

function providerPipelineFixture() {
  return {
    eventLoop: {
      sampleIntervalMs: 100,
      retainedSampleCount: 10,
      currentLagMs: 1,
      p50LagMs: 1,
      p95LagMs: 4,
      p99LagMs: 8,
      maxLagMs: 9,
      prompt: PIPELINE_SENTINEL,
    },
    compaction: {
      compactedEventCount: 3,
      historicalRepairCount: 1,
      quarantinedRowCount: 0,
      originalBytes: 3_000_000,
      canonicalBytes: 300_000,
      largestCanonicalBytes: 100_000,
    },
    daemonStream: {
      activeStreamCount: 1,
      replayPageCount: 2,
      replayRecordCount: 20,
      replayBytes: 20_000,
      drainWaitCount: 1,
      queuedLiveRecords: 0,
      queuedLiveBytes: 0,
      laggingDisconnectCount: 0,
    },
    backendBridge: {
      pendingBytes: 0,
      largestLineBytes: 10_000,
      pauseCount: 2,
      pausedMs: 4,
      decodedRecordCount: 20,
      decodeFailureCount: 0,
      acceptedRecordCount: 20,
    },
    subscriptions: {
      cursor: 20,
      replayRingEvents: 20,
      replayRingBytes: 20_000,
      activeShellSubscribers: 1,
      activeThreadSubscribers: 2,
      durableTailReadCount: 3,
      durableEventCount: 20,
      catchupReadCount: 0,
      slowSubscriberCloseCount: 0,
      coalescedEventCount: 5,
    },
    webSocket: {
      activeBulkFrames: 1,
      activeBulkBytes: 2_000,
      largestFrameBytes: 10_000,
      serializationTimeMs: 5,
      overloadCloseCount: 0,
      connectionOpenCount: 1,
    },
  };
}

describe("ServerProvider", () => {
  it("defaults capability arrays when decoding provider snapshots", () => {
    const parsed = decodeServerProvider({
      instanceId: "codex",
      driver: "codex",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: {
        status: "authenticated",
      },
      checkedAt: "2026-04-10T00:00:00.000Z",
      models: [],
    });

    expect(parsed.slashCommands).toEqual([]);
    expect(parsed.skills).toEqual([]);
    expect(parsed.sandbox).toBeUndefined();
    expect(parsed.probeDiagnostics).toBeUndefined();
    expect(parsed.versionAdvisory).toBeUndefined();
    expect(parsed.updateState).toBeUndefined();
    expect(parsed.codexModelCatalogSource).toBeUndefined();
    expect(parsed.runtimeCapabilities).toBeUndefined();
  });

  it("round-trips optional runtimeCapabilities.cafeSecrets without backfilling legacy snapshots", () => {
    const base = {
      instanceId: "gemini",
      driver: "gemini",
      enabled: true,
      installed: true,
      version: "1.5.28",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-04-10T00:00:00.000Z",
      models: [],
    };
    const omitted = decodeServerProvider(base);
    expect(omitted.runtimeCapabilities).toBeUndefined();
    expect(decodeServerProvider(encodeServerProvider(omitted)).runtimeCapabilities).toBeUndefined();

    for (const cafeSecrets of [true, false] as const) {
      const parsed = decodeServerProvider({
        ...base,
        runtimeCapabilities: { liveSteer: "supported", threadGoals: "unsupported", cafeSecrets },
      });
      expect(parsed.runtimeCapabilities?.cafeSecrets).toBe(cafeSecrets);
      expect(
        decodeServerProvider(encodeServerProvider(parsed)).runtimeCapabilities?.cafeSecrets,
      ).toBe(cafeSecrets);
    }
  });

  it("round-trips only bounded native Claude expiry advisory metadata without changing authentication", () => {
    const advisory = {
      source: "native-result",
      expiresAt: "2026-11-10T00:00:00.000Z",
      observedAt: "2026-11-04T00:00:00.000Z",
    };
    const native = {
      instanceId: "claude-owned",
      driver: "claudeAgent",
      enabled: true,
      installed: true,
      version: "2.1.318",
      status: "ready",
      auth: {
        status: "authenticated",
        credentialExpiry: { ...advisory, token: PIPELINE_SENTINEL },
      },
      checkedAt: advisory.observedAt,
      models: [],
    };
    const parsed = decodeServerProvider(native);
    expect(parsed).toHaveProperty("auth.credentialExpiry", advisory);
    expect(parsed.auth.status).toBe("authenticated");
    expect(parsed.status).toBe("ready");
    expect(JSON.stringify(parsed)).not.toContain(PIPELINE_SENTINEL);
    expect(decodeServerProvider(Schema.encodeSync(ServerProvider)(parsed))).toHaveProperty(
      "auth.credentialExpiry",
      advisory,
    );
    const { credentialExpiry: _advisory, ...legacyAuth } = native.auth;
    expect(decodeServerProvider({ ...native, auth: legacyAuth }).auth).not.toHaveProperty(
      "credentialExpiry",
    );
    for (const invalid of [
      { ...advisory, source: "stored-token" },
      { ...advisory, expiresAt: "2026-02-30T00:00:00.000Z" },
      { ...advisory, observedAt: "private credential output" },
      { ...advisory, expiresAt: "x".repeat(10_000) },
      { ...advisory, expiresAt: 1_800_000_000 },
      null,
    ])
      expect(() =>
        decodeServerProvider({ ...native, auth: { ...native.auth, credentialExpiry: invalid } }),
      ).toThrow();
  });

  it("round-trips only finite catalogue provenance without backfilling legacy snapshots", () => {
    const legacy = {
      instanceId: "codex",
      driver: "codex",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-04-10T00:00:00.000Z",
      models: [],
    };
    const encode = Schema.encodeSync(ServerProvider);
    expect(decodeServerProvider(encode(decodeServerProvider(legacy)))).not.toHaveProperty(
      "codexModelCatalogSource",
    );
    for (const codexModelCatalogSource of ["fallback", "native"] as const) {
      const parsed = decodeServerProvider({ ...legacy, codexModelCatalogSource });
      expect(decodeServerProvider(encode(parsed)).codexModelCatalogSource).toBe(
        codexModelCatalogSource,
      );
      expect(parsed.models).toEqual([]);
    }
    for (const codexModelCatalogSource of [null, "assumed-native", { source: "native" }, 1]) {
      expect(() => decodeServerProvider({ ...legacy, codexModelCatalogSource })).toThrow();
    }
  });

  it("keeps sandbox qualification separate from provider readiness and strips raw diagnostics", () => {
    const parsed = decodeServerProvider({
      instanceId: "grok",
      driver: "grok",
      enabled: true,
      installed: true,
      version: "1.0.34",
      status: "error",
      auth: { status: "unknown" },
      checkedAt: "2026-04-10T00:00:00.000Z",
      models: [],
      sandbox: {
        status: "unavailable",
        reason: "container-socket-symlink",
        stderr: "SECRET provider stderr",
        socketPath: "/private/user/container.sock",
      },
    });
    expect(parsed.sandbox).toEqual({
      status: "unavailable",
      reason: "container-socket-symlink",
    });
    expect(JSON.stringify(parsed)).not.toContain("SECRET");
    expect(JSON.stringify(parsed)).not.toContain("/private/");

    const decodeSandbox = Schema.decodeUnknownSync(ServerProviderSandbox);
    for (const status of ["available", "unavailable", "not-checked"]) {
      expect(decodeSandbox({ status })).toEqual({ status });
    }
    expect(() => decodeSandbox({ status: "assumed-available" })).toThrow();
    expect(() =>
      decodeSandbox({ status: "unavailable", reason: "SECRET provider stderr" }),
    ).toThrow();
  });

  it("decodes bounded provider probe diagnostics without retaining unknown sensitive fields", () => {
    const parsed = decodeServerProvider({
      instanceId: "codex",
      driver: "codex",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-04-10T00:00:00.000Z",
      models: [],
      probeDiagnostics: {
        attemptCount: 7,
        consecutiveInconclusiveCount: 1,
        lastOutcome: "inconclusive",
        lastStartedAt: "2026-04-10T00:00:00.000Z",
        lastFinishedAt: "2026-04-10T00:00:04.000Z",
        lastDurationMs: 4_000,
        periodicIntervalMs: 300_000,
        periodicPhaseOffsetMs: 42_000,
        nextScheduledAt: "2026-04-10T00:05:42.000Z",
        rawOutput: "SECRET CLI OUTPUT",
        commandPath: "/private/provider/home/codex",
      },
      probePhases: [
        {
          phase: "prepare-runtime-home",
          outcome: "success",
          durationMs: 42,
          command: "SECRET PHASE COMMAND",
        },
        {
          phase: "version",
          outcome: "timeout",
          durationMs: 5_001,
          output: "SECRET PHASE OUTPUT",
        },
      ],
    });

    expect(parsed.probeDiagnostics).toEqual({
      attemptCount: 7,
      consecutiveInconclusiveCount: 1,
      lastOutcome: "inconclusive",
      lastStartedAt: "2026-04-10T00:00:00.000Z",
      lastFinishedAt: "2026-04-10T00:00:04.000Z",
      lastDurationMs: 4_000,
      periodicIntervalMs: 300_000,
      periodicPhaseOffsetMs: 42_000,
      nextScheduledAt: "2026-04-10T00:05:42.000Z",
    });
    expect(parsed.probePhases).toEqual([
      { phase: "prepare-runtime-home", outcome: "success", durationMs: 42 },
      { phase: "version", outcome: "timeout", durationMs: 5_001 },
    ]);
    expect(JSON.stringify(parsed)).not.toContain("SECRET CLI OUTPUT");
    expect(JSON.stringify(parsed)).not.toContain("/private/provider/home/codex");
    expect(JSON.stringify(parsed)).not.toContain("SECRET PHASE");
  });

  it("defaults one-click update support when decoding older advisory snapshots", () => {
    const parsed = decodeServerProvider({
      instanceId: "codex",
      driver: "codex",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: {
        status: "authenticated",
      },
      checkedAt: "2026-04-10T00:00:00.000Z",
      models: [],
      versionAdvisory: {
        status: "behind_latest",
        currentVersion: "1.0.0",
        latestVersion: "1.0.1",
        updateCommand: "npm install -g @openai/codex@latest",
        checkedAt: "2026-04-10T00:00:00.000Z",
        message: "Update available.",
      },
    });

    expect(parsed.versionAdvisory?.canUpdate).toBe(false);
  });

  it("decodes continuation group metadata", () => {
    const parsed = decodeServerProvider({
      instanceId: "codex_personal",
      driver: "codex",
      continuation: { groupKey: "codex:home:/Users/julius/.codex" },
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: {
        status: "authenticated",
      },
      checkedAt: "2026-04-10T00:00:00.000Z",
      models: [],
    });

    expect(parsed.continuation?.groupKey).toBe("codex:home:/Users/julius/.codex");
  });

  it("decodes optional Codex account rate limit snapshots", () => {
    const parsed = decodeServerProvider({
      instanceId: "codex",
      driver: "codex",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: {
        status: "authenticated",
        type: "chatgpt",
      },
      checkedAt: "2026-04-10T00:00:00.000Z",
      models: [],
      accountRateLimits: {
        checkedAt: "2026-04-10T00:00:00.000Z",
        rateLimitResetCredits: {
          availableCount: 2,
          credits: [
            {
              id: "credit-1",
              resetType: "codexRateLimits",
              status: "available",
              grantedAt: 1_780_000_100,
              expiresAt: 1_780_100_100,
              title: "Rate limit reset",
              description: "Reset primary and secondary Codex usage windows.",
            },
          ],
        },
        rateLimits: {
          limitId: "codex",
          normalModelSlug: "gpt-6-astra",
          planType: "pro",
          primary: {
            usedPercent: 42.5,
            windowDurationMins: 300,
            resetsAt: 1_780_000_000,
          },
          secondary: {
            usedPercent: 84,
            windowDurationMins: 10_080,
            resetsAt: 1_780_100_000,
          },
        },
        rateLimitsByLimitId: {
          codex: {
            limitId: "codex",
            normalModelSlug: "gpt-6-astra",
            primary: {
              usedPercent: 42.5,
            },
          },
          reserve: {
            limitId: "reserve",
            normalModelSlug: null,
            primary: { usedPercent: 0 },
            credits: { hasCredits: false, unlimited: false, balance: "0" },
            rateLimitReachedType: "rate_limit_reached",
          },
        },
      },
    });

    expect(parsed.accountRateLimits?.rateLimits.primary?.windowDurationMins).toBe(300);
    expect(parsed.accountRateLimits?.rateLimits.normalModelSlug).toBe("gpt-6-astra");
    expect(parsed.accountRateLimits?.rateLimitsByLimitId?.reserve).toEqual({
      limitId: "reserve",
      normalModelSlug: null,
      primary: { usedPercent: 0 },
      credits: { hasCredits: false, unlimited: false, balance: "0" },
      rateLimitReachedType: "rate_limit_reached",
    });
    expect(parsed.accountRateLimits?.rateLimitsByLimitId?.codex?.primary?.usedPercent).toBe(42.5);
    expect(parsed.accountRateLimits?.rateLimitResetCredits?.availableCount).toBe(2);
    expect(parsed.accountRateLimits?.rateLimitResetCredits?.credits?.[0]?.id).toBe("credit-1");
  });

  it("keeps quota model aliases optional, nullable and string-validated on the wire", () => {
    const decode = Schema.decodeUnknownSync(ServerProviderAccountRateLimitSnapshot);
    const encode = Schema.encodeSync(ServerProviderAccountRateLimitSnapshot);
    for (const snapshot of [{}, { normalModelSlug: null }, { normalModelSlug: "gpt-5.6-luna" }]) {
      expect(encode(decode(snapshot))).toEqual(snapshot);
    }
    for (const normalModelSlug of ["", "  ", 42, [], {}]) {
      expect(() => decode({ normalModelSlug })).toThrow();
    }
  });

  it("decodes lightweight runtime layer diagnostics", () => {
    const parsed = decodeRuntimeLayerDiagnostics({
      readAt: "2026-05-26T00:00:00.000Z",
      platform: "darwin",
      windowMs: 300_000,
      bucketMs: 30_000,
      collectionSource: "server-runtime",
      partialFailure: false,
      runtimeLayers: [
        {
          role: "backend",
          status: "online",
          pid: 100,
          rssBytes: 1024,
          cpuPercent: 1.5,
          uptimeLabel: "00:10",
          lastEventAt: "2026-05-26T00:00:00.000Z",
          notes: ["Main backend process."],
        },
      ],
      orchestrator: {
        latestEventSequence: 10,
        projectionSequence: 8,
        projectionLag: 2,
        commandQueueDepth: 1,
        acceptedCommandCount: 4,
        rejectedCommandCount: 0,
        failedCommandCount: 1,
        projectCount: 2,
        threadCount: 3,
        pendingTurnCount: 0,
        runningTurnCount: 1,
        activeTurnCount: 1,
        recentEventTypeCounts: [
          {
            eventType: "thread.message-sent",
            actorKind: "provider",
            count: 2,
            lastSeenAt: "2026-05-26T00:00:00.000Z",
          },
        ],
        projectorCursors: [
          {
            projector: "thread-detail",
            cursor: 8,
            lag: 2,
            updatedAt: "2026-05-26T00:00:00.000Z",
            status: "degraded",
          },
        ],
        providerRuntimeIngestion: {
          cursor: 9,
          daemonEventCursor: 10,
          lag: 1,
          updatedAt: "2026-05-26T00:00:00.000Z",
          lastDaemonEventAt: "2026-05-26T00:00:00.000Z",
          status: "degraded",
        },
        staleStateFlags: [
          {
            kind: "terminal-streaming-message",
            count: 1,
            severity: "warning",
            message: "Assistant messages are still marked streaming.",
          },
        ],
      },
      subprocesses: [
        {
          role: "provider-daemon",
          ownerKind: "daemon-marker",
          pid: 300,
          ppid: 1,
          status: "S",
          cpuPercent: 2,
          rssBytes: 2048,
          elapsed: "00:05",
          commandLabel: "node",
          sanitizedCommand: "node daemon.mjs",
          depth: 0,
          childPids: [],
          attribution: "daemon health PID",
          lastSeenAt: "2026-05-26T00:00:00.000Z",
          notes: [],
        },
      ],
      providerDaemon: {
        available: true,
        reachable: true,
        status: "online",
        pid: 300,
        ppid: 1,
        mode: "provider-daemon",
        transport: "loopback-tcp",
        healthLatencyMs: 4,
        startedAt: "2026-05-26T00:00:00.000Z",
        activeSessionCount: 1,
        activeStreamCount: 0,
        retainedEventCount: 5,
        eventCursor: 11,
        leaseCount: 1,
        commandCount: 3,
        runningCommandCount: 0,
        completedCommandCount: 3,
        failedCommandCount: 0,
        totalRpcCount: 6,
        failedRpcCount: 0,
        maxRpcDurationMs: 12,
        meanRpcDurationMs: 3,
        sqliteBusyTimeoutMs: 5000,
        recentCommands: [
          {
            status: "completed",
            method: "sendTurn",
            durationMs: 11,
            updatedAt: "2026-05-26T00:00:00.000Z",
            error: null,
          },
        ],
        runtimeEventSummaries: [
          {
            eventType: "provider.delta",
            count: 4,
            lastSeenAt: "2026-05-26T00:00:00.000Z",
          },
        ],
        error: null,
      },
      providerSupervisor: {
        configured: true,
        reachable: false,
        status: "degraded",
        pid: null,
        ppid: null,
        transport: null,
        healthLatencyMs: null,
        activeSessionCount: 0,
        activeStreamCount: 0,
        retainedEventCount: 0,
        commandCount: 0,
        runningCommandCount: 0,
        completedCommandCount: 0,
        failedCommandCount: 0,
        sessionCounts: {
          unavailable: 1,
        },
        error: "Provider supervisor is unavailable.",
      },
      providerPipeline: providerPipelineFixture(),
      resources: {
        sampleIntervalMs: 0,
        retainedSampleCount: 1,
        buckets: [
          {
            role: "provider-daemon",
            startedAt: "2026-05-26T00:00:00.000Z",
            endedAt: "2026-05-26T00:00:30.000Z",
            maxRssBytes: 2048,
            maxCpuPercent: 2,
            sampleCount: 1,
          },
        ],
        processes: [
          {
            processKey: "provider-daemon:300:node",
            role: "provider-daemon",
            pid: 300,
            currentRssBytes: 2048,
            maxRssBytes: 2048,
            currentCpuPercent: 2,
            avgCpuPercent: 2,
            maxCpuPercent: 2,
            sampleCount: 1,
            lastSeenAt: "2026-05-26T00:00:00.000Z",
          },
        ],
      },
      errors: [],
    });

    expect(parsed.orchestrator.projectionLag).toBe(2);
    expect(parsed.orchestrator.providerRuntimeIngestion.lag).toBe(1);
    expect(parsed.providerDaemon.reachable).toBe(true);
    expect(parsed.providerPipeline?.subscriptions.activeThreadSubscribers).toBe(2);
    expect(JSON.stringify(parsed.providerPipeline)).not.toContain(PIPELINE_SENTINEL);
  });

  it("rejects malformed runtime layer diagnostics", () => {
    expect(() =>
      decodeRuntimeLayerDiagnostics({
        readAt: "2026-05-26T00:00:00.000Z",
        platform: "darwin",
        windowMs: 0,
        bucketMs: 0,
        collectionSource: "server-runtime",
        partialFailure: true,
        runtimeLayers: [],
        orchestrator: {
          latestEventSequence: 0,
          projectionSequence: 0,
          projectionLag: 0,
          commandQueueDepth: 0,
          acceptedCommandCount: 0,
          rejectedCommandCount: 0,
          failedCommandCount: 0,
          projectCount: 0,
          threadCount: 0,
          pendingTurnCount: 0,
          runningTurnCount: 0,
          activeTurnCount: 0,
          recentEventTypeCounts: [],
          projectorCursors: [],
          providerRuntimeIngestion: {
            cursor: 0,
            daemonEventCursor: 0,
            lag: 0,
            updatedAt: null,
            lastDaemonEventAt: null,
            status: "online",
          },
          staleStateFlags: [],
        },
        subprocesses: [],
        providerDaemon: {
          available: false,
          reachable: false,
          status: "offline",
          pid: null,
          ppid: null,
          mode: null,
          transport: null,
          healthLatencyMs: null,
          startedAt: null,
          activeSessionCount: 0,
          activeStreamCount: 0,
          retainedEventCount: 0,
          eventCursor: 0,
          leaseCount: 0,
          commandCount: 0,
          runningCommandCount: 0,
          completedCommandCount: 0,
          failedCommandCount: 0,
          totalRpcCount: 0,
          failedRpcCount: 0,
          maxRpcDurationMs: 0,
          meanRpcDurationMs: null,
          sqliteBusyTimeoutMs: null,
          recentCommands: [],
          runtimeEventSummaries: [],
          error: null,
        },
        providerSupervisor: {
          configured: false,
          reachable: false,
          status: "offline",
          pid: null,
          ppid: null,
          transport: null,
          healthLatencyMs: null,
          activeSessionCount: 0,
          activeStreamCount: 0,
          retainedEventCount: 0,
          commandCount: 0,
          runningCommandCount: 0,
          completedCommandCount: 0,
          failedCommandCount: 0,
          sessionCounts: {},
          error: null,
        },
        resources: {
          sampleIntervalMs: 0,
          retainedSampleCount: 0,
          buckets: [],
          processes: [],
        },
        errors: [{ source: "", message: "bad" }],
      }),
    ).toThrow();
  });
});
