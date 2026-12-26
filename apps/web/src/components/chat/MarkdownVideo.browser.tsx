import "../../index.css";
import { CHAT_VIDEO_PART_BYTES, EnvironmentId } from "@cafecode/contracts";
import { setUiLocale } from "@cafecode/shared/i18n";
import { page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import ChatMarkdown from "../ChatMarkdown";

const mocks = vi.hoisted(() => ({ fileRequest: vi.fn() }));
vi.mock("../../attachments/fileAttachments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../attachments/fileAttachments")>()),
  fileRequest: mocks.fileRequest,
}));

// One second of synthetic 64x36 VP8 colour bars from FFmpeg.
const CLIP = Uint8Array.from(
  atob(
    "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",
  ),
  (character) => character.charCodeAt(0),
);
const SOURCE = "/repo/demo%20run.webm";
const MARKDOWN = "![Demo](</repo/demo run.webm>)";

/** Pad the playable clip with one trailing EBML Void element. */
function padded(size: number) {
  const bytes = new Uint8Array(size);
  bytes.set(CLIP);
  const view = new DataView(bytes.buffer);
  view.setUint8(CLIP.length, 0xec);
  view.setBigUint64(CLIP.length + 1, (1n << 56n) | BigInt(size - CLIP.length - 9));
  return bytes;
}

let video: Uint8Array;
let mimeType: string;
interface Request {
  readonly path: string;
  readonly params: Record<string, string>;
  readonly signal: AbortSignal;
}
const requests = () =>
  mocks.fileRequest.mock.calls.map(([, path, init, params]): Request => ({
    path,
    params,
    signal: init.signal,
  }));
const offsets = () =>
  requests()
    .map((request) => request.params.offset)
    .filter((offset) => offset !== undefined);

function respond(params: Record<string, string>) {
  if (params.offset === undefined)
    return new Response(
      JSON.stringify([
        { source: SOURCE, mimeType, width: 640, height: 360, sizeBytes: video.length },
      ]),
    );
  const start = Number(params.offset);
  return new Response(video.slice(start, start + CHAT_VIDEO_PART_BYTES), {
    headers: { "content-type": mimeType },
  });
}

beforeEach(() => {
  setUiLocale("en");
  video = CLIP;
  mimeType = "video/webm";
  mocks.fileRequest.mockReset();
  mocks.fileRequest.mockImplementation(async (_environment, _path, _init, params) =>
    respond(params),
  );
});
afterEach(() => {
  setUiLocale("en");
  vi.restoreAllMocks();
});

function fixture(text = MARKDOWN, streaming = false, threadId = "chat") {
  return (
    <ChatMarkdown
      text={text}
      cwd="/repo"
      isStreaming={streaming}
      imageContext={{
        environmentId: EnvironmentId.make("remote"),
        threadId,
        messageId: "assistant-a",
        isStreaming: streaming,
        onImageExpand: vi.fn(),
      }}
    />
  );
}
const player = () => document.querySelector("video");

it("routes opaque AstreaAI video references through the authenticated chat media reader", async () => {
  const source = "/astrea-media/opaque.webm";
  mocks.fileRequest.mockImplementation(async (_environment, _path, _init, params) =>
    params.offset === undefined
      ? new Response(
          JSON.stringify([{ source, mimeType, width: 64, height: 36, sizeBytes: video.length }]),
        )
      : respond(params),
  );
  const revoked = vi.spyOn(URL, "revokeObjectURL");
  const screen = await render(fixture("![Demo](" + source + ")"));
  await expect.poll(() => player()?.readyState ?? 0).toBeGreaterThanOrEqual(1);
  const src = player()?.src;
  expect(src).toMatch(/^blob:/);
  expect(requests().map(({ path, params }) => [path, params])).toEqual([
    ["/api/chat-videos", { threadId: "chat", messageId: "assistant-a" }],
    ["/api/chat-videos", { threadId: "chat", messageId: "assistant-a", source, offset: "0" }],
  ]);
  await screen.unmount();
  expect(revoked).toHaveBeenCalledWith(src);
});

it("loads a small clip with its first frame and keeps it through reply updates", async () => {
  const revoked = vi.spyOn(URL, "revokeObjectURL");
  const screen = await render(fixture(MARKDOWN, true));
  await expect.poll(() => player()?.readyState ?? 0).toBeGreaterThanOrEqual(1);
  const element = player()!;
  expect([element.videoWidth, element.videoHeight]).toEqual([64, 36]);
  expect(element.controls).toBe(true);
  expect(element.autoplay).toBe(false);
  expect(element.paused).toBe(true);
  expect(element.getAttribute("aria-label")).toBe("Demo");
  // Space is reserved from the metadata, not from the decoded pixels.
  const { width, height } = element.parentElement!.getBoundingClientRect();
  expect(width / height).toBeCloseTo(16 / 9, 1);
  expect(requests().map(({ path, params }) => [path, params])).toEqual([
    ["/api/chat-videos", { threadId: "chat", messageId: "assistant-a" }],
    [
      "/api/chat-videos",
      { threadId: "chat", messageId: "assistant-a", source: SOURCE, offset: "0" },
    ],
  ]);

  const source = element.src;
  await screen.rerender(fixture(`${MARKDOWN}\n\nDone.`, false));
  await expect.element(page.getByText("Done.")).toBeVisible();
  expect(player()).toBe(element);
  expect(element.src).toBe(source);
  expect(requests()).toHaveLength(2);
  expect(revoked).not.toHaveBeenCalled();
  await screen.unmount();
  expect(revoked).toHaveBeenCalledExactlyOnceWith(source);
});

it("transfers a large clip only after Play, then starts it", async () => {
  video = padded(2 * CHAT_VIDEO_PART_BYTES + 5000);
  await render(fixture());
  const play = page.getByRole("button", { name: "Play Demo" });
  await expect.element(play).toBeVisible();
  await expect.element(play).toHaveTextContent("Play video8 MB");
  expect(player()).toBeNull();
  expect(offsets()).toEqual([]);
  const before = play.element().closest("span[style]")!.getBoundingClientRect();
  await play.click();
  await expect.poll(() => player()?.currentTime ?? 0).toBeGreaterThan(0);
  expect(offsets()).toEqual(["0", `${CHAT_VIDEO_PART_BYTES}`, `${2 * CHAT_VIDEO_PART_BYTES}`]);
  expect((await (await fetch(player()!.src)).arrayBuffer()).byteLength).toBe(video.length);
  const after = player()!.parentElement!.getBoundingClientRect();
  expect([after.width, after.height]).toEqual([before.width, before.height]);
});

it("retries an interrupted part without losing the earlier ones", async () => {
  video = padded(2 * CHAT_VIDEO_PART_BYTES);
  let failures = 1;
  mocks.fileRequest.mockImplementation(async (_environment, _path, _init, params) => {
    if (params.offset === `${CHAT_VIDEO_PART_BYTES}` && failures-- > 0) throw new Error("reset");
    return respond(params);
  });
  await render(fixture());
  await expect.poll(() => player()?.readyState ?? 0).toBeGreaterThanOrEqual(1);
  expect(offsets()).toEqual(["0", `${CHAT_VIDEO_PART_BYTES}`, `${CHAT_VIDEO_PART_BYTES}`]);
});

it("cancels the old transfer when the chat changes", async () => {
  let deliver!: (response: Response) => void;
  mocks.fileRequest.mockImplementation(async (_environment, _path, _init, params) =>
    params.threadId === "chat" && params.offset !== undefined
      ? new Promise<Response>((resolve) => {
          deliver = resolve;
        })
      : respond(params),
  );
  const created = vi.spyOn(URL, "createObjectURL");
  const screen = await render(fixture());
  await expect.poll(() => offsets().length).toBe(1);
  const old = requests()[1]!.signal;
  await screen.rerender(fixture(MARKDOWN, false, "other"));
  expect(old.aborted).toBe(true);
  await expect.poll(() => player()?.readyState ?? 0).toBeGreaterThanOrEqual(1);
  deliver(respond({ offset: "0" }));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(created).toHaveBeenCalledOnce();
});

it("offers Retry for a missing file and Download for an unsupported codec", async () => {
  mocks.fileRequest.mockResolvedValueOnce(new Response("[]"));
  await render(fixture());
  await expect.element(page.getByText("Demo · Video unavailable")).toBeVisible();
  // Admitted by the server, but nothing this browser can decode.
  video = new Uint8Array(2000).fill(1);
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect.element(page.getByText("Demo · This video can't play here")).toBeVisible();
  const download = page.getByRole("link", { name: "Download" }).element() as HTMLAnchorElement;
  expect(download.download).toBe("demo run.webm");
  expect(download.href).toMatch(/^blob:/);
  expect((await (await fetch(download.href)).arrayBuffer()).byteLength).toBe(2000);
});

it("keeps player keys from the timeline but not application shortcuts", async () => {
  const keys: string[] = [];
  await render(
    <div onKeyDown={(event) => keys.push(`${event.ctrlKey ? "ctrl+" : ""}${event.key}`)}>
      {fixture()}
    </div>,
  );
  await expect.poll(() => player()?.readyState ?? 0).toBeGreaterThanOrEqual(1);
  player()!.focus();
  await userEvent.keyboard("{ArrowUp}{Home}{PageUp}{Control>}k{/Control}");
  expect(keys).toEqual(["PageUp", "ctrl+Control", "ctrl+k"]);
});

it("leaves examples and ordinary links alone and keeps images on their own route", async () => {
  mocks.fileRequest.mockResolvedValue(new Response("[]"));
  const screen = await render(
    fixture(
      "`![Demo](/repo/a.mp4)`\n\n[Demo](/repo/a.mp4)\n\n![Remote](https://example.test/a.mp4)",
    ),
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(mocks.fileRequest).not.toHaveBeenCalled();
  expect(player()).toBeNull();
  await screen.rerender(fixture("![Still](/repo/a.png)\n\n![Clip](/repo/a.MOV)"));
  await expect
    .poll(() =>
      requests()
        .map(({ path }) => path)
        .toSorted(),
    )
    .toEqual(["/api/chat-images", "/api/chat-videos"]);
});
