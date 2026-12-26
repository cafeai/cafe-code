import { BehaviorCatalog, type BehaviorPolicy } from "@cafecode/contracts";
import * as Schema from "effect/Schema";

const decodeCatalog = Schema.decodeUnknownSync(BehaviorCatalog);

/** Exercise the same bounded policy schema as a reviewed revision. */
export function testPolicyCatalog(
  policy: Partial<BehaviorPolicy> = {},
  enabled = true,
): BehaviorCatalog {
  const rule: BehaviorPolicy = {
    id: "rule",
    operations: ["start", "steer"],
    when: [{ fact: "instance", op: "is", value: "codex" }],
    onUnknown: "allow",
    ...policy,
  };
  return decodeCatalog({
    generation: 0,
    entries: [
      {
        enabled,
        digest: "a".repeat(64),
        plugin: {
          id: "test-policy",
          name: "Synthetic rule",
          version: "1.0.0",
          capabilities: rule.when.some((test) => test.fact === "quota")
            ? ["prompts.admit", "usage.read"]
            : ["prompts.admit"],
          policies: [rule],
          commands: [],
          panels: [],
        },
      },
    ],
  });
}
