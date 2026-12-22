import { describe, expect, it, vi } from "vitest";
import { createMermaidRenderService, renderInMermaidSandbox } from "./renderService";
import { admitMermaidSource } from "./policy";

vi.mock("./sanitizeSvg", () => ({
  sanitizeMermaidSvg: vi.fn((svg: unknown) => ({
    svg: String(svg),
    width: 20,
    height: 10,
    title: "Diagram",
  })),
}));

const result = { svg: "<svg/>", width: 10, height: 10, title: "Diagram" };

describe("Mermaid admission and bounded scheduler", () => {
  it("allows qualified family headers but rejects configuration, unknown syntax and byte overflow", () => {
    for (const source of [
      "graph TD\nA-->B",
      "sequenceDiagram",
      "classDiagram",
      "stateDiagram-v2",
      "erDiagram",
      "xychart-beta\nbar [1,2]",
      "xychart\nbar [1,2]",
      'pie showData\n"One": 1',
      "gantt\ndateFormat YYYY-MM-DD\nCompile :build, 2026-10-12, 4d",
      "journey\ntitle Work",
      "quadrantChart",
      "requirementDiagram",
      "gitGraph",
      "mindmap",
      "timeline",
      "sankey-beta",
      "block-beta",
      "packet-beta",
      "packet",
      "kanban",
      "architecture-beta",
      "radar-beta",
      "treemap-beta",
      "swimlane-beta LR",
      "usecase-beta",
      "eventmodeling",
      "venn-beta",
      "ishikawa-beta",
      "wardley-beta",
      "cynefin-beta",
      "C4Context",
      "C4Container",
      "C4Component",
      "C4Dynamic",
      "C4Deployment",
      "treeView-beta",
      "agentflow-beta",
      "railroad-beta",
      "railroad-ebnf-beta",
      "railroad-abnf-beta",
      "railroad-peg-beta",
      "info",
    ]) {
      expect(() => admitMermaidSource(source)).not.toThrow();
    }
    for (const source of [
      "---\nconfig: {}\n---\ngraph TD",
      "%%{init: {}}%%\ngraph TD",
      "notAMermaidFamily\ntitle Work",
      `graph TD\n${"字".repeat(11_000)}`,
    ]) {
      expect(() => admitMermaidSource(source)).toThrow("Diagram unavailable");
    }
  });

  it("allows flowchart LINK nodes without admitting interactive directives in other families", () => {
    for (const source of [
      'flowchart TD\nA --> LINK["Checks<br/>and review"]\nLINK --> PLAN',
      "%% Comment\ngraph TD; links --> B; LINK --> A",
      'swimlane-beta LR\nA --> LINK["Review"]\nLINK --> B',
      'agentflow-beta LR\nA --> LINK["Review"]\nLINK --> B',
    ])
      expect(() => admitMermaidSource(source)).not.toThrow();
    for (const source of [
      'flowchart TD\nA-->B\nclick A href "https://example.invalid"',
      "sequenceDiagram\nparticipant A\nLINK A: Guide @ https://example.invalid",
      'sequenceDiagram\nparticipant A\nlinks A: {"Guide": "https://example.invalid"}',
      'classDiagram\nclass A\nlink A "https://example.invalid"',
      'gantt\nCompile :build, 2026-10-12, 4d\nclick build href "https://example.invalid"',
      "gantt\nCompile :build, 2026-10-12, 4d\nclick build call callback()",
    ])
      expect(() => admitMermaidSource(source)).toThrow("Diagram unavailable");
  });

  it("deduplicates complete-source/theme identities and serializes jobs", async () => {
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const renderer = vi.fn(async () => {
      await barrier;
      return result;
    });
    const service = createMermaidRenderService(renderer);
    const a = service("graph TD\nA-->B", "dark");
    expect(service("graph TD\nA-->B", "dark")).toBe(a);
    const b = service("graph TD\nA-->C", "dark");
    const c = service("graph TD\nA-->B", "light");
    await Promise.resolve();
    expect(renderer).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([a, b, c]);
    expect(renderer).toHaveBeenCalledTimes(3);
    expect(await service("graph TD\nA-->B", "dark")).toBe(result);
    expect(renderer).toHaveBeenCalledTimes(3);
  });

  it("sanitizes errors, caches failures, and runs later diagrams", async () => {
    const renderer = vi
      .fn()
      .mockRejectedValueOnce(new Error("private DSL"))
      .mockResolvedValue(result);
    const service = createMermaidRenderService(renderer);
    await expect(service("graph TD\nbroken", "dark")).rejects.toThrow("Diagram unavailable");
    await expect(service("graph TD\nbroken", "dark")).rejects.not.toThrow("private DSL");
    expect(await service("graph TD\nA-->B", "dark")).toBe(result);
    expect(renderer).toHaveBeenCalledTimes(2);
  });

  it("bounds pending jobs and evicts least recently used results", async () => {
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const renderer = vi.fn(async () => {
      await barrier;
      return result;
    });
    const service = createMermaidRenderService(renderer);
    const pending = Array.from({ length: 64 }, (_, i) => service(`graph TD\nn${i}`, "dark"));
    await expect(service("graph TD\noverflow", "dark")).rejects.toThrow("Diagram unavailable");
    release();
    await Promise.all(pending);
    for (let i = 64; i < 130; i++) await service(`graph TD\nn${i}`, "dark");
    await service("graph TD\nn0", "dark");
    expect(renderer).toHaveBeenCalledTimes(131);
  });

  it("does not retain a single output larger than the cache budget", async () => {
    const renderer = vi.fn(async () => ({ ...result, svg: "x".repeat(9 * 1024 * 1024) }));
    const service = createMermaidRenderService(renderer);
    await service("graph TD\nA", "dark");
    await service("graph TD\nA", "dark");
    expect(renderer).toHaveBeenCalledTimes(2);
  });

  it("renders in the sandbox when crypto.randomUUID is unavailable on plain HTTP", async () => {
    const originalCrypto = globalThis.crypto;
    const getRandomValues = vi.fn((array: Parameters<Crypto["getRandomValues"]>[0]) =>
      originalCrypto.getRandomValues(array),
    );
    let capturedSrcdoc = "";
    let removed = false;
    let port2: MessagePort | undefined;
    const fakeFrame = {
      attributes: new Map<string, string>(),
      setAttribute(name: string, value: string) {
        this.attributes.set(name, value);
      },
      tabIndex: 0,
      title: "",
      style: { cssText: "" },
      referrerPolicy: "",
      srcdoc: "",
      onload: null as (() => void) | null,
      onerror: null as (() => void) | null,
      contentWindow: {
        postMessage: (_message: unknown, _origin: string, transfer?: Transferable[]) => {
          const port = transfer?.[0] as MessagePort | undefined;
          port2 = port;
          if (!port) return;
          port.addEventListener("message", (event: MessageEvent<{ id: string }>) => {
            port.postMessage({
              id: event.data.id,
              svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 10"><rect width="20" height="10"/></svg>',
            });
          });
          port.start();
        },
      },
      remove: () => {
        removed = true;
      },
    };
    vi.stubGlobal("crypto", { getRandomValues });
    vi.stubGlobal("document", {
      createElement: () => fakeFrame,
      body: {
        append: () => {
          capturedSrcdoc = fakeFrame.srcdoc;
          queueMicrotask(() => fakeFrame.onload?.());
        },
      },
    });
    try {
      const rendered = await renderInMermaidSandbox("graph TD\nA-->B", "dark");
      expect(rendered.width).toBe(20);
      expect(rendered.height).toBe(10);
      expect(rendered.svg).toContain("<svg");
      expect(removed).toBe(true);
      expect(getRandomValues).toHaveBeenCalledTimes(2);
      expect(capturedSrcdoc).toMatch(
        /script-src 'nonce-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}'/,
      );
    } finally {
      port2?.close();
      vi.unstubAllGlobals();
    }
  });
});
