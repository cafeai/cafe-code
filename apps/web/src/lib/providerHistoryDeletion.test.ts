import { scopeThreadRef, scopedThreadKey } from "@cafecode/client-runtime";
import { EnvironmentId, ThreadId } from "@cafecode/contracts";
import { it, expect, vi, afterEach } from "vitest";
import {
  getActiveConfirmRequest,
  registerConfirmDialogHost,
  resolveConfirmRequest,
  subscribeConfirmDialog,
} from "./confirmDialog";
import { reviewPermanentDeletion, reportHistoryDeletion } from "./providerHistoryDeletion";

const fixture = vi.hoisted(() => ({ preview: vi.fn(), toast: vi.fn() }));
vi.mock("../environmentApi", () => ({
  readEnvironmentApi: () => ({ orchestration: { previewThreadDeletion: fixture.preview } }),
}));
vi.mock("../components/ui/toast", () => ({
  stackedThreadToast: (data: unknown) => data,
  toastManager: { add: fixture.toast },
}));
const targets = ["first", "second"].map((id) =>
  scopeThreadRef(EnvironmentId.make("environment"), ThreadId.make(id)),
);
const plan = {
  providers: [{ name: "Grok Home", count: 1, remote: true, descendants: false }],
  unverified: 1,
  enabled: true,
};
afterEach(() => vi.resetAllMocks());

it.each([
  { enabled: true, override: undefined, accept: true, include: true },
  { enabled: true, override: false, accept: true, include: false },
  { enabled: false, override: undefined, accept: true, include: false },
  { enabled: false, override: true, accept: true, include: true },
  { enabled: true, override: undefined, accept: false, include: false },
])(
  "reviews a whole group once and binds each decision to its own tickets %o",
  async ({ enabled, override, accept, include }) => {
    const dispose = registerConfirmDialogHost();
    const confirm = vi.fn(async () => false);
    fixture.preview.mockImplementation(async ({ threadId }) => ({
      ...plan,
      enabled,
      ticket: "approved-" + threadId,
    }));
    let reviewed = 0;
    const unsubscribe = subscribeConfirmDialog(() => {
      const current = getActiveConfirmRequest();
      if (!current) return;
      reviewed++;
      expect(current.message).toContain("Standalone workspace files will be kept.");
      expect(current.message).toContain("Settings → Storage");
      expect(current.choice?.checked).toBe(enabled);
      expect(current.choice?.description).toContain("Grok Home · 2 sessions");
      expect(current.choice?.description).toContain("remote history");
      expect(current.choice?.description).toContain("will be kept");
      if (override !== undefined) current.choice?.onChange(override);
      resolveConfirmRequest(current.id, accept);
    });
    try {
      const decided = await reviewPermanentDeletion(targets, "Delete?", "en", confirm);
      expect(reviewed).toBe(1);
      expect(confirm).not.toHaveBeenCalled();
      if (!accept) expect(decided).toBeNull();
      else
        for (const ref of targets)
          expect(decided?.get(scopedThreadKey(ref))).toBe(
            include ? "approved-" + ref.threadId : undefined,
          );
    } finally {
      unsubscribe();
      dispose();
    }
  },
);

it("drops every ticket when another preview fails and offers only a local purge", async () => {
  fixture.preview
    .mockResolvedValueOnce({ ...plan, ticket: "private" })
    .mockRejectedValueOnce(new Error("offline"));
  const confirm = vi.fn(async () => true);
  expect((await reviewPermanentDeletion(targets, "Delete?", "en", confirm))?.size).toBe(0);
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining("Only the Cafe copy"));
  expect(confirm).toHaveBeenCalledWith(
    expect.stringContaining("Standalone workspace files will be kept."),
  );
});

it("discloses workspace retention for local-only deletion and honors cancellation", async () => {
  fixture.preview.mockResolvedValue({ ...plan, providers: [], unverified: 0 });
  const confirm = vi.fn(async () => false);
  expect(await reviewPermanentDeletion(targets, "Empty Trash?", "en", confirm)).toBeNull();
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining("Settings → Storage"));
});

it("reports uncertain outcomes without advising an automatic retry", () => {
  reportHistoryDeletion(
    [
      {
        removed: 1,
        retained: 0,
        unconfirmed: 1,
        details: [{ name: "Work", reason: "unconfirmed" }],
      },
    ],
    "en",
  );
  expect(fixture.toast).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "warning",
      description: expect.stringContaining("1 unconfirmed"),
    }),
  );
});
