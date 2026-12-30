import "../../index.css";
import type {
  StorageAction,
  StorageActionResult,
  StorageOverview,
  StorageRequest,
} from "@cafecode/contracts";
import { expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { createScopedBrowserRender } from "../scopedRender.browser.fixture";
import { StorageSettings } from "./StorageSettings";

const button = (name: string) => page.getByRole("button", { name, exact: true });
const overview: StorageOverview = {
  profile: "debug",
  scannedAt: 1_700_000_000_000,
  scan: "quick",
  databaseBytes: 100,
  walBytes: 10,
  attachmentBytes: null,
  logBytes: null,
  logBudgetBytes: 1000,
  freeBytes: 500,
  volumeBytes: 50_000_000_000,
  workspaces: [],
  candidates: [],
  partial: false,
  maintenance: [],
  reviewId: "",
};

it("offers no storage actions on a remote-only client", async (context) => {
  const fixture = createScopedBrowserRender(context);
  await fixture.render(<StorageSettings bridge={undefined} />);
  await expect
    .element(page.getByText("Open the desktop app to review local storage."))
    .toBeVisible();
  await expect.element(button("Scan files")).not.toBeInTheDocument();
});

it("requires an explicit archive scan and fresh review for each local Trash request", async (context) => {
  const fixture = createScopedBrowserRender(context);
  const root = document.documentElement;
  const oldSize = root.style.fontSize;
  const dark = root.classList.contains("dark");
  const { innerWidth, innerHeight } = window;
  context.onTestFinished(async () => {
    root.style.fontSize = oldSize;
    root.classList.toggle("dark", dark);
    await page.viewport(innerWidth, innerHeight);
  });
  root.classList.toggle("dark", true);
  root.style.fontSize = "130%";
  await fixture.run(() => page.viewport(360, 800));
  const getStorageOverview = vi.fn(async ({ scan }: StorageRequest): Promise<StorageOverview> =>
    scan === "quick"
      ? overview
      : {
          ...overview,
          scan,
          reviewId: "review-1",
          workspaces: [
            {
              id: "folder",
              title: "Example chat",
              status: "archived",
              bytes: 100,
              files: 1,
              partial: false,
            },
          ],
          candidates: [
            {
              id: "choice",
              workspaceId: "folder",
              kind: "duplicate",
              label: "copy.zip",
              bytes: 100,
              files: 1,
            },
          ],
        },
  );
  const applyStorageAction = vi.fn(
    async (request: StorageAction): Promise<StorageActionResult> => ({
      status: request.kind === "reveal" ? "done" : "cancelled",
      bytes: 0,
      count: 0,
    }),
  );
  const click = (name: string) => fixture.run(() => button(name).click());
  await fixture.render(<StorageSettings bridge={{ getStorageOverview, applyStorageAction }} />);
  await expect.element(page.getByText("Low disk space on this computer")).toBeVisible();
  expect(getStorageOverview.mock.calls).toEqual([[{ scan: "quick" }]]);
  await click("Scan with duplicate checks");
  await expect.element(page.getByText("copy.zip")).toBeVisible();
  expect(getStorageOverview).toHaveBeenLastCalledWith({ scan: "duplicates" });
  expect(applyStorageAction).not.toHaveBeenCalled();
  await click("Show folder");
  expect(applyStorageAction).toHaveBeenCalledWith({
    reviewId: "review-1",
    kind: "reveal",
    id: "folder",
  });
  await click("Review");
  await expect.element(page.getByRole("alertdialog").getByText("copy.zip")).toBeVisible();
  await click("Cancel");
  expect(applyStorageAction).toHaveBeenCalledTimes(1);
  await click("Review");
  await click("Continue to confirmation");
  await expect.element(page.getByText("Cancelled. Refresh before another review.")).toBeVisible();
  expect(applyStorageAction.mock.calls[1]).toEqual([
    { reviewId: "review-1", kind: "trash", id: "choice" },
  ]);
  await expect.element(button("Review")).toBeDisabled();
  expect(getStorageOverview).toHaveBeenCalledTimes(2);
});

it("does not replay a stale maintenance request or silently use a refreshed review", async (context) => {
  const fixture = createScopedBrowserRender(context);
  const root = document.documentElement;
  const oldSize = root.style.fontSize;
  const dark = root.classList.contains("dark");
  const { innerWidth, innerHeight } = window;
  context.onTestFinished(async () => {
    root.style.fontSize = oldSize;
    root.classList.toggle("dark", dark);
    await page.viewport(innerWidth, innerHeight);
  });
  root.classList.toggle("dark", false);
  root.style.fontSize = "80%";
  await fixture.run(() => page.viewport(360, 800));
  let scanNumber = 0;
  const getStorageOverview = async ({ scan }: StorageRequest): Promise<StorageOverview> =>
    scan === "quick"
      ? overview
      : {
          ...overview,
          scan,
          reviewId: String(++scanNumber),
          maintenance: [{ kind: "journal", count: 12, bytes: 0 }],
        };
  const applyStorageAction = vi.fn(async (): Promise<StorageActionResult> => ({
    status: "stale",
    count: 0,
    bytes: 0,
  }));
  const click = (name: string) => fixture.run(() => button(name).click());
  await fixture.render(<StorageSettings bridge={{ getStorageOverview, applyStorageAction }} />);
  await click("Scan files");
  await click("Review");
  await expect
    .element(page.getByRole("alertdialog").getByText("12 items in this batch"))
    .toBeVisible();
  expect(applyStorageAction).not.toHaveBeenCalled();
  await click("Continue to confirmation");
  await expect.element(button("Review")).toBeDisabled();
  expect(applyStorageAction).toHaveBeenCalledWith({ reviewId: "1", kind: "journal", id: "" });
  await click("Refresh");
  await expect.element(button("Review")).toBeEnabled();
  expect(scanNumber).toBe(2);
  expect(applyStorageAction).toHaveBeenCalledTimes(1);
});
