import { useState } from "react";
import { PlayIcon, SquareIcon } from "lucide-react";
import type { CardPreview } from "@cafecode/shared/renderPlugins";
import { uiText } from "@cafecode/shared/i18n";
import { useUiLocale } from "../i18n";
import { Button } from "../components/ui/button";
import { Slider } from "../components/ui/slider";
import { ProgressBar } from "../components/ui/progress";
import { Spinner } from "../components/ui/spinner";
import { RailCompanion, VisualLayers } from "./useRenderSlot";

type Card = CardPreview["cards"][number];
type Block = Card["blocks"][number];

const frames = {
  tools: { target: "toolCard", props: { "data-work-log": "true" } },
  composer: { target: "composer", props: { "data-chat-composer-mobile-collapsed": "false" } },
  sent: { target: "sentMessage", props: { "data-user-message": "" } },
  settings: { target: "settingsCard", props: { "data-slot": "settings-card" } },
} as const;

function PreviewMeter({ block }: { block: Extract<Block, { type: "meter" }> }) {
  const [value, setValue] = useState(block.value);
  const locale = useUiLocale();
  return (
    <div className="space-y-1.5">
      <div className="flex justify-between gap-3 text-xs text-muted-foreground">
        <bdi>{block.label}</bdi>
        <span className="tabular-nums">
          {uiText("{percent}%", { percent: value }, undefined, locale)}
        </span>
      </div>
      {block.adjustable ? (
        <Slider aria-label={block.label} value={value} onValueChange={setValue} />
      ) : (
        <ProgressBar percent={value} compact />
      )}
    </div>
  );
}

function PreviewBlock({ block, running }: { block: Block; running: boolean }) {
  switch (block.type) {
    case "heading":
      return (
        <strong className="text-sm">
          <bdi>{block.text}</bdi>
        </strong>
      );
    case "caption":
      return (
        <p className="text-sm">
          <bdi>{block.text}</bdi>
        </p>
      );
    case "activity":
      return (
        <div className="flex items-center gap-2 text-xs text-muted-foreground" aria-live="polite">
          {running && <Spinner className="size-3" aria-hidden />}
          <bdi>{running ? block.running : block.idle}</bdi>
        </div>
      );
    case "companion":
      return <RailCompanion running={running} />;
    case "meter":
      return <PreviewMeter block={block} />;
    case "palette":
      return (
        <div aria-hidden="true" className="flex h-6 gap-1.5">
          {["canvas", "panel", "card", "accent", "highlight", "muted", "text"].map((name) => (
            <span
              key={name}
              className="flex-1 rounded-sm border"
              style={{ backgroundColor: `var(--theme-${name})` }}
            />
          ))}
        </div>
      );
    case "frame": {
      const { target, props } = frames[block.style];
      return (
        <div
          {...props}
          className={`relative rounded-md border bg-card px-3 py-2.5 ${block.style === "sent" ? "ms-4 self-end" : ""}`}
        >
          <VisualLayers target={target} />
          <div className="mb-1 text-xs text-muted-foreground">
            <bdi>{block.title}</bdi>
          </div>
          <div className="text-sm">
            <bdi>{block.text}</bdi>
          </div>
        </div>
      );
    }
  }
}

// Repeated blocks are valid. Keep each meter's local value attached to its
// own definition, including when a reviewed replacement reuses a card ID.
function previewBlocks(blocks: Card["blocks"], running: boolean) {
  const seen = new Map<string, number>();
  return blocks.map((block) => {
    const definition = JSON.stringify(block);
    const occurrence = seen.get(definition) ?? 0;
    seen.set(definition, occurrence + 1);
    return <PreviewBlock key={definition + occurrence} block={block} running={running} />;
  });
}

// Simulation is local to this card. No prompt, timeline, tool or preference
// callback is reachable from an author's sample content.
function PreviewCard({ card, accent }: { card: Card; accent: string | undefined }) {
  const [running, setRunning] = useState(false);
  const locale = useUiLocale();
  return (
    <div
      data-visual-running={running}
      className="flex min-w-0 flex-col overflow-clip rounded-md border bg-card"
    >
      <div className="flex min-h-10 items-center justify-between gap-2 border-b px-3 py-1.5 text-sm font-medium">
        <span className="flex min-w-0 items-center gap-2">
          <span
            aria-hidden="true"
            className="size-2 shrink-0 rounded-xs bg-primary"
            style={{ backgroundColor: accent }}
          />
          <bdi>{card.title}</bdi>
        </span>
        {card.simulate && (
          <Button
            type="button"
            size="sm"
            aria-pressed={running}
            onClick={() => setRunning(!running)}
          >
            {running ? <SquareIcon aria-hidden /> : <PlayIcon aria-hidden />}
            {running
              ? uiText("Stop", undefined, undefined, locale)
              : uiText("Play", undefined, undefined, locale)}
          </Button>
        )}
      </div>
      <div
        data-visual-sample={card.surface}
        className="flex flex-1 flex-col justify-between gap-6 bg-background p-5"
      >
        {previewBlocks(card.blocks, running)}
      </div>
    </div>
  );
}

export function PreviewCards({ preview }: { preview: CardPreview }) {
  return (
    <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,16rem),1fr))] gap-4 p-4 wrap-anywhere">
      {preview.cards.map((card) => (
        <PreviewCard key={card.id} card={card} accent={preview.accent} />
      ))}
    </div>
  );
}
