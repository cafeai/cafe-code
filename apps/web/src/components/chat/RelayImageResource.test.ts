import { readBoundedResponse } from "@cafecode/relay/discovery";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { admitImageTransfer } from "../../attachments/imageTransfer";
import { useRelayImageResource } from "../../environments/relay/media";

function NonRelayImageProbe() {
  const resource = useRelayImageResource("https://example.invalid/image.png");
  return createElement("output", {
    "data-src": resource.src ?? "",
    "data-loading": String(resource.loading),
    "data-failed": String(resource.failed),
  });
}

describe("relay image transfer bounds", () => {
  it("reads bounded responses up to maxBytes and rejects oversized payloads", async () => {
    const payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const ok = await readBoundedResponse(
      new Response(payload, { status: 200, headers: { "content-type": "image/png" } }),
      payload.byteLength,
    );
    expect(ok).toEqual(payload);

    await expect(
      readBoundedResponse(
        new Response(payload, { status: 200, headers: { "content-type": "image/png" } }),
        payload.byteLength - 1,
      ),
    ).rejects.toThrow();
  });

  it("limits concurrent transfers to two and cancels queued entries on abort", async () => {
    const c1 = new AbortController();
    const c2 = new AbortController();
    const c3 = new AbortController();

    const r1 = await admitImageTransfer(c1.signal);
    const r2 = await admitImageTransfer(c2.signal);
    const third = admitImageTransfer(c3.signal);

    c3.abort();
    await expect(third).rejects.toThrow("cancelled");

    r1();
    r2();

    const c4 = new AbortController();
    const r4 = await admitImageTransfer(c4.signal);
    r4();
  });

  it("passes non-relay image sources straight through without loading", () => {
    const html = renderToStaticMarkup(createElement(NonRelayImageProbe));
    expect(html).toContain('data-src="https://example.invalid/image.png"');
    expect(html).toContain('data-loading="false"');
    expect(html).toContain('data-failed="false"');
  });
});
