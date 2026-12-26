import { describe, expect, it } from "vitest";

import {
  describeSendFailureMessage,
  LocalChatActionError,
  isIndeterminateTransportError,
  isTransportConnectionErrorMessage,
  sanitizeThreadErrorMessage,
} from "./transportError";

describe("transportError", () => {
  it("only exposes an exact host policy refusal, including plugin IDs that resemble transport errors", () => {
    const error = new Error("policy-denied:websocket");
    expect(isIndeterminateTransportError(error)).toBe(false);
    expect(describeSendFailureMessage(error, "fallback")).toBe(
      "The websocket plugin blocked this prompt.",
    );
    for (const detail of [
      "policy-denied:cafe-core",
      "policy-denied:user /private/key",
      "failure: policy-denied:user",
    ]) {
      expect(describeSendFailureMessage(new Error(detail), "fallback")).toBe("fallback");
    }
  });
  it("detects websocket transport failures", () => {
    expect(isTransportConnectionErrorMessage("SocketCloseError: 1006")).toBe(true);
    expect(
      isTransportConnectionErrorMessage("Unable to connect to the Cafe Code server WebSocket."),
    ).toBe(true);
    expect(isTransportConnectionErrorMessage("SocketOpenError: Timeout")).toBe(true);
  });

  it("preserves non-transport thread errors", () => {
    expect(sanitizeThreadErrorMessage("Turn failed")).toBe("Turn failed");
    expect(sanitizeThreadErrorMessage("Select a base branch before sending.")).toBe(
      "Select a base branch before sending.",
    );
  });

  it("drops transport failures from thread surfaces", () => {
    expect(sanitizeThreadErrorMessage("SocketCloseError: 1006")).toBeNull();
  });

  it("classifies interrupted request acknowledgements as indeterminate", () => {
    expect(isIndeterminateTransportError(new Error("All fibers interrupted without error"))).toBe(
      true,
    );
    expect(isIndeterminateTransportError("SocketCloseError: 1006")).toBe(true);
    expect(isIndeterminateTransportError(new Error("Provider rejected the command"))).toBe(false);
  });

  it("drops recoverable Claude resume failures from thread surfaces", () => {
    expect(
      sanitizeThreadErrorMessage(
        "Provider adapter process error (claudeAgent) for thread dcbfea2e-811c-4650-9084-1a0797d8983e: Claude Code returned an error result: No message found with message.uuid of: e3f1e1ef-cb68-4dd6-bc2e-36fff1980fe5",
      ),
    ).toBeNull();
    expect(
      sanitizeThreadErrorMessage(
        "Provider adapter request failed (claudeAgent) for turn/setPermissionMode: No conversation found with session ID: de46e3d3-ad3c-4a82-9995-90f5dbe5c9b8",
      ),
    ).toBeNull();
  });

  it("drops Claude execution diagnostics from thread error surfaces", () => {
    expect(
      sanitizeThreadErrorMessage(
        "[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null",
      ),
    ).toBeNull();
    expect(
      sanitizeThreadErrorMessage(
        "[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use",
      ),
    ).toBeNull();
    expect(
      sanitizeThreadErrorMessage(
        "Provider adapter process error (claudeAgent): [ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use",
      ),
    ).toBeNull();
  });

  it("keeps replayed Codex capacity diagnostics in the work log only", () => {
    expect(
      sanitizeThreadErrorMessage("Selected model is at capacity. Please try a different model."),
    ).toBeNull();
  });

  it("keeps recovered legacy Codex compaction 404s in diagnostics only", () => {
    expect(
      sanitizeThreadErrorMessage(
        'Error running remote compact task: unexpected status 404 Not Found: {"detail":"Not Found"}, url: https://chatgpt.com/backend-api/codex/responses/compact, cf-ray: a2a191bbedbc710a-LAX, request id: 127c91b7-49f6-4c81-a1cb-6217a1111e85',
      ),
    ).toBeNull();
  });

  describe("describeSendFailureMessage", () => {
    const CONNECTION_MESSAGE =
      "Couldn't reach the server — the connection dropped. Check your connection and try again.";

    it("explains interrupted-fiber failures from a dropped socket mid-upload", () => {
      expect(
        describeSendFailureMessage(
          new Error("All fibers interrupted without errors."),
          "Failed to send message.",
        ),
      ).toBe(CONNECTION_MESSAGE);
      expect(
        describeSendFailureMessage(new Error("SocketCloseError: 1006"), "Failed to send message."),
      ).toBe(CONNECTION_MESSAGE);
      expect(
        describeSendFailureMessage(
          new Error("The request was aborted."),
          "Failed to send message.",
        ),
      ).toBe(CONNECTION_MESSAGE);
    });

    it("preserves explicitly renderer-owned actionable validation", () => {
      expect(
        describeSendFailureMessage(
          new LocalChatActionError("Select a base branch before sending."),
          "Failed to send message.",
        ),
      ).toBe("Select a base branch before sending.");
    });

    it("never promotes opaque provider prose or spoofed local tags into popup feedback", () => {
      const privateMessage =
        "stream disconnected before completion: synthetic request ID private-receipt";
      const native = new Error(privateMessage);
      expect(describeSendFailureMessage(native, "Failed to send message.")).toBe(
        "Failed to send message.",
      );
      expect(native.message).toBe(privateMessage);
      expect(describeSendFailureMessage(privateMessage, "Failed to interrupt active turn.")).toBe(
        "Failed to interrupt active turn.",
      );
      expect(
        describeSendFailureMessage(
          { name: "LocalChatActionError", message: privateMessage },
          "Failed to send message.",
        ),
      ).toBe("Failed to send message.");
    });

    it("falls back when the error carries no usable message", () => {
      expect(describeSendFailureMessage(new Error(""), "Failed to send message.")).toBe(
        "Failed to send message.",
      );
      expect(describeSendFailureMessage(undefined, "Failed to send message.")).toBe(
        "Failed to send message.",
      );
      expect(describeSendFailureMessage({ nope: true }, "Failed to send message.")).toBe(
        "Failed to send message.",
      );
    });

    it("keeps the connection message visible through thread-error sanitization", () => {
      expect(sanitizeThreadErrorMessage(CONNECTION_MESSAGE)).toBe(CONNECTION_MESSAGE);
    });
  });
});
