import "../../index.css";
import { ApprovalRequestId, type ProviderInteraction } from "@cafecode/contracts";
import { afterEach, describe, expect, it, vi, type TestContext } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";
import { createScopedBrowserRender } from "../scopedRender.browser.fixture";
import { ComposerInteractionCard } from "./ComposerInteractionCard";
const requestId = ApprovalRequestId.make("request");
describe("private provider interaction cards", () => {
  let closeFixture: (() => Promise<void>) | null = null;
  function interactionFixture(context: Pick<TestContext, "signal" | "onTestFinished">) {
    const fixture = createScopedBrowserRender(context);
    closeFixture = fixture.cleanup;
    return fixture;
  }

  afterEach(async () => {
    await closeFixture?.();
    closeFixture = null;
    document.body.innerHTML = "";
  });
  it("requires valid form content and sends only the explicit typed response", async () => {
    const respond = vi.fn().mockResolvedValue(undefined);
    const interaction: ProviderInteraction = {
      kind: "elicitation",
      mode: "form",
      serverName: "connector",
      message: "<script>provider text is inert</script>",
      fields: [
        { id: "count", title: "Count", type: "integer", required: true, minimum: 1, maximum: 4 },
      ],
    };
    const screen = await render(
      <ComposerInteractionCard
        requestId={requestId}
        interaction={interaction}
        onRespondToInteraction={respond}
      />,
    );
    try {
      expect(
        document.querySelector('section[aria-label="Provider interaction"] script'),
      ).toBeNull();
      await page.getByRole("button", { name: "Submit response" }).click();
      expect(respond).not.toHaveBeenCalled();
      await expect
        .element(page.getByRole("alert"))
        .toMatchTextContent("Complete the required fields");
      await page.getByRole("spinbutton", { name: "Count (required)" }).fill("2");
      await page.getByRole("button", { name: "Submit response" }).click();
      expect(respond).toHaveBeenCalledWith(requestId, { action: "accept", content: { count: 2 } });
    } finally {
      await screen.unmount();
    }
  });
  it("does not resolve or open URLs automatically, and validates the returned origin", async () => {
    const resolve = vi.fn().mockResolvedValue("https://other.example/?token=private");
    const respond = vi.fn().mockResolvedValue(undefined);
    const interaction: ProviderInteraction = {
      kind: "elicitation",
      mode: "url",
      serverName: "connector",
      message: "External authorization required",
      urlOrigin: "https://example.com",
    };
    const screen = await render(
      <ComposerInteractionCard
        requestId={requestId}
        interaction={interaction}
        onRespondToInteraction={respond}
        onResolveInteractionUrl={resolve}
      />,
    );
    try {
      expect(resolve).not.toHaveBeenCalled();
      expect(document.querySelector('a[href*="token="]')).toBeNull();
      await page.getByRole("button", { name: "Get authorization link" }).click();
      await expect
        .element(page.getByRole("alert"))
        .toMatchTextContent("authorization link is unavailable");
      expect(document.querySelector('a[href*="token="]')).toBeNull();
      resolve.mockResolvedValue("https://example.com/authorize?token=private");
      await page.getByRole("button", { name: "Get authorization link" }).click();
      await expect
        .element(page.getByRole("link", { name: "Open authorization page" }))
        .toHaveAttribute("rel", "noopener noreferrer");
      expect(document.body.textContent).not.toContain("token=private");
      expect(respond).not.toHaveBeenCalled();
      await page.getByRole("button", { name: "I completed the external step" }).click();
      expect(respond).toHaveBeenCalledWith(requestId, { action: "accept", content: null });
    } finally {
      await screen.unmount();
    }
  });
  it("starts with no permission grants selected and defaults to turn-only scope", async () => {
    const respond = vi.fn().mockResolvedValue(undefined);
    const interaction: ProviderInteraction = {
      kind: "permissions",
      message: "More access needed",
      cwd: "/workspace",
      grants: [
        { id: "read:0", label: "Read /workspace/input" },
        { id: "network", label: "Network access" },
      ],
    };
    const screen = await render(
      <ComposerInteractionCard
        requestId={requestId}
        interaction={interaction}
        onRespondToInteraction={respond}
      />,
    );
    try {
      await expect
        .element(page.getByRole("checkbox", { name: "Network access" }))
        .not.toBeChecked();
      await page.getByRole("checkbox", { name: "Read /workspace/input" }).click();
      await page.getByRole("button", { name: "Grant selected permissions" }).click();
      expect(respond).toHaveBeenCalledWith(requestId, {
        action: "accept",
        grantIds: ["read:0"],
        scope: "turn",
      });
    } finally {
      await screen.unmount();
    }
  });

  it("omits cleared optional string and array fields while preserving required errors, zero, false, formats, and real values", async (context) => {
    const fixture = interactionFixture(context);
    const respond = vi.fn().mockResolvedValue(undefined);
    const interaction: ProviderInteraction = {
      kind: "elicitation",
      mode: "form",
      serverName: "connector",
      message: "Configure optional and required fields",
      fields: [
        { id: "title", title: "Title", type: "string", required: true, minLength: 2 },
        { id: "email", title: "Email", type: "string", required: false, format: "email" },
        { id: "notes", title: "Notes", type: "string", required: false, minLength: 3 },
        {
          id: "tags",
          title: "Tags",
          type: "array",
          required: false,
          minItems: 1,
          options: [
            { value: "alpha", label: "Alpha" },
            { value: "beta", label: "Beta" },
          ],
        },
        { id: "limit", title: "Limit", type: "integer", required: false, minimum: 0 },
        { id: "enabled", title: "Enabled", type: "boolean", required: false },
      ],
    };

    await fixture.render(
      <ComposerInteractionCard
        requestId={requestId}
        interaction={interaction}
        onRespondToInteraction={respond}
      />,
    );

    const titleInput = page.getByRole("textbox", { name: "Title (required)" });
    const emailInput = page.getByRole("textbox", { name: "Email (optional)" });
    const notesInput = page.getByRole("textbox", { name: "Notes (optional)" });
    const limitInput = page.getByRole("spinbutton", { name: "Limit (optional)" });
    const alphaCheckbox = page.getByRole("checkbox", { name: "Alpha" });
    const submitButton = page.getByRole("button", { name: "Submit response" });

    // Clearing optional string and array fields omits them; zero and false remain included.
    await fixture.run(() => titleInput.fill("Quarterly report"));
    await fixture.run(() => emailInput.fill("user@example.com"));
    await fixture.run(() => emailInput.fill(""));
    await fixture.run(() => notesInput.fill("draft"));
    await fixture.run(() => notesInput.fill(""));
    await fixture.run(() => alphaCheckbox.click());
    await fixture.run(() => alphaCheckbox.click());
    await fixture.run(() => limitInput.fill("0"));
    await fixture.run(() => page.getByRole("combobox", { name: "Enabled (optional)" }).click());
    await fixture.run(() => page.getByRole("option", { name: "No", exact: true }).click());

    await fixture.run(() => submitButton.click());
    expect(respond).toHaveBeenCalledTimes(1);
    expect(respond).toHaveBeenLastCalledWith(requestId, {
      action: "accept",
      content: {
        title: "Quarterly report",
        limit: 0,
        enabled: false,
      },
    });

    // Non-empty invalid optional format must still fail validation.
    await fixture.run(() => emailInput.fill("not-an-email"));
    await fixture.run(() => submitButton.click());
    expect(respond).toHaveBeenCalledTimes(1);
    await expect
      .element(page.getByRole("alert"))
      .toMatchTextContent("Complete the required fields");

    // Clearing a required field must still fail validation.
    await fixture.run(() => emailInput.fill(""));
    await fixture.run(() => titleInput.fill(""));
    await fixture.run(() => submitButton.click());
    expect(respond).toHaveBeenCalledTimes(1);
    await expect
      .element(page.getByRole("alert"))
      .toMatchTextContent("Complete the required fields");

    // Real optional values remain included when filled.
    await fixture.run(() => titleInput.fill("Quarterly report"));
    await fixture.run(() => emailInput.fill("dev@example.com"));
    await fixture.run(() => notesInput.fill("ready"));
    await fixture.run(() => alphaCheckbox.click());
    await fixture.run(() => submitButton.click());
    expect(respond).toHaveBeenCalledTimes(2);
    expect(respond).toHaveBeenLastCalledWith(requestId, {
      action: "accept",
      content: {
        title: "Quarterly report",
        email: "dev@example.com",
        notes: "ready",
        tags: ["alpha"],
        limit: 0,
        enabled: false,
      },
    });
  });
});
