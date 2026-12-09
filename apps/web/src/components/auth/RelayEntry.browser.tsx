import "../../index.css";

import { RelayError } from "@cafecode/relay/errors";
import { page } from "vitest/browser";
import { afterEach, beforeEach, describe, expect, it, vi, type TestContext } from "vitest";
import { render } from "vitest-browser-react";
import type { ReactNode } from "react";

const { authenticateMock, closeConnectionMock, connectViewerMock, discoverNetworkMock } =
  vi.hoisted(() => ({
    authenticateMock: vi.fn(),
    closeConnectionMock: vi.fn(async () => undefined),
    connectViewerMock: vi.fn(),
    discoverNetworkMock: vi.fn(),
  }));

vi.mock("../../environments/relay/intent", () => ({
  hasRelayEntry: true,
  takeRelayIntent: () => ({ href: "https://relay.example/relay/pair#cafe-relay=synthetic" }),
}));

vi.mock("@cafecode/relay/invitation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@cafecode/relay/invitation")>();
  return {
    ...actual,
    parseInvitationUrl: () => ({
      version: 1 as const,
      networkId: "network-1",
      networkRootPublicKey: "root-1",
      minimumRevision: 1,
      bootstrapUrls: ["https://bootstrap.example/v1/network"],
      hostPublicKey: "host-1",
      environmentId: "env-1",
      locator: "locator-1",
      nodeId: "node-1",
      registrationId: "reg-1",
      inviteTicket: "ticket-1",
      pairingSecret: "secret-1",
      expiresAt: Date.now() + 300_000,
    }),
  };
});

vi.mock("@cafecode/relay/crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@cafecode/relay/crypto")>();
  return {
    ...actual,
    createIdentity: vi.fn(async () => ({
      publicKey: "device-pub",
      privateKey: new Uint8Array(32),
    })),
  };
});

vi.mock("@cafecode/relay/discovery", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@cafecode/relay/discovery")>();
  return {
    ...actual,
    discoverNetwork: discoverNetworkMock,
  };
});

vi.mock("@cafecode/relay/browserWire", () => ({
  connectBrowser: vi.fn(),
}));

vi.mock("@cafecode/relay/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@cafecode/relay/client")>();
  return {
    ...actual,
    connectViewer: connectViewerMock,
  };
});

vi.mock("../../environments/android/bridge", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../environments/android/bridge")>();
  return {
    ...actual,
    readAndroidBridge: () => undefined,
  };
});

import { RelayEntry } from "../../environments/relay/entry";

function ownRelayEntryFixture(test: TestContext) {
  let retired = false,
    cleanupPromise: Promise<void> | undefined;
  let pendingRender: ReturnType<typeof render> | undefined;
  const operations = new Set<Promise<unknown>>();
  const retire = () => {
    retired = true;
    test.signal.removeEventListener("abort", retire);
  };
  const cleanup = () => {
    retire();
    return (cleanupPromise ??= (async () => {
      await Promise.allSettled([...operations]);
      const view = await pendingRender?.catch(() => undefined);
      await view?.unmount();
    })());
  };
  test.onTestFinished(cleanup);
  test.signal.addEventListener("abort", retire, { once: true });
  if (test.signal.aborted) retire();
  const assertActive = () => {
    if (retired || test.signal.aborted) throw new Error("RelayEntry fixture retired.");
  };
  return {
    cleanup,
    async mount(node: ReactNode) {
      assertActive();
      pendingRender = render(node);
      const view = await pendingRender;
      assertActive();
      return view;
    },
    async native<T>(action: () => Promise<T>): Promise<T> {
      assertActive();
      const operation = action();
      operations.add(operation);
      try {
        const result = await operation;
        assertActive();
        return result;
      } finally {
        operations.delete(operation);
      }
    },
  };
}

let fixture: ReturnType<typeof ownRelayEntryFixture>;

describe("RelayEntry second-factor prompts", () => {
  beforeEach((test) => {
    fixture = ownRelayEntryFixture(test);
    discoverNetworkMock.mockResolvedValue({
      version: 1,
      revision: 1,
      networkId: "network-1",
      rootPublicKey: "root-1",
      issuedAt: 1,
      expiresAt: Date.now() + 300_000,
      nodes: [],
      signature: "sig",
    });
    connectViewerMock.mockResolvedValue({
      nodeId: "node-1",
      registrationId: "reg-1",
      admissionIdentity: {
        publicKey: "admission-pub",
        privateKey: new Uint8Array(32),
      },
      close: closeConnectionMock,
      session: {
        active: true,
        closed: new Promise<void>(() => {}),
        latestTickets: [],
        authenticate: authenticateMock,
      },
    });
  });

  afterEach(async () => {
    await fixture.cleanup();
    authenticateMock.mockReset();
    closeConnectionMock.mockClear();
    connectViewerMock.mockClear();
    discoverNetworkMock.mockClear();
    document.body.innerHTML = "";
  });

  it("renders initial TOTP request as info rather than an error, and styles rejected/locked codes as errors", async () => {
    authenticateMock
      .mockRejectedValueOnce(new RelayError("SECOND_FACTOR_REQUIRED"))
      .mockRejectedValueOnce(new RelayError("SECOND_FACTOR_REJECTED"))
      .mockRejectedValueOnce(new RelayError("SECOND_FACTOR_LOCKED"));

    const ready = vi.fn();
    await fixture.mount(<RelayEntry ready={ready} />);

    await fixture.native(() => page.getByRole("button", { name: "Connect", exact: true }).click());

    await expect.element(page.getByLabelText("Authenticator or recovery code")).toBeVisible();
    const initialBanner = page.getByRole("status");
    await expect
      .element(initialBanner)
      .toHaveTextContent("Enter an authenticator code or recovery code, then connect again.");
    await expect.element(initialBanner).toHaveAttribute("data-tone", "info");
    await expect.element(initialBanner).not.toHaveClass(/destructive/u);
    await expect.element(page.getByRole("alert")).not.toBeInTheDocument();

    await fixture.native(() =>
      page.getByLabelText("Authenticator or recovery code").fill("123456"),
    );
    await fixture.native(() => page.getByRole("button", { name: "Connect", exact: true }).click());

    const rejectedBanner = page.getByRole("alert");
    await expect
      .element(rejectedBanner)
      .toHaveTextContent(
        "That code was not accepted. Enter a new authenticator code or an unused recovery code.",
      );
    await expect.element(rejectedBanner).toHaveAttribute("data-tone", "error");
    await expect.element(rejectedBanner).toHaveClass(/destructive/u);
    await expect.element(page.getByRole("status")).not.toBeInTheDocument();

    await fixture.native(() =>
      page.getByLabelText("Authenticator or recovery code").fill("654321"),
    );
    await fixture.native(() => page.getByRole("button", { name: "Connect", exact: true }).click());

    const lockedBanner = page.getByRole("alert");
    await expect
      .element(lockedBanner)
      .toHaveTextContent("Authenticator codes are locked. Use an unused recovery code.");
    await expect.element(lockedBanner).toHaveAttribute("data-tone", "error");
    await expect.element(lockedBanner).toHaveClass(/destructive/u);
    expect(ready).not.toHaveBeenCalled();
  });
});
