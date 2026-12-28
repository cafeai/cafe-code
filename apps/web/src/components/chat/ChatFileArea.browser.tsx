import "../../index.css";
import {
  CHAT_FILES_PATH,
  EnvironmentId,
  type ChatFileRequest,
  type ExecutionEnvironmentDescriptor,
  type LocalApi,
} from "@cafecode/contracts";
import { setUiLocale } from "@cafecode/shared/i18n";
import { afterEach, beforeEach, expect, it, vi, type TestContext } from "vitest";
import { page, userEvent } from "vitest/browser";
import { applyInterfaceScalePercent } from "../../interfaceScale";
import { __resetDevicePreferencesForTests } from "../../hooks/devicePreferencesState";
import {
  readPrimaryEnvironmentDescriptor,
  writePrimaryEnvironmentDescriptor,
} from "../../environments/primary";
import { __resetLocalApiForTests } from "../../localApi";
import { FileAttachmentRequestError } from "../../attachments/fileAttachmentErrors";
import { createChatViewFixtureRetirement } from "../chatViewFixtureRetirement.test.fixture";
import { createScopedBrowserRender } from "../scopedRender.browser.fixture";
import ChatMarkdown from "../ChatMarkdown";
import { ChatFileArea } from "./ChatFileArea";
import { ChatPanelHost } from "./ChatPanelHost";

const request = vi.hoisted(() => vi.fn());
vi.mock("../../attachments/fileAttachments", async (original) => ({
  ...(await original<typeof import("../../attachments/fileAttachments")>()),
  fileRequest: request,
}));

// Exercise the bundled worker with a real page tree, searchable text and
// one landscape page. Every byte is local, including the fixture's text.
function pdf(count = 2, links = false) {
  let doc = "%PDF-1.4\n";
  const offsets: number[] = [];
  const ids = Array.from({ length: count }, (_, i) => 4 + 2 * i);
  const objects = [
    "/Type /Catalog /Pages 2 0 R" +
      (links
        ? " /Names << /Dests << /Names [(section) [" + ids[7] + " 0 R /XYZ 50 240 3]] >> >>"
        : ""),
    "/Type /Pages /Kids [" + ids.map((id) => id + " 0 R").join(" ") + "] /Count " + count,
    "/Type /Font /Subtype /Type1 /BaseFont /Helvetica",
    ...ids.flatMap((id, index) => {
      let commands = "BT /F1 18 Tf 50 500 Td (Chapter " + (index + 1) + ") Tj ET\n";
      let annotations = "";
      if (links && index === 0) {
        commands +=
          "BT /F1 16 Tf 50 690 Td (Read online) Tj ET\nBT /F1 16 Tf 50 640 Td (See section) Tj ET\n";
        annotations = ` /Annots [
          << /Type /Annot /Subtype /Link /Rect [50 685 150 710] /A << /S /URI /URI (https://example.org/paper#chapter) >> >>
          << /Type /Annot /Subtype /Link /Rect [50 635 150 660] /A << /S /GoTo /D (section) >> >>
          << /Type /Annot /Subtype /Link /Rect [50 590 150 615] /A << /S /URI /URI (file:///private/report) >> >>
          << /Type /Annot /Subtype /Link /Rect [50 550 150 575] /A << /S /JavaScript /JS (app.launchURL("https://example.org/script")) >> >>
        ]`;
      } else if (links && index === 7) {
        commands += "BT /F1 16 Tf 50 220 Td (Return) Tj ET\n";
        annotations =
          " /Annots [<< /Type /Annot /Subtype /Link /Rect [50 215 150 240] /Dest [4 0 R /Fit] >>]";
      }
      return [
        "/Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] " +
          (index === 2 ? "/Rotate 90 " : "") +
          "/Resources << /Font << /F1 3 0 R >> >> /Contents " +
          (id + 1) +
          " 0 R" +
          annotations,
        "/Length " + commands.length + " >>\nstream\n" + commands + "endstream",
      ];
    }),
  ];
  for (const content of objects) {
    offsets.push(doc.length);
    doc += `${offsets.length} 0 obj\n<< ${content}${content.endsWith("endstream") ? "" : " >>"}\nendobj\n`;
  }
  const start = doc.length;
  return (
    doc +
    `xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n` +
    offsets.map((offset) => String(offset).padStart(10, "0") + " 00000 n \n").join("") +
    `trailer\n<< /Size ${offsets.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`
  );
}

const revision = "f".repeat(64);
const prototypeLink = ".explorations/project-chat-history/index.html";
const prototypeHtml = `<!doctype html><html data-theme="custom"><body>
  <form><button>Busy day</button></form>
  <script>
    const busy = location.hash === "#busy";
    let parentAccess = false;
    try { parentAccess = !!parent.parent.document; } catch {}
    parent.parent.postMessage({
      busy, parentAccess, theme: document.documentElement.dataset.theme,
      bridge: "desktopBridge" in window,
    }, "*");
    document.querySelector("form").onsubmit = event => {
      event.preventDefault();
      location.hash = "busy";
      location.reload();
    };
  </script></body></html>`;
const longToken = "long_file_name_".repeat(24);
const owner = createChatViewFixtureRetirement();
const root = document.documentElement;
const originalSize = root.style.fontSize;
const originalTheme = localStorage.getItem("cafe-code:theme");
const originalDark = root.classList.contains("dark");
const originalPrimary = readPrimaryEnvironmentDescriptor();
function desktop() {
  const confirm = vi.fn<LocalApi["dialogs"]["confirm"]>().mockResolvedValue(true);
  const openInEditor = vi.fn<LocalApi["shell"]["openInEditor"]>().mockResolvedValue(undefined);
  const revealPath = vi.fn<LocalApi["shell"]["revealPath"]>().mockResolvedValue(undefined);
  writePrimaryEnvironmentDescriptor({
    environmentId: EnvironmentId.make("local"),
  } as ExecutionEnvironmentDescriptor);
  vi.stubGlobal("nativeApi", {
    dialogs: { confirm },
    server: {
      getConfig: async () => ({
        availableEditors: ["vscode"],
        clientSettings: { defaultEditor: "vscode" },
      }),
    },
    shell: { openInEditor, revealPath },
  });
  return { confirm, openInEditor, revealPath };
}
function appearance(theme: "dark" | "light", scale: number) {
  localStorage.setItem("cafe-code:theme", theme);
  root.classList.toggle("dark", theme === "dark");
  applyInterfaceScalePercent(scale);
}
const fixture = (context: TestContext) => {
  const scoped = createScopedBrowserRender(context);
  owner.admit(scoped.cleanup);
  const click = (name: string) =>
    scoped.run(() => page.getByRole("button", { name, exact: true }).click());
  return { ...scoped, click };
};

function fileContent(name: string) {
  switch (name) {
    case "index.html":
      return prototypeHtml;
    case "report.html":
      return '<meta http-equiv="refresh" content="0; url=https://example.org"><h2>Report</h2><script>window.fail()</script><img src="/danger"><a href="https://example.org">Go</a>';
    case "long.md":
      return "# Notes\n\n  " + longToken + "\nEnd";
    case "large.txt":
      return longToken + "\n".repeat(12000);
    case "book.pdf":
      return pdf(12);
    case "links.pdf":
      return pdf(10, true);
    case "two.pdf":
      return pdf();
    default:
      return "# Report\n\n**Completed**\n\n![External](https://example.org/track.png)\n\n[Other](other.md)";
  }
}

beforeEach(() => {
  owner.assertIdle();
  setUiLocale("en");
  request.mockReset();
  request.mockImplementation(async (_env: string, _path: string, init: RequestInit) => {
    const input: ChatFileRequest = JSON.parse(String(init.body));
    const name = decodeURIComponent(input.source.split("/").at(-1)!);
    const content = fileContent(name);
    if (!input.part)
      return Response.json({
        name,
        path: `/workspace/${decodeURIComponent(input.source)}`,
        // Legacy servers don't report the access mode.
        ...(name === "report.html" ? {} : { fullAccess: true }),
        revision,
        sizeBytes: new TextEncoder().encode(content).length,
        line: null,
        column: null,
      });
    return new Response(content, { headers: { "content-type": "application/octet-stream" } });
  });
});
afterEach(async () => {
  await owner.retire();
  __resetDevicePreferencesForTests();
  vi.unstubAllGlobals();
  await __resetLocalApiForTests();
  writePrimaryEnvironmentDescriptor(originalPrimary);
  root.style.fontSize = originalSize;
  root.classList.toggle("dark", originalDark);
  if (originalTheme === null) localStorage.removeItem("cafe-code:theme");
  else localStorage.setItem("cafe-code:theme", originalTheme);
  vi.restoreAllMocks();
  setUiLocale("en");
});

function view({
  environment = "remote",
  threadId = "old",
  width = 960,
  fullAccess = true,
  preview = null,
  cwd,
  text,
}: {
  environment?: string;
  threadId?: string;
  width?: number;
  fullAccess?: boolean;
  preview?: boolean | null;
  cwd?: string;
  text?: string;
} = {}) {
  const environmentId = EnvironmentId.make(environment);
  return (
    <div style={{ display: "flex", width, height: 500 }}>
      <ChatFileArea
        environmentId={environmentId}
        threadId={threadId}
        fullAccess={fullAccess}
        preview={preview}
        visible
      >
        <div data-chat-column="" className="min-w-0 flex-1">
          <ChatMarkdown
            cwd={cwd}
            text={
              text ??
              "[Executive handoff](<deliverables/handoff one.md>)\n\n[Archive](all.zip)\n\n[Web](https://example.org/report.md)\n\n[HTML](report.html)\n\n[Paper](two.pdf)"
            }
            imageContext={{
              environmentId,
              threadId,
              messageId: "first",
              isStreaming: false,
              onImageExpand: vi.fn(),
            }}
          />
        </div>
        <div data-chat-right-column="true">Tasks</div>
      </ChatFileArea>
    </div>
  );
}

const decision = "[Decision](</Users/example/another repo/decision.md#L8C4>)";
const outside = () => Response.json({ kind: "outside-workspace" });

it("retries a failed file panel in place without reloading the chat or replaying an action", async (context) => {
  const f = fixture(context);
  // Throw inside the mounted drawer, distinct from a failed file lookup.
  // Only an explicit retry should remount it, with the chat still intact.
  const close = vi.fn();
  const ready = vi.fn(() => false);
  function FileView() {
    if (!ready()) throw new Error("private diagnostic");
    return <div>Viewer ready</div>;
  }
  vi.spyOn(console, "error").mockImplementation(() => {});
  appearance("dark", 130);
  await f.render(
    <div style={{ display: "flex", width: 420, height: 460 }}>
      <ChatPanelHost panel={{ id: 1, kind: "file", close, render: () => <FileView /> }}>
        <div data-chat-column="">
          <textarea aria-label="Draft" defaultValue="Unsent draft" />
        </div>
      </ChatPanelHost>
    </div>,
  );
  const draft = document.querySelector("textarea");
  expect(draft?.value).toBe("Unsent draft");
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("Cafe Code couldn’t render this file.");
  expect(document.body.textContent).not.toContain("private diagnostic");
  await expect.element(page.getByRole("button", { name: "Close preview" })).toBeVisible();
  ready.mockReturnValue(true);
  await f.click("Retry");
  await expect.element(page.getByText("Viewer ready")).toBeVisible();
  expect(document.querySelector("textarea")).toBe(draft);
  expect(close).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});

it("previews saved links by default and keeps the preferred editor for explicit actions", async (context) => {
  const f = fixture(context);
  const { openInEditor } = desktop();
  const screen = await f.render(view({ environment: "local", text: "[Guide](guide.md)" }));
  await f.click("Guide");
  await expect.element(page.getByRole("heading", { name: "Report", exact: true })).toBeVisible();
  expect(openInEditor).not.toHaveBeenCalled();
  await f.click("Open externally");
  await vi.waitFor(() =>
    expect(openInEditor).toHaveBeenCalledExactlyOnceWith("/workspace/guide.md", "vscode"),
  );
  await f.click("Close preview");

  // Only an explicit change to the file-link preference opts out of the drawer.
  await f.run(() =>
    screen.rerender(view({ environment: "local", text: "[Other](another.md)", preview: false })),
  );
  await f.click("Other");
  await vi.waitFor(() =>
    expect(openInEditor).toHaveBeenNthCalledWith(2, "/workspace/another.md", "vscode"),
  );
  expect(document.querySelector("[data-chat-file-preview]")).toBeNull();
});

it("keeps an outside project archive in the drawer until an action is chosen", async (context) => {
  const f = fixture(context);
  const { confirm, openInEditor } = desktop();
  request.mockImplementation(outside);
  await f.render(
    view({
      environment: "local",
      cwd: "/Users/example/project",
      text: "[Archive](/Users/example/other/data.zip)",
    }),
  );
  await f.click("Archive");
  await expect.element(page.getByRole("button", { name: "Open externally" })).toBeVisible();
  expect(request).toHaveBeenCalledOnce();
  expect(confirm).not.toHaveBeenCalled();
  expect(openInEditor).not.toHaveBeenCalled();
});

it("wraps source by default, then shares both choices with other chats and large text files", async (context) => {
  const f = fixture(context);
  const save = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("desktopBridge", {
    getDevicePreferences: async () => null,
    setDevicePreferences: save,
  });
  appearance("dark", 130);
  const screen = await f.render(view({ text: "[Notes](long.md)", width: 355 }));
  const toggle = page.getByRole("button", { name: "Word wrap" });
  const checkWrapping = async (enabled: boolean) => {
    await expect.element(toggle).toHaveAttribute("aria-pressed", String(enabled));
    // Check actual sideways scrolling, including for a token with no spaces.
    // The same scroll owner hosts numbered source and the large-file fallback.
    const viewport = document.querySelector("[data-chat-file-preview] pre")!.parentElement!;
    expect(viewport.scrollWidth > viewport.clientWidth).toBe(!enabled);
  };
  await f.click("Notes");
  await expect.element(page.getByRole("heading", { name: "Notes", exact: true })).toBeVisible();
  expect(toggle.query()).toBeNull();
  await f.click("Source");
  await checkWrapping(true);
  const source = document.querySelector("[data-chat-file-preview] pre")!;
  const original = source.textContent;
  expect(original).toContain("  " + longToken);
  expect(Array.from(source.querySelectorAll("[aria-hidden]"), (node) => node.textContent)).toEqual([
    "1",
    "2",
    "3",
    "4",
  ]);
  expect(save).not.toHaveBeenCalled();
  await f.click("Word wrap");
  await checkWrapping(false);
  expect(source.textContent).toBe(original);
  expect(save).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ chatFileWordWrap: false }),
  );
  expect(request).toHaveBeenCalledTimes(2);

  appearance("light", 80);
  await f.run(() => screen.rerender(view({ threadId: "another", text: "[Log](large.txt)" })));
  await f.click("Log");
  await checkWrapping(false);
  await f.click("Word wrap");
  await checkWrapping(true);
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ chatFileWordWrap: true }));
  expect(request).toHaveBeenCalledTimes(4);
});

it("offers an in-app preview for a project link even with a preferred editor", async (context) => {
  const f = fixture(context);
  const { confirm, openInEditor } = desktop();
  appearance("dark", 130);
  const previewLocalChatFile = vi
    .fn()
    .mockResolvedValue(
      new TextEncoder().encode(
        "# Outside decision\n\n![Image](https://example.org/hidden.png)\n\n[Other](./other.md)",
      ),
    );
  vi.stubGlobal("desktopBridge", { previewLocalChatFile });
  request.mockImplementation(outside);
  await f.render(
    view({
      environment: "local",
      cwd: "/Users/example/project",
      preview: false,
      width: 355,
      text: "[Decision](</Users/example/another repo/decision.md>)",
    }),
  );
  await f.click("Decision");
  await expect.element(page.getByRole("button", { name: "Open externally" })).toBeVisible();
  expect(previewLocalChatFile).not.toHaveBeenCalled();
  await f.click("Open in Cafe Code");
  await expect.element(page.getByRole("heading", { name: "Outside decision" })).toBeVisible();
  expect(previewLocalChatFile).toHaveBeenCalledExactlyOnceWith(
    "/Users/example/another repo/decision.md",
  );
  expect(
    document.querySelector("[data-chat-file-preview] img, [data-chat-file-preview] a"),
  ).toBeNull();
  expect(page.getByRole("button", { name: "Download" }).query()).toBeNull();
  await f.click("Source");
  await expect.element(page.getByText("# Outside decision", { exact: false })).toBeVisible();
  expect(confirm).not.toHaveBeenCalled();
  expect(openInEditor).not.toHaveBeenCalled();
  // Only the saved link classification, no outside bytes over HTTP.
  expect(request).toHaveBeenCalledOnce();
});

it("keeps the standalone choice after cancellation or refusal and discards late previews", async (context) => {
  const f = fixture(context);
  const { openInEditor } = desktop();
  appearance("light", 80);
  let complete!: () => void;
  const previewLocalChatFile = vi
    .fn()
    .mockResolvedValueOnce("cancelled")
    .mockResolvedValueOnce("failed")
    .mockReturnValueOnce(
      new Promise((resolve) => {
        complete = () => resolve(new TextEncoder().encode("Private preview"));
      }),
    );
  vi.stubGlobal("desktopBridge", { previewLocalChatFile });
  request.mockImplementation(outside);
  const screen = await f.render(view({ environment: "local", text: decision }));
  try {
    await f.click("Decision");
    await f.click("Open in Cafe Code");
    await expect.element(page.getByRole("button", { name: "Open externally" })).toBeEnabled();
    expect(page.getByRole("alert").query()).toBeNull();
    await f.click("Open in Cafe Code");
    await expect.element(page.getByRole("alert")).toBeVisible();
    await f.click("Open in Cafe Code");
    expect(previewLocalChatFile).toHaveBeenCalledTimes(3);
    expect(previewLocalChatFile).toHaveBeenLastCalledWith(
      "/Users/example/another repo/decision.md",
    );
    await f.run(() => screen.rerender(view({ text: decision })));
    await f.click("Decision");
  } finally {
    complete();
  }
  await expect.element(page.getByRole("button", { name: "Copy path" })).toBeVisible();
  expect(page.getByText("Private preview").query()).toBeNull();
  expect(openInEditor).not.toHaveBeenCalled();
});

it("asks before opening a saved absolute link outside a standalone chat in the preferred editor", async (context) => {
  const f = fixture(context);
  const { confirm, openInEditor } = desktop();
  request.mockImplementation(outside);
  confirm.mockResolvedValueOnce(false);
  await f.render(view({ environment: "local", preview: false, text: decision }));
  await f.click("Decision");
  await vi.waitFor(() =>
    expect(confirm).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("/Users/example/another repo/decision.md:8:4"),
    ),
  );
  expect(openInEditor).not.toHaveBeenCalled();
  await f.click("Decision");
  await vi.waitFor(() =>
    expect(openInEditor).toHaveBeenCalledExactlyOnceWith(
      "/Users/example/another repo/decision.md:8:4",
      "vscode",
    ),
  );
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenCalledTimes(2);
  expect(JSON.parse(request.mock.calls[0]![2].body)).toEqual({
    threadId: "old",
    messageId: "first",
    source: "/Users/example/another%20repo/decision.md#L8C4",
  });
});

it("offers confirmed native actions in the drawer without reading or downloading an outside file", async (context) => {
  const f = fixture(context);
  const { confirm, revealPath, openInEditor } = desktop();
  appearance("dark", 130);
  request.mockImplementation(outside);
  await f.render(view({ environment: "local", text: decision, width: 355 }));
  await f.click("Decision");
  await expect.element(page.getByText("/Users/example/another repo/decision.md")).toBeVisible();
  expect(document.querySelector('[aria-label="Download"]')).toBeNull();
  expect(confirm).not.toHaveBeenCalled();
  await f.run(() => page.getByRole("button", { name: /^Reveal in / }).click());
  await vi.waitFor(() =>
    expect(revealPath).toHaveBeenCalledExactlyOnceWith("/Users/example/another repo/decision.md"),
  );
  await f.click("Open externally");
  await vi.waitFor(() => expect(openInEditor).toHaveBeenCalledOnce());
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenCalledOnce();
});

it("never turns an ordinary lookup failure into an outside-file permission", async (context) => {
  const f = fixture(context);
  const { confirm, openInEditor } = desktop();
  vi.stubGlobal("desktopBridge", { previewLocalChatFile: vi.fn() });
  request.mockRejectedValueOnce(new FileAttachmentRequestError("unavailable"));
  await f.render(view({ environment: "local", text: decision }));
  await f.click("Decision");
  await expect.element(page.getByRole("button", { name: "Retry" })).toBeVisible();
  expect(page.getByRole("button", { name: "Open externally" }).query()).toBeNull();
  expect(page.getByRole("button", { name: "Open in Cafe Code" }).query()).toBeNull();
  expect(confirm).not.toHaveBeenCalled();
  expect(openInEditor).not.toHaveBeenCalled();
});

it("keeps remote outside links copy-only even when this computer has an editor", async (context) => {
  const f = fixture(context);
  const { confirm, openInEditor } = desktop();
  vi.stubGlobal("desktopBridge", { previewLocalChatFile: vi.fn() });
  appearance("light", 80);
  request.mockImplementation(outside);
  await f.render(view({ text: decision, preview: false }));
  await f.click("Decision");
  await expect.element(page.getByRole("button", { name: "Copy path" })).toBeVisible();
  for (const name of [/^Reveal in /, "Open in Cafe Code", "Open externally", "Download"])
    expect(page.getByRole("button", { name }).query()).toBeNull();
  expect(confirm).not.toHaveBeenCalled();
  expect(openInEditor).not.toHaveBeenCalled();
  expect(request).toHaveBeenCalledOnce();
});

it("discards delayed outside-file consent after switching servers", async (context) => {
  const f = fixture(context);
  const { confirm, openInEditor } = desktop();
  request.mockImplementation(outside);
  let grant!: () => void;
  confirm.mockReturnValueOnce(
    new Promise<boolean>((resolve) => {
      grant = () => resolve(true);
    }),
  );
  const screen = await f.render(view({ environment: "local", preview: false, text: decision }));
  try {
    await f.click("Decision");
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    await f.run(() => screen.rerender(view({ text: decision })));
  } finally {
    grant();
  }
  await f.click("Decision");
  await expect.element(page.getByRole("button", { name: "Copy path" })).toBeVisible();
  expect(openInEditor).not.toHaveBeenCalled();
});

it("opens a saved standalone link on demand, keeps the chat mounted, and restores the rail and focus", async (context) => {
  const f = fixture(context);
  await f.render(view());
  const trigger = page.getByRole("button", { name: "Executive handoff" }).element();
  expect(page.getByRole("link", { name: "Web" }).element().getAttribute("href")).toBe(
    "https://example.org/report.md",
  );
  expect(request).not.toHaveBeenCalled();
  await f.click("Executive handoff");
  await expect.element(page.getByRole("heading", { name: "Report", exact: true })).toBeVisible();
  expect(request).toHaveBeenCalledTimes(2);
  expect(request.mock.calls[0]?.slice(0, 2)).toEqual(["remote", CHAT_FILES_PATH]);
  expect(JSON.parse(request.mock.calls[1]![2].body)).toEqual({
    threadId: "old",
    messageId: "first",
    source: "deliverables/handoff%20one.md",
    part: { revision, offset: 0 },
  });
  expect(document.querySelector("[data-chat-file-preview] :is(img,a)")).toBeNull();
  expect(document.querySelector('[aria-label="Open externally"]')).toBeNull();
  await expect.element(page.getByText("Tasks")).not.toBeVisible();
  await f.click("Source");
  await expect.element(page.getByText("**Completed**")).toBeVisible();
  await f.click("Expand preview");
  expect(trigger.isConnected).toBe(true);
  await expect.element(page.getByRole("button", { name: "Restore preview" })).toBeVisible();
  await f.click("Close preview");
  await expect.element(page.getByText("Tasks")).toBeVisible();
  await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
  expect(request).toHaveBeenCalledTimes(2);
});

it("does not fetch a ZIP until Download and cannot carry a preview across servers", async (context) => {
  const f = fixture(context);
  appearance("light", 130);
  const narrow = { width: 355 };
  const screen = await f.render(view(narrow));
  const download = vi
    .spyOn(HTMLAnchorElement.prototype, "click")
    .mockImplementation(() => undefined);
  await f.click("Archive");
  await expect.element(page.getByText("Download this file to view its contents.")).toBeVisible();
  expect(request).toHaveBeenCalledOnce();
  await expect.element(page.getByText("Executive handoff")).not.toBeVisible();
  await f.click("Download");
  await vi.waitFor(() => expect(download).toHaveBeenCalledOnce());
  expect(request).toHaveBeenCalledTimes(2);
  await f.run(() => screen.rerender(view({ ...narrow, environment: "other" })));
  expect(document.querySelector("[data-chat-file-preview]")).toBeNull();
  await expect.element(page.getByText("Executive handoff")).toBeVisible();
});

it("runs the saved hidden prototype, keeps hash reloads local, and retires it on access loss", async (context) => {
  const f = fixture(context);
  const options = {
    text: `**[Try the updated interactive prototype](${prototypeLink})**`,
    cwd: "/workspace",
    width: 355,
  };
  appearance("light", 130);
  const screen = await f.render(view(options));
  const reports: unknown[] = [];
  const receive = (event: MessageEvent<unknown>) => {
    const frame = document.querySelector<HTMLIFrameElement>("[data-chat-file-preview] iframe");
    if (event.origin === "null" && event.source === frame?.contentWindow?.frames[0])
      reports.push(event.data);
  };
  window.addEventListener("message", receive);
  try {
    await f.click("Try the updated interactive prototype");
    const isolated = { parentAccess: false, bridge: false, theme: "custom" };
    await vi.waitFor(() => expect(reports).toEqual([{ ...isolated, busy: false }]));
    const frame = document.querySelector<HTMLIFrameElement>("[data-chat-file-preview] iframe")!;
    expect(frame.contentDocument).toBeNull();
    expect(frame.srcdoc).toContain("frame-src 'none'");
    const outer = page.frameLocator(page.elementLocator(frame));
    const demo = page.frameLocator(outer.getByTitle("index.html"));
    await f.run(() => demo.getByRole("button", { name: "Busy day" }).click());
    await vi.waitFor(() => expect(reports.at(-1)).toEqual({ ...isolated, busy: true }));
    expect(request).toHaveBeenCalledTimes(2);
    expect(JSON.parse(request.mock.calls[0]![2].body).source).toBe(prototypeLink);
    await f.click("Source");
    expect(frame.isConnected).toBe(false);
    expect(document.querySelector("[data-chat-file-preview] pre")?.textContent).toContain(
      "location.reload()",
    );
    await f.click("Preview");
    await vi.waitFor(() => expect(reports.at(-1)).toEqual({ ...isolated, busy: false }));
    await f.run(() => screen.rerender(view({ ...options, fullAccess: false })));
    expect(document.querySelector("[data-chat-file-preview]")).toBeNull();
    await f.click("Try the updated interactive prototype");
    await vi.waitFor(() => {
      const inert = document.querySelector<HTMLIFrameElement>("[data-chat-file-preview] iframe");
      expect(inert?.getAttribute("sandbox")).toBe("");
      expect(inert?.srcdoc).not.toContain("location.reload()");
    });
  } finally {
    window.removeEventListener("message", receive);
  }
});

it("previews a linked project dotfile as source", async (context) => {
  const f = fixture(context);
  await f.render(view({ text: "[Ignore rules](.gitignore)", cwd: "/workspace" }));
  await f.click("Ignore rules");
  await expect.element(page.getByRole("heading", { name: ".gitignore" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Word wrap" })).toBeVisible();
});

it("keeps a one-time outside HTML snapshot static even in a Full access chat", async (context) => {
  const f = fixture(context);
  desktop();
  const previewLocalChatFile = vi.fn().mockResolvedValue(new TextEncoder().encode(prototypeHtml));
  vi.stubGlobal("desktopBridge", { previewLocalChatFile });
  request.mockImplementation(outside);
  await f.render(view({ environment: "local", text: "[Outside](/other/index.html)" }));
  await f.click("Outside");
  await f.click("Open in Cafe Code");
  await vi.waitFor(() => {
    const frame = document.querySelector<HTMLIFrameElement>("[data-chat-file-preview] iframe");
    expect(frame?.getAttribute("sandbox")).toBe("");
    expect(frame?.srcdoc).not.toContain("location.reload()");
  });
  expect(previewLocalChatFile).toHaveBeenCalledExactlyOnceWith("/other/index.html");
  expect(request).toHaveBeenCalledOnce();
});

it("keeps HTML from legacy servers inert and strips refresh, scripts, network sources and navigation", async (context) => {
  const f = fixture(context);
  appearance("dark", 80);
  await f.render(view({ width: 500 }));
  await f.click("HTML");
  await vi.waitFor(() => {
    const frame = document.querySelector<HTMLIFrameElement>("[data-chat-file-preview] iframe");
    expect(frame?.getAttribute("sandbox")).toBe("");
    expect(frame?.srcdoc).toContain("<h2>Report</h2>");
    expect(frame?.srcdoc).toContain("default-src 'none'");
    expect(frame?.srcdoc).not.toMatch(/refresh|danger|<script|example\.org/iu);
  });
});

it("renders and pages a PDF inside the drawer", async (context) => {
  const f = fixture(context);
  await f.render(view());
  await f.click("Paper");
  await expect.element(page.getByText("Page 1 of 2")).toBeVisible();
  await vi.waitFor(() =>
    expect(document.querySelector("[data-chat-file-preview] canvas")).not.toBeNull(),
  );
  await f.click("Next page");
  await expect.element(page.getByText("Page 2 of 2")).toBeVisible();
});

it("opens only activated web links in the browser and follows PDF destinations at the reader's zoom", async (context) => {
  const f = fixture(context);
  appearance("dark", 130);
  const openExternal = vi.fn().mockResolvedValue(true);
  vi.stubGlobal("desktopBridge", {
    getDevicePreferences: async () => null,
    setDevicePreferences: vi.fn().mockResolvedValue(undefined),
    getLocalEnvironmentBootstrap: () => null,
    openExternal,
  });
  await f.render(view({ text: "[Paper](links.pdf)", width: 390 }));
  await f.click("Paper");
  const pages = page.getByRole("region", { name: "PDF pages" });
  const field = page.getByRole("textbox", { name: "Page number" });
  const online = pages.getByRole("link", { name: "Read online" });
  await expect.element(online).toBeVisible();
  expect(pages.getByRole("link").all()).toHaveLength(2);
  expect(openExternal).not.toHaveBeenCalled();
  await f.run(() => online.click());
  expect(openExternal).toHaveBeenCalledExactlyOnceWith("https://example.org/paper#chapter");
  await expect.element(field).toHaveValue("1");

  // The named link targets a section near the bottom of a non-resident
  // page and requests 300%. Keep the current zoom and reveal the section.
  appearance("light", 80);
  await f.click("Actual size");
  await f.run(() => pages.getByRole("link", { name: "See section" }).click());
  await expect.element(field).toHaveValue("8");
  const back = pages.getByRole("link", { name: "Return" });
  await expect.element(back).toBeVisible();
  await expect.element(page.getByLabelText("Zoom level")).toHaveTextContent("100%");
  const bounds = pages.element().getBoundingClientRect();
  const returnLink = back.element();
  const link = returnLink.getBoundingClientRect();
  expect(link.top).toBeGreaterThanOrEqual(bounds.top);
  expect(link.bottom).toBeLessThanOrEqual(bounds.bottom);
  // A direct page reference is keyboard accessible, too.
  if (!(returnLink instanceof HTMLElement)) throw new Error("Missing keyboard target");
  returnLink.focus();
  await f.run(() => userEvent.keyboard("{Enter}"));
  await expect.element(field).toHaveValue("1");
  expect(openExternal).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledTimes(2);
});

it("scrolls continuously, jumps to a typed page and retains the page while expanding", async (context) => {
  const f = fixture(context);
  appearance("dark", 130);
  await f.render(view({ text: "[Book](book.pdf)" }));
  await f.click("Book");
  const pages = page.getByRole("region", { name: "PDF pages" });
  const field = page.getByRole("textbox", { name: "Page number" });
  await expect.element(field).toHaveValue("1");
  await expect
    .element(page.getByRole("button", { name: "Fit width" }))
    .toHaveAttribute("aria-pressed", "true");
  await expect.element(page.getByText("Chapter 1", { exact: true })).toBeInTheDocument();
  const scroller = pages.element();
  // Scrolling alone must update the page indicator, and free distant canvases.
  scroller.scrollTop = scroller.scrollHeight;
  await expect.element(field).toHaveValue("12");
  await expect.element(page.getByText("Chapter 12", { exact: true })).toBeInTheDocument();
  expect(scroller.querySelectorAll("canvas").length).toBeLessThan(12);
  expect(page.getByText("Chapter 1", { exact: true }).query()).toBeNull();
  await f.run(() => field.fill("6"));
  await f.run(() => userEvent.keyboard("{Enter}"));
  await expect.element(page.getByText("Chapter 6", { exact: true })).toBeInTheDocument();
  await f.click("Expand preview");
  await expect.element(field).toHaveValue("6");
  await f.click("Restore preview");
  await expect.element(field).toHaveValue("6");
  await f.click("Previous page");
  await expect.element(field).toHaveValue("5");
  // At minimum zoom several pages can share the same physical scroll offset.
  // Changing the requested page must still work without a scroll event.
  await f.click("Expand preview");
  scroller.dispatchEvent(new WheelEvent("wheel", { ctrlKey: true, deltaY: 900, cancelable: true }));
  await expect.element(page.getByLabelText("Zoom level")).toHaveTextContent("10%");
  await f.run(() => field.fill("1"));
  await f.run(() => userEvent.keyboard("{Enter}"));
  await f.click("Next page");
  await expect.element(field).toHaveValue("2");
});

it("shares only PDF sizing across files, clearing custom zoom, position and search on close", async (context) => {
  const f = fixture(context);
  appearance("light", 80);
  const save = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("desktopBridge", {
    getDevicePreferences: async () => null,
    setDevicePreferences: save,
  });
  const screen = await f.render(view({ text: "[Book](book.pdf)", width: 355 }));
  await f.click("Book");
  await f.click("Actual size");
  const zoom = page.getByLabelText("Zoom level");
  await expect.element(zoom).toHaveTextContent("100%");
  await f.click("Zoom in");
  await expect.element(zoom).toHaveTextContent("110%");
  await f.click("Zoom out");
  await expect.element(zoom).toHaveTextContent("100%");
  await f.click("Fit to window");
  const field = page.getByRole("textbox", { name: "Page number" });
  await f.click("Next page");
  await expect.element(field).toHaveValue("2");
  await f.click("Zoom in");
  // Open Find with focus inside the reader. A match beyond the resident
  // pages should be selectable without a separate file request.
  await f.run(() => userEvent.keyboard("{Control>}f{/Control}"));
  const search = page.getByRole("searchbox", { name: "Find in PDF" });
  await f.run(() => search.fill("chapter 9"));
  await expect.element(field).toHaveValue("9");
  await expect.element(page.getByText("Chapter 9", { exact: true })).toBeInTheDocument();
  await expect.element(page.getByText("1 of 1", { exact: true })).toBeVisible();
  expect(request).toHaveBeenCalledTimes(2);
  await f.click("Close preview");
  await f.run(() =>
    screen.rerender(view({ text: "[Paper](two.pdf)", threadId: "another", width: 355 })),
  );
  await f.click("Paper");
  await expect.element(field).toHaveValue("1");
  await expect
    .element(page.getByRole("button", { name: "Fit to window" }))
    .toHaveAttribute("aria-pressed", "true");
  expect(search.query()).toBeNull();
  expect(save).toHaveBeenCalledTimes(2);
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ pdfSizingMode: "fit-window" }));
  expect(JSON.stringify(save.mock.calls)).not.toContain("chapter 9");
  expect(JSON.stringify(save.mock.calls)).not.toContain("book.pdf");
});

it("keeps a failed link retryable, then cancels the exact pending transfer on close", async (context) => {
  const f = fixture(context);
  request.mockRejectedValueOnce(new FileAttachmentRequestError("unavailable"));
  await f.render(view());
  await f.click("Executive handoff");
  await vi.waitFor(() =>
    expect(
      document.querySelector('[data-chat-file-preview] [role="alert"]')?.textContent,
    ).toContain("File unavailable."),
  );
  let signal: AbortSignal | undefined;
  request.mockImplementationOnce(
    (_env, _path, init) =>
      new Promise((_resolve, reject) => {
        signal = init.signal;
        signal?.addEventListener("abort", () => reject(new Error("retired")), { once: true });
      }),
  );
  await f.click("Retry");
  await vi.waitFor(() => expect(signal?.aborted).toBe(false));
  await f.click("Close preview");
  expect(signal?.aborted).toBe(true);
});
