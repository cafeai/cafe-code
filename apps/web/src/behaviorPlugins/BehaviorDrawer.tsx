import type {
  BehaviorBlock,
  BehaviorEntry,
  BehaviorPanel,
  BehaviorProgramBlock,
  EnvironmentId,
} from "@cafecode/contracts";
import { uiText } from "@cafecode/shared/i18n";
import { Fragment, type ReactNode } from "react";
import { PuzzleIcon } from "lucide-react";
import { useUiLocale } from "~/i18n";
import { ChatPanelFrame, type PanelControls } from "../components/chat/ChatPanelHost";
import { Button } from "../components/ui/button";
import BehaviorTerminal from "./BehaviorTerminal";
import type { useBehaviorTarget } from "./commands";

export interface PanelFacts {
  readonly provider: string;
  readonly model: string;
  readonly status: string | null;
}

type Props = {
  entry: BehaviorEntry;
  panel: BehaviorPanel;
  controls: PanelControls;
  bind: ReturnType<typeof useBehaviorTarget>["bind"];
} & (
  | {
      kind: "chat";
      environmentId: EnvironmentId;
      threadId: string;
      active: boolean;
      facts: PanelFacts;
    }
  | {
      kind: "workspace";
      notice: ReactNode;
      content: ReactNode;
      program: readonly BehaviorProgramBlock[] | undefined;
    }
);

export default function BehaviorDrawer(props: Props) {
  const { entry, panel, controls, bind } = props;
  const locale = useUiLocale();
  const { plugin } = entry;
  function render(block: BehaviorBlock, index: number) {
    switch (block.type) {
      case "heading":
        return (
          <h3 key={index} className="mt-2 text-sm font-semibold first:mt-0">
            {block.text}
          </h3>
        );
      case "text":
        return (
          <p key={index} className="text-ui leading-relaxed text-chat-foreground">
            {block.text}
          </p>
        );
      case "terminal":
        return props.kind === "chat" ? (
          <BehaviorTerminal
            key={index}
            environmentId={props.environmentId}
            threadId={props.threadId}
            active={props.active}
            entry={entry}
            panelId={panel.id}
          />
        ) : null;
      case "program":
        return props.kind === "workspace" ? (
          <Fragment key={index}>{props.program?.map(render)}</Fragment>
        ) : null;
      case "collection":
        return props.kind === "workspace" ? <Fragment key={index}>{props.content}</Fragment> : null;
      case "fact":
        if (props.kind !== "chat") return null;
        return (
          <dl
            key={index}
            className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-ui"
          >
            <dt className="min-w-0 text-muted-foreground">{block.label}</dt>
            <dd className="min-w-0 font-medium">
              {props.facts[block.fact] ?? uiText("Idle", undefined, undefined, locale)}
            </dd>
          </dl>
        );
      case "command": {
        const command = plugin.commands.find((item) => item.id === block.commandId);
        if (!command) return null;
        const run = bind(entry, command);
        return (
          <Button
            key={index}
            size="sm"
            variant="outline"
            className="h-auto min-h-8 max-w-full self-start py-1.5 whitespace-normal"
            disabled={!run}
            onClick={() => void run?.()}
          >
            <span className="min-w-0 wrap-anywhere">{command.title}</span>
          </Button>
        );
      }
    }
  }

  return (
    <ChatPanelFrame
      controls={controls}
      label={panel.title}
      header={
        <>
          <PuzzleIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <div className="min-w-0" title={plugin.id}>
            <h2 className="truncate text-sm font-medium" title={panel.title}>
              {panel.title}
            </h2>
            {plugin.name !== panel.title && (
              <p className="truncate text-xs text-muted-foreground">{plugin.name}</p>
            )}
          </div>
        </>
      }
    >
      <div
        data-plugin-id={plugin.id}
        data-panel-id={panel.id}
        className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto overscroll-contain p-4 wrap-anywhere"
      >
        {props.kind === "workspace" ? props.notice : null}
        {panel.blocks.map(render)}
      </div>
    </ChatPanelFrame>
  );
}
