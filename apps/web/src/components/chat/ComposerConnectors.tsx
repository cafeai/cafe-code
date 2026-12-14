import { lazy, Suspense, useState } from "react";
import { PlugIcon } from "lucide-react";
import { uiText } from "@cafecode/shared/i18n";
import {
  GLOBAL_MCP_PROVIDER_KINDS,
  type GlobalMcpProviderKind,
  type EnvironmentId,
  type ThreadId,
  type ProviderDriverKind,
  type ProviderInstanceId,
} from "@cafecode/contracts";
import { useUiLocale } from "~/i18n";
import type { ThreadSession } from "../../types";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";

// Avoid downloading the full server editor or probing connectors just because
// the composer mounted. Only the open dialog owns a session inventory read.
const Picker = lazy(() =>
  import("../settings/GlobalMcpSettings").then((module) => ({ default: module.GlobalMcpSettings })),
);

export function ComposerConnectors({
  environmentId,
  threadId,
  provider,
  instanceId,
  displayName,
  session,
  connected,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId | null;
  provider: ProviderDriverKind;
  instanceId: ProviderInstanceId;
  displayName: string;
  session: ThreadSession | null;
  connected: boolean;
}) {
  const locale = useUiLocale();
  const [open, setOpen] = useState(false);
  const supported = GLOBAL_MCP_PROVIDER_KINDS.find(
    (kind: GlobalMcpProviderKind) => kind === provider,
  );
  if (!supported) return null;
  const active =
    session?.provider === provider &&
    session.providerInstanceId === instanceId &&
    (session.status === "ready" || session.status === "running" || session.status === "connecting");
  const target =
    active && threadId && session?.subagentRuntimeId
      ? { threadId, runtimeId: session.subagentRuntimeId, instanceId }
      : undefined;
  const name = uiText("Connectors", undefined, undefined, locale);
  return (
    <>
      <Button
        size="icon-sm"
        variant="ghost"
        className="shrink-0 text-muted-foreground hover:text-foreground"
        type="button"
        title={name}
        aria-label={name}
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={!connected}
        onClick={() => setOpen(true)}
      >
        <PlugIcon aria-hidden="true" className="size-4" />
      </Button>
      {open && connected ? (
        <Suspense fallback={<Spinner className="size-3" />}>
          <Picker
            picker={{
              environmentId,
              provider: supported,
              displayName,
              active,
              session: target,
              close: () => setOpen(false),
            }}
          />
        </Suspense>
      ) : null}
    </>
  );
}
