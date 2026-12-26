import type {
  BehaviorCatalog,
  BehaviorCommand,
  BehaviorEntry,
  EnvironmentId,
} from "@cafecode/contracts";
import { PuzzleIcon } from "lucide-react";
import {
  createContext,
  use,
  useLayoutEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { createChatPaneSharedValue } from "../chatPaneContext";
import { ITEM_ICON_CLASS, type CommandPaletteActionItem } from "../components/CommandPalette.logic";
import { readWorkspaceEnvironmentId, useWorkspaceEnvironmentId } from "../environments/workspace";
import { type BehaviorView, useBehaviorView } from "./catalog";
import { dispatchBehavior, executionTarget } from "./invoke";

export interface PanelReference {
  readonly environmentId: EnvironmentId;
  readonly session: symbol;
  readonly activationId: string | undefined;
  readonly generation: number;
  readonly digest: string;
  readonly pluginId: string;
  readonly panelId: string;
}

export function resolvePanel(catalog: BehaviorCatalog | null, ref: PanelReference) {
  if (!catalog || catalog.recovery) return null;
  // Older servers don't distinguish a disable followed by a re-enable of
  // the same bytes. Keep their conservative generation check.
  if (!ref.activationId && ref.generation !== catalog.generation) return null;
  const entry = catalog.entries.find(
    (candidate) =>
      candidate.enabled &&
      candidate.activationId === ref.activationId &&
      candidate.digest === ref.digest &&
      candidate.plugin.id === ref.pluginId,
  );
  const panel = entry?.plugin.panels.find((item) => item.id === ref.panelId);
  return entry && panel ? { entry, panel } : null;
}

interface PanelControls {
  readonly open: (ref: PanelReference) => void;
  readonly close: () => void;
  readonly owner: string | null;
  readonly toggleSidebar: (() => void) | undefined;
}
type Scope = "chat" | "workspace";
interface Target extends PanelControls {
  readonly scope: Scope;
  readonly view: BehaviorView;
}
const targetStore = () => createChatPaneSharedValue<Target | null>(null);
type TargetStore = ReturnType<typeof targetStore>;
interface Commands {
  readonly environmentId: EnvironmentId | null;
  readonly view: BehaviorView | null;
  readonly chat: TargetStore;
  readonly workspace: TargetStore;
}
const CommandContext = createContext<Commands | null>(null);
export const WorkspaceCovered = createContext(false);

// One connection and two independent destinations. The workspace survives
// Desk navigation, whereas only an active visible pane can own chat commands.
export function BehaviorCommands({ children }: { children: ReactNode }) {
  const environmentId = useWorkspaceEnvironmentId();
  const view = useBehaviorView(environmentId);
  const [chat] = useState(targetStore);
  const [workspace] = useState(targetStore);
  const commands = useMemo(
    () => ({ environmentId, view, chat, workspace }),
    [environmentId, view, chat, workspace],
  );
  return <CommandContext value={commands}>{children}</CommandContext>;
}

function bindAction(
  commands: Commands,
  chat: Target | null,
  workspace: Target | null,
  source: Target | "palette",
  entry: BehaviorEntry,
  command: BehaviorCommand,
) {
  const { environmentId, view } = commands;
  if (!environmentId || !view?.live) return null;
  const { action } = command;
  const current = () =>
    view.current() &&
    readWorkspaceEnvironmentId() === environmentId &&
    (source === "palette" || commands[source.scope].snapshot() === source);

  if (action.kind === "invoke") {
    const target = executionTarget(entry);
    if (!target || view.live.runtime !== 1) return null;
    return () =>
      dispatchBehavior(environmentId, { ...target, kind: "read", commandId: command.id }, current);
  }

  let target: Target | null;
  if (action.kind === "openPanel") {
    const panel = entry.plugin.panels.find((item) => item.id === action.panelId);
    if (!panel) return null;
    target = panel.scope === "workspace" ? workspace : chat;
  } else if (source !== "palette") target = source;
  else if (action.kind === "closePanel")
    target = workspace?.owner === entry.plugin.id ? workspace : chat;
  else target = chat ?? workspace;
  if (!target || target.view !== view) return null;
  let run: () => void;
  switch (action.kind) {
    case "openPanel":
      run = () =>
        target.open({
          environmentId,
          session: view.session,
          activationId: entry.activationId,
          generation: view.panels.generation,
          digest: entry.digest,
          pluginId: entry.plugin.id,
          panelId: action.panelId,
        });
      break;
    case "closePanel":
      if (target.owner !== entry.plugin.id) return null;
      run = target.close;
      break;
    case "toggleSidebar":
      if (!target.toggleSidebar) return null;
      run = target.toggleSidebar;
      break;
  }
  return () => {
    // Both the initiating surface and destination can retire independently.
    if (!current() || commands[target.scope].snapshot() !== target) return false;
    run();
    return true;
  };
}

const noTarget = { subscribe: () => () => {}, snapshot: () => null };

export function useBehaviorTarget({
  scope = "chat",
  environmentId,
  active,
  open,
  close,
  owner,
  toggleSidebar,
}: PanelControls & {
  readonly scope?: Scope;
  readonly environmentId: EnvironmentId | null;
  readonly active: boolean;
}) {
  const commands = use(CommandContext);
  const covered = use(WorkspaceCovered);
  const view =
    commands?.environmentId === environmentId && !commands.view?.panels.recovery
      ? commands.view
      : null;
  const targets = commands?.[scope];
  const visible = active && !covered && (scope === "chat" || view?.live?.runtime === 1);
  const target = useMemo(
    () => (visible && view?.live ? { scope, view, open, close, owner, toggleSidebar } : null),
    [visible, scope, view, open, close, owner, toggleSidebar],
  );
  useLayoutEffect(() => {
    if (!target || !targets) return;
    targets.set(target);
    return () => {
      if (targets.snapshot() === target) targets.set(null);
    };
  }, [target, targets]);
  // Only open drawers can contain cross-scope buttons.
  const siblingStore =
    owner && commands ? commands[scope === "chat" ? "workspace" : "chat"] : noTarget;
  const sibling = useSyncExternalStore(siblingStore.subscribe, siblingStore.snapshot);
  return {
    view,
    active: !!target,
    resolve: (ref: PanelReference) => {
      if (view?.session !== ref.session || ref.environmentId !== environmentId) return null;
      const resolved = resolvePanel(view.panels, ref);
      return (resolved?.panel.scope ?? "chat") === scope ? resolved : null;
    },
    bind: (entry: BehaviorEntry, command: BehaviorCommand) =>
      commands && target
        ? bindAction(
            commands,
            scope === "chat" ? target : sibling,
            scope === "workspace" ? target : sibling,
            target,
            entry,
            command,
          )
        : null,
  };
}

export function useBehaviorCommandItems(openedPanel: () => void) {
  const commands = use(CommandContext);
  if (!commands) throw new Error("Missing behavior command provider.");
  const chat = useSyncExternalStore(commands.chat.subscribe, commands.chat.snapshot);
  const workspace = useSyncExternalStore(commands.workspace.subscribe, commands.workspace.snapshot);
  return useMemo((): CommandPaletteActionItem[] => {
    const { view } = commands;
    if (!view?.live || view.live.catalog.recovery) return [];
    return view.live.catalog.entries.flatMap((entry) => {
      if (!entry.enabled) return [];
      const { plugin } = entry;
      return plugin.commands.map((command): CommandPaletteActionItem => {
        const invoke = bindAction(commands, chat, workspace, "palette", entry, command);
        return {
          kind: "action",
          value: `plugin:${plugin.id}:${command.id}`,
          title: command.title,
          description: plugin.name,
          detail: plugin.id,
          icon: <PuzzleIcon aria-hidden className={ITEM_ICON_CLASS} />,
          searchTerms: [command.title, plugin.name, plugin.id, command.id],
          disabled: !invoke,
          run: async () => {
            const result = invoke?.();
            if (result === true && command.action.kind === "openPanel") openedPanel();
            await result;
          },
        };
      });
    });
  }, [commands, chat, workspace, openedPanel]);
}
