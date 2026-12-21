import { afterEach, describe, expect, it } from "vitest";

import {
  __dictationDiagnosticsTestApi,
  beginDictationDiagnosticOperation,
  getDictationDiagnosticSnapshot,
  readSafeOpenAiRequestId,
  readSafeOpenAiResponseHeaders,
} from "./diagnostics";

afterEach(() => {
  __dictationDiagnosticsTestApi.reset();
});

describe("dictation diagnostics", () => {
  it.each([
    ["req_abc-123", "req_abc-123"],
    [`req_${"x".repeat(124)}`, `req_${"x".repeat(124)}`],
    ["", null],
    ["req_", null],
    ["safe_token_without_req_prefix", null],
    ["req unsafe", null],
    ["req_unsafe\nAuthorization", null],
    [`req_${"x".repeat(125)}`, null],
  ])("bounds and validates an OpenAI request id", (value, expected) => {
    expect(readSafeOpenAiRequestId({ get: () => value })).toBe(expected);
  });

  it("extracts only bounded response-header metadata", () => {
    const headers = new Headers({
      "content-length": "321",
      "content-type": "application/problem+json; private=provider-body-secret",
      "openai-processing-ms": "12.345",
      "retry-after": "1.5",
      "set-cookie": "credential=provider-cookie-secret",
      "x-request-id": "req_header-123",
    });

    const metadata = readSafeOpenAiResponseHeaders(headers, Date.parse("2026-08-27T10:00:00Z"));

    expect(metadata).toEqual({
      requestId: "req_header-123",
      openAiProcessingMs: 12.35,
      retryAfterMs: 1_500,
      contentTypeCategory: "json",
      contentLengthBytes: 321,
    });
    expect(JSON.stringify(metadata)).not.toContain("provider-body-secret");
    expect(JSON.stringify(metadata)).not.toContain("provider-cookie-secret");
  });

  it("normalizes an HTTP-date Retry-After value and rejects malformed headers", () => {
    const nowMs = Date.parse("2026-08-27T10:00:00Z");
    expect(
      readSafeOpenAiResponseHeaders(
        new Headers({ "retry-after": "Thu, 27 Aug 2026 10:00:02 GMT" }),
        nowMs,
      ).retryAfterMs,
    ).toBe(2_000);

    expect(
      readSafeOpenAiResponseHeaders(
        new Headers({
          "content-length": "999999999999999",
          "openai-processing-ms": "server-secret",
          "retry-after": "provider-secret",
          "x-request-id": "req unsafe",
        }),
        nowMs,
      ),
    ).toEqual({
      requestId: null,
      openAiProcessingMs: null,
      retryAfterMs: null,
      contentTypeCategory: "missing",
      contentLengthBytes: null,
    });
  });

  it("bounds timeline retention and counts omitted observations", () => {
    const recordDiagnostic = beginDictationDiagnosticOperation();
    for (let index = 0; index < 40; index += 1) {
      recordDiagnostic({
        nowMs: index,
        stage: "active",
        outcome: "connected",
      });
    }

    const snapshot = getDictationDiagnosticSnapshot();
    expect(snapshot?.timeline).toHaveLength(32);
    expect(snapshot?.omittedTimelineEntryCount).toBe(8);
    expect(snapshot?.timeline[0]?.capturedAt).toBe("1970-01-01T00:00:00.008Z");
    expect(snapshot?.operationElapsedMs).toBe(39);
  });

  it("categorizes provider identifiers and drops all other arbitrary strings", () => {
    const providerSecret = "Bearer-provider-secret";
    const recordDiagnostic = beginDictationDiagnosticOperation();
    recordDiagnostic({
      nowMs: 10,
      stage: "sdp_exchange",
      outcome: "failed",
      requestDurationMs: Number.POSITIVE_INFINITY,
      responseContentTypeCategory: "json",
      responseContentLengthBytes: 200_000_000,
      requestId: "sk_provider_request_secret",
      providerErrorType: "sk_provider_type_secret",
      providerErrorCode: "Bearer_provider_code_secret",
      responseBodyBytes: -1,
      responseBodyTruncated: "provider-truncation-secret" as never,
      sessionProfile: "transcription_pcm24k_minimal_v1_debug",
      clientSecretModel: "gpt-live-transcribe-preview",
      clientSecretLifetimeMs: 100_000_000,
      clientSecretRequestId: "ek_provider_mint_secret",
      clientSecretEffectiveProfile: "provider-profile-secret" as never,
      offerSdpLineCount: 20_000,
      offerAudioSectionCount: 200,
      offerHasOpus: "provider-opus-secret" as never,
      answerCandidateCount: 5_000,
      answerApplicationSectionCount: 200,
      answerHasIceCandidate: "provider-ice-secret" as never,
      peerConnectionState: "failed",
      audioTrackCount: 100,
      audioSampleRate: 1_000_000,
      audioChannelCount: 0,
      audioSampleSize: 128,
      audioEchoCancellation: "provider-echo-secret" as never,
      errorCode: "connection_failed",
    });

    const snapshot = getDictationDiagnosticSnapshot();
    expect(snapshot).toMatchObject({
      requestDurationMs: null,
      responseContentLengthBytes: null,
      requestId: null,
      providerErrorType: "other",
      providerErrorCode: "other",
      responseBodyBytes: null,
      sessionProfile: null,
      clientSecretModel: null,
      clientSecretRequestId: null,
      clientSecretEffectiveProfile: null,
      offerHasOpus: null,
      answerHasIceCandidate: null,
      peerConnectionState: "failed",
      audioSampleRate: null,
      audioEchoCancellation: null,
    });
    expect(JSON.stringify(snapshot)).not.toContain(providerSecret);
    expect(JSON.stringify(snapshot)).not.toContain("provider-opus-secret");
    expect(JSON.stringify(snapshot)).not.toContain("provider-echo-secret");
    expect(JSON.stringify(snapshot)).not.toContain("provider-profile-secret");
  });

  it("ignores a late update from an older dictation operation", () => {
    const recordOlderDiagnostic = beginDictationDiagnosticOperation();
    recordOlderDiagnostic({
      nowMs: 1,
      stage: "sdp_exchange",
      outcome: "retrying",
      attempt: 1,
      maxAttempts: 3,
      httpStatus: 503,
      requestId: "req_old",
      errorCode: "upstream_unavailable",
    });

    const recordCurrentDiagnostic = beginDictationDiagnosticOperation();
    recordCurrentDiagnostic({
      nowMs: 2,
      stage: "active",
      outcome: "connected",
      attempt: 1,
      maxAttempts: 3,
      httpStatus: 200,
      requestId: "req_current",
      errorCode: null,
    });
    recordOlderDiagnostic({
      nowMs: 3,
      stage: "sdp_exchange",
      outcome: "failed",
      attempt: 1,
      maxAttempts: 3,
      httpStatus: 503,
      requestId: "req_old",
      errorCode: "upstream_unavailable",
    });

    expect(getDictationDiagnosticSnapshot()).toMatchObject({
      capturedAt: "1970-01-01T00:00:00.002Z",
      stage: "active",
      outcome: "connected",
      requestId: "req_current",
    });
  });
});
