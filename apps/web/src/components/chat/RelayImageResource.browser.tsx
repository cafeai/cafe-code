import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";
import { useRelayImageResource } from "../../environments/relay/media";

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
  return (
    <div
      data-testid="probe"
      data-src={resource.src ?? ""}
      data-loading={String(resource.loading)}
      data-failed={String(resource.failed)}
    />
  );
}

let mounted: Awaited<ReturnType<typeof render>> | undefined;
afterEach(async () => {
  await mounted?.unmount();
  mounted = undefined;
  mocks.fetchAppResource.mockReset();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("useRelayImageResource", () => {
  it("promotes bounded raster images to blob URLs and revokes them on unmount", async () => {
    const payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL");
    mocks.fetchAppResource.mockResolvedValueOnce(
      new Response(payload, { status: 200, headers: { "content-type": "image/png" } }),
    );

    mounted = await render(
      <RelayMediaProbe
        source="https://fixture.cafecode-relay.invalid/attachments/img-1"
        maxBytes={512_000}
      />,
    );
    let blobUrl = "";
    await vi.waitFor(() => {
      const node = page.getByTestId("probe").element() as HTMLElement;
      expect(node.dataset.loading).toBe("false");
      expect(node.dataset.failed).toBe("false");
      expect(node.dataset.src).toMatch(/^blob:/);
      blobUrl = node.dataset.src ?? "";
    });
    await mounted.unmount();
    mounted = undefined;
    expect(revokeSpy).toHaveBeenCalledWith(blobUrl);
  });

  it.each([
    { label: "HTTP 404", response: () => new Response(null, { status: 404 }) },
    {
      label: "disallowed SVG MIME",
      response: () =>
        new Response("<svg/>", { status: 200, headers: { "content-type": "image/svg+xml" } }),
    },
    {
      label: "disallowed HTML MIME",
      response: () =>
        new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } }),
    },
    {
      label: "maxBytes overflow",
      response: () =>
        new Response(new Uint8Array(64), {
          status: 200,
          headers: { "content-type": "image/png" },
        }),
    },
  ])("marks $label as failed without minting a blob URL", async ({ response }) => {
    const createSpy = vi.spyOn(URL, "createObjectURL");
    mocks.fetchAppResource.mockResolvedValueOnce(response());

    mounted = await render(
      <RelayMediaProbe
        source="https://fixture.cafecode-relay.invalid/attachments/blocked"
        maxBytes={16}
      />,
    );
    await vi.waitFor(() => {
      const node = page.getByTestId("probe").element() as HTMLElement;
      expect(node.dataset.loading).toBe("false");
      expect(node.dataset.failed).toBe("true");
      expect(node.dataset.src).toBe("");
    });
    expect(createSpy).not.toHaveBeenCalled();
  });

  it("aborts an in-flight relay image request when unmounted", async () => {
    let observedSignal: AbortSignal | undefined;
    mocks.fetchAppResource.mockImplementationOnce(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>(() => {
          observedSignal = init?.signal ?? undefined;
        }),
    );

    mounted = await render(
      <RelayMediaProbe source="https://fixture.cafecode-relay.invalid/attachments/pending" />,
    );
    await vi.waitFor(() => expect(observedSignal).toBeDefined());
    expect(observedSignal?.aborted).toBe(false);
    await mounted.unmount();
    mounted = undefined;
    expect(observedSignal?.aborted).toBe(true);
  });
});
