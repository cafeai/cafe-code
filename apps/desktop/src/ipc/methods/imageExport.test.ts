import * as Effect from "effect/Effect";
import type * as Electron from "electron";
import { EventEmitter } from "node:events";
// The approval test needs real hard links and symlinks on a test-owned volume.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { link, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
// Exercise the exact host drive and separators used by the native reader.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { expectImageWrite } from "../../imageExport/__fixtures__/clipboard.ts";
import { fixturePng } from "../../imageExport/__fixtures__/png.ts";
import {
  COPY_PNG_CHANNEL,
  SAVE_PNG_CHANNEL,
  PREVIEW_LOCAL_CHAT_FILE_CHANNEL,
} from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

const native = vi.hoisted(() => ({
  createFromBuffer: vi.fn(),
  write: vi.fn<Electron.Clipboard["write"]>().mockResolvedValue(undefined),
  fromWebContents: vi.fn(),
  showSaveDialog: vi.fn(),
  showMessageBox: vi.fn(),
}));

vi.mock("electron", async () => ({
  ClipboardItem: (await import("../../imageExport/__fixtures__/clipboard.ts")).ClipboardItem,
  nativeImage: { createFromBuffer: native.createFromBuffer },
  clipboard: { write: native.write },
  BrowserWindow: { fromWebContents: native.fromWebContents },
  dialog: { showSaveDialog: native.showSaveDialog, showMessageBox: native.showMessageBox },
}));

import { copyPng, savePng } from "./imageExport.ts";
import { previewLocalChatFile } from "./chatFilePreview.ts";

const image = { isEmpty: () => false, getSize: () => ({ width: 1, height: 1 }) };

beforeEach(() => {
  vi.clearAllMocks();
  native.createFromBuffer.mockReturnValue(image);
  native.fromWebContents.mockReturnValue({
    isDestroyed: () => false,
    webContents: { isDestroyed: () => false },
  });
  native.showSaveDialog.mockResolvedValue({ canceled: true });
  native.showMessageBox.mockResolvedValue({ response: 0 });
});

function topFrame(url = "http://127.0.0.1:5733/"): DesktopIpc.DesktopIpcWebFrame {
  const frame = {
    url,
    detached: false,
    frameToken: "fixture-document-token",
    processId: 7,
    routingId: 11,
  } as DesktopIpc.DesktopIpcWebFrame;
  (frame as { top: DesktopIpc.DesktopIpcWebFrame }).top = frame;
  return frame;
}

async function withFileIpc(
  task: (input: {
    readonly invoke: (
      channel: string,
      event: DesktopIpc.DesktopIpcInvokeEvent,
      raw: unknown,
    ) => Promise<unknown>;
    readonly event: DesktopIpc.DesktopIpcInvokeEvent;
  }) => Promise<void>,
): Promise<void> {
  const listeners = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
  const ipc = DesktopIpc.make({
    removeHandler: (channel) => {
      listeners.delete(channel);
    },
    handle: (channel, listener) => {
      listeners.set(channel, listener);
    },
    removeAllListeners: () => undefined,
    on: () => undefined,
  });
  const frame = topFrame();
  const sender = Object.assign(new EventEmitter(), {
    id: 47,
    isDestroyed: () => false,
    mainFrame: frame,
    getURL: () => frame.url,
  });
  native.fromWebContents.mockReturnValue({ isDestroyed: () => false, webContents: sender });
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* ipc.trustWebContents(sender, { url: new URL(frame.url), role: "main" });
        yield* ipc.handle(copyPng);
        yield* ipc.handle(savePng);
        yield* ipc.handle(previewLocalChatFile);
        yield* Effect.promise(() =>
          task({
            invoke: async (channel, event, raw) => {
              const listener = listeners.get(channel);
              if (!listener) throw new Error("File IPC fixture was not registered.");
              return await listener(event, raw);
            },
            event: { sender, senderFrame: frame },
          }),
        );
      }),
    ),
  );
}

// File previews and PNG exports share the trusted document and exclusive
// modal slot. Exercise the real IPC codecs and real files with just the
// native window and user choice replaced.
describe("one-time local chat file preview", () => {
  const channel = PREVIEW_LOCAL_CHAT_FILE_CHANNEL;
  it("reads only the approved file once, and rejects aliases, large text and unsafe paths", async () => {
    await withFileIpc(async ({ invoke, event }) => {
      const directory = await mkdtemp(path.join(await realpath(tmpdir()), "cafe-preview-"));
      try {
        const file = path.join(directory, "report one.md");
        const call = (target: string) => invoke(channel, event, target);
        for (const invalid of [
          "report.md",
          file + "\n.md",
          directory + path.sep + ".." + path.sep + "report.md",
          path.join(directory, "credentials.json"),
          path.join(directory, ".config", "config.json"),
          path.join(directory, "bundle.asar", "main.js"),
          file + ".zip",
          file + ":hidden.md",
        ])
          await expect(call(invalid)).resolves.toBe("failed");
        expect(native.showMessageBox).not.toHaveBeenCalled();
        // An absent file is indistinguishable from an existing one on Cancel.
        await expect(call(file)).resolves.toBe("cancelled");
        expect(native.showMessageBox).toHaveBeenCalledExactlyOnceWith(
          native.fromWebContents(event.sender),
          expect.objectContaining({ detail: file, defaultId: 0, cancelId: 0 }),
        );
        await writeFile(file, "# Visible only here");
        native.showMessageBox.mockResolvedValueOnce({ response: 1 });
        await expect(call(file)).resolves.toEqual(new TextEncoder().encode("# Visible only here"));
        await expect(call(file)).resolves.toBe("cancelled");
        native.showMessageBox.mockResolvedValue({ response: 1 });
        const alias = path.join(directory, "alias.md");
        if (process.platform !== "win32") {
          await symlink(file, alias);
          await expect(call(alias)).resolves.toBe("failed");
          await rm(alias);
        }
        await writeFile(file, new Uint8Array(512 * 1024 + 1));
        await expect(call(file)).resolves.toBe("large");
        await writeFile(file, "new content");
        await link(file, alias);
        await expect(call(alias)).resolves.toBe("failed");
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });
  });

  it("discards approval on navigation and prevents overlapping native dialogs", async () => {
    await withFileIpc(async ({ invoke, event }) => {
      const file = path.resolve("report.md");
      let allow!: () => void;
      native.showMessageBox.mockReturnValueOnce(
        new Promise((resolve) => {
          allow = () => resolve({ response: 1 });
        }),
      );
      const pending = invoke(channel, event, file);
      try {
        await vi.waitFor(() => expect(native.showMessageBox).toHaveBeenCalledOnce());
        await expect(invoke(channel, event, file)).resolves.toBe("failed");
        await expect(
          invoke(SAVE_PNG_CHANNEL, event, { png: fixturePng(), suggestedName: "pic.png" }),
        ).resolves.toBe("failed");
        expect(native.showSaveDialog).not.toHaveBeenCalled();
        (event.sender as unknown as EventEmitter).emit("did-start-navigation", {
          isMainFrame: true,
        });
      } finally {
        allow();
      }
      await expect(pending).rejects.toThrow(DesktopIpc.DesktopIpcSenderValidationError);
    });
  });
});

describe("native PNG IPC", () => {
  it("copies admitted bytes through the write-only native clipboard", async () => {
    await withFileIpc(async ({ invoke, event }) => {
      const png = fixturePng();
      await expect(invoke(COPY_PNG_CHANNEL, event, png)).resolves.toBeUndefined();
      expect(native.createFromBuffer).toHaveBeenCalledExactlyOnceWith(png);
      await expectImageWrite(native.write, "image/png", png);
      expect(native.showSaveDialog).not.toHaveBeenCalled();
    });
  });

  it("rejects malformed payloads and hides arbitrary native clipboard errors", async () => {
    await withFileIpc(async ({ invoke, event }) => {
      for (const png of ["private image text", [137, 80], fixturePng().subarray(0, 20)]) {
        await expect(invoke(COPY_PNG_CHANNEL, event, png)).rejects.toThrow(
          "The image could not be exported.",
        );
      }
      expect(native.createFromBuffer).not.toHaveBeenCalled();
      expect(native.write).not.toHaveBeenCalled();
      native.write.mockImplementationOnce(() => {
        throw new Error("private native clipboard detail");
      });
      await expect(invoke(COPY_PNG_CHANNEL, event, fixturePng())).rejects.toThrow(
        "The image could not be exported.",
      );
      native.write.mockRejectedValueOnce(new Error("private native clipboard detail"));
      await expect(invoke(COPY_PNG_CHANNEL, event, fixturePng())).rejects.toThrow(
        "The image could not be exported.",
      );
    });
  });

  it("binds its picker to the exact validated sender and returns quiet cancellation", async () => {
    await withFileIpc(async ({ invoke, event }) => {
      const owner = native.fromWebContents(event.sender);
      native.fromWebContents.mockClear();
      await expect(
        invoke(SAVE_PNG_CHANNEL, event, { png: fixturePng(), suggestedName: "diagram.png" }),
      ).resolves.toBe("cancelled");
      expect(native.fromWebContents).toHaveBeenCalledExactlyOnceWith(event.sender);
      expect(native.showSaveDialog).toHaveBeenCalledExactlyOnceWith(owner, {
        title: "Save image",
        defaultPath: "diagram.png",
        filters: [{ name: "PNG image", extensions: ["png"] }],
        properties: ["createDirectory", "showOverwriteConfirmation"],
      });
      expect(native.write).not.toHaveBeenCalled();
    });
  });

  it("refuses unsafe default names before decoding or showing a native picker", async () => {
    await withFileIpc(async ({ invoke, event }) => {
      for (const suggestedName of [
        "../private.png",
        "C:\\private.png",
        "image.svg",
        "image\u0000.png",
      ]) {
        await expect(
          invoke(SAVE_PNG_CHANNEL, event, { png: fixturePng(), suggestedName }),
        ).resolves.toBe("failed");
      }
      expect(native.createFromBuffer).not.toHaveBeenCalled();
      expect(native.showSaveDialog).not.toHaveBeenCalled();
    });
  });

  it("revokes save authority when the original requesting window is closed", async () => {
    await withFileIpc(async ({ invoke, event }) => {
      native.fromWebContents.mockReturnValueOnce({
        isDestroyed: () => true,
        webContents: { isDestroyed: () => false },
      });
      await expect(
        invoke(SAVE_PNG_CHANNEL, event, { png: fixturePng(), suggestedName: "table.png" }),
      ).resolves.toBe("cancelled");
      expect(native.showSaveDialog).not.toHaveBeenCalled();
    });
  });

  it("admits only one pending save per requesting window without releasing another request's slot", async () => {
    await withFileIpc(async ({ invoke, event }) => {
      let finishPicker: ((selection: { canceled: boolean }) => void) | undefined;
      native.showSaveDialog.mockImplementationOnce(
        () =>
          new Promise<{ canceled: boolean }>((resolve) => {
            finishPicker = resolve;
          }),
      );
      const input = { png: fixturePng(), suggestedName: "diagram.png" };
      const pending = invoke(SAVE_PNG_CHANNEL, event, input);
      await vi.waitFor(() => expect(native.showSaveDialog).toHaveBeenCalledOnce());
      await expect(invoke(SAVE_PNG_CHANNEL, event, input)).resolves.toBe("failed");
      await expect(invoke(SAVE_PNG_CHANNEL, event, input)).resolves.toBe("failed");
      expect(native.showSaveDialog).toHaveBeenCalledOnce();
      expect(native.createFromBuffer).toHaveBeenCalledOnce();
      if (!finishPicker) throw new Error("Native picker fixture did not start.");
      finishPicker({ canceled: true });
      await expect(pending).resolves.toBe("cancelled");
      await expect(invoke(SAVE_PNG_CHANNEL, event, input)).resolves.toBe("cancelled");
      expect(native.showSaveDialog).toHaveBeenCalledTimes(2);
    });
  });

  it.each(["same-URL reload", "renderer exit", "frame replacement"])(
    "revokes a pending picker for %s without retaining document listeners",
    async (replacement) => {
      await withFileIpc(async ({ invoke, event }) => {
        const sender = event.sender as EventEmitter & { mainFrame: DesktopIpc.DesktopIpcWebFrame };
        native.showSaveDialog.mockImplementationOnce(async () => {
          if (replacement === "same-URL reload")
            sender.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
          else if (replacement === "renderer exit") sender.emit("render-process-gone");
          else sender.mainFrame = { ...sender.mainFrame, frameToken: "replacement-document-token" };
          // The authority fence runs before interpreting this native path, so
          // this synthetic selection cannot touch the host filesystem.
          return { canceled: false, filePath: "must-not-be-observed.png" };
        });
        const result = invoke(SAVE_PNG_CHANNEL, event, {
          png: fixturePng(),
          suggestedName: "diagram.png",
        });
        await expect(result).rejects.toThrow(DesktopIpc.DesktopIpcSenderValidationError);
        expect(sender.listenerCount("did-start-navigation")).toBe(1);
        expect(sender.listenerCount("render-process-gone")).toBe(1);
      });
    },
  );

  it("rejects remote, subframe and unregistered callers before all native work", async () => {
    await withFileIpc(async ({ invoke, event }) => {
      const rejected = [
        { ...event, senderFrame: topFrame("https://evil.example/") },
        { ...event, senderFrame: { url: "file:///private-iframe.html", top: topFrame() } },
        { ...event, sender: { id: 48, isDestroyed: () => false } },
        { ...event, senderFrame: null },
      ];
      for (const invalidEvent of rejected) {
        await expect(invoke(COPY_PNG_CHANNEL, invalidEvent, fixturePng())).rejects.toThrow(
          DesktopIpc.DesktopIpcSenderValidationError,
        );
        await expect(
          invoke(SAVE_PNG_CHANNEL, invalidEvent, {
            png: fixturePng(),
            suggestedName: "diagram.png",
          }),
        ).rejects.toThrow(DesktopIpc.DesktopIpcSenderValidationError);
      }
      expect(native.createFromBuffer).not.toHaveBeenCalled();
      expect(native.write).not.toHaveBeenCalled();
      expect(native.fromWebContents).not.toHaveBeenCalled();
      expect(native.showSaveDialog).not.toHaveBeenCalled();
    });
  });
});
