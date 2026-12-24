import "../../index.css";
import { CHAT_FILES_PATH, EnvironmentId, type ChatFileRequest } from "@cafecode/contracts";
import { setUiLocale } from "@cafecode/shared/i18n";
import { afterEach, beforeEach, expect, it, vi, type TestContext } from "vitest";
import { page } from "vitest/browser";
import { applyInterfaceScalePercent } from "../../interfaceScale";
import { FileAttachmentRequestError } from "../../attachments/fileAttachmentErrors";
import { createChatViewFixtureRetirement } from "../chatViewFixtureRetirement.test.fixture";
import { createScopedBrowserRender } from "../scopedRender.browser.fixture";
import ChatMarkdown from "../ChatMarkdown";
import { ChatFileArea } from "./ChatFileArea";

const request = vi.hoisted(() => vi.fn());
vi.mock("../../attachments/fileAttachments", async (original) => ({
  ...(await original<typeof import("../../attachments/fileAttachments")>()),
  fileRequest: request,
}));

// Use the actual PDF worker, with two blank pages and no network resources.
function pdf() {
  let doc = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (const content of [
    "/Type /Catalog /Pages 2 0 R",
    "/Type /Pages /Kids [3 0 R 4 0 R] /Count 2",
    ...Array<string>(2).fill("/Type /Page /Parent 2 0 R /MediaBox [0 0 120 160] /Resources << >>"),
  ]) {
    offsets.push(doc.length);
    doc += `${offsets.length} 0 obj\n<< ${content} >>\nendobj\n`;
  }
  const start = doc.length;
  return (
    doc +
    "xref\n0 5\n0000000000 65535 f \n" +
    offsets.map((offset) => String(offset).padStart(10, "0") + " 00000 n \n").join("") +
    `trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`
  );
}

const revision = "f".repeat(64);
const owner = createChatViewFixtureRetirement();
const root = document.documentElement;
const originalSize = root.style.fontSize;
const originalTheme = localStorage.getItem("cafe-code:theme");
const originalDark = root.classList.contains("dark");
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

beforeEach(() => {
  owner.assertIdle();
  setUiLocale("en");
  request.mockReset();
  request.mockImplementation(async (_env: string, _path: string, init: RequestInit) => {
    const input: ChatFileRequest = JSON.parse(String(init.body));
    const name = decodeURIComponent(input.source.split("/").at(-1)!);
    const content =
      name === "report.html"
        ? '<meta http-equiv="refresh" content="0; url=https://example.org"><h2>Report</h2><script>window.fail()</script><img src="/danger"><a href="https://example.org">Go</a>'
        : name === "two.pdf"
          ? pdf()
          : "# Report\n\n**Completed**\n\n![External](https://example.org/track.png)\n\n[Other](other.md)";
    if (!input.part)
      return Response.json({
        name,
        path: `/workspace/${name}`,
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
  root.style.fontSize = originalSize;
  root.classList.toggle("dark", originalDark);
  if (originalTheme === null) localStorage.removeItem("cafe-code:theme");
  else localStorage.setItem("cafe-code:theme", originalTheme);
  vi.restoreAllMocks();
  setUiLocale("en");
});

function view({
  environment = "remote",
  width = 960,
}: { environment?: string; width?: number } = {}) {
  const environmentId = EnvironmentId.make(environment);
  return (
    <div style={{ display: "flex", width, height: 500 }}>
      <ChatFileArea environmentId={environmentId} threadId="old" preview visible>
        <div data-chat-column="" className="min-w-0 flex-1">
          <ChatMarkdown
            cwd={undefined}
            text={
              "[Executive handoff](<deliverables/handoff one.md>)\n\n[Archive](all.zip)\n\n[Web](https://example.org/report.md)\n\n[HTML](report.html)\n\n[Paper](two.pdf)"
            }
            imageContext={{
              environmentId,
              threadId: "old",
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

it("keeps authored HTML inert and strips refresh, scripts, network sources and navigation", async (context) => {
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
