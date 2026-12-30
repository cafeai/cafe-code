import "../../index.css";
import { createPortal } from "react-dom";
import { expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { createScopedBrowserRender } from "../scopedRender.browser.fixture";
import { ChatFileDropZone } from "./ChatFileDropZone";

// Use the browser's FileList and event propagation. A nested drop must reach the
// owning pane exactly once, without falling through to browser file navigation.
function transferFiles() {
  const transfer = new DataTransfer();
  transfer.items.add(new File(["notes"], "notes.txt", { type: "text/plain" }));
  transfer.items.add(new File(["paper"], "paper.pdf", { type: "application/pdf" }));
  return transfer;
}

function drag(target: Element, type: string, dataTransfer: DataTransfer, relatedTarget?: Element) {
  const event = new DragEvent(type, {
    bubbles: true,
    cancelable: true,
    dataTransfer,
    relatedTarget: relatedTarget ?? null,
  });
  target.dispatchEvent(event);
  return event;
}

const cue = () => page.getByText("Drop files to attach", { exact: true });
const target = (label: string) => page.getByText(label, { exact: true }).element();

it("routes files from a nested transcript or composer only to the pane under the pointer", async (context) => {
  const fixture = createScopedBrowserRender(context);
  const left = vi.fn();
  const right = vi.fn();
  await fixture.render(
    <>
      <ChatFileDropZone visible threadKey="left" onFiles={left}>
        <div>Other chat</div>
      </ChatFileDropZone>
      <ChatFileDropZone visible threadKey="right" onFiles={right}>
        <article>
          <span>Message</span>
          <span>Work log</span>
        </article>
        <div>Composer</div>
      </ChatFileDropZone>
    </>,
  );

  const files = transferFiles();
  drag(target("Message"), "dragenter", files);
  await expect.element(cue()).toBeInTheDocument();
  drag(target("Work log"), "dragenter", files, target("Message"));
  drag(target("Message"), "dragleave", files, target("Work log"));
  expect(drag(target("Work log"), "dragover", files).defaultPrevented).toBe(true);
  expect(drag(target("Work log"), "drop", files).defaultPrevented).toBe(true);
  await expect.element(cue()).not.toBeInTheDocument();
  expect(right).toHaveBeenCalledTimes(1);
  expect(right).toHaveBeenCalledWith(Array.from(files.files));

  const more = transferFiles();
  drag(target("Composer"), "dragenter", more);
  drag(target("Composer"), "dragover", more);
  drag(target("Composer"), "drop", more);
  expect(right).toHaveBeenCalledTimes(2);
  expect(left).not.toHaveBeenCalled();
});

it("retires the drop cue on leaving, cancelling, or switching chats", async (context) => {
  const fixture = createScopedBrowserRender(context);
  const onFiles = vi.fn();
  const chat = (threadKey: string, visible: boolean) => (
    <ChatFileDropZone visible={visible} threadKey={threadKey} onFiles={onFiles}>
      <span>Transcript</span>
    </ChatFileDropZone>
  );
  const view = await fixture.render(chat("first", true));
  for (const end of ["dragleave", "dragend"]) {
    const files = transferFiles();
    drag(target("Transcript"), "dragenter", files);
    await expect.element(cue()).toBeInTheDocument();
    drag(target("Transcript"), end, files);
    await expect.element(cue()).not.toBeInTheDocument();
  }

  const files = transferFiles();
  drag(target("Transcript"), "dragenter", files);
  await expect.element(cue()).toBeInTheDocument();
  await fixture.run(() => view.rerender(chat("second", true)));
  await expect.element(cue()).not.toBeInTheDocument();
  // A late drop must not use the newly mounted draft until the drag has
  // actually hovered the new thread.
  drag(target("Transcript"), "drop", files);
  expect(onFiles).not.toHaveBeenCalled();
  await fixture.run(() => view.rerender(chat("second", false)));
  drag(target("Transcript"), "dragover", files);
  drag(target("Transcript"), "drop", files);
  expect(onFiles).not.toHaveBeenCalled();
});

it("leaves text, internal drags, and files over a portaled panel alone", async (context) => {
  const fixture = createScopedBrowserRender(context);
  const onFiles = vi.fn();
  await fixture.render(
    <ChatFileDropZone visible threadKey="chat" onFiles={onFiles}>
      <span>Message</span>
      {/* React bubbles portal events through the component tree even when
          the actual drop target is outside the conversation's DOM subtree. */}
      {createPortal(<span>Outside panel</span>, document.body)}
    </ChatFileDropZone>,
  );
  const internal = new DataTransfer();
  internal.setData("text/plain", "draft text");
  internal.setData("application/x-cafe-tab", "tab");
  for (const [label, transfer] of [
    ["Message", internal],
    ["Outside panel", transferFiles()],
  ] as const) {
    for (const type of ["dragenter", "dragover", "drop"]) {
      expect(drag(target(label), type, transfer).defaultPrevented).toBe(false);
    }
  }
  expect(onFiles).not.toHaveBeenCalled();
});
