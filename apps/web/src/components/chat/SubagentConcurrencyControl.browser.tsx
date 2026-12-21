import "../../index.css";
import { useState, type ReactElement } from "react";
import { ProviderDriverKind } from "@cafecode/contracts";
import { page } from "vitest/browser";
import { afterEach, beforeEach, describe, expect, it, vi, type TestContext } from "vitest";
import { getUiLocale, setUiLocale } from "@cafecode/shared/i18n";
import { render } from "vitest-browser-react";
import { MenuItem } from "../ui/menu";
import { CompactComposerControlsMenu } from "./CompactComposerControlsMenu";
import { SubagentConcurrencyControl } from "./SubagentConcurrencyControl";
import type { SubagentConcurrencyPresentation } from "../../subagentConcurrency";
import { createChatViewFixtureRetirement } from "../chatViewFixtureRetirement.test.fixture";

function Harness(props: {
  onChange: (value: number | undefined) => Promise<void>;
  supported?: boolean;
  running?: boolean;
  provider?: "codex" | "claudeAgent";
  configured?: number | null;
  override?: number | undefined;
  presentationRequested?: number | undefined;
  presentationSource?: SubagentConcurrencyPresentation["source"];
  presentationPending?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const provider = ProviderDriverKind.make(props.provider ?? "codex");
  const supported = props.supported ?? true;
  const requested = props.presentationRequested ?? props.override;
  return (
    <>
      <CompactComposerControlsMenu
        showPlanSidebar={false}
        planSidebarOpen={false}
        onTogglePlanSidebar={() => {}}
        subagentConcurrencyControl={
          <MenuItem onClick={() => setOpen(true)}>Subagent limit…</MenuItem>
        }
      />
      <SubagentConcurrencyControl
        open={open}
        onOpenChange={setOpen}
        provider={provider}
        supported={supported}
        override={props.override}
        isRunning={props.running ?? false}
        onChange={props.onChange}
        presentation={{
          requested,
          configured: props.configured,
          source:
            props.presentationSource ??
            (props.override === undefined ? "Provider / inherited default" : "Chat override"),
          pending:
            props.presentationPending ??
            (props.configured !== undefined && (requested ?? null) !== props.configured),
        }}
      />
    </>
  );
}

async function openEditor() {
  await page.getByRole("button", { name: "More composer controls" }).click();
  await page.getByRole("menuitem", { name: "Subagent limit…", exact: true }).click();
  await expect.element(page.getByRole("dialog")).toBeVisible();
}

const scopedEditorRetirement = createChatViewFixtureRetirement();

/** Own the changed editor journeys before render, including timeout cleanup.
 * Shared afterEach joins this same owner before resetting DOM/locale/viewport.
 * Late renders remain held for exact unmount; retirement admits no new input.
 */
function ownEditorFixture(context: TestContext) {
  const pending = new Set<Promise<unknown>>();
  const views = new Set<Awaited<ReturnType<typeof render>>>();
  let retired = false;
  let completion: Promise<void> | undefined;
  const assertActive = () => {
    if (retired || context.signal.aborted) throw new Error("The editor fixture was retired.");
  };
  const own = async <T,>(operation: () => PromiseLike<T>): Promise<T> => {
    assertActive();
    const original = Promise.resolve(operation());
    pending.add(original);
    try {
      const value = await original;
      assertActive();
      return value;
    } finally {
      pending.delete(original);
    }
  };
  const cleanup = (): Promise<void> => {
    retired = true;
    context.signal.removeEventListener("abort", onAbort);
    return (completion ??= Promise.resolve().then(async () => {
      while (pending.size > 0) await Promise.allSettled([...pending]);
      for (const view of views) await view.unmount();
      views.clear();
    }));
  };
  const onAbort = () => {
    // The registered completion and shared hook still join/report this owner.
    void cleanup().catch(() => undefined);
  };
  scopedEditorRetirement.admit(cleanup);
  context.onTestFinished(cleanup);
  context.signal.addEventListener("abort", onAbort, { once: true });
  if (context.signal.aborted) onAbort();
  return {
    own,
    mount: (element: ReactElement) =>
      own(async () => {
        const view = await render(element);
        views.add(view);
        return view;
      }),
    async open() {
      await own(() => page.getByRole("button", { name: "More composer controls" }).click());
      await own(() => page.getByRole("menuitem", { name: "Subagent limit…", exact: true }).click());
      await own(() => expect.element(page.getByRole("dialog")).toBeVisible());
    },
  };
}

describe("per-chat subagent concurrency editor", () => {
  const originalLocale = getUiLocale();
  beforeEach(() => {
    scopedEditorRetirement.assertIdle();
    setUiLocale("en");
  });
  let mounted: Awaited<ReturnType<typeof render>> | undefined;
  afterEach(async () => {
    await scopedEditorRetirement.retire();
    await mounted?.unmount();
    mounted = undefined;
    document.body.innerHTML = "";
    setUiLocale(originalLocale);
  });
  it("saves a bounded preference when runtime support is unconfirmed", async (context) => {
    const owner = ownEditorFixture(context);
    const onChange = vi.fn(async () => {});
    await owner.mount(<Harness onChange={onChange} supported={false} />);
    await owner.open();
    await owner.own(() =>
      expect
        .element(
          page.getByText(
            "Support for this override is not confirmed. You can save this preference; chats continue with the current provider policy if it cannot be applied.",
            { exact: true },
          ),
        )
        .toBeVisible(),
    );
    await owner.own(() =>
      page.getByRole("spinbutton", { name: "Maximum concurrent subagents" }).fill("24"),
    );
    await owner.own(() => page.getByRole("button", { name: "Save", exact: true }).click());
    expect(onChange).toHaveBeenCalledExactlyOnceWith(24);
  });
  it("preserves a valid edit if support becomes unconfirmed while open", async (context) => {
    const owner = ownEditorFixture(context);
    const onChange = vi.fn(async () => {});
    const view = await owner.mount(<Harness onChange={onChange} override={12} />);
    await owner.open();
    const input = page.getByRole("spinbutton", { name: "Maximum concurrent subagents" });
    await owner.own(() => input.fill("24"));
    await owner.own(() =>
      view.rerender(<Harness onChange={onChange} override={12} supported={false} />),
    );
    await owner.own(() => expect.element(input).toHaveValue(24));
    await owner.own(() => input.fill("65"));
    await owner.own(() =>
      expect.element(page.getByRole("button", { name: "Save", exact: true })).toBeDisabled(),
    );
    expect(onChange).not.toHaveBeenCalled();
    await owner.own(() => input.fill("24"));
    await owner.own(() => page.getByRole("button", { name: "Save", exact: true }).click());
    expect(onChange).toHaveBeenCalledExactlyOnceWith(24);
  });
  it("resets a remembered preference without claiming a native policy change", async (context) => {
    const owner = ownEditorFixture(context);
    const onChange = vi.fn(async () => {});
    await owner.mount(
      <Harness onChange={onChange} override={12} configured={12} supported={false} />,
    );
    await owner.open();
    await owner.own(() =>
      expect
        .element(page.getByRole("spinbutton", { name: "Maximum concurrent subagents" }))
        .toHaveValue(12),
    );
    await owner.own(() =>
      expect.element(page.getByRole("button", { name: "Save", exact: true })).toBeEnabled(),
    );
    await owner.own(() => page.getByRole("button", { name: "Reset", exact: true }).click());
    expect(onChange).toHaveBeenCalledExactlyOnceWith(undefined);
  });
  it("preserves an in-progress edit across metadata updates and reads fresh state on reopening", async () => {
    const onChange = vi.fn(async () => {});
    mounted = await render(<Harness onChange={onChange} override={12} />);
    await openEditor();
    const input = page.getByRole("spinbutton", { name: "Maximum concurrent subagents" });
    await input.fill("24");
    await mounted.rerender(<Harness onChange={onChange} override={20} />);
    await expect.element(input).toHaveValue(24);
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await openEditor();
    await expect.element(input).toHaveValue(20);
    expect(onChange).not.toHaveBeenCalled();
  });
  it("keeps the saved label on a failed write while retaining the edit and a generic error", async () => {
    mounted = await render(
      <Harness
        onChange={async () => {
          throw new Error("private provider detail");
        }}
        override={12}
        configured={3}
      />,
    );
    await openEditor();
    await page.getByRole("spinbutton", { name: "Maximum concurrent subagents" }).fill("24");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("Could not save this chat's subagent limit. Try again when connected.");
    expect(document.body.textContent).not.toContain("private provider detail");
    await expect
      .element(page.getByText("Subagent limit: 3 → 12 when idle", { exact: true }))
      .toBeVisible();
    await expect
      .element(page.getByRole("spinbutton", { name: "Maximum concurrent subagents" }))
      .toHaveValue(24);
  });
});
