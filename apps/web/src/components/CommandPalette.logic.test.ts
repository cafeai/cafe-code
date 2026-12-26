import { describe, expect, it, vi } from "vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  SourceControlRepositoryError,
  ThreadId,
} from "@cafecode/contracts";
import type { Thread } from "../types";
import {
  buildRootGroups,
  buildThreadActionItems,
  commandPaletteErrorDescription,
  filterCommandPaletteGroups,
  type CommandPaletteActionItem,
  type CommandPaletteGroup,
} from "./CommandPalette.logic";

const LOCAL_ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const PROJECT_ID = ProjectId.make("project-1");

const actionItem = (value: string, title: string): CommandPaletteActionItem => ({
  kind: "action",
  value,
  title,
  icon: null,
  searchTerms: [title, value],
  run: async () => undefined,
});

it("keeps plugin actions searchable by owner without crowding out recent chats", () => {
  const activeGroups = buildRootGroups({
    actionItems: [actionItem("action:settings", "Open settings")],
    recentThreadItems: [actionItem("thread:today", "Inspect session")],
    pluginItems: [actionItem("plugin:owner:show", "Inspect session")],
  });
  expect(activeGroups.map((group) => group.value)).toEqual([
    "actions",
    "recent-threads",
    "plugin-commands",
  ]);
  const filter = (query: string) =>
    filterCommandPaletteGroups({
      activeGroups,
      query,
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: [],
    }).flatMap((group) => group.items.map((entry) => entry.value));
  expect(filter(">")).toEqual(["action:settings", "plugin:owner:show"]);
  expect(filter(">inspect")).toEqual(["plugin:owner:show"]);
  expect(filter("owner")).toEqual(["plugin:owner:show"]);
});

describe("command palette failure descriptions", () => {
  it("preserves typed operation details without trimming their display bytes", () => {
    const error = new SourceControlRepositoryError({
      provider: "github",
      operation: "clone",
      detail: "  Original detail  ",
    });
    expect(commandPaletteErrorDescription(error)).toEqual({ description: error.detail });
  });
  it("retains native messages and omits absent or blank descriptions", () => {
    expect(commandPaletteErrorDescription(new Error("  native message  "))).toEqual({
      description: "  native message  ",
    });
    for (const value of [undefined, null, {}, "received string", new Error("  ")])
      expect(commandPaletteErrorDescription(value)).toEqual({});
    const error = new SourceControlRepositoryError({
      provider: "gitlab",
      operation: "fetch",
      detail: " ",
    });
    expect(commandPaletteErrorDescription(error)).toEqual({ description: error.message });
  });
});

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: ThreadId.make("thread-1"),
    environmentId: LOCAL_ENVIRONMENT_ID,
    codexThreadId: null,
    projectId: PROJECT_ID,
    title: "Thread",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    session: null,
    messages: [],
    proposedPlans: [],
    error: null,
    createdAt: "2026-03-01T00:00:00.000Z",
    archivedAt: null,
    updatedAt: "2026-03-01T00:00:00.000Z",
    latestTurn: null,
    branch: null,
    worktreePath: null,
    turnDiffSummaries: [],
    activities: [],
    ...overrides,
  };
}

describe("buildThreadActionItems", () => {
  it("labels standalone saved chats without a project lookup and routes their exact environment", async () => {
    const runThread = vi.fn(async () => undefined);
    const projectTitleById = new Map([[PROJECT_ID, "Unrelated project"]]);
    const items = buildThreadActionItems({
      threads: [makeThread({ projectId: null, title: "Standalone" })],
      projectTitleById,
      sortOrder: "updated_at",
      icon: null,
      runThread,
    });
    expect(items[0]?.description).toBe("Chats");
    expect(items[0]?.searchTerms).toContain("Chats");
    await items[0]?.run();
    expect(runThread).toHaveBeenCalledWith(
      expect.objectContaining({ environmentId: LOCAL_ENVIRONMENT_ID, projectId: null }),
    );
  });
  it("orders threads by most recent activity and formats timestamps from updatedAt", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-25T12:00:00.000Z"));

    try {
      const items = buildThreadActionItems({
        threads: [
          makeThread({
            id: ThreadId.make("thread-older"),
            title: "Older thread",
            updatedAt: "2026-03-24T12:00:00.000Z",
          }),
          makeThread({
            id: ThreadId.make("thread-newer"),
            title: "Newer thread",
            createdAt: "2026-03-20T00:00:00.000Z",
            updatedAt: "2026-03-20T00:00:00.000Z",
          }),
        ],
        projectTitleById: new Map([[PROJECT_ID, "Project"]]),
        sortOrder: "updated_at",
        icon: null,
        runThread: async (_thread) => undefined,
      });

      expect(items.map((item) => item.value)).toEqual([
        "thread:thread-older",
        "thread:thread-newer",
      ]);
      expect(items[0]?.timestamp).toBe("1d ago");
      expect(items[1]?.timestamp).toBe("5d ago");
    } finally {
      vi.useRealTimers();
    }
  });

  it("ranks thread title matches ahead of contextual project-name matches", () => {
    const threadItems = buildThreadActionItems({
      threads: [
        makeThread({
          id: ThreadId.make("thread-context-match"),
          title: "Fix navbar spacing",
          updatedAt: "2026-03-20T00:00:00.000Z",
        }),
        makeThread({
          id: ThreadId.make("thread-title-match"),
          title: "Project kickoff notes",
          createdAt: "2026-03-02T00:00:00.000Z",
          updatedAt: "2026-03-19T00:00:00.000Z",
        }),
      ],
      projectTitleById: new Map([[PROJECT_ID, "Project"]]),
      sortOrder: "updated_at",
      icon: null,
      runThread: async (_thread) => undefined,
    });

    const groups = filterCommandPaletteGroups({
      activeGroups: [],
      query: "project",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: threadItems,
    });

    expect(groups).toHaveLength(1);
    expect(groups[0]?.value).toBe("threads-search");
    expect(groups[0]?.items.map((item) => item.value)).toEqual([
      "thread:thread-title-match",
      "thread:thread-context-match",
    ]);
  });

  it("preserves thread project-name matches when there is no stronger title match", () => {
    const group: CommandPaletteGroup = {
      value: "threads-search",
      label: "Threads",
      items: [
        {
          kind: "action",
          value: "thread:project-context-only",
          searchTerms: ["Fix navbar spacing", "Project"],
          title: "Fix navbar spacing",
          description: "Project",
          icon: null,
          run: async () => undefined,
        },
      ],
    };

    const groups = filterCommandPaletteGroups({
      activeGroups: [group],
      query: "project",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: [],
    });

    expect(groups).toHaveLength(1);
    expect(groups[0]?.items.map((item) => item.value)).toEqual(["thread:project-context-only"]);
  });

  it("filters archived threads out of thread search items", () => {
    const items = buildThreadActionItems({
      threads: [
        makeThread({
          id: ThreadId.make("thread-active"),
          title: "Active thread",
          createdAt: "2026-03-02T00:00:00.000Z",
          updatedAt: "2026-03-19T00:00:00.000Z",
        }),
        makeThread({
          id: ThreadId.make("thread-archived"),
          title: "Archived thread",
          archivedAt: "2026-03-20T00:00:00.000Z",
          updatedAt: "2026-03-20T00:00:00.000Z",
        }),
      ],
      projectTitleById: new Map([[PROJECT_ID, "Project"]]),
      sortOrder: "updated_at",
      icon: null,
      runThread: async (_thread) => undefined,
    });

    expect(items.map((item) => item.value)).toEqual(["thread:thread-active"]);
  });
});
