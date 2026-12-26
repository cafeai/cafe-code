#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

if (process.platform !== "darwin")
  throw new Error("Native closed-lid qualification requires macOS.");
if (process.argv.length > 3 || (process.argv[2] !== undefined && process.argv[2] !== "--live"))
  throw new Error("Use only the exact optional --live argument.");
const live = process.argv[2] === "--live";
const desktop = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const directory = await mkdtemp(join(tmpdir(), "cafe-keep-awake-qualification-"));
const executable = join(directory, "qualified-helper");
const compiled = spawnSync(
  "xcrun",
  [
    "swiftc",
    "-D",
    "KEEP_AWAKE_TEST",
    "-O",
    join(desktop, "native/mac-keep-awake.swift"),
    "-o",
    executable,
  ],
  { shell: false, stdio: "inherit", timeout: 300_000 },
);
if (compiled.error || compiled.status !== 0) {
  await rm(directory, { recursive: true, force: true });
  throw new Error("Native qualification build failed.");
}
const owners = new WeakMap();
function scope(t) {
  let owner = owners.get(t);
  if (owner) return owner;
  owner = { retired: false, children: [], paths: [] };
  owners.set(t, owner);
  // Retirement and completion are registered before any native acquisition.
  t.signal.addEventListener(
    "abort",
    () => {
      owner.retired = true;
      for (const child of owner.children) child.retire();
    },
    { once: true },
  );
  t.after(async () => {
    owner.retired = true;
    for (const child of owner.children) child.retire();
    for (const child of owner.children) await child.done;
    for (const path of owner.paths) await rm(path, { recursive: true, force: true });
  });
  return owner;
}
async function mockDirectory(t) {
  const owner = scope(t);
  const path = join(directory, `case-${owner.paths.length}-${crypto.randomUUID()}`);
  owner.paths.push(path);
  await mkdir(path, { mode: 0o700 });
  if (owner.retired) throw new Error("Native fixture retired");
  return path;
}
function launch(t, args = [], heartbeat = false) {
  const owner = scope(t);
  if (owner.retired) throw new Error("Native fixture retired");
  let resolveDone;
  const done = new Promise((resolve) => {
    resolveDone = resolve;
  });
  owner.children.push({ retire, done });
  const child = spawn(executable, args, { shell: false, stdio: ["pipe", "pipe", "ignore"] });
  const events = [];
  const notices = new EventEmitter();
  let buffer = "";
  let closed = false;
  let heartbeatTimer;
  let killTimer;
  const send = (command) => {
    if (!closed && !child.stdin.destroyed)
      child.stdin.write(JSON.stringify(typeof command === "string" ? { command } : command) + "\n");
  };
  const stopPings = () => clearInterval(heartbeatTimer);
  function retire() {
    stopPings();
    if (closed) return;
    child.stdin.end();
    child.kill("SIGCONT");
    killTimer ??= setTimeout(() => {
      if (!closed) child.kill("SIGKILL");
    }, 2500);
  }
  child.stdin.on("error", () => {});
  child.once("error", () => {
    retire();
  });
  child.once("close", (code, signal) => {
    closed = true;
    stopPings();
    clearTimeout(killTimer);
    notices.emit("change");
    resolveDone({ code, signal });
  });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    if (buffer.length > 4096) {
      retire();
      return;
    }
    while (buffer.includes("\n")) {
      const index = buffer.indexOf("\n");
      const row = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      events.push(JSON.parse(row));
      notices.emit("change");
    }
  });
  const event = async (name, occurrence = 1) => {
    const expected = Array.isArray(name) ? name : [name];
    for (;;) {
      const found = events.filter((value) => expected.includes(value.event))[occurrence - 1];
      if (found) return found;
      if (closed) throw new Error(`Native owner closed before ${name}`);
      await once(notices, "change", {
        signal: AbortSignal.any([t.signal, AbortSignal.timeout(12000)]),
      });
    }
  };
  if (heartbeat) {
    const renew = () => send(typeof heartbeat === "function" ? heartbeat() : "renew");
    renew();
    heartbeatTimer = setInterval(renew, 500);
  }
  return { child, send, event, done, retire, stopPings, events };
}
async function workerObserver(t, worker) {
  const observer = launch(t, [
    "--observe",
    String(worker.pid),
    String(worker.seconds),
    String(worker.micros),
  ]);
  await observer.event("observing");
  return observer;
}
const state = (path) => readFile(join(path, "power-state"), "utf8");

try {
  if (!live) {
    await test(
      "screen sleep requires adoption of the exact current lid observation while work remains protected",
      { timeout: 18000 },
      async (t) => {
        const path = await mockDirectory(t);
        await writeFile(join(path, "lid-state"), "closed", { mode: 0o600 });
        await writeFile(join(path, "external-displays"), "no", { mode: 0o600 });
        let sequence = null;
        let allowed = false;
        const instance = launch(t, ["--mock-root", path], () => ({
          command: "renew",
          lidSequence: sequence,
          displayMaySleep: allowed,
        }));
        await instance.event("active");
        const first = await instance.event("lid", 2);
        assert.equal(first.closed, true);
        await instance.event("test-display-tick");
        assert.equal(
          instance.events.some((value) => value.event === "test-display"),
          false,
        );
        assert.equal(await state(path), "1");
        // Even a true permission cannot adopt a missing/old observation.
        allowed = true;
        await instance.event("test-display-tick", 2);
        assert.equal(
          instance.events.some((value) => value.event === "test-display"),
          false,
        );
        sequence = first.sequence;
        assert.equal((await instance.event("test-display")).action, "sleep");
        await writeFile(join(path, "lid-state"), "open");
        const opened = await instance.event("lid", 3);
        assert.equal(opened.closed, false);
        assert.equal((await instance.event("test-display", 2)).action, "wake");
        await writeFile(join(path, "lid-state"), "closed");
        const second = await instance.event("lid", 4);
        assert.equal(second.closed, true);
        assert.ok(second.sequence > first.sequence);
        await instance.event(
          "test-display-tick",
          instance.events.filter((value) => value.event === "test-display-tick").length + 1,
        );
        assert.equal(instance.events.filter((value) => value.event === "test-display").length, 2);
        assert.equal(await state(path), "1");
        sequence = second.sequence;
        assert.equal((await instance.event("test-display", 3)).action, "sleep");
        instance.retire();
        assert.equal((await instance.event("stopped")).resetAccepted, true);
        await instance.done;
        assert.equal(await state(path), "0");
      },
    );
    await test(
      "display topology changes require a fresh built-in-only observation before screen sleep",
      { timeout: 18000 },
      async (t) => {
        const path = await mockDirectory(t);
        await writeFile(join(path, "lid-state"), "closed", { mode: 0o600 });
        await writeFile(join(path, "external-displays"), "yes", { mode: 0o600 });
        let sequence = null;
        const instance = launch(t, ["--mock-root", path], () => ({
          command: "renew",
          lidSequence: sequence,
          displayMaySleep: true,
        }));
        await instance.event("active");
        const external = await instance.event("lid", 2);
        assert.equal(external.closed, true);
        assert.equal(external.internalOnly, false);
        sequence = external.sequence;
        await instance.event("test-display-tick");
        assert.equal(
          instance.events.some((value) => value.event === "test-display"),
          false,
        );

        await writeFile(join(path, "external-displays"), "unknown");
        const unknown = await instance.event("lid", 3);
        assert.equal(unknown.internalOnly, null);
        sequence = unknown.sequence;
        await instance.event(
          "test-display-tick",
          instance.events.filter((value) => value.event === "test-display-tick").length + 1,
        );
        assert.equal(
          instance.events.some((value) => value.event === "test-display"),
          false,
        );

        await writeFile(join(path, "external-displays"), "no");
        const internal = await instance.event("lid", 4);
        assert.equal(internal.closed, true);
        assert.equal(internal.internalOnly, true);
        assert.ok(internal.sequence > unknown.sequence);
        await instance.event(
          "test-display-tick",
          instance.events.filter((value) => value.event === "test-display-tick").length + 1,
        );
        assert.equal(
          instance.events.some((value) => value.event === "test-display"),
          false,
        );
        assert.equal(await state(path), "1");
        sequence = internal.sequence;
        assert.equal((await instance.event("test-display")).action, "sleep");
        instance.retire();
        await instance.done;
        assert.equal(await state(path), "0");
      },
    );
    for (const invalid of [false, "2", 1.5]) {
      await test(
        `a malformed display acknowledgement cannot authorize a screen action: ${typeof invalid}`,
        { timeout: 18000 },
        async (t) => {
          const path = await mockDirectory(t);
          await writeFile(join(path, "lid-state"), "closed", { mode: 0o600 });
          await writeFile(join(path, "external-displays"), "no", { mode: 0o600 });
          let sequence = null;
          const instance = launch(t, ["--mock-root", path], () => ({
            command: "renew",
            lidSequence: sequence,
            displayMaySleep: true,
          }));
          await instance.event("active");
          sequence = invalid;
          assert.equal((await instance.event("stopped")).resetAccepted, true);
          await instance.done;
          assert.equal(
            instance.events.some((value) => value.event === "test-display"),
            false,
          );
          assert.equal(await state(path), "0");
        },
      );
    }
    await test(
      "closed lid darkens only the internal display and reopening wakes it once without releasing work",
      { timeout: 18000 },
      async (t) => {
        const path = await mockDirectory(t);
        await writeFile(join(path, "lid-state"), "open", { mode: 0o600 });
        await writeFile(join(path, "external-displays"), "no", { mode: 0o600 });
        const instance = launch(t, ["--mock-root", path], true);
        await instance.event("active");
        assert.equal(instance.events.filter((value) => value.event === "test-display").length, 0);
        await writeFile(join(path, "lid-state"), "closed");
        assert.equal((await instance.event("test-display")).action, "sleep");
        await instance.event("test-display-confirmed");
        assert.equal(
          instance.events.some((event) => event.event === "test-display-fallback"),
          false,
        );
        assert.equal(await readFile(join(path, "display-state"), "utf8"), "0");
        assert.equal(await state(path), "1");
        await instance.event(
          "test-display-tick",
          instance.events.filter((value) => value.event === "test-display-tick").length + 1,
        );
        assert.equal(instance.events.filter((value) => value.event === "test-display").length, 1);
        await writeFile(join(path, "lid-state"), "open");
        assert.equal((await instance.event("test-display", 2)).action, "wake");
        assert.equal(await readFile(join(path, "display-state"), "utf8"), "1");
        assert.equal(await state(path), "1");
        await instance.event(
          "test-display-tick",
          instance.events.filter((value) => value.event === "test-display-tick").length + 1,
        );
        assert.equal(instance.events.filter((value) => value.event === "test-display").length, 2);
        // A later genuine close/open gets one new pair; ordinary native ticks
        // and parent heartbeats must not manufacture additional user activity.
        await writeFile(join(path, "lid-state"), "closed");
        assert.equal((await instance.event("test-display", 3)).action, "sleep");
        await writeFile(join(path, "lid-state"), "open");
        assert.equal((await instance.event("test-display", 4)).action, "wake");
        instance.retire();
        await instance.done;
        assert.deepEqual(
          instance.events
            .filter((value) => value.event === "test-display")
            .map((value) => value.action),
          ["sleep", "wake", "sleep", "wake"],
        );
        assert.equal(await state(path), "0");
      },
    );
    for (const topology of ["yes", "unknown"]) {
      await test(
        `closed lid does not globally blank external or unqualified displays: ${topology}`,
        { timeout: 18000 },
        async (t) => {
          const path = await mockDirectory(t);
          await writeFile(join(path, "lid-state"), "closed", { mode: 0o600 });
          await writeFile(join(path, "external-displays"), topology, { mode: 0o600 });
          const instance = launch(t, ["--mock-root", path], true);
          await instance.event("active");
          instance.retire();
          await instance.done;
          assert.equal(instance.events.filter((value) => value.event === "test-display").length, 0);
          assert.equal(await state(path), "0");
        },
      );
    }
    await test(
      "a closed-lid startup blanks once and cleanup never wakes a still-closed panel",
      { timeout: 18000 },
      async (t) => {
        const path = await mockDirectory(t);
        await writeFile(join(path, "lid-state"), "closed", { mode: 0o600 });
        await writeFile(join(path, "external-displays"), "no", { mode: 0o600 });
        const instance = launch(t, ["--mock-root", path], true);
        await instance.event("active");
        assert.equal((await instance.event("test-display")).action, "sleep");
        instance.retire();
        await instance.done;
        assert.deepEqual(
          instance.events
            .filter((value) => value.event === "test-display")
            .map((value) => value.action),
          ["sleep"],
        );
        assert.equal(await state(path), "0");
      },
    );
    await test(
      "an unavailable pmset falls back and restores the shared lid bit without dropping work",
      { timeout: 18000 },
      async (t) => {
        const path = await mockDirectory(t);
        await writeFile(join(path, "lid-state"), "closed", { mode: 0o600 });
        await writeFile(join(path, "external-displays"), "no", { mode: 0o600 });
        await writeFile(join(path, "display-primary-refused"), "yes", { mode: 0o600 });
        await writeFile(join(path, "display-resets-lid"), "yes", { mode: 0o600 });
        const instance = launch(t, ["--mock-root", path], true);
        await instance.event("active");
        await instance.event("test-display-fallback");
        assert.equal((await instance.event("test-display")).action, "sleep");
        await instance.event("test-display-confirmed");
        assert.equal(await state(path), "1");
        instance.retire();
        assert.equal((await instance.event("stopped")).resetAccepted, true);
        assert.equal((await instance.done).code, 0);
        assert.equal(await state(path), "0");
      },
    );
    await test(
      "a successful command that leaves the panel awake is reported once without retrying or dropping work",
      { timeout: 18000 },
      async (t) => {
        const path = await mockDirectory(t);
        await writeFile(join(path, "lid-state"), "closed", { mode: 0o600 });
        await writeFile(join(path, "external-displays"), "no", { mode: 0o600 });
        await writeFile(join(path, "display-no-effect"), "yes", { mode: 0o600 });
        const instance = launch(t, ["--mock-root", path], true);
        await instance.event("active");
        assert.equal((await instance.event("test-display")).action, "ignored");
        assert.equal((await instance.event("test-display-refused")).phase, "unconfirmed");
        await instance.event("test-display-tick", 5);
        assert.equal(instance.events.filter((event) => event.event === "test-display").length, 1);
        assert.equal(
          instance.events.filter((event) => event.event === "test-display-refused").length,
          1,
        );
        assert.equal(
          instance.events.some((event) => event.event === "test-display-confirmed"),
          false,
        );
        assert.equal(
          instance.events.some((event) => event.event === "test-display-fallback"),
          false,
        );
        assert.equal(await state(path), "1");
        // A later system idle transition and a wake are observations. They
        // must not reissue the command or reset its one-per-close budget.
        await writeFile(join(path, "display-state"), "0");
        await instance.event("test-display-confirmed");
        await writeFile(join(path, "display-state"), "1");
        await instance.event("test-display-relit");
        await writeFile(join(path, "lid-state"), "open");
        assert.equal((await instance.event("test-display", 2)).action, "wake");
        await writeFile(join(path, "display-no-effect"), "no");
        await writeFile(join(path, "lid-state"), "closed");
        assert.equal((await instance.event("test-display", 3)).action, "sleep");
        await instance.event("test-display-confirmed", 2);
        instance.retire();
        assert.equal((await instance.done).code, 0);
        assert.equal(await state(path), "0");
      },
    );
    await test(
      "a panel already asleep on admission gets neither a display command nor a synthetic wake",
      { timeout: 18000 },
      async (t) => {
        const path = await mockDirectory(t);
        await writeFile(join(path, "lid-state"), "closed", { mode: 0o600 });
        await writeFile(join(path, "external-displays"), "no", { mode: 0o600 });
        await writeFile(join(path, "display-state"), "0", { mode: 0o600 });
        const instance = launch(t, ["--mock-root", path], true);
        await instance.event("test-display-tick");
        await writeFile(join(path, "lid-state"), "open");
        await instance.event("test-display-tick", 2);
        instance.retire();
        assert.equal((await instance.done).code, 0);
        assert.equal(
          instance.events.some((event) => event.event === "test-display"),
          false,
        );
        assert.equal(
          instance.events.some((event) => event.event === "test-display-child"),
          false,
        );
        assert.equal(await readFile(join(path, "display-state"), "utf8"), "0");
      },
    );
    for (const cancellation of ["timeout", "reopen", "hotplug", "retirement"]) {
      await test(
        `a stalled display command is reaped on ${cancellation} without a late fallback`,
        { timeout: 18000 },
        async (t) => {
          const path = await mockDirectory(t);
          await writeFile(join(path, "lid-state"), "closed", { mode: 0o600 });
          await writeFile(join(path, "external-displays"), "no", { mode: 0o600 });
          await writeFile(join(path, "display-stalled"), "yes", { mode: 0o600 });
          const instance = launch(t, ["--mock-root", path], true);
          const command = await instance.event("test-display-child");
          if (cancellation === "reopen") await writeFile(join(path, "lid-state"), "open");
          if (cancellation === "hotplug") await writeFile(join(path, "external-displays"), "yes");
          if (cancellation === "retirement") instance.retire();
          assert.equal(
            (await instance.event("test-display-cancelled")).timedOut,
            cancellation === "timeout",
          );
          assert.equal((await instance.event("test-display-refused")).phase, "sleep");
          const observer = launch(t, [
            "--observe",
            String(command.pid),
            String(command.seconds),
            String(command.micros),
          ]);
          assert.equal((await observer.event(["observing", "retired"])).event, "retired");
          await observer.done;
          if (cancellation !== "retirement") {
            await instance.event("test-display-tick");
            assert.equal(await state(path), "1");
          }
          instance.retire();
          assert.equal((await instance.done).code, 0);
          assert.equal(await state(path), "0");
          assert.equal(
            instance.events.some((event) => event.event === "test-display-fallback"),
            false,
          );
          assert.equal(
            instance.events.filter((event) => event.event === "test-display-child").length,
            1,
          );
          assert.deepEqual(
            instance.events
              .filter((event) => event.event === "test-display")
              .map((event) => event.action),
            cancellation === "reopen" ? ["wake"] : [],
          );
        },
      );
    }
    await test(
      "refused display control retains work protection until its actual input expires",
      { timeout: 18000 },
      async (t) => {
        const path = await mockDirectory(t);
        await writeFile(join(path, "lid-state"), "closed", { mode: 0o600 });
        await writeFile(join(path, "external-displays"), "no", { mode: 0o600 });
        await writeFile(join(path, "display-refused"), "yes", { mode: 0o600 });
        const instance = launch(t, ["--mock-root", path], true);
        assert.equal((await instance.event("test-display-refused")).phase, "sleep");
        await instance.event("active");
        await instance.event("test-display-tick", 2);
        assert.equal(await state(path), "1");
        assert.equal(
          instance.events.some((value) => value.event === "test-display"),
          false,
        );
        assert.equal(
          instance.events.filter((value) => value.event === "test-display-refused").length,
          1,
        );
        instance.stopPings();
        assert.equal((await instance.event("stopped")).resetAccepted, true);
        await instance.done;
        assert.equal(await state(path), "0");
      },
    );
    await test(
      "unavailable display inventory excludes display writes and recovers without retiring work",
      { timeout: 18000 },
      async (t) => {
        const path = await mockDirectory(t);
        await writeFile(join(path, "lid-state"), "closed", { mode: 0o600 });
        await writeFile(join(path, "external-displays"), "refused", { mode: 0o600 });
        const instance = launch(t, ["--mock-root", path], true);
        assert.equal((await instance.event("test-display-refused")).phase, "inventory");
        await instance.event("active");
        await instance.event("test-display-tick");
        assert.equal(await state(path), "1");
        assert.equal(
          instance.events.some((value) => value.event === "test-display"),
          false,
        );
        assert.equal(
          instance.events.filter((value) => value.event === "test-display-refused").length,
          1,
        );
        await writeFile(join(path, "external-displays"), "no");
        assert.equal((await instance.event("test-display")).action, "sleep");
        instance.retire();
        assert.equal((await instance.event("stopped")).resetAccepted, true);
        assert.equal((await instance.done).code, 0);
        assert.equal(await state(path), "0");
      },
    );
    await test(
      "only fresh native renewals restore a rewritten shared lid bit",
      { timeout: 18000 },
      async (t) => {
        const path = await mockDirectory(t);
        const instance = launch(t, ["--mock-root", path]);
        instance.send("renew");
        await instance.event("active");
        assert.equal(await state(path), "1");
        await writeFile(join(path, "power-state"), "0");
        await instance.event("test-display-tick");
        // Policy polling alone must not rearm the global bit.
        assert.equal(await state(path), "0");
        instance.send("renew");
        await instance.event("test-power-renewed", 2);
        assert.equal(await state(path), "1");
        instance.retire();
        assert.equal((await instance.event("stopped")).resetAccepted, true);
        await instance.done;
        assert.equal(await state(path), "0");
      },
    );
    await test(
      "a refused transient wake does not replay or retain the raw power lease after cleanup",
      { timeout: 18000 },
      async (t) => {
        const path = await mockDirectory(t);
        await writeFile(join(path, "lid-state"), "closed", { mode: 0o600 });
        await writeFile(join(path, "external-displays"), "no", { mode: 0o600 });
        await writeFile(join(path, "display-wake-refused"), "yes", { mode: 0o600 });
        const instance = launch(t, ["--mock-root", path], true);
        await instance.event("active");
        await instance.event("test-display");
        await writeFile(join(path, "lid-state"), "open");
        assert.equal((await instance.event("test-display-refused")).phase, "wake");
        await instance.event(
          "test-display-tick",
          instance.events.filter((value) => value.event === "test-display-tick").length + 1,
        );
        assert.equal(
          instance.events.filter((value) => value.event === "test-display-refused").length,
          1,
        );
        assert.equal(await state(path), "1");
        instance.retire();
        assert.equal((await instance.event("stopped")).resetAccepted, true);
        assert.equal((await instance.done).code, 0);
        assert.equal(await state(path), "0");
        const next = launch(t, ["--mock-root", path], true);
        await next.event("active");
        next.retire();
        await next.done;
        assert.equal(await state(path), "0");
      },
    );
    await test(
      "a failed wake-assertion release retires the helpers instead of retaining display activity",
      { timeout: 18000 },
      async (t) => {
        const path = await mockDirectory(t);
        await writeFile(join(path, "lid-state"), "closed", { mode: 0o600 });
        await writeFile(join(path, "external-displays"), "no", { mode: 0o600 });
        const instance = launch(t, ["--mock-root", path], true);
        await instance.event("active");
        await instance.event("test-display");
        await writeFile(join(path, "display-wake-release-refused"), "yes", { mode: 0o600 });
        await writeFile(join(path, "lid-state"), "open");
        assert.equal((await instance.event("stopped")).resetAccepted, true);
        assert.notEqual((await instance.done).code, 0);
        assert.equal(await state(path), "0");
        const next = launch(t, ["--mock-root", path], true);
        await next.event("active");
        next.retire();
        await next.done;
        assert.equal(await state(path), "0");
      },
    );
    for (const fault of ["crash", "freeze"]) {
      for (const lid of ["open", "closed"]) {
        await test(
          `supervisor recovers a ${fault} worker's owned display request with the lid ${lid}`,
          { timeout: 18000 },
          async (t) => {
            const path = await mockDirectory(t);
            await writeFile(join(path, "lid-state"), "closed", { mode: 0o600 });
            await writeFile(join(path, "external-displays"), "no", { mode: 0o600 });
            const instance = launch(t, ["--mock-root", path], true);
            await instance.event("active");
            assert.equal((await instance.event("test-display")).action, "sleep");
            // Hold the exact worker before changing the physical-lid fixture,
            // so only its joined supervisor can perform the recovery wake.
            instance.send("freeze-worker");
            await instance.event("test-worker-frozen");
            await writeFile(join(path, "lid-state"), lid);
            if (fault === "crash") instance.send("crash-worker");
            assert.equal((await instance.event("stopped")).resetAccepted, true);
            await instance.done;
            assert.deepEqual(
              instance.events
                .filter((value) => value.event === "test-display")
                .map((value) => value.action),
              lid === "open" ? ["sleep", "wake"] : ["sleep"],
            );
            assert.equal(await state(path), "0");
          },
        );
      }
    }
    for (const action of [
      "stop",
      "parent-heartbeat-loss",
      "crash-worker",
      "freeze-worker",
      "malformed",
    ]) {
      await test(`native lease cleanup: ${action}`, { timeout: 18000 }, async (t) => {
        const path = await mockDirectory(t);
        const instance = launch(t, ["--mock-root", path], true);
        await instance.event("active");
        assert.equal(await state(path), "1");
        if (action === "stop") instance.retire();
        else if (action === "parent-heartbeat-loss") instance.stopPings();
        else if (action === "malformed") instance.child.stdin.write("x".repeat(300));
        else instance.send(action);
        assert.equal((await instance.event("stopped")).resetAccepted, true);
        await instance.done;
        assert.equal(await state(path), "0");
      });
    }
    for (const signal of ["SIGKILL", "SIGSTOP"]) {
      await test(
        `surviving worker retires a watchdog after ${signal}`,
        { timeout: 18000 },
        async (t) => {
          const path = await mockDirectory(t);
          const instance = launch(t, ["--mock-root", path], true);
          const worker = await instance.event("test-worker");
          await instance.event("active");
          const observer = await workerObserver(t, worker);
          instance.child.kill(signal);
          await observer.event("retired");
          await observer.done;
          assert.equal(await state(path), "0");
          if (signal === "SIGSTOP") instance.child.kill("SIGCONT");
          await instance.done;
          const next = launch(t, ["--mock-root", path], true);
          await next.event("active");
          next.retire();
          await next.done;
          assert.equal(await state(path), "0");
        },
      );
    }
    await test(
      "simultaneous native requests cannot claim another owner's flock",
      { timeout: 18000 },
      async (t) => {
        const path = await mockDirectory(t);
        const first = launch(t, ["--mock-root", path], true);
        await first.event("active");
        const other = launch(t, ["--mock-root", path], true);
        assert.equal((await other.event("paused")).reason, "lease-busy");
        await other.done;
        assert.equal(await state(path), "1");
        first.retire();
        await first.done;
        assert.equal(await state(path), "0");
      },
    );
    await test(
      "unsafe native lock symlinks are refused before any power mutation",
      { timeout: 18000 },
      async (t) => {
        const path = await mockDirectory(t);
        const target = join(path, "untouched");
        await writeFile(target, "unchanged", { mode: 0o600 });
        await symlink(target, join(path, "lease.lock"));
        const instance = launch(t, ["--mock-root", path], true);
        assert.equal((await instance.event("paused")).reason, "native-refused");
        await instance.done;
        assert.equal(await readFile(target, "utf8"), "unchanged");
      },
    );
  } else {
    await test(
      "real idle assertion renews beyond its OS timeout and retires without a display assertion",
      { timeout: 25000 },
      async (t) => {
        const before = launch(t, ["--inspect"]);
        const baseline = await before.event("inspection");
        await before.done;
        // The global lid switch cannot be isolated from an active user's
        // Cafe session. Never stop it or use a second lock namespace just to
        // qualify our test. This is an explicit opt-in resource precondition;
        // the isolated fault tests still assert exclusive ownership normally.
        if (baseline.count > 0) {
          t.skip("An active Cafe closed-lid session owns the shared native power state.");
          return;
        }
        assert.equal(baseline.count, 0);
        const instance = launch(t, [], true);
        const opening = await instance.event(["ready", "paused"]);
        if (opening.event === "paused" && opening.reason === "lease-busy") {
          await instance.done;
          t.skip("Another Cafe session acquired the native power lease before live admission.");
          return;
        }
        await instance.event("active");
        // Controlled passage beyond the eight-second OS deadline proves actual
        // renewal; this is not a retry, provider probe or altered production cap.
        await new Promise((resolve) => setTimeout(resolve, 9500));
        const during = launch(t, ["--inspect"]);
        const active = await during.event("inspection");
        await during.done;
        assert.equal(active.count, 1);
        assert.equal(active.displayCount, 0);
        instance.retire();
        assert.equal((await instance.event("stopped")).resetAccepted, true);
        await instance.done;
        const after = launch(t, ["--inspect"]);
        assert.equal((await after.event("inspection")).count, 0);
        await after.done;
      },
    );
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
