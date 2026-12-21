import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";

import {
  ServerProvider,
  ServerProviderAccountRateLimitSnapshot,
  ServerProviderSandbox,
  ServerProviderUpdateDiagnostics,
  ServerRuntimeLayerDiagnosticsResult,
} from "./server.ts";
import { UsageStatsGetResult } from "./usageStats.ts";

const decodeServerProvider = Schema.decodeUnknownSync(ServerProvider);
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

  it("decodes lightweight runtime layer diagnostics and rejects malformed error entries", () => {
    const valid = {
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
    };
    const parsed = decodeRuntimeLayerDiagnostics(valid);

    expect(parsed.orchestrator.projectionLag).toBe(2);
    expect(parsed.orchestrator.providerRuntimeIngestion.lag).toBe(1);
    expect(parsed.providerDaemon.reachable).toBe(true);
    expect(parsed.providerPipeline?.subscriptions.activeThreadSubscribers).toBe(2);
    expect(JSON.stringify(parsed.providerPipeline)).not.toContain(PIPELINE_SENTINEL);
    expect(() =>
      decodeRuntimeLayerDiagnostics({ ...valid, errors: [{ source: "", message: "bad" }] }),
    ).toThrow();
  });

  it("validates provider update diagnostic bounds and strips unknown content-bearing fields", () => {
    const decode = Schema.decodeUnknownSync(ServerProviderUpdateDiagnostics);
    const valid = {
      phase: "command",
      category: "command_failed",
      exitCode: 1,
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      outputTruncated: false,
    } as const;
    for (const exitCode of [-2147483648, 4294967295, null]) {
      expect(decode({ ...valid, exitCode }).exitCode).toBe(exitCode);
    }
    for (const exitCode of [Number.NaN, 0.5, -2147483649, 4294967296]) {
      expect(() => decode({ ...valid, exitCode })).toThrow();
    }
    expect(() => decode({ ...valid, phase: "raw /private/path" })).toThrow();
    expect(() => decode({ ...valid, category: "provider said secret" })).toThrow();
    expect(
      decode({
        ...valid,
        output: "PRIVATE_OUTPUT",
        command: "/private/command",
        environment: { TOKEN: "SECRET" },
      }),
    ).toEqual(valid);
  });

  it("decodes legacy aggregate UsageStatsGetResult and enforces numeric/length bounds", () => {
    const decode = Schema.decodeUnknownSync(UsageStatsGetResult);
    const decoded = decode({
      totals: { generatingMs: 10, outputTokens: 20, userMessages: 1 },
      today: { day: "2026-07-21", generatingMs: 10, outputTokens: 20, userMessages: 1 },
      activeSessionCount: 0,
      collectionEnabled: true,
      asOfMs: 100,
      days: [],
    });
    expect(decoded.tokenBreakdown).toEqual([]);
    expect(decoded.tokenBreakdownDays).toBeUndefined();
    expect(decoded.modelGeneratingTime).toBeUndefined();
    const withModelTime = {
      ...decoded,
      modelGeneratingTime: {
        startedAt: "2026-10-02T00:00:00.000Z",
        totals: [{ provider: "codex", model: "unknown", generatingMs: 100 }],
        days: [{ day: "2026-10-02", provider: "codex", model: "unknown", generatingMs: 100 }],
      },
    };
    for (const invalidTotal of [
      { provider: "codex", model: "x".repeat(257), generatingMs: 100 },
      { provider: "codex", model: "unknown", generatingMs: -1 },
      { provider: "codex", model: "unknown", generatingMs: Number.MAX_SAFE_INTEGER + 1 },
    ]) {
      expect(() =>
        decode({
          ...withModelTime,
          modelGeneratingTime: { ...withModelTime.modelGeneratingTime, totals: [invalidTotal] },
        }),
      ).toThrow();
    }
  });
});
