import assert from "node:assert/strict";

import {
  OpenCodeSettings,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ProviderRuntimeEvent,
  type UsageAccountingSnapshot,
} from "@cafecode/contracts";
import { createModelSelection } from "@cafecode/shared/model";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vitest";

import { ServerConfig } from "../config.ts";
import { makeOpenCodeTextGeneration } from "../textGeneration/OpenCodeTextGeneration.ts";
import { AuxiliaryUsage } from "../usageStats/Services/AuxiliaryUsage.ts";
import { makeOpenCodeAdapter } from "./Layers/OpenCodeAdapter.ts";
import { checkOpenCodeProviderStatus } from "./Layers/OpenCodeProvider.ts";
import {
  buildOpenCodePermissionRules,
  OpenCodeRuntime,
  resolveOpenCodeSessionConfig,
  type OpenCodeRuntimeShape,
} from "./opencodeRuntime.ts";
import {
  createOpenCodeV2Client,
  fromOpenCodeV2PermissionRules,
  parseOpenCodeMajorVersion,
  probeOpenCodeServerProtocol,
  resolveOpenCodeProtocolForVersion,
  toOpenCodeV2PermissionRules,
} from "./opencodeV2Client.ts";

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeSseResponse(
  events: ReadonlyArray<unknown>,
  options?: { readonly keepOpenUntilAbort?: AbortSignal | undefined },
): Response {
  const payload = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
  const encoder = new TextEncoder();
  const signal = options?.keepOpenUntilAbort;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (payload.length > 0) {
        controller.enqueue(encoder.encode(payload));
      }
      if (!signal) {
        controller.close();
        return;
      }
      const close = () => {
        try {
          controller.close();
        } catch {
          // Stream already closed.
        }
      };
      if (signal.aborted) {
        close();
      } else {
        signal.addEventListener("abort", close, { once: true });
      }
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

describe("OpenCode 2 protocol helpers", () => {
  it("detects major versions and maps V1/V2 permission rules round-trip", () => {
    expect(parseOpenCodeMajorVersion("2.6.6")).toBe(2);
    expect(parseOpenCodeMajorVersion("1.19.4")).toBe(1);
    expect(parseOpenCodeMajorVersion("invalid")).toBeNull();
    expect(resolveOpenCodeProtocolForVersion("2.6.6")).toBe("v2");
    expect(resolveOpenCodeProtocolForVersion("1.19.6")).toBe("v1");
    expect(resolveOpenCodeProtocolForVersion(null)).toBe("v1");

    const v1Rules = buildOpenCodePermissionRules("approval-required");
    const v2Rules = toOpenCodeV2PermissionRules(v1Rules);
    expect(v2Rules).toContainEqual({ action: "shell", resource: "*", effect: "ask" });
    expect(fromOpenCodeV2PermissionRules(v2Rules)).toEqual(v1Rules);
  });

  it("emits native OpenCode 2 mcp.servers config and preserves V1/V2 shadowing", () => {
    const updatedAt = "2026-12-21T09:00:00.000Z";
    const binding = {
      name: "cafe-code",
      launch: {
        command: "/usr/bin/node",
        args: ["/private/bridge.mjs", "/private/connection.json"],
        env: { ELECTRON_RUN_AS_NODE: "1" },
      },
    };
    const launch = resolveOpenCodeSessionConfig(
      binding,
      [
        {
          id: "shadowed-v2",
          name: "notes",
          updatedAt,
          transport: "stdio",
          command: "node",
          args: ["notes.js"],
          env: {},
          hasSensitiveEnv: false,
        },
        {
          id: "admitted-v2",
          name: "issues",
          updatedAt,
          transport: "http",
          url: "http://127.0.0.1:12345/mcp/remote/issues",
          headers: { Authorization: "Bearer synthetic" },
          hasSensitiveHeaders: true,
        },
      ],
      JSON.stringify({ mcp: { servers: { notes: { disabled: true } } } }),
      "v2",
    );
    expect(JSON.parse(launch.content)).toEqual({
      mcp: {
        servers: {
          notes: { disabled: true },
          "cafe-code": {
            type: "local",
            command: ["/usr/bin/node", "/private/bridge.mjs", "/private/connection.json"],
            environment: { ELECTRON_RUN_AS_NODE: "1" },
          },
          issues: {
            type: "remote",
            url: "http://127.0.0.1:12345/mcp/remote/issues",
            headers: { Authorization: "Bearer synthetic" },
            oauth: false,
          },
        },
      },
    });
    expect(launch.globalMcpSelection).toEqual([{ id: "admitted-v2", updatedAt }]);
    expect(resolveOpenCodeSessionConfig().content).toBe("{}");
  });

  it("probes /api/info to distinguish V2 servers, V1 servers, and auth rejections", async () => {
    const v2Result = await probeOpenCodeServerProtocol({
      baseUrl: "http://127.0.0.1:4096",
      serverPassword: "pw",
      fetch: async (url, init) => {
        expect(String(url)).toBe("http://127.0.0.1:4096/api/info");
        expect((init?.headers as Record<string, string>)?.Authorization).toBe(
          `Basic ${Buffer.from("opencode:pw").toString("base64")}`,
        );
        return makeJsonResponse({ version: "2.6.6", pid: 123, urls: ["http://127.0.0.1:4096"] });
      },
    });
    expect(v2Result).toEqual({ protocol: "v2", version: "2.6.6" });

    const v1Result = await probeOpenCodeServerProtocol({
      baseUrl: "http://127.0.0.1:4096",
      fetch: async () => new Response("Not Found", { status: 404 }),
    });
    expect(v1Result).toEqual({ protocol: "v1", version: null });

    await expect(
      probeOpenCodeServerProtocol({
        baseUrl: "http://127.0.0.1:4096",
        serverPassword: "wrong-secret-password",
        fetch: async () => new Response("Unauthorized", { status: 401 }),
      }),
    ).rejects.toMatchObject({ response: { status: 401 } });
  });
});

describe("createOpenCodeV2Client", () => {
  it("loads providers, chat models, context limits, defaultVariant, and agents (including cold-start bootstrap)", async () => {
    let providerCalls = 0;
    const client = createOpenCodeV2Client({
      baseUrl: "http://127.0.0.1:4096",
      directory: "/workspace",
      serverPassword: "pw",
      bootstrapTimeoutMs: 500,
      fetch: async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/api/location") {
          return makeJsonResponse({ directory: "/workspace" });
        }
        if (url.pathname === "/api/event") {
          return makeSseResponse([
            { type: "server.connected", data: {} },
            { type: "model.updated", data: {} },
          ]);
        }
        if (url.pathname === "/api/provider") {
          providerCalls += 1;
          if (providerCalls === 1) return makeJsonResponse({ data: [] });
          return makeJsonResponse({
            data: [
              { id: "openai", name: "OpenAI", activation: "enabled" },
              { id: "disabled-prov", name: "Disabled", activation: "disabled" },
            ],
          });
        }
        if (url.pathname === "/api/model") {
          if (providerCalls === 1) return makeJsonResponse({ data: [] });
          return makeJsonResponse({
            data: [
              {
                id: "gpt-5.4",
                providerID: "openai",
                name: "GPT-5.4",
                type: "chat",
                enabled: true,
                variants: [{ id: "low" }, { id: "high" }],
                experimental: { defaultVariant: "high" },
                limit: { context: 128_000, output: 16_384 },
              },
              {
                id: "embed-1",
                providerID: "openai",
                name: "Embed",
                type: "embedding",
                enabled: true,
              },
              {
                id: "hidden-model",
                providerID: "disabled-prov",
                name: "Hidden",
                type: "chat",
                enabled: true,
              },
            ],
          });
        }
        if (url.pathname === "/api/agent") {
          return makeJsonResponse({
            data: [
              { id: "build", name: "Build", mode: "primary", hidden: false },
              { id: "plan", name: "Plan", mode: "primary", hidden: false },
              { id: "sub", name: "Sub", mode: "subagent", hidden: false },
            ],
          });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    const providers = await client.provider.list();
    expect(providerCalls).toBe(2);
    expect(providers.data?.connected).toEqual(["openai"]);
    expect(providers.data?.all).toEqual([
      {
        id: "openai",
        name: "OpenAI",
        models: {
          "gpt-5.4": {
            id: "gpt-5.4",
            name: "GPT-5.4",
            variants: { low: {}, high: {} },
            defaultVariant: "high",
            limit: { context: 128_000, output: 16_384 },
          },
        },
      },
    ]);

    const agents = await client.app.agents();
    expect(agents.data?.map((agent) => ({ name: agent.name, mode: agent.mode }))).toEqual([
      { name: "build", mode: "primary" },
      { name: "plan", mode: "primary" },
      { name: "sub", mode: "subagent" },
    ]);
  });

  it("handles session CRUD, prompt, compact, revert, permission reply, and form reply", async () => {
    const requests: Array<{ method: string; path: string; body?: unknown }> = [];
    let sessionPermissions = [{ action: "*", resource: "*", effect: "allow" as const }];
    const messages = [
      { id: "msg_u1", type: "user", time: { created: 10 }, text: "First" },
      {
        id: "msg_a1",
        type: "assistant",
        time: { created: 11, completed: 12 },
        agent: "build",
        model: { providerID: "openai", id: "gpt-5" },
        content: [{ type: "text", text: "One" }],
      },
      { id: "msg_u2", type: "user", time: { created: 20 }, text: "Second" },
      {
        id: "msg_a2",
        type: "assistant",
        time: { created: 21, completed: 22 },
        agent: "build",
        model: { providerID: "openai", id: "gpt-5" },
        content: [{ type: "text", text: "Two" }],
      },
    ];

    const client = createOpenCodeV2Client({
      baseUrl: "http://127.0.0.1:4096",
      directory: "/workspace",
      serverPassword: "secret",
      fetch: async (input, init) => {
        const url = new URL(String(input));
        const method = init?.method ?? "GET";
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        requests.push({ method, path: url.pathname, ...(body !== undefined ? { body } : {}) });

        if (method === "POST" && url.pathname === "/api/session") {
          sessionPermissions = body.permissions ?? sessionPermissions;
          return makeJsonResponse({
            data: {
              id: "ses_1",
              location: { directory: "/workspace" },
              permissions: sessionPermissions,
            },
          });
        }
        if (method === "GET" && url.pathname === "/api/session/ses_1") {
          return makeJsonResponse({
            data: {
              id: "ses_1",
              location: { directory: "/workspace" },
              permissions: sessionPermissions,
            },
          });
        }
        if (method === "PATCH" && url.pathname === "/api/session/ses_1") {
          sessionPermissions = body.permissions;
          return new Response(null, { status: 204 });
        }
        if (method === "GET" && url.pathname === "/api/session/active") {
          return makeJsonResponse({ data: { ses_1: { type: "running" } } });
        }
        if (
          method === "POST" &&
          (url.pathname === "/api/session/ses_1/agent" ||
            url.pathname === "/api/session/ses_1/model" ||
            url.pathname === "/api/session/ses_1/revert/commit" ||
            url.pathname === "/api/session/ses_1/permission/perm_1/reply" ||
            url.pathname === "/api/session/ses_1/form/frm_1/reply")
        ) {
          return new Response(null, { status: 204 });
        }
        if (method === "POST" && url.pathname === "/api/session/ses_1/prompt") {
          return makeJsonResponse({ data: { id: "msg_u3", sessionID: "ses_1" } });
        }
        if (method === "POST" && url.pathname === "/api/session/ses_1/interrupt") {
          return makeJsonResponse({ interrupted: true });
        }
        if (method === "POST" && url.pathname === "/api/session/ses_1/compact") {
          return makeJsonResponse({ data: { id: "cmp_1", sessionID: "ses_1" } });
        }
        if (method === "GET" && url.pathname === "/api/event") {
          if (url.searchParams.getAll("types").includes("session.compaction.ended")) {
            return makeSseResponse([
              {
                type: "session.compaction.ended",
                data: { sessionID: "ses_1", reason: "manual", text: "ok" },
              },
            ]);
          }
          return makeSseResponse([
            {
              type: "permission.asked",
              data: { id: "perm_1", sessionID: "ses_1", action: "shell", resources: ["ls"] },
            },
            {
              type: "form.created",
              data: {
                form: {
                  id: "frm_1",
                  sessionID: "ses_1",
                  title: "Questions",
                  fields: [
                    {
                      key: "q0",
                      title: "Color",
                      description: "Pick color?",
                      type: "string",
                      options: [{ value: "red", label: "Red", description: "Crimson" }],
                    },
                    {
                      key: "q1",
                      title: "Tags",
                      description: "Pick tags?",
                      type: "multiselect",
                      options: [
                        { value: "a", label: "Alpha" },
                        { value: "b", label: "Beta" },
                      ],
                    },
                  ],
                },
              },
            },
          ]);
        }
        if (method === "GET" && url.pathname === "/api/session/ses_1/message") {
          if (url.searchParams.has("cursor") && url.searchParams.has("order")) {
            return makeJsonResponse(
              { _tag: "InvalidCursorError", message: "Cursor cannot be combined with order" },
              400,
            );
          }
          if (url.searchParams.get("cursor") === "page2") {
            return makeJsonResponse({ data: messages.slice(2), cursor: { next: null } });
          }
          return makeJsonResponse({ data: messages.slice(0, 2), cursor: { next: "page2" } });
        }
        if (method === "POST" && url.pathname === "/api/session/ses_1/revert/stage") {
          return makeJsonResponse({ data: { messageID: body.messageID } });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    const created = await client.session.create({
      title: "Chat",
      permission: [{ permission: "bash", pattern: "*", action: "ask" }],
    });
    expect(created.data?.permission).toEqual([{ permission: "bash", pattern: "*", action: "ask" }]);

    const active = await client.session.status({ directory: "/workspace" });
    expect(active.data).toEqual({ ses_1: { type: "busy" } });

    const updated = await client.session.update({
      sessionID: "ses_1",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    });
    expect(updated.data?.permission).toEqual([{ permission: "*", pattern: "*", action: "allow" }]);

    await client.session.promptAsync({
      sessionID: "ses_1",
      model: { providerID: "openai", modelID: "gpt-5" },
      agent: "plan",
      variant: "high",
      parts: [
        { type: "text", text: "Hello" },
        { type: "file", mime: "image/png", filename: "shot.png", url: "file:///tmp/shot.png" },
      ],
    });
    expect(requests).toContainEqual({
      method: "POST",
      path: "/api/session/ses_1/agent",
      body: { agent: "plan" },
    });
    expect(requests).toContainEqual({
      method: "POST",
      path: "/api/session/ses_1/model",
      body: { model: { providerID: "openai", id: "gpt-5", variant: "high" } },
    });
    expect(requests).toContainEqual({
      method: "POST",
      path: "/api/session/ses_1/prompt",
      body: { text: "Hello", files: [{ uri: "file:///tmp/shot.png", name: "shot.png" }] },
    });

    const sub = await client.event.subscribe();
    const receivedEvents: Array<{ type: string; properties?: Record<string, unknown> }> = [];
    for await (const ev of sub.stream) {
      receivedEvents.push(ev as unknown as { type: string; properties?: Record<string, unknown> });
    }
    expect(receivedEvents[0]).toMatchObject({
      type: "permission.asked",
      properties: { id: "perm_1", sessionID: "ses_1", permission: "bash", patterns: ["ls"] },
    });
    expect(receivedEvents[1]).toMatchObject({
      type: "question.asked",
      properties: { id: "frm_1", sessionID: "ses_1" },
    });

    await client.permission.reply({ requestID: "perm_1", reply: "once" });
    expect(requests).toContainEqual({
      method: "POST",
      path: "/api/session/ses_1/permission/perm_1/reply",
      body: { decision: "once" },
    });

    const qReply = await client.question.reply({
      requestID: "frm_1",
      answers: [["Red"], ["Alpha", "Beta"]],
    });
    expect(qReply.data).toBe(true);
    expect(requests).toContainEqual({
      method: "POST",
      path: "/api/session/ses_1/form/frm_1/reply",
      body: { answer: { q0: "red", q1: ["a", "b"] } },
    });

    const compacted = await client.session.summarize({
      sessionID: "ses_1",
      directory: "/workspace",
      providerID: "openai",
      modelID: "gpt-5",
      auto: false,
    });
    expect(compacted.data).toBe(true);

    await client.session.revert({ sessionID: "ses_1", messageID: "msg_a1" });
    expect(requests).toContainEqual({
      method: "POST",
      path: "/api/session/ses_1/revert/stage",
      body: { messageID: "msg_u2" },
    });
    expect(requests).toContainEqual({
      method: "POST",
      path: "/api/session/ses_1/revert/commit",
    });

    await client.session.revert({ sessionID: "ses_1" });
    expect(requests).toContainEqual({
      method: "POST",
      path: "/api/session/ses_1/revert/stage",
      body: { messageID: "msg_u1" },
    });
  });

  it("unblocks idle SSE reads immediately when iterator.return() is called", async () => {
    const client = createOpenCodeV2Client({
      baseUrl: "http://127.0.0.1:4096",
      directory: "/workspace",
      fetch: async (_input, init) =>
        makeSseResponse([{ type: "server.connected", data: {} }], {
          keepOpenUntilAbort: init?.signal ?? undefined,
        }),
    });

    const sub = await client.event.subscribe();
    const iter = sub.stream[Symbol.asyncIterator]();
    const pendingNext = iter.next();
    const returned = await iter.return!();
    expect(returned).toEqual({ value: undefined, done: true });
    expect(await pendingNext).toEqual({ value: undefined, done: true });
  });
});

const decodeSettings = Schema.decodeSync(OpenCodeSettings);

effectIt.live(
  "integrates V2 provider probe, adapter streaming/usage, and text generation end-to-end over mocked V2 HTTP/SSE",
  () =>
    Effect.gen(function* () {
      const seenPasswords: Array<string | undefined> = [];
      let pushSseEvent: ((event: unknown) => void) | undefined;
      const queuedSseEvents: unknown[] = [];
      const emitSse = (event: unknown) => {
        if (pushSseEvent) pushSseEvent(event);
        else queuedSseEvents.push(event);
      };
      const mockFetch: typeof globalThis.fetch = async (input, init) => {
        const url = new URL(String(input));
        const method = init?.method ?? "GET";
        const authHeader = (init?.headers as Record<string, string> | undefined)?.Authorization;
        if (authHeader !== `Basic ${Buffer.from("opencode:ephemeral-v2").toString("base64")}`) {
          return new Response("Unauthorized", { status: 401 });
        }
        if (method === "GET" && url.pathname === "/api/provider") {
          return makeJsonResponse({
            data: [{ id: "openai", name: "OpenAI", activation: "enabled" }],
          });
        }
        if (method === "GET" && url.pathname === "/api/model") {
          return makeJsonResponse({
            data: [
              {
                id: "gpt-5",
                providerID: "openai",
                name: "GPT-5",
                type: "chat",
                enabled: true,
                variants: [{ id: "low" }, { id: "high" }],
                experimental: { defaultVariant: "high" },
                limit: { context: 100_000, output: 8_192 },
              },
            ],
          });
        }
        if (method === "GET" && url.pathname === "/api/agent") {
          return makeJsonResponse({
            data: [{ id: "build", name: "Build", mode: "primary", hidden: false }],
          });
        }
        if (method === "POST" && url.pathname === "/api/session") {
          return makeJsonResponse({
            data: {
              id: "ses_v2_live",
              location: { directory: process.cwd() },
              permissions: [{ action: "*", resource: "*", effect: "allow" }],
            },
          });
        }
        if (
          method === "POST" &&
          (url.pathname === "/api/session/ses_v2_live/model" ||
            url.pathname === "/api/session/ses_v2_live/agent")
        ) {
          return new Response(null, { status: 204 });
        }
        if (method === "POST" && url.pathname === "/api/session/ses_v2_live/generate") {
          return makeJsonResponse({
            data: {
              text: JSON.stringify({ title: "OpenCode 2 works" }),
              tokens: { input: 20, output: 5, reasoning: 1, cache: { read: 4, write: 0 } },
              cost: 0.0005,
            },
          });
        }
        if (method === "POST" && url.pathname === "/api/session/ses_v2_live/prompt") {
          for (const ev of [
            {
              type: "session.execution.started",
              created: 1000,
              data: { sessionID: "ses_v2_live" },
            },
            {
              type: "session.step.started",
              created: 1001,
              data: {
                sessionID: "ses_v2_live",
                assistantMessageID: "a1",
                agent: "build",
                model: { providerID: "openai", id: "gpt-5" },
                started: 1001,
              },
            },
            {
              type: "session.reasoning.started",
              created: 1002,
              data: { sessionID: "ses_v2_live", assistantMessageID: "a1", ordinal: 0 },
            },
            {
              type: "session.reasoning.delta",
              created: 1003,
              data: {
                sessionID: "ses_v2_live",
                assistantMessageID: "a1",
                ordinal: 0,
                delta: "Thinking step",
              },
            },
            {
              type: "session.reasoning.ended",
              created: 1004,
              data: {
                sessionID: "ses_v2_live",
                assistantMessageID: "a1",
                ordinal: 0,
                text: "Thinking step",
              },
            },
            {
              type: "session.tool.input.started",
              created: 1004,
              data: {
                sessionID: "ses_v2_live",
                assistantMessageID: "a1",
                id: "call_shell_1",
                name: "shell",
              },
            },
            {
              type: "session.tool.called",
              created: 1004,
              data: {
                sessionID: "ses_v2_live",
                assistantMessageID: "a1",
                id: "call_shell_1",
                input: { command: "echo ok" },
                executed: true,
              },
            },
            {
              type: "session.tool.success",
              created: 1005,
              data: {
                sessionID: "ses_v2_live",
                assistantMessageID: "a1",
                id: "call_shell_1",
                content: [{ type: "text", text: "ok\n" }],
                metadata: { title: "echo ok" },
                executed: true,
              },
            },
            {
              type: "session.text.started",
              created: 1005,
              data: { sessionID: "ses_v2_live", assistantMessageID: "a1", ordinal: 0 },
            },
            {
              type: "session.text.delta",
              created: 1006,
              data: {
                sessionID: "ses_v2_live",
                assistantMessageID: "a1",
                ordinal: 0,
                delta: "Hi!",
              },
            },
            {
              type: "session.text.ended",
              created: 1007,
              data: { sessionID: "ses_v2_live", assistantMessageID: "a1", ordinal: 0, text: "Hi!" },
            },
            {
              type: "session.step.ended",
              created: 1008,
              data: {
                sessionID: "ses_v2_live",
                assistantMessageID: "a1",
                finish: "stop",
                tokens: { input: 50, output: 10, reasoning: 5, cache: { read: 20, write: 0 } },
                cost: 0.002,
              },
            },
            {
              type: "session.execution.succeeded",
              created: 1009,
              data: { sessionID: "ses_v2_live" },
            },
          ]) {
            emitSse(ev);
          }
          return makeJsonResponse({ data: { id: "u1", sessionID: "ses_v2_live" } });
        }
        if (method === "POST" && url.pathname === "/api/session/ses_v2_live/interrupt") {
          return makeJsonResponse({ interrupted: true });
        }
        if (method === "GET" && url.pathname === "/api/event") {
          const encoder = new TextEncoder();
          const signal = init?.signal;
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              const send = (ev: unknown) => {
                try {
                  controller.enqueue(encoder.encode(`data: ${JSON.stringify(ev)}\n\n`));
                } catch {
                  // Stream already closed.
                }
              };
              pushSseEvent = send;
              for (const queued of queuedSseEvents.splice(0)) {
                send(queued);
              }
              const close = () => {
                pushSseEvent = undefined;
                try {
                  controller.close();
                } catch {
                  // Stream already closed.
                }
              };
              if (signal?.aborted) close();
              else signal?.addEventListener("abort", close, { once: true });
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        return new Response("Not Found", { status: 404 });
      };

      const v2Runtime: OpenCodeRuntimeShape = {
        startOpenCodeServerProcess: () =>
          Effect.succeed({
            url: "http://127.0.0.1:49374",
            protocol: "v2",
            serverPassword: "ephemeral-v2",
            exitCode: Effect.never,
          }),
        connectToOpenCodeServer: () =>
          Effect.succeed({
            url: "http://127.0.0.1:49374",
            protocol: "v2",
            serverPassword: "ephemeral-v2",
            exitCode: null,
            external: false,
          }),
        runOpenCodeCommand: () =>
          Effect.succeed({ stdout: "opencode v2.6.6\n", stderr: "", code: 0 }),
        createOpenCodeSdkClient: ({ baseUrl, directory, serverPassword, protocol }) => {
          seenPasswords.push(serverPassword);
          assert.equal(protocol, "v2");
          return createOpenCodeV2Client({
            baseUrl,
            directory,
            serverPassword,
            fetch: mockFetch,
            bootstrapTimeoutMs: 0,
          });
        },
        loadOpenCodeInventory: (client) =>
          Effect.promise(async () => ({
            providerList: (await client.provider.list()).data!,
            agents: (await client.app.agents()).data ?? [],
          })),
      };

      const settings = decodeSettings({ enabled: true, binaryPath: "opencode" });
      const layer = Layer.succeed(OpenCodeRuntime, v2Runtime).pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "cafe-oc2-e2e-" })),
        Layer.provideMerge(NodeServices.layer),
      );

      yield* Effect.gen(function* () {
        const snapshot = yield* checkOpenCodeProviderStatus(settings, process.cwd());
        assert.equal(snapshot.status, "ready");
        assert.equal(snapshot.version, "2.6.6");
        const model = snapshot.models.find((entry) => entry.slug === "openai/gpt-5");
        assert.ok(model);
        const variantOption = model.capabilities?.optionDescriptors?.find(
          (descriptor) => descriptor.id === "variant" && descriptor.type === "select",
        );
        assert.ok(variantOption && variantOption.type === "select");
        assert.equal(variantOption.options.find((opt) => opt.isDefault === true)?.id, "high");

        const auxUsage: UsageAccountingSnapshot[] = [];
        const textGen = yield* makeOpenCodeTextGeneration(settings).pipe(
          Effect.provideService(AuxiliaryUsage, {
            installSink: () => Effect.void,
            record: (_provider, usage) =>
              Effect.sync(() => {
                auxUsage.push(usage);
              }),
          }),
        );
        const titled = yield* textGen.generateThreadTitle({
          cwd: process.cwd(),
          message: "Add OpenCode 2",
          modelSelection: createModelSelection(ProviderInstanceId.make("opencode"), "openai/gpt-5"),
        });
        assert.equal(titled.title, "OpenCode 2 works");
        assert.equal(auxUsage.length, 1);
        assert.equal(auxUsage[0]?.models[0]?.reportedCostMicrousd, "500");

        const adapter = yield* makeOpenCodeAdapter(settings, {
          instanceId: ProviderInstanceId.make("opencode"),
        });
        const events: ProviderRuntimeEvent[] = [];
        const collector = yield* Stream.runForEach(adapter.streamEvents, (event) =>
          Effect.sync(() => {
            events.push(event);
          }),
        ).pipe(Effect.forkScoped);

        const threadId = ThreadId.make("thread-v2");
        yield* adapter.startSession({
          provider: ProviderDriverKind.make("opencode"),
          threadId,
          cwd: process.cwd(),
          runtimeMode: "full-access",
        });
        yield* adapter.sendTurn({
          threadId,
          input: "Say hi",
          modelSelection: createModelSelection(ProviderInstanceId.make("opencode"), "openai/gpt-5"),
          attachments: [],
        });

        for (let attempt = 0; attempt < 40; attempt += 1) {
          if (events.some((event) => event.type === "turn.completed")) break;
          yield* Effect.sleep("10 millis");
        }
        yield* adapter.stopSession(threadId);
        yield* Fiber.interrupt(collector);

        assert.ok(
          events.some(
            (event) =>
              event.type === "item.completed" &&
              event.payload.itemType === "command_execution" &&
              event.payload.status === "completed",
          ),
        );
        assert.ok(
          events.some(
            (event) =>
              event.type === "content.delta" &&
              event.payload.streamKind === "assistant_text" &&
              event.payload.delta === "Hi!",
          ),
        );
        assert.ok(
          events.some(
            (event) =>
              event.type === "thread.usage-accounting.updated" &&
              event.payload.models[0]?.reportedCostMicrousd === "2000" &&
              event.payload.models[0]?.inputTokens === 70 &&
              event.payload.models[0]?.outputTokens === 15,
          ),
        );
        assert.ok(
          events.some(
            (event) => event.type === "turn.completed" && event.payload.state === "completed",
          ),
        );
        assert.ok(seenPasswords.every((pw) => pw === "ephemeral-v2"));
      }).pipe(Effect.scoped, Effect.provide(layer));
    }),
);
