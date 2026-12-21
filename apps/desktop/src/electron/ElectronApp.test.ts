import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { beforeEach, vi } from "vitest";
import desktopPackageJson from "../../package.json" with { type: "json" };

const {
  getAppPathMock,
  getVersionMock,
  hasSingleInstanceLockMock,
  isPackagedState,
  requestSingleInstanceLockMock,
} = vi.hoisted(() => ({
  getAppPathMock: vi.fn(() => "/app"),
  getVersionMock: vi.fn(() => "1.2.3"),
  hasSingleInstanceLockMock: vi.fn(() => false),
  isPackagedState: { current: true },
  requestSingleInstanceLockMock: vi.fn(() => true),
}));

vi.mock("electron", () => ({
  app: {
    getAppPath: getAppPathMock,
    getVersion: getVersionMock,
    hasSingleInstanceLock: hasSingleInstanceLockMock,
    get isPackaged() {
      return isPackagedState.current;
    },
    name: "Cafe Code",
    requestSingleInstanceLock: requestSingleInstanceLockMock,
    runningUnderARM64Translation: false,
  },
}));

import * as ElectronApp from "./ElectronApp.ts";

describe("ElectronApp", () => {
  beforeEach(() => {
    hasSingleInstanceLockMock.mockClear();
    hasSingleInstanceLockMock.mockReturnValue(false);
    requestSingleInstanceLockMock.mockClear();
    requestSingleInstanceLockMock.mockReturnValue(true);
    getVersionMock.mockClear();
    getAppPathMock.mockClear();
    isPackagedState.current = true;
  });

  it.effect(
    "retains a lock acquired during early profile admission without requesting it again",
    () =>
      Effect.gen(function* () {
        hasSingleInstanceLockMock.mockReturnValue(true);
        // If the wrapper called this despite existing ownership, a failed second
        // native request would incorrectly retire the already-admitted desktop.
        requestSingleInstanceLockMock.mockReturnValue(false);
        const electronApp = yield* ElectronApp.ElectronApp;
        assert.isTrue(yield* electronApp.requestSingleInstanceLock);
        assert.isTrue(yield* electronApp.requestSingleInstanceLock);
        assert.deepEqual(hasSingleInstanceLockMock.mock.calls, [[], []]);
        assert.deepEqual(requestSingleInstanceLockMock.mock.calls, []);
      }).pipe(Effect.provide(ElectronApp.layer)),
  );

  it.effect("requests an unheld lock once and then observes the acquired native ownership", () =>
    Effect.gen(function* () {
      hasSingleInstanceLockMock.mockReturnValueOnce(false).mockReturnValue(true);
      requestSingleInstanceLockMock.mockReturnValue(true);
      const electronApp = yield* ElectronApp.ElectronApp;
      assert.isTrue(yield* electronApp.requestSingleInstanceLock);
      assert.isTrue(yield* electronApp.requestSingleInstanceLock);
      assert.deepEqual(hasSingleInstanceLockMock.mock.calls, [[], []]);
      assert.deepEqual(requestSingleInstanceLockMock.mock.calls, [[]]);
    }).pipe(Effect.provide(ElectronApp.layer)),
  );

  it.effect("uses package metadata for unpackaged Electron starts", () =>
    Effect.gen(function* () {
      isPackagedState.current = false;

      const electronApp = yield* ElectronApp.ElectronApp;
      const metadata = yield* electronApp.metadata;

      assert.equal(metadata.appVersion, desktopPackageJson.version);
      assert.isFalse(metadata.isPackaged);
      assert.deepEqual(getVersionMock.mock.calls, []);
    }).pipe(Effect.provide(ElectronApp.layer)),
  );
});
