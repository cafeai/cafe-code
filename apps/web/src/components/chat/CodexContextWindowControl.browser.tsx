import "../../index.css";
import { useState } from "react";
import { page } from "vitest/browser";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { deriveCodexContextWindowPresentation } from "../../codexContextWindow";
import { CodexContextWindowControl } from "./CodexContextWindowControl";

function DialogHost(props: {
  onChange: (
    value: number | null | undefined,
    postTurnPercent?: number | null | undefined,
  ) => Promise<void>;
  override?: number | null;
  configured?: number | null;
  inherited?: number;
  supported?: boolean;
}) {
  const [open, setOpen] = useState(true);
  const supported = props.supported ?? true;
  const presentation = deriveCodexContextWindowPresentation({
    requested: props.override,
    configured: props.configured,
    inherited: props.inherited,
    canApplyWhenIdle: supported,
  });
  return (
    <CodexContextWindowControl
      open={open}
      onOpenChange={setOpen}
      supported={supported}
      override={props.override}
      presentation={presentation}
      onChange={props.onChange}
    />
  );
}

describe("Codex context-window editor", () => {
  let mounted: Awaited<ReturnType<typeof render>> | undefined;
  afterEach(async () => {
    await mounted?.unmount();
    mounted = undefined;
    document.body.innerHTML = "";
  });

  it("rejects invalid token counts before any metadata write", async () => {
    const onChange = vi.fn(async () => {});
    mounted = await render(<DialogHost onChange={onChange} />);
    await page.getByRole("spinbutton", { name: "Context window (tokens)", exact: true }).fill("0");
    await expect.element(page.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("Enter a positive whole token count within the supported numeric range.");
    expect(onChange).not.toHaveBeenCalled();
  });

  it.each(["blank", "Reset"])(
    "saves %s as explicit inheritance without copying the account default",
    async (action) => {
      const onChange = vi.fn(async () => {});
      mounted = await render(
        <DialogHost
          onChange={onChange}
          override={500_000}
          configured={500_000}
          inherited={700_000}
        />,
      );
      if (action === "blank")
        await page
          .getByRole("spinbutton", { name: "Context window (tokens)", exact: true })
          .fill("");
      await page
        .getByRole("button", { name: action === "blank" ? "Save" : "Reset", exact: true })
        .click();
      expect(onChange).toHaveBeenCalledExactlyOnceWith(null);
      await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    },
  );

  it("preserves editable input and generic failure across canonical updates without replay", async () => {
    const onChange = vi.fn(async () => {
      throw new Error("private provider diagnostic");
    });
    mounted = await render(
      <DialogHost onChange={onChange} override={500_000} configured={500_000} />,
    );
    await page
      .getByRole("spinbutton", { name: "Context window (tokens)", exact: true })
      .fill("1000000");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("Could not save this chat’s context override. Try again when connected.");
    await mounted.rerender(
      <DialogHost onChange={onChange} override={600_000} configured={500_000} />,
    );
    await expect
      .element(page.getByRole("spinbutton", { name: "Context window (tokens)", exact: true }))
      .toHaveValue(1_000_000);
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("Could not save this chat’s context override. Try again when connected.");
    expect(onChange).toHaveBeenCalledExactlyOnceWith(1_000_000);
    expect(document.body.textContent).not.toContain("private provider diagnostic");
  });

  it("revokes numeric save after capability loss but leaves Reset available", async () => {
    const onChange = vi.fn(async () => {});
    mounted = await render(
      <DialogHost onChange={onChange} override={500_000} configured={500_000} />,
    );
    await mounted.rerender(
      <DialogHost onChange={onChange} override={500_000} configured={500_000} supported={false} />,
    );
    await expect
      .element(page.getByRole("spinbutton", { name: "Context window (tokens)", exact: true }))
      .toBeDisabled();
    await expect.element(page.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
    await page.getByRole("button", { name: "Reset", exact: true }).click();
    expect(onChange).toHaveBeenCalledExactlyOnceWith(null);
  });
});
