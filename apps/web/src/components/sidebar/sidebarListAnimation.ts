import { autoAnimate } from "@formkit/auto-animate";

/**
 * `@formkit/auto-animate` re-inserts removed nodes and animates container
 * height, which causes synchronous multi-row layout thrash on large lists.
 * Keep list motion strictly on small lists; large lists render/collapse directly.
 */
export const SIDEBAR_LIST_ANIMATION_MAX_ITEMS = 20;

export function attachSidebarListAnimation(list: HTMLUListElement | null) {
  if (!list) return;

  const controller = autoAnimate(list, { duration: 180, easing: "ease-out" });
  // Release the library's observers and parent registry entry when React detaches the list.
  return () => controller.destroy?.();
}
