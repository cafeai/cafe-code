import type {
  BehaviorEntry,
  BehaviorInvocation,
  BehaviorInvocationResult,
  BehaviorTarget,
  EnvironmentId,
} from "@cafecode/contracts";
import { uiText } from "@cafecode/shared/i18n";

import { toastManager } from "../components/ui/toast";
import { readEnvironmentConnection } from "../environments/runtime";
import { readWorkspaceEnvironmentId } from "../environments/workspace";
import type { WsRpcClient } from "../rpc/wsRpcClient";

export function executionTarget(entry: BehaviorEntry): BehaviorTarget | null {
  return entry.activationId && entry.enabled
    ? { activationId: entry.activationId, digest: entry.digest, id: entry.plugin.id }
    : null;
}

export function matchesTarget(target: BehaviorTarget, value: BehaviorTarget): boolean {
  return (
    target.id === value.id &&
    target.activationId === value.activationId &&
    target.digest === value.digest
  );
}

function report(result: BehaviorInvocationResult) {
  if (result === "ok") return;
  toastManager.add({
    type: "error",
    title:
      result === "changed"
        ? uiText("The plugin view changed. Try again.")
        : result === "busy"
          ? uiText("Plugin busy. Try again.")
          : uiText("Unable to run command"),
  });
}

const pending = new WeakMap<WsRpcClient, Set<string>>();

// A panel has already observed a version or row. Palette actions have no view
// subscription, so get one snapshot at the click and recheck its exact owner
// after the read. Never retry a write whose outcome is unknown.
export async function dispatchBehavior(
  environmentId: EnvironmentId,
  input: BehaviorInvocation | (BehaviorTarget & { kind: "read"; commandId: string }),
  current: () => boolean,
) {
  const client = readEnvironmentConnection(environmentId)?.client;
  const valid = () =>
    current() &&
    readWorkspaceEnvironmentId() === environmentId &&
    readEnvironmentConnection(environmentId)?.client === client;
  if (!client || !valid()) return;
  const active = pending.get(client) ?? new Set<string>();
  if (active.has(input.activationId)) return report("busy");
  active.add(input.activationId);
  pending.set(client, active);
  try {
    let invocation: BehaviorInvocation;
    if (input.kind === "read") {
      const { id, digest, activationId, commandId } = input;
      const target = { id, digest, activationId };
      const state = await client.server.readBehaviorView(target);
      if (!valid()) return;
      if (!state || !matchesTarget(target, state)) return report("changed");
      if (state.halted) return report("failed");
      invocation = { ...target, kind: "invoke", commandId, version: state.version };
    } else invocation = input;
    const result = await client.server.invokeBehavior(invocation);
    if (valid()) report(result);
  } catch {
    if (valid()) report("failed");
  } finally {
    active.delete(input.activationId);
  }
}
