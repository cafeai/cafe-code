import { afterEach, beforeEach, describe, expect, it, vi, type TestContext } from "vitest";
import { render } from "vitest-browser-react";
import { page } from "vitest/browser";
import type { ReactNode } from "react";
import { useRelayImageResource, useRelayImageSource } from "../../environments/relay/media";

const mocks = vi.hoisted(() => ({
  fetchAppResource: vi.fn(),
}));

vi.mock("../../environments/relay/active", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../environments/relay/active")>()),
  fetchAppResource: mocks.fetchAppResource,
}));

function RelayMediaProbe({
  source,
  maxBytes,
}: {
  readonly source: string | null;
  readonly maxBytes?: number;
}) {
  const resource = useRelayImageResource(source, maxBytes !== undefined ? { maxBytes } : undefined);
  const direct = useRelayImageSource(source, maxBytes);
  return (
    <div
      data-testid="probe"
      data-src={resource.src ?? ""}
      data-direct={direct ?? ""}
      data-loading={String(resource.loading)}
      data-failed={String(resource.failed)}
    />
  );
}

function ownRelayImageFixture(test: TestContext) {
  let retired = false,
    cleanupPromise: Promise<void> | undefined;
  const views = new Set<ReturnType<typeof render>>();
  const retire = () => {
    retired = true;
    test.signal.removeEventListener("abort", retire);
  };
  const cleanup = () => {
    retire();
    return (cleanupPromise ??= (async () => {
      const mounted = await Promise.allSettled(views);
      for (const entry of mounted) {
        if (entry.status === "fulfilled") {
          await entry.value.unmount();
        }
      }
      views.clear();
    })());
  };
  test.onTestFinished(cleanup);
  test.signal.addEventListener("abort", retire, { once: true });
  if (test.signal.aborted) retire();
  const assertActive = () => {
    if (retired || test.signal.aborted) throw new Error("Relay image fixture retired.");
  };
  return {
    cleanup,
    async mount(node: ReactNode) {
      assertActive();
      const pending = render(node);
      views.add(pending);
      const view = await pending;
      assertActive();
      return view;
    },
  };
}

let fixture: ReturnType<typeof ownRelayImageFixture>;

beforeEach((test) => {
  fixture = ownRelayImageFixture(test);
});

afterEach(async () => {
  await fixture.cleanup();
  mocks.fetchAppResource.mockReset();
  document.body.innerHTML = "";
});

describe("useRelayImageResource", () => {
  it("resolves virtual relay attachment images up to explicit byte limits and marks HTTP errors failed", async () => {
    const payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    mocks.fetchAppResource.mockResolvedValueOnce(
      new Response(payload, {
        status: 200,
        headers: { "content-type": "image/png" },
      }),
    );

    const okRender = await fixture.mount(
      <RelayMediaProbe
        source="https://fixture.cafecode-relay.invalid/attachments/img-1"
        maxBytes={512_000}
      />,
    );
    await vi.waitFor(() => {
      const node = page.getByTestId("probe").element() as HTMLElement;
      expect(node.dataset.loading).toBe("false");
      expect(node.dataset.failed).toBe("false");
      expect(node.dataset.src).toMatch(/^blob:/);
    });
    await okRender.unmount();

    mocks.fetchAppResource.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await fixture.mount(
      <RelayMediaProbe source="https://fixture.cafecode-relay.invalid/attachments/missing" />,
    );
    await vi.waitFor(() => {
      const node = page.getByTestId("probe").element() as HTMLElement;
      expect(node.dataset.loading).toBe("false");
      expect(node.dataset.failed).toBe("true");
      expect(node.dataset.src).toBe("");
    });
  });
});
