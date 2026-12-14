import type {
  EnvironmentId,
  GlobalMcpProviderKind,
  GlobalMcpServerSummary,
  GlobalMcpSessionSelection,
  GlobalMcpTestResult,
  ThreadId,
} from "@cafecode/contracts";
import { uiText } from "@cafecode/shared/i18n";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  CircleDashedIcon,
  GlobeIcon,
  LayersIcon,
  NotebookTextIcon,
  PencilIcon,
  PlugIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  TerminalIcon,
  TriangleIcon,
} from "lucide-react";
import { useState } from "react";
import { useUiLocale } from "~/i18n";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";

export type ConnectorTab = "chat" | "browse" | "paste";
export interface ConnectorContext {
  environmentId: EnvironmentId;
  provider: GlobalMcpProviderKind;
  displayName: string;
  session?: { threadId: ThreadId; runtimeId: string; instanceId: string } | undefined;
  active: boolean;
  close: () => void;
}

// The directory is local data. Opening it does not contact any third party.
// Selecting a template takes the user to the same review form as paste.
const directory = [
  { name: "Linear", url: "https://mcp.linear.app/mcp", icon: LayersIcon, color: "text-indigo-400" },
  {
    name: "Notion",
    url: "https://mcp.notion.com/mcp",
    icon: NotebookTextIcon,
    color: "text-foreground",
  },
  { name: "Vercel", url: "https://mcp.vercel.com", icon: TriangleIcon, color: "text-foreground" },
];

export function ConnectorTabs({
  tab,
  select,
  disabled,
}: {
  tab: ConnectorTab;
  select: (tab: ConnectorTab) => void;
  disabled: boolean;
}) {
  const locale = useUiLocale();
  const items = [
    ["chat", uiText("This chat", undefined, undefined, locale)],
    ["browse", uiText("Browse", undefined, undefined, locale)],
    ["paste", uiText("Paste setup", undefined, undefined, locale)],
  ] as const;
  return (
    <div
      role="group"
      aria-label={uiText("Connectors", undefined, undefined, locale)}
      className="mt-3 flex gap-1 rounded-xl bg-muted/65 p-1"
    >
      {items.map(([key, label]) => (
        <button
          type="button"
          key={key}
          aria-pressed={tab === key}
          disabled={disabled}
          onClick={() => select(key)}
          className={cn(
            "focus-ring min-w-0 flex-1 rounded-lg px-1 py-1.5 text-xs font-medium transition-colors motion-reduce:transition-none",
            tab === key
              ? "bg-background text-foreground shadow-sm"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

// A Test result describes one server revision. It can never stand in for
// session adoption, or survive an edit/sign-out, even after a delayed reply.
export function currentConnectorTest(
  server: GlobalMcpServerSummary,
  test: GlobalMcpTestResult | undefined,
) {
  if (
    !test ||
    test.server.id !== server.id ||
    test.server.updatedAt !== server.updatedAt ||
    test.server.transport !== server.transport ||
    test.server.enabled !== server.enabled
  )
    return undefined;
  if (
    server.transport === "http" &&
    (test.server.transport !== "http" ||
      test.server.oauthStatus !== server.oauthStatus ||
      test.server.url !== server.url ||
      test.server.authMode !== server.authMode)
  )
    return undefined;
  return test;
}

export function ConnectorList({
  context,
  tab,
  servers,
  selection,
  results,
  busy,
  open,
  edit,
  signIn,
  test,
  refresh,
  loading,
  error,
  canManage,
}: {
  context: ConnectorContext;
  tab: ConnectorTab;
  servers: readonly GlobalMcpServerSummary[];
  selection: GlobalMcpSessionSelection | undefined;
  results: Record<string, GlobalMcpTestResult>;
  busy: string | null;
  open: (url?: string) => void;
  edit: (s: GlobalMcpServerSummary) => void;
  signIn: (s: GlobalMcpServerSummary) => void;
  test: (s: GlobalMcpServerSummary) => void;
  refresh: () => void;
  loading: boolean;
  error: boolean;
  canManage: boolean;
}) {
  const locale = useUiLocale();
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<string | null>(null);
  const include = (name: string) => name.toLowerCase().includes(query.trim().toLowerCase());
  const browse = tab === "browse";
  const eligible = (s: GlobalMcpServerSummary) =>
    s.enabled && !s.disabledProviders.includes(context.provider);
  const matches = servers.filter(
    (s) => (browse || eligible(s) || selection?.some((row) => row.id === s.id)) && include(s.name),
  );
  const options = browse
    ? directory.filter(
        (item) =>
          include(item.name) &&
          !servers.some((s) => s.transport === "http" && s.url.replace(/\/$/, "") === item.url),
      )
    : [];
  if (loading)
    return (
      <div className="grid min-h-32 place-items-center">
        <Spinner />
      </div>
    );
  if (error)
    return (
      <div className="flex flex-wrap items-center gap-3 py-5 text-sm">
        {uiText("Could not load connectors.", undefined, undefined, locale)}
        <Button size="xs" onClick={refresh}>
          {uiText("Retry", undefined, undefined, locale)}
        </Button>
      </div>
    );
  if (!canManage)
    return (
      <p className="py-5 text-xs text-muted-foreground">
        {uiText("Manage connectors on the primary computer.", undefined, undefined, locale)}
      </p>
    );
  return (
    <div className="space-y-3">
      {browse || servers.length > 5 ? (
        <div className="relative">
          <SearchIcon className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            className="pl-9"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={uiText("Search connectors", undefined, undefined, locale)}
            aria-label={uiText("Search connectors", undefined, undefined, locale)}
          />
        </div>
      ) : null}
      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
        <span className="min-w-0 truncate font-medium">
          {browse
            ? uiText("Saved", undefined, undefined, locale)
            : selection !== undefined
              ? uiText(
                  "{count, plural, one {# connector supplied} other {# connectors supplied}}",
                  { count: selection.length },
                  undefined,
                  locale,
                )
              : uiText("Provider setup", undefined, undefined, locale)}
        </span>
        <Button
          variant="ghost"
          size="icon-xs"
          disabled={!!busy}
          onClick={refresh}
          aria-label={uiText("Refresh MCP servers", undefined, undefined, locale)}
        >
          <RefreshCwIcon className="size-3.5" />
        </Button>
      </div>
      {!matches.length && !options.length ? (
        <div className="flex min-h-36 flex-col items-center justify-center gap-2 text-center">
          <PlugIcon className="mb-1 size-5 text-muted-foreground" />
          <p className="text-sm font-medium">
            {query
              ? uiText("No matching connectors", undefined, undefined, locale)
              : uiText("No connectors for this chat yet", undefined, undefined, locale)}
          </p>
          {!query ? (
            <Button size="sm" variant="outline" onClick={() => open()}>
              {uiText("Browse connectors", undefined, undefined, locale)}
              <ChevronRightIcon className="size-3" />
            </Button>
          ) : null}
        </div>
      ) : null}
      <div className="divide-y divide-border-subtle">
        {matches.map((server) => {
          const current = selection?.find((row) => row.id === server.id);
          const included = Boolean(current && current.updatedAt === server.updatedAt);
          const needsAuth =
            server.transport === "http" &&
            server.authMode === "oauth" &&
            server.oauthStatus !== "connected";
          const result = currentConnectorTest(server, results[server.id]);
          const pending = context.active && selection !== undefined && !included;
          const label = !server.enabled
            ? uiText("Disabled", undefined, undefined, locale)
            : !eligible(server)
              ? uiText("Off for this provider", undefined, undefined, locale)
              : needsAuth
                ? uiText("Sign in", undefined, undefined, locale)
                : included
                  ? uiText("In session", undefined, undefined, locale)
                  : !context.active && context.provider === "opencode"
                    ? uiText("Local OpenCode only", undefined, undefined, locale)
                    : !context.active
                      ? uiText("On next start", undefined, undefined, locale)
                      : pending && current
                        ? uiText("Update pending", undefined, undefined, locale)
                        : pending
                          ? uiText("Outside session", undefined, undefined, locale)
                          : uiText("Unconfirmed", undefined, undefined, locale);
          const isOpen = expanded === server.id;
          return (
            <div key={server.id}>
              <button
                type="button"
                aria-expanded={isOpen}
                className="focus-ring -mx-1 flex w-[calc(100%+0.5rem)] items-center gap-2.5 rounded-lg px-1 py-2.5 text-left hover:bg-muted/45"
                onClick={() => setExpanded(isOpen ? null : server.id)}
              >
                <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-border-subtle bg-muted/40 text-muted-foreground">
                  {busy === server.id ? (
                    <Spinner />
                  ) : server.transport === "http" ? (
                    <GlobeIcon className="size-4" />
                  ) : (
                    <TerminalIcon className="size-4" />
                  )}
                </span>
                <span className="min-w-0 flex-1 truncate text-sm font-medium">{server.name}</span>
                <span
                  className={cn(
                    "inline-flex max-w-[48%] items-center gap-1.5 text-xs",
                    included && !needsAuth && eligible(server)
                      ? "text-status-done-foreground"
                      : "text-muted-foreground",
                  )}
                >
                  {pending ? <CircleDashedIcon className="size-3 shrink-0" /> : null}
                  {label}
                </span>
                <ChevronDownIcon
                  className={cn("size-3.5 shrink-0 text-muted-foreground", isOpen && "rotate-180")}
                />
              </button>
              {isOpen ? (
                <div className="mb-3 space-y-2 rounded-xl bg-muted/45 p-3 text-xs text-muted-foreground">
                  <div className="break-all font-mono">
                    {server.transport === "http" ? new URL(server.url).host : server.command}
                  </div>
                  {context.active ? (
                    <p>
                      {included
                        ? uiText(
                            "Cafe supplied this setup when the session opened. Test checks the server separately.",
                            undefined,
                            undefined,
                            locale,
                          )
                        : current
                          ? uiText(
                              "This session opened with an earlier setup. Start a new session to refresh the tool list.",
                              undefined,
                              undefined,
                              locale,
                            )
                          : uiText(
                              "Tool lists refresh when a new session starts. Provider support can vary.",
                              undefined,
                              undefined,
                              locale,
                            )}
                    </p>
                  ) : null}
                  <div className="flex flex-wrap gap-2">
                    {needsAuth ? (
                      <Button size="xs" disabled={!!busy} onClick={() => signIn(server)}>
                        {uiText("Sign in", undefined, undefined, locale)}
                      </Button>
                    ) : (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={!!busy}
                        onClick={() => test(server)}
                      >
                        {server.transport === "stdio"
                          ? uiText("Run and test", undefined, undefined, locale)
                          : uiText("Test", undefined, undefined, locale)}
                      </Button>
                    )}
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={!!busy}
                      onClick={() => edit(server)}
                    >
                      <PencilIcon className="size-3" />
                      {uiText("Edit", undefined, undefined, locale)}
                    </Button>
                  </div>
                  {result ? (
                    <div role="status" className="space-y-1 break-words">
                      {result.status === "connected"
                        ? uiText(
                            "Connected ({count} tools)",
                            { count: result.tools.length },
                            undefined,
                            locale,
                          )
                        : (result.error ??
                          uiText("Connection failed.", undefined, undefined, locale))}
                      <ul className="max-h-36 overflow-y-auto">
                        {result.tools.map((tool) => (
                          <li key={tool.name} className="py-1">
                            <code className="break-all text-foreground">{tool.name}</code>
                            {tool.description ? <p>{tool.description}</p> : null}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
      {options.length ? (
        <div className="space-y-1">
          <h3 className="text-xs font-medium text-muted-foreground">
            {uiText("Popular services", undefined, undefined, locale)}
          </h3>
          {options.map((item) => (
            <button
              key={item.name}
              type="button"
              disabled={!!busy}
              onClick={() => open(item.url)}
              className="focus-ring flex w-full items-center gap-3 rounded-xl px-2 py-2.5 text-left hover:bg-muted/60"
            >
              <span
                className={cn(
                  "grid size-9 shrink-0 place-items-center rounded-xl bg-muted",
                  item.color,
                )}
              >
                <item.icon className="size-4" />
              </span>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="text-sm font-medium">{item.name}</span>
                <span className="truncate text-xs text-muted-foreground">
                  {item.name === "Linear"
                    ? uiText("Issues, projects and cycles", undefined, undefined, locale)
                    : item.name === "Notion"
                      ? uiText("Pages and databases", undefined, undefined, locale)
                      : uiText("Projects and deployments", undefined, undefined, locale)}
                </span>
              </span>
              <PlusIcon className="size-4 text-muted-foreground" />
            </button>
          ))}
        </div>
      ) : null}
      {!browse && matches.length ? (
        <p className="text-xs leading-relaxed text-muted-foreground">
          {uiText(
            "Start a new session to refresh its tools. Your current chat keeps running.",
            undefined,
            undefined,
            locale,
          )}
        </p>
      ) : null}
    </div>
  );
}
