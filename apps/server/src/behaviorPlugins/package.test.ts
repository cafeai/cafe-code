import { createHash } from "node:crypto";
import { MAX_BEHAVIOR_PLUGIN_BYTES } from "@cafecode/contracts";
import { pluginZip } from "@cafecode/shared/test/pluginZip";
import { expect, it } from "vitest";

import { parseBehaviorPlugin, readBehaviorPackage } from "./package.ts";

const commands = [{ id: "read", title: "Read", action: { kind: "openPanel", panelId: "notes" } }];
const panels = [{ id: "notes", title: "Notes", blocks: [{ type: "command", commandId: "read" }] }];
const policies = [
  {
    id: "model",
    operations: ["start", "steer"],
    when: [{ fact: "model", op: "is", value: "example" }],
    onUnknown: "allow",
  },
];
const manifest = {
  format: 3,
  hostApi: 1,
  id: "sample",
  name: "Sample",
  version: "1.0.0",
  capabilities: ["commands.register", "panels.open", "prompts.admit"],
  contributes: {
    commands: { api: 1, file: "data/commands.json" },
    panels: { api: 1, file: "panels.json" },
    policies: { api: 1, file: "policies.json" },
  },
};
const files = {
  "manifest.json": manifest,
  "data/commands.json": commands,
  "panels.json": panels,
  "policies.json": policies,
};

it("resolves versioned JSON contributions and hashes every reviewed ZIP byte", async () => {
  const zip = pluginZip(files);
  const packed = await parseBehaviorPlugin(new Blob([zip]));
  expect(packed).toEqual({
    digest: createHash("sha256").update(zip).digest("hex"),
    plugin: {
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      capabilities: manifest.capabilities,
      commands,
      panels,
      policies,
    },
  });
  const changed = await parseBehaviorPlugin(
    new Blob([pluginZip({ ...files, "README.md": "Updated" })]),
  );
  expect(changed.plugin).toEqual(packed.plugin);
  expect(changed.digest).not.toBe(packed.digest);
});

it("keeps the reviewed content and digest together when a caller reuses its buffer", async () => {
  const zip = pluginZip(files);
  const digest = createHash("sha256").update(zip).digest("hex");
  const reading = readBehaviorPackage(zip);
  zip.fill(0);
  const reviewed = await reading;
  expect(reviewed.revision.digest).toBe(digest);
  expect(createHash("sha256").update(reviewed.archive).digest("hex")).toBe(digest);
});

it.each([
  ["visual package", { format: 2 }],
  ["unsupported host", { hostApi: 2 }],
  ["reserved id", { id: "core-menu" }],
  ["unknown contribution", { contributes: { ...manifest.contributes, scripts: [] } }],
  [
    "unsupported API",
    { contributes: { ...manifest.contributes, panels: { api: 3, file: "panels.json" } } },
  ],
  [
    "missing resource",
    { contributes: { ...manifest.contributes, panels: { api: 1, file: "absent.json" } } },
  ],
  [
    "traversal",
    { contributes: { ...manifest.contributes, panels: { api: 1, file: "../panels.json" } } },
  ],
  ["unknown key", { entrypoint: "install.js" }],
  ["undeclared capability", { capabilities: ["commands.register", "panels.open"] }],
  ["extra capability", { capabilities: [...manifest.capabilities, "usage.read"] }],
  ["duplicate capability", { capabilities: [...manifest.capabilities, "panels.open"] }],
] as const)("rejects a manifest with %s", async (_label, patch) => {
  const zip = pluginZip({ ...files, "manifest.json": { ...manifest, ...patch } });
  await expect(parseBehaviorPlugin(new Blob([zip]))).rejects.toThrow(
    "Invalid behavior plugin package",
  );
});

it.each([
  ["script", { "run.js": "throw Error()" }],
  ["artwork", { "paint.webp": "data" }],
  ["unused JSON", { "unused.json": "{}" }],
  ["duplicate id", { "data/commands.json": [...commands, ...commands] }],
  ["unknown command field", { "data/commands.json": [{ ...commands[0], run: "ignored" }] }],
  [
    "unknown nested field",
    {
      "data/commands.json": [
        { ...commands[0], action: { ...commands[0]!.action, run: "ignored" } },
      ],
    },
  ],
  [
    "foreign panel",
    {
      "data/commands.json": [{ ...commands[0], action: { kind: "openPanel", panelId: "unknown" } }],
    },
  ],
  ["empty contribution", { "policies.json": [] }],
  ["comment", { "policies.json": "/* ignored */ []" }],
  [
    "duplicate escaped key",
    {
      "data/commands.json":
        '[{"id":"other","\\u0069d":"read","title":"Read","action":{"kind":"openPanel","panelId":"notes"}}]',
    },
  ],
  ["invalid UTF-8", { "policies.json": new Uint8Array([0xff]) }],
  ["over-expanded archive", { "README.md": "x".repeat(MAX_BEHAVIOR_PLUGIN_BYTES) }],
] as const)("rejects %s without exposing package content", async (_label, patch) => {
  const zip = pluginZip({ ...files, ...patch });
  await expect(parseBehaviorPlugin(new Blob([zip]))).rejects.toThrow(
    "Invalid behavior plugin package",
  );
});
