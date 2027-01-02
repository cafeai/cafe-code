import * as Effect from "effect/Effect";
import { describe, expect, it, vi } from "vitest";

import {
  ElectronSafeStorageAvailabilityError,
  ElectronSafeStorageDecryptError,
  ElectronSafeStorageEncryptError,
  makeElectronSafeStorage,
} from "./ElectronSafeStorage.ts";

// Only emulate Electron's envelope and async results here. The packaged
// self-test owns the actual OS keyring round trip, never the unit suite.
function storageFixture(platform: NodeJS.Platform, tag: string) {
  const native = {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((_value: string) => Buffer.from(tag + "-fixture")),
    decryptString: vi.fn((_value: Buffer) => "test credential"),
    isAsyncEncryptionAvailable: vi.fn(async () => true),
    encryptStringAsync: vi.fn(async (_value: string) => Buffer.from(tag + "-fixture")),
    decryptStringAsync: vi.fn(async (_value: Buffer) => ({
      result: "test credential",
      shouldReEncrypt: true,
    })),
  };
  return { native, storage: makeElectronSafeStorage(() => native, platform) };
}

describe("Electron safe storage", () => {
  it.each([
    ["darwin", "v10"],
    ["win32", "v10"],
  ] as const)("accepts %s %s without implicitly rotating a saved token", async (platform, tag) => {
    const { storage, native } = storageFixture(platform, tag);
    const bytes = Buffer.from(tag + "-fixture");
    expect(await Effect.runPromise(storage.decryptString(bytes))).toBe("test credential");
    expect(native.decryptStringAsync).toHaveBeenCalledWith(bytes);
    expect(native.decryptStringAsync.mock.calls[0]?.[0]).not.toBe(bytes);
    expect(native.encryptStringAsync).not.toHaveBeenCalled();
    expect(await Effect.runPromise(storage.encryptString("test credential"))).toEqual(bytes);
    expect(native.encryptString).not.toHaveBeenCalled();
    expect(native.decryptString).not.toHaveBeenCalled();
  });

  it("keeps existing Linux credentials on the same keyring for reads and writes", async () => {
    const { storage, native } = storageFixture("linux", "v11");
    native.isEncryptionAvailable.mockReturnValueOnce(false);
    expect(await Effect.runPromise(storage.isEncryptionAvailable)).toBe(false);
    const bytes = Buffer.from("v11-fixture");
    expect(await Effect.runPromise(storage.decryptString(bytes))).toBe("test credential");
    expect(native.decryptString).toHaveBeenCalledWith(bytes);
    expect(await Effect.runPromise(storage.encryptString("test credential"))).toEqual(bytes);
    expect(native.encryptString).toHaveBeenCalledTimes(1);
    expect(native.isAsyncEncryptionAvailable).not.toHaveBeenCalled();
    expect(native.encryptStringAsync).not.toHaveBeenCalled();
    expect(native.decryptStringAsync).not.toHaveBeenCalled();
  });

  it("refuses the shared Linux key even when initialization succeeded", async () => {
    const { storage, native } = storageFixture("linux", "v10");
    expect(await Effect.runPromise(storage.isEncryptionAvailable)).toBe(true);
    const error = await Effect.runPromise(Effect.flip(storage.encryptString("test credential")));
    expect(error).toBeInstanceOf(ElectronSafeStorageEncryptError);
    for (const prefix of ["v10-unsafe", "v11", "v12-other", "v99-unknown", "plain", ""]) {
      const failure = await Effect.runPromise(
        Effect.flip(storage.decryptString(Buffer.from(prefix))),
      );
      expect(failure).toBeInstanceOf(ElectronSafeStorageDecryptError);
    }
    expect(native.decryptString).not.toHaveBeenCalled();
    expect(native.decryptStringAsync).not.toHaveBeenCalled();
  });

  it("keeps outages distinct from unavailability and never returns or logs an empty secret", async () => {
    const { storage, native } = storageFixture("darwin", "v10");
    const outage = new Error("private native detail");
    native.isAsyncEncryptionAvailable.mockResolvedValueOnce(false).mockRejectedValueOnce(outage);
    expect(await Effect.runPromise(storage.isEncryptionAvailable)).toBe(false);
    expect(await Effect.runPromise(Effect.flip(storage.isEncryptionAvailable))).toBeInstanceOf(
      ElectronSafeStorageAvailabilityError,
    );
    native.decryptStringAsync
      .mockRejectedValueOnce(outage)
      .mockResolvedValueOnce({ result: "", shouldReEncrypt: false });
    const read = storage.decryptString(Buffer.from("v10-fixture"));
    for (let attempt = 0; attempt < 2; attempt++) {
      const failure = await Effect.runPromise(Effect.flip(read));
      expect(failure).toBeInstanceOf(ElectronSafeStorageDecryptError);
      expect(failure.cause).toBeUndefined();
    }
    expect(native.decryptStringAsync).toHaveBeenCalledTimes(2);
    expect(native.decryptString).not.toHaveBeenCalled();
    expect(native.encryptStringAsync).not.toHaveBeenCalled();
  });
});
