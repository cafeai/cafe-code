import type { BehaviorEntry } from "@cafecode/contracts";

export const panelPlugin: BehaviorEntry = {
  activationId: "6b09be37-631e-4337-9362-46eac8388755",
  digest: "a".repeat(64),
  enabled: true,
  plugin: {
    id: "test-panel",
    version: "1.0.0",
    name: "Test panel",
    capabilities: ["commands.register", "panels.open"],
    policies: [],
    commands: [
      { id: "show", title: "Inspect session", action: { kind: "openPanel", panelId: "session" } },
      { id: "sidebar", title: "Change sidebar", action: { kind: "toggleSidebar" } },
      { id: "dismiss", title: "Dismiss session", action: { kind: "closePanel" } },
    ],
    panels: [
      {
        id: "session",
        title: "Session overview",
        blocks: [
          { type: "heading", text: "Execution" },
          { type: "text", text: "<b>This is literal text</b>" },
          { type: "fact", fact: "provider", label: "Provider" },
          { type: "fact", fact: "model", label: "Model" },
          { type: "fact", fact: "status", label: "Status" },
          { type: "command", commandId: "sidebar" },
          { type: "command", commandId: "dismiss" },
        ],
      },
    ],
  },
};
