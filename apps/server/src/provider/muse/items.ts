import {
  NonNegativeInt,
  PositiveInt,
  RuntimeItemId,
  type ItemLifecyclePayload,
  type ProviderRuntimeEvent,
  type RuntimeItemStatus,
  type ToolLifecycleItemType,
} from "@cafecode/contracts";
import { summarizeToolArguments } from "@cafecode/shared/toolActivity";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AssistantStreamTextCommitment } from "../../orchestration/providerAssistantStreamCommitment.ts";
import { MuseId, type MuseEventScope } from "./eventSchemas.ts";

const Item = Schema.Struct({
  turnId: MuseId,
  itemId: MuseId,
  revision: PositiveInt,
  status: MuseId,
  kind: MuseId,
  text: Schema.optionalKey(Schema.String),
  truncated: Schema.optionalKey(Schema.Boolean),
  tool: Schema.optionalKey(Schema.String),
  args: Schema.optionalKey(Schema.String),
  query: Schema.optionalKey(Schema.String),
  bashTitle: Schema.optionalKey(Schema.String),
  statusLine: Schema.optionalKey(Schema.String),
  patchSummary: Schema.optionalKey(
    Schema.Struct({ files: NonNegativeInt, added: NonNegativeInt, removed: NonNegativeInt }),
  ),
});
type Item = typeof Item.Type;
const decodeItem = Schema.decodeUnknownOption(Schema.Struct({ item: Item }));
const decodeDelta = Schema.decodeUnknownOption(
  Schema.Struct({
    itemId: MuseId,
    viewCursor: MuseId,
    field: Schema.optionalKey(Schema.Literals(["text", "output"])),
    delta: Schema.NonEmptyString,
  }),
);
const decodeArguments = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      command: Schema.optionalKey(Schema.String),
      path: Schema.optionalKey(Schema.String),
      file_path: Schema.optionalKey(Schema.String),
      query: Schema.optionalKey(Schema.String),
    }),
  ),
);

function statusOf(status: string): RuntimeItemStatus {
  switch (status) {
    case "inProgress":
    case "completed":
      return status;
    case "rejected":
    case "cancelled":
      return "declined";
    default:
      return "failed";
  }
}

// Never forward argument objects, model-visible content, raw web hits or shell
// output to the journal. Only a few known display fields enter the Work Log.
export function preview(value: string | undefined, limit = 180): string | undefined {
  if (
    !value ||
    value.length > 8192 ||
    /(?:(?:api[_-]?key|token|password|secret|authorization|cookie|private[_-]?key|credentials?)\b["']?(?:\s|[:=])|\bBearer\s|:\/\/[^\s/]*@)/iu.test(
      value,
    )
  )
    return;
  return summarizeToolArguments(value, limit);
}

function toolPayload(item: Item): ItemLifecyclePayload {
  const status = statusOf(item.status);
  if (item.kind === "compaction") return { itemType: "context_compaction", status };
  const args =
    item.args && item.args.length <= 65_536
      ? Option.getOrUndefined(decodeArguments(item.args))
      : undefined;
  const tool = item.kind === "webSearch" ? "web_search" : (preview(item.tool, 96) ?? "Muse tool");
  const name = tool.toLowerCase();
  let itemType: ToolLifecycleItemType = "dynamic_tool_call";
  let title = tool;
  let detail = preview(item.statusLine);
  const data: Record<string, unknown> = { toolName: tool };
  if (name === "bash" || name === "shell") {
    itemType = "command_execution";
    title = preview(item.bashTitle, 96) ?? "Terminal";
    const command = preview(args?.command, 400);
    if (command) data.command = command;
    detail ??= command;
  } else if (name === "web_search") {
    itemType = "web_search";
    title = "Web search";
    const query = preview(item.query ?? args?.query);
    if (query) data.rawInput = { query };
    detail ??= query;
  } else if (
    item.patchSummary ||
    ["edit", "write", "edit_file", "write_file", "apply_patch", "read", "read_file"].includes(name)
  ) {
    const read = !item.patchSummary && (name === "read" || name === "read_file");
    itemType = read ? "dynamic_tool_call" : "file_change";
    title = read ? "Read file" : "File change";
    data.kind = read ? "read" : "edit";
    const path = preview(args?.path ?? args?.file_path, 1024);
    if (path) data.path = path;
    const patch = item.patchSummary;
    detail ??= patch
      ? `${path ?? `${patch.files} files`} (+${patch.added} −${patch.removed})`
      : path;
  }
  return { itemType, title, status, data, ...(detail ? { detail } : {}) };
}

type ActiveItem =
  | { readonly kind: "agentMessage"; readonly stream: AssistantStreamTextCommitment }
  | {
      readonly kind: "toolCall" | "webSearch" | "compaction";
      payload: ItemLifecyclePayload;
      outputLength: number;
      nextUpdate: number;
    };

// MSP 1.5.1 orders full snapshots by item revision. Ephemeral appends do
// not advance that revision, so deduplicate them by opaque cursor instead.
export function makeMuseItems(scope: MuseEventScope) {
  const active = new Map<string, ActiveItem>();
  const revisions = new Map<string, number>();
  const cursors = new Set<string>();
  let itemLimitReached = false;
  const emitText = (
    itemId: RuntimeItemId,
    stream: AssistantStreamTextCommitment,
    delta: string,
  ): ProviderRuntimeEvent => {
    stream.append(delta);
    return {
      ...scope.base(),
      type: "content.delta",
      itemId,
      payload: { streamKind: "assistant_text", delta },
    };
  };

  function append(params: unknown): ProviderRuntimeEvent[] {
    const parsed = Option.getOrUndefined(decodeDelta(params));
    if (!parsed || cursors.has(parsed.viewCursor)) return [];
    const { itemId: id, field = "text", delta, viewCursor } = parsed;
    const state = active.get(id);
    if (!state || cursors.size >= 65_536) return [];
    const itemId = RuntimeItemId.make(id);
    if (state.kind === "agentMessage" && field === "text") {
      cursors.add(viewCursor);
      return [emitText(itemId, state.stream, delta)];
    }
    if (state.kind !== "toolCall" || field !== "output") return [];
    cursors.add(viewCursor);
    // Even one noisy shell command can produce thousands of chunks.
    // Publish progress at geometric intervals without retaining its bytes.
    state.outputLength += Buffer.byteLength(delta);
    if (state.outputLength < state.nextUpdate) return [];
    state.nextUpdate = Math.max(1024, 2 * state.outputLength);
    return [
      {
        ...scope.base(),
        type: "item.updated",
        itemId,
        payload: {
          ...state.payload,
          detail: `Received ${state.outputLength} bytes of output`,
        },
      },
    ];
  }

  function snapshot(method: string, params: unknown): ProviderRuntimeEvent[] {
    const item = Option.getOrUndefined(decodeItem(params))?.item;
    if (!item || item.turnId !== scope.turnId) return [];
    const id = item.itemId;
    const previous = active.get(id);
    const revision = revisions.get(id);
    const terminal = method === "item/completed";
    if (terminal === (item.status === "inProgress")) return [];
    if (revision !== undefined && (!previous || revision >= item.revision)) return [];
    // A delta carries no turn or kind. Once that identity conflicts, do not
    // let a later reasoning or tool delta inherit the previous text stream.
    if (previous && previous.kind !== item.kind) {
      active.delete(id);
      return [];
    }
    if (
      item.kind !== "agentMessage" &&
      item.kind !== "toolCall" &&
      item.kind !== "webSearch" &&
      item.kind !== "compaction"
    )
      return [];
    if (revision === undefined && revisions.size >= 4096) {
      if (itemLimitReached) return [];
      itemLimitReached = true;
      return [
        {
          ...scope.base(),
          type: "runtime.warning",
          payload: {
            message: "Muse Code exceeded Cafe’s per-turn item limit. Later output may be missing.",
          },
        },
      ];
    }
    revisions.set(id, item.revision);
    if (terminal) active.delete(id);
    const itemId = RuntimeItemId.make(id);
    if (item.kind !== "agentMessage") {
      const payload = toolPayload(item);
      if (!terminal) {
        if (previous && previous.kind !== "agentMessage") previous.payload = payload;
        else active.set(id, { kind: item.kind, payload, outputLength: 0, nextUpdate: 1 });
      }
      return [
        {
          ...scope.base(),
          type: terminal ? "item.completed" : previous ? "item.updated" : "item.started",
          itemId,
          payload,
        },
      ];
    }

    const stream =
      previous?.kind === "agentMessage" ? previous.stream : new AssistantStreamTextCommitment();
    if (!terminal) active.set(id, { kind: "agentMessage", stream });
    const events: ProviderRuntimeEvent[] = [];
    const text = item.text;
    const matches = text !== undefined && stream.matchesPrefixOf(text);
    if (matches && text.length > stream.codeUnitLength) {
      events.push(emitText(itemId, stream, text.slice(stream.codeUnitLength)));
    }
    if (terminal) {
      events.push({
        ...scope.base(),
        type: "item.completed",
        itemId,
        payload: {
          itemType: "assistant_message",
          status: statusOf(item.status),
          ...(matches && text.trim() ? { detail: text } : {}),
        },
      });
      if (item.truncated || !matches) {
        events.push({
          ...scope.base(),
          type: "runtime.warning",
          itemId,
          payload: {
            message:
              "Muse Code returned an incomplete or inconsistent reply. The visible text may be partial.",
          },
        });
      }
    }
    return events;
  }

  return {
    append,
    snapshot,
    clear: () => {
      active.clear();
      revisions.clear();
      cursors.clear();
    },
  };
}
