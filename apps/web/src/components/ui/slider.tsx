"use client";

import { Slider as SliderPrimitive } from "@base-ui/react/slider";

import { cn } from "~/lib/utils";
import { useRenderSlot } from "~/renderPlugins/useRenderSlot";

function Slider({
  className,
  size = "sm",
  ...props
}: SliderPrimitive.Root.Props<number> & {
  readonly size?: "sm" | "lg";
}) {
  const decoration = useRenderSlot("progressFill");
  return (
    <SliderPrimitive.Root
      className={cn("flex w-full touch-none items-center select-none", className)}
      data-slot="slider"
      {...props}
    >
      <SliderPrimitive.Control className="flex h-5 w-full cursor-pointer items-center">
        <SliderPrimitive.Track
          className={cn(
            "relative w-full rounded-full bg-muted-foreground/25",
            size === "lg"
              ? "h-2.5 [--cafe-slot-depth:1.25rem]"
              : decoration
                ? "h-1.5 [--cafe-slot-depth:0.4375rem]"
                : "h-[3px]",
          )}
        >
          <SliderPrimitive.Indicator
            data-progress-fill=""
            className="absolute h-full rounded-full bg-primary"
          >
            {decoration}
          </SliderPrimitive.Indicator>
          <SliderPrimitive.Thumb
            aria-label={props["aria-label"]}
            aria-labelledby={props["aria-labelledby"]}
            className={cn(
              "absolute top-1/2 -translate-y-1/2 rounded-full bg-foreground shadow-sm outline-none transition-[scale] duration-100 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background active:scale-110 data-disabled:cursor-not-allowed",
              size === "lg" ? "size-4" : "size-3",
            )}
            data-slot="slider-thumb"
          />
        </SliderPrimitive.Track>
      </SliderPrimitive.Control>
    </SliderPrimitive.Root>
  );
}

export { Slider };
