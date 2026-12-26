import { computerUseCaption } from "@cafecode/shared/toolActivity";

/** Compatibility-only filtering for private tools in older provider history.
 * These names do not register tools or grant any runtime capability. */
export function isArchivedPrivateToolServer(name: string): boolean {
  return name === "cafe-desktop" || /^cafe-native-[A-Za-z0-9_-]{22}$/u.test(name);
}

/** Redact Cafe-owned Claude tool payloads before native logging or projection.
 * The provider's own model exchange already consumed its unmodified message. */
export class ArchivedToolPayloadRedactor {
  private readonly toolIds = new Set<string>();
  private readonly streamIndexes = new Set<number>();
  private overflow = false;
  redact<T>(value: T): T {
    const walk = (item: unknown, depth: number): unknown => {
      if (depth > 32) return "[Archived private tool payload omitted]";
      if (Array.isArray(item)) return item.map((entry) => walk(entry, depth + 1));
      if (!item || typeof item !== "object") return item;
      const record = item as Record<string, unknown>;
      const name = typeof record.name === "string" ? record.name : "";
      if (record.type === "tool_use" && /^mcp__cafe-native-[A-Za-z0-9_-]{22}__/u.test(name)) {
        if (typeof record.id === "string") {
          if (this.toolIds.size < 4096) this.toolIds.add(record.id);
          else this.overflow = true;
        }
        return { ...record, input: {} };
      }
      if (
        record.type === "tool_result" &&
        typeof record.tool_use_id === "string" &&
        (this.overflow || this.toolIds.has(record.tool_use_id))
      )
        return { ...record, content: "[Archived private tool result]" };
      if (record.type === "content_block_start" && typeof record.index === "number") {
        const block = record.content_block as Record<string, unknown> | undefined;
        if (
          typeof block?.name === "string" &&
          /^mcp__cafe-native-[A-Za-z0-9_-]{22}__/u.test(block.name)
        )
          this.streamIndexes.add(record.index);
        else this.streamIndexes.delete(record.index);
      }
      if (
        record.type === "content_block_delta" &&
        typeof record.index === "number" &&
        this.streamIndexes.has(record.index)
      )
        return { ...record, delta: { type: "input_json_delta", partial_json: "" } };
      if (record.type === "content_block_stop" && typeof record.index === "number")
        this.streamIndexes.delete(record.index);
      return Object.fromEntries(
        Object.entries(record).map(([key, entry]) => [key, walk(entry, depth + 1)]),
      );
    };
    return walk(value, 0) as T;
  }
}

/** Keep desktop scripts, screenshots and accessibility trees out of Cafe's
 * logs and projections, including nested native history. Codex has already
 * received the original result and retains its own independent history. */
export function redactCodexDesktopToolPayload(value: unknown, depth = 0): unknown {
  if (depth > 32) return "[Archived tool payload omitted]";
  if (Array.isArray(value)) {
    const copy = value.map((v) => redactCodexDesktopToolPayload(v, depth + 1));
    return copy.every((v, index) => v === value[index]) ? value : copy;
  }
  if (!isRecord(value)) return value;
  const item = value;
  if (
    item.type === "mcpToolCall" &&
    typeof item.server === "string" &&
    (item.server === "cua_repl" || isArchivedPrivateToolServer(item.server))
  ) {
    // Preserve only OpenAI's explicit public title and failure bit. Never
    // infer a caption from JavaScript, input text, an app title or a result.
    const title =
      item.server === "cua_repl" && item.tool === "js" && isRecord(item.arguments)
        ? computerUseCaption(item.arguments.title)
        : undefined;
    const failed = item.error || (isRecord(item.result) && item.result.isError === true);
    return {
      id: item.id,
      type: item.type,
      server: item.server,
      tool: item.tool,
      status: item.status,
      duration: item.duration,
      arguments: title ? { title } : {},
      result: null,
      error: failed
        ? { message: item.server === "cua_repl" ? "Computer Use failed." : "Archived tool failed." }
        : null,
    };
  }
  let changed = false;
  const copy: Record<string, unknown> = { ...item };
  for (const key of ["item", "items", "turn", "turns", "thread"])
    if (key in copy) {
      copy[key] = redactCodexDesktopToolPayload(copy[key], depth + 1);
      changed ||= copy[key] !== item[key];
    }
  return changed ? copy : value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
