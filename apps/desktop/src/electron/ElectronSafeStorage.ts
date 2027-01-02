import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Electron from "electron";

export class ElectronSafeStorageAvailabilityError extends Data.TaggedError(
  "ElectronSafeStorageAvailabilityError",
)<{
  readonly cause: unknown;
}> {
  override get message() {
    return "Electron safe storage failed to check encryption availability.";
  }
}

export class ElectronSafeStorageEncryptError extends Data.TaggedError(
  "ElectronSafeStorageEncryptError",
)<{
  readonly cause: unknown;
}> {
  override get message() {
    return "Electron safe storage failed to encrypt a string.";
  }
}

export class ElectronSafeStorageDecryptError extends Data.TaggedError(
  "ElectronSafeStorageDecryptError",
)<{
  readonly cause: unknown;
}> {
  override get message() {
    return "Electron safe storage failed to decrypt a string.";
  }
}

export interface ElectronSafeStorageShape {
  readonly isEncryptionAvailable: Effect.Effect<boolean, ElectronSafeStorageAvailabilityError>;
  readonly encryptString: (
    value: string,
  ) => Effect.Effect<Uint8Array, ElectronSafeStorageEncryptError>;
  readonly decryptString: (
    value: Uint8Array,
  ) => Effect.Effect<string, ElectronSafeStorageDecryptError>;
}

export class ElectronSafeStorage extends Context.Service<
  ElectronSafeStorage,
  ElectronSafeStorageShape
>()("@cafecode/desktop/ElectronSafeStorage") {}

type NativeStorage = Pick<
  Electron.SafeStorage,
  | "isAsyncEncryptionAvailable"
  | "encryptStringAsync"
  | "decryptStringAsync"
  | "isEncryptionAvailable"
  | "encryptString"
  | "decryptString"
>;

// Never persist a shared POSIX fallback result or pass untagged bytes to
// a plaintext-compatible reader. Tags are platform-specific to this release.
// Only native decryption can establish success.
// https://github.com/chromium/chromium/tree/156.0.8078.159/components/os_crypt/async/browser
function requireProtectedEnvelope(bytes: Buffer, platform: NodeJS.Platform): Buffer {
  const tag = bytes.toString("latin1", 0, 3);
  const supported =
    platform === "linux"
      ? tag === "v11" // OS-backed Linux keyring
      : (platform === "darwin" || platform === "win32") && tag === "v10"; // Keychain or DPAPI
  if (!supported || bytes.length <= 3) {
    throw new Error("Unsupported safe storage envelope.");
  }
  return bytes;
}

export function makeElectronSafeStorage(
  native: () => NativeStorage,
  platform: NodeJS.Platform,
): ElectronSafeStorageShape {
  // Keep both directions on the existing Linux provider for Electron 45.
  // The async KWallet provider selects an app-specific entry, whereas the
  // existing entry is in "Chromium Keys". Both use v11, so a prefix cannot
  // distinguish them. Async initialization also succeeds with a shared
  // fallback key. Do not retry another backend on failure. Qualify a separate
  // Linux migration before removing these three compatibility calls.
  // https://github.com/electron/electron/blob/v45.8.3/patches/chromium/revert_oscrypt_remove_sync_backend.patch
  // https://github.com/electron/electron/blob/v45.8.3/shell/browser/browser_process_impl.cc
  const keepLinuxKeyring = platform === "linux";
  return ElectronSafeStorage.of({
    // Resolve Electron lazily after app readiness. Keep native exceptions
    // out of typed failures because they can carry credential-related data.
    isEncryptionAvailable: Effect.tryPromise({
      try: async () =>
        keepLinuxKeyring ? native().isEncryptionAvailable() : native().isAsyncEncryptionAvailable(),
      catch: () => new ElectronSafeStorageAvailabilityError({ cause: undefined }),
    }),
    encryptString: (value) =>
      Effect.tryPromise({
        try: async () => {
          const bytes = keepLinuxKeyring
            ? native().encryptString(value)
            : await native().encryptStringAsync(value);
          return requireProtectedEnvelope(bytes, platform);
        },
        catch: () => new ElectronSafeStorageEncryptError({ cause: undefined }),
      }),
    decryptString: (value) =>
      Effect.tryPromise({
        try: async () => {
          // Snapshot before awaiting the OS. A rotation hint does not authorize
          // rewriting the saved environment or an active daemon's credential.
          const bytes = requireProtectedEnvelope(Buffer.from(value), platform);
          const result = keepLinuxKeyring
            ? native().decryptString(bytes)
            : (await native().decryptStringAsync(bytes)).result;
          if (!result) throw new Error("No safe storage credential returned.");
          return result;
        },
        catch: () => new ElectronSafeStorageDecryptError({ cause: undefined }),
      }),
  });
}

export const nativeSafeStorage = makeElectronSafeStorage(
  () => Electron.safeStorage,
  process.platform,
);
export const layer = Layer.succeed(ElectronSafeStorage, nativeSafeStorage);
