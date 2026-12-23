import { ProviderInstanceId } from "@cafecode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { describe } from "vitest";
import { ServerConfig } from "../src/config.ts";
import { MuseDriver } from "../src/provider/Drivers/MuseDriver.ts";
import { makeMuseAccount } from "../src/provider/muse/account.ts";
import {
  musePrivateHomeEnvironment,
  prepareMusePrivateHome,
} from "../src/provider/muse/profile.ts";
import { openMuseHost } from "../src/provider/muse/transport.ts";

// No device flow, real credential, account mutation or model request. Only
// account/read on a fresh native host in each test-owned profile.
const binaryPath = process.env.CAFE_MUSE_PROFILES_BINARY;
const encodeFixture = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
describe.skipIf(!binaryPath)("Muse private profiles", () => {
  it.live("keeps credential selection local across native host changes", () =>
    Effect.gen(function* () {
      if (!binaryPath) return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const folder = () => fs.makeTempDirectoryScoped({ prefix: "cafe-muse-profile-" });
      const cwd = yield* folder();
      const work = yield* folder();
      const personal = yield* folder();
      yield* Effect.promise(() => prepareMusePrivateHome(work));
      const workEnv = musePrivateHomeEnvironment(work);
      const fixture = encodeFixture({
        schema_version: 1,
        providers: { meta: { api_key: "synthetic-test-only-invalid" } },
      });
      yield* fs.writeFileString(path.join(workEnv.XDG_CONFIG_HOME, "muse", "auth.json"), fixture, {
        mode: 0o600,
        flag: "wx",
      });
      const read = (home: string) =>
        Effect.gen(function* () {
          const host = yield* openMuseHost({
            binaryPath,
            cwd,
            nativeHome: home,
            discovery: true,
            env: {
              ...musePrivateHomeEnvironment(home),
              PATH: process.env.PATH,
              SystemRoot: process.env.SystemRoot,
              TMPDIR: home,
              TEMP: home,
              TMP: home,
            },
          });
          return (yield* Effect.flip(makeMuseAccount(host).verify)).reason;
        }).pipe(Effect.scoped);
      assert.equal(yield* read(work), "key");
      assert.equal(yield* read(personal), "signedOut");
      assert.equal(yield* read(work), "key");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

// Separately opt in to contacting Meta's device endpoint. Never render,
// log or approve a code. Closing the one-shot subscriber must cancel it.
const deviceBinary = process.env.CAFE_MUSE_DEVICE_BINARY;
describe.skipIf(!deviceBinary)("Muse device login", () => {
  it.live("starts and cancels an unapproved login in a fresh profile", () =>
    Effect.gen(function* () {
      if (!deviceBinary) return;
      const fs = yield* FileSystem.FileSystem;
      const nativeHome = yield* fs.makeTempDirectoryScoped({ prefix: "cafe-muse-device-" });
      const accountGeneration = "014288ed-070d-40c5-80a9-0ba215bd1231";
      const instance = yield* MuseDriver.create({
        instanceId: ProviderInstanceId.make("muse_device_test"),
        enabled: true,
        displayName: undefined,
        config: { ...MuseDriver.defaultConfig(), binaryPath: deviceBinary },
        environment: [],
        processEnvironment: {
          ...musePrivateHomeEnvironment(nativeHome),
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          TMPDIR: nativeHome,
          TEMP: nativeHome,
          TMP: nativeHome,
        },
        nativeHome,
        savedEntry: { driver: MuseDriver.driverKind, nativeHomeMode: "private", accountGeneration },
      });
      assert.equal((yield* instance.snapshot.refresh).auth.status, "unauthenticated");
      const change = instance.adapter.loginDeviceCode;
      if (!change) throw new Error("Device login unavailable.");
      const result = yield* change(Effect.succeed(false), {
        accountGeneration,
        museAction: "login",
      }).pipe(
        Stream.map((event) => event.type),
        Stream.take(1),
        Stream.runCollect,
        Effect.timeout("30 seconds"),
      );
      assert.deepEqual(Array.from(result), ["device-code"]);
      assert.equal((yield* instance.snapshot.refresh).auth.status, "unauthenticated");
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "cafe-muse-device-server-",
        }).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    ),
  );
});
