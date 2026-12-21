import { describe, expect, it } from "vitest";

import { primaryStopState } from "./ComposerPrimaryActions";

describe("primary Stop during provider opening or recovery", () => {
  const opening = {
    isRunning: false,
    isQueueEditing: false,
    recoveryStopAvailable: false,
    connectingStopAvailable: true,
    hasSendableContent: true,
    postSubmitInterruptGuardActive: false,
    isEnvironmentUnavailable: false,
    stopInFlight: false,
  };
  it("keeps explicit cancellation visible with unsent input", () => {
    expect(primaryStopState(opening)).toEqual({ visible: true, disabled: false, showSend: false });
    expect(
      primaryStopState({ ...opening, connectingStopAvailable: false, recoveryStopAvailable: true }),
    ).toEqual({ visible: true, disabled: false, showSend: true });
  });
  it("keeps Stop available without introducing Send while editing the queue", () => {
    expect(
      primaryStopState({
        ...opening,
        isQueueEditing: true,
        connectingStopAvailable: false,
        recoveryStopAvailable: true,
      }),
    ).toEqual({ visible: true, disabled: false, showSend: false });
  });
  it("blocks duplicate Stop and unavailable environments", () => {
    expect(primaryStopState({ ...opening, stopInFlight: true })).toEqual({
      visible: true,
      disabled: true,
      showSend: false,
    });
    expect(primaryStopState({ ...opening, isEnvironmentUnavailable: true })).toEqual({
      visible: true,
      disabled: true,
      showSend: false,
    });
  });
  it("keeps background Stop beside a draft without making the terminal root running", () => {
    const background = {
      ...opening,
      connectingStopAvailable: false,
      backgroundStopAvailable: true,
    };
    expect(primaryStopState(background)).toEqual({
      visible: true,
      disabled: false,
      showSend: true,
    });
    expect(primaryStopState({ ...background, hasSendableContent: false })).toEqual({
      visible: true,
      disabled: false,
      showSend: false,
    });
    expect(primaryStopState({ ...background, isQueueEditing: true })).toEqual({
      visible: true,
      disabled: false,
      showSend: false,
    });
    expect(primaryStopState({ ...background, stopInFlight: true }).disabled).toBe(true);
    expect(primaryStopState({ ...background, isEnvironmentUnavailable: true }).disabled).toBe(true);
  });
  it("preserves ordinary active-turn draft and send-guard behavior", () => {
    const running = { ...opening, isRunning: true, connectingStopAvailable: false };
    expect(primaryStopState(running).visible).toBe(false);
    expect(
      primaryStopState({
        ...running,
        hasSendableContent: false,
        postSubmitInterruptGuardActive: true,
      }).visible,
    ).toBe(false);
    expect(primaryStopState({ ...running, hasSendableContent: false }).visible).toBe(true);
  });
});
