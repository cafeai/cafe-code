// Test-only MSP peer. No Muse binary, user home, model, or credentials.
const { createInterface } = require("node:readline");
const { appendFileSync, realpathSync } = require("node:fs");
const { join } = require("node:path");
const { strict: assert } = require("node:assert");

const mode = process.env.FIXTURE_MODE;
const management = mode.startsWith("mcp-");
const sessionId = "0a12e4ae-124f-7001-98c7-4ff7163dd936";
// Match the native canonicalization used for MSP workspace roots, including Windows 8.3 aliases.
const root = realpathSync.native(process.cwd());
const modelId = "muse-ember-1.1";
const session = {
  sessionId,
  kind: "root",
  modelId,
  workspaceRoot: root,
  providerId: "meta",
  activeTurnId: null,
  status: "idle",
  quiescent: mode !== "background",
  approvalMode: { mode: "allowAll" },
  permissionState: {
    profileId: ":unrestricted",
    reviewerAuthority: "none",
    axes: {
      filesystem: "unrestricted",
      network: mode === "sandbox" ? "disabled" : "enabled",
      approval: "allowAll",
      reviewer: "none",
    },
  },
};
const trace = (method) => appendFileSync("fixture-calls", method + "\n");
assert.deepEqual(process.argv.slice(2), [
  "serve",
  "--provider",
  "meta",
  "--contributor-mode",
  "off",
  "--trust-workspace",
  "--disable-sandbox",
]);
assert.equal(process.env.META_API_KEY, undefined);
assert.equal(process.env.MUSE_NO_AUTO_UPDATE, "1");
let started = false;
let reads = 0;
let seq = 0;
let turnId;
let presented = false;
const steers = [];
const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n");
const event = (method, params, id) =>
  send({ id, method, params: { sessionId, viewCursor: "v15:fixture:" + ++seq, ...params } });
const terminal = (terminal) => event("turn/completed", { turnId, terminal });
const input = createInterface({ input: process.stdin });
input.once("close", () => trace("closed"));
input.on("line", (line) => {
  const { id, method, params: p, result } = JSON.parse(line);
  if (id === "question-display") {
    assert.deepEqual(result, {});
    presented = true;
    return;
  }
  trace(method);
  const ok = (result) => send({ id, result });
  switch (method) {
    case "initialize": {
      assert.equal(p.capabilities.experimentalApi, true);
      assert.deepEqual(
        p.capabilities.requestedCapabilities,
        management ? ["sessionMcp"] : undefined,
      );
      const hello = {
        serverInfo: { name: "muse", version: mode === "private-newer" ? "1.5.2" : "1.5.1" },
        museHome: mode.startsWith("private") ? join(process.env.XDG_DATA_HOME, "muse") : root,
        experimentalApi: true,
        grantedCapabilities: management && mode !== "mcp-unavailable" ? ["sessionMcp"] : [],
        sessionDurability: "durable",
        schema: {
          version: 1,
          compatibilityEpoch: 2,
          fingerprint: "sha256:33703b4303bfe0605a52bb2b29607a34709f1cc25acc4e429b320079c97759d2",
          experimentalFingerprint:
            mode === "incompatible"
              ? "other"
              : "sha256:25544b836f94c986c64e57467dbcd5b09c1db58aaba0e863dab51f479b2aa9cf",
        },
      };
      return ok(hello);
    }
    case "initialized":
      return;
    case "account/read":
      return ok({
        credentialRequired: true,
        state:
          mode === "key" ||
          mode === "mcp-key" ||
          (mode === "switch" && ++reads > 3) ||
          (mode === "steer-switch" && turnId)
            ? "apiKey"
            : "accountLogin",
        label: "test-private",
      });
    case "usage/refresh":
      return ok({ subscriptionActive: mode !== "inactive" });
    case "model/list": {
      const source = { profileId: null, providerId: "meta" };
      return ok({
        ...source,
        source: "providerCatalog",
        models: [
          { ...source, modelId, displayLabel: "Ember", isDefault: true, variants: ["high", "max"] },
        ],
      });
    }
    case "session/read":
      assert.equal(p.sessionId, sessionId);
      assert.equal(p.excludeItems, true);
      return ok({
        session: {
          ...session,
          ...(started ? {} : { status: "notLoaded" }),
          ...(turnId && mode.startsWith("steer") && mode !== "steer-idle"
            ? {
                status: mode === "steer-wait" ? "needsInput" : "running",
                activeTurnId: mode === "steer-foreign" ? sessionId : turnId,
              }
            : {}),
        },
        pendingRequests: [],
        recoveryObservation: { sessionId, requestedMode: "off", effectiveMode: "off" },
      });
    case "session/start":
    case "session/resume":
      assert.equal(p.modelId, modelId);
      assert.equal(p.permissionProfile, ":unrestricted");
      assert.equal(p.recoveryMode, "off");
      if (mode === "mcp-roots") {
        assert.deepEqual(p.workspaceRoots, [root, join(root, "extra")]);
      } else assert.deepEqual(p.workspaceRoots, [root]);
      if (management) {
        const servers = p.config.mcpServers;
        const [name] = Object.keys(servers);
        assert.equal(Object.keys(servers).length, 1);
        assert.match(name, /^cafe-code-[a-f0-9]{16}$/);
        const server = servers[name];
        assert.equal(server.transport, "stdio");
        assert.equal(server.framing, "lineDelimitedJson");
        assert.equal(server.mode, "optional");
        assert.equal(server.command, process.execPath);
        assert.deepEqual(server.env, { ELECTRON_RUN_AS_NODE: "1" });
        assert.equal(server.args.length, 2);
        assert.equal(JSON.stringify(p).includes("cafe-mgmt-session:"), false);
        trace(name);
      } else assert.equal(p.config, undefined);
      if (method === "session/resume") {
        assert.equal(p.sessionId, sessionId);
        assert.equal(p.autoRecover, false);
        if (mode === "foreign" || mode === "mcp-foreign")
          return ok({
            session: { ...session, sessionId: "0a12e4ae-124f-7001-98c7-4ff7163dd937" },
            pendingRequests: [],
          });
      }
      started = true;
      return ok({ session, pendingRequests: [] });
    case "turn/start": {
      assert.equal(p.sessionId, sessionId);
      assert.equal(p.reasoningEffort, "high");
      assert.equal(p.input[0].text, "fixture");
      if (mode === "image")
        assert.deepEqual(p.input[1], {
          type: "image",
          mediaType: "image/png",
          base64Data: "iVBORw0KGgo=",
        });
      assert.equal(p.commandId[14], "7");
      turnId = p.commandId;
      if (mode === "lost") {
        process.exitCode = 1;
        input.close();
        process.stdin.destroy();
        return;
      }
      if (mode === "reject")
        return send({
          id,
          error: { code: -32030, message: "test-private", data: { prompt: p.input } },
        });
      ok({
        commandId: turnId,
        status: "accepted",
        turnId,
        startedNewTurn: true,
        disposition: "started",
      });
      event("turn/started", { turnId, commandId: turnId });
      if (mode === "usage") {
        const observation = {
          observedAtMs: 1800000000123,
          tier: "internal-tier",
          window: { usedPercent: 18, windowDurationMins: 300, resetsAtMs: 1800000010000 },
          weekly: { usedPercent: 36, resetsAtMs: 1801000000000 },
        };
        send({ method: "usage/changed", params: { ...observation, weekly: null } });
        event("usage/changed", { ...observation, sessionId: "foreign" });
        send({ method: "usage/changed", params: observation });
      }
      event("turn/completed", { turnId: "wrong", terminal: "failed" });
      if (mode.startsWith("steer")) return;
      if (mode === "hold") {
        event("turn/foregroundCompleted", { turnId });
        return;
      }
      if (mode === "revoked" || mode === "mcp-revoked") {
        event("account/changed", { credentialRequired: true, state: "loggedOut" });
        return;
      }
      if (mode === "ask") {
        event(
          "userInput/request",
          {
            turnId,
            itemId: "item",
            userInputId: "question",
            questions: [
              {
                id: "q",
                header: "Pick",
                question: "Which one?",
                selection: { mode: "single" },
                options: [{ label: "alpha" }, { label: "beta" }],
              },
            ],
          },
          "question-display",
        );
        return;
      }
      const item = {
        kind: "agentMessage",
        turnId,
        itemId: "answer",
        status: "inProgress",
        revision: 1,
        text: "",
      };
      event("item/started", { item });
      event("item/delta", { itemId: "answer", field: "text", delta: "reply" });
      event("item/completed", {
        item: { ...item, status: "completed", revision: 2, text: "reply" },
      });
      terminal("completed");
      terminal("completed");
      return;
    }
    case "turn/steer": {
      assert.equal(p.sessionId, sessionId);
      assert.equal(p.expectedTurnId, turnId);
      assert.equal(p.commandId[14], "7");
      assert.notEqual(p.commandId, turnId);
      assert.equal(p.input[0].text, "redirect");
      assert.deepEqual(Object.keys(p).toSorted(), [
        "commandId",
        "expectedTurnId",
        "input",
        "sessionId",
      ]);
      const original = turnId;
      const commandId = p.commandId;
      const ack = { commandId, status: "accepted", turnId };
      const item = (id) => ({
        kind: "userMessage",
        itemId: id,
        commandId: id,
        turnId,
        status: "completed",
        revision: 1,
        steered: true,
      });
      if (mode === "steer-mismatch") {
        ok({ ...ack, turnId: commandId });
        terminal("completed");
        return;
      }
      if (mode === "steer-lost") {
        process.stdin.destroy();
        input.close();
        return;
      }
      if (mode.startsWith("steer-stop")) steers.push(commandId);
      if (mode === "steer-early") {
        event("item/completed", { item: item(commandId) });
        ok(ack);
        event("item/completed", { item: item(commandId) });
        terminal("completed");
        return;
      }
      ok(ack);
      if (mode === "steer-invalid") {
        event("item/completed", { sessionId: "other", item: item(commandId) });
        event("item/completed", { item: { ...item(commandId), turnId: "other" } });
        event("item/completed", { item: item("sibling") });
        event("item/completed", { item: { ...item(commandId), steered: false } });
        event("item/completed", { item: { ...item(commandId), kind: "agentMessage" } });
        event("item/completed", { item: { ...item(commandId), status: "failed" } });
        terminal("cancelled");
        return;
      }
      if (mode === "steer-gap" || mode === "steer-foreign-start") {
        terminal("completed");
        if (mode === "steer-foreign-start") event("turn/started", { turnId: "other", commandId });
        return;
      }
      if (mode === "steer-multiple") {
        steers.push(commandId);
        if (steers.length === 1) return;
        terminal("completed");
        turnId = steers[0];
        event("turn/started", { commandId: turnId, turnId });
        event("turn/completed", { turnId: original, terminal: "completed" });
        for (const id of steers) event("item/completed", { item: item(id) });
        event("item/completed", {
          item: {
            kind: "agentMessage",
            turnId,
            itemId: "next-answer",
            status: "completed",
            revision: 1,
            text: "new reply",
          },
        });
      }
      return;
    }
    case "turn/unqueue": {
      assert.equal(p.sessionId, sessionId);
      assert.ok(steers.includes(p.turnId));
      assert.notEqual(p.commandId, p.turnId);
      if (mode === "steer-stop-refused")
        return send({ id, error: { code: -32030, message: "unknown" } });
      ok({ status: "accepted", turnId: p.turnId, commandId: p.commandId });
      event("turn/unqueued", { turnId: p.turnId, commandId: p.commandId });
      if (mode === "steer-stop-confirmed")
        event("turn/unqueued", { turnId: p.turnId, commandId: p.turnId });
      return;
    }
    case "turn/interrupt":
      assert.equal(p.turnId, turnId);
      ok({ status: "accepted", commandId: p.commandId, turnId });
      terminal("cancelled");
      return;
    case "userInput/answer":
      assert.equal(presented, true);
      assert.equal(p.userInputId, "question");
      assert.deepEqual(p.answers, [{ questionId: "q", selectedLabel: "alpha" }]);
      ok({ status: "accepted", commandId: p.commandId, userInputId: "question" });
      event("userInput/settled", {
        userInputId: "question",
        outcome: "answered",
        answers: p.answers,
      });
      terminal("completed");
      return;
    default:
      throw Error("Unexpected fixture request");
  }
});
