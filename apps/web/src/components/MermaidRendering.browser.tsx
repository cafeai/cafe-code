import "../index.css";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderMermaid } from "../lib/mermaid/renderService";
import { GANTT_SCHEDULE, GANTT_SECONDS, GANTT_TASK_DATES } from "./mermaidGantt.test.fixture";

// Only the queue-refusal case below acquires this owner. A test deadline does
// not unwind its async loop: join the original admitted render before another
// case may use this module's serialized renderer or its native document.
let activeQueueCleanup: (() => Promise<void>) | undefined;
beforeEach(() => {
  if (activeQueueCleanup) throw new Error("Previous Mermaid queue fixture is still retiring.");
});
afterEach(async () => {
  await activeQueueCleanup?.();
});

const EXAMPLE = `flowchart TD
    I["Program + public inputs + protected private inputs"] --> A["Compile and admit original sources through CHL"]
    A --> R["Execute the registered VM"]
    R --> T["Admit the claimed transition through CHL"]
    T --> C["Independent replay + faithful CCS constraints"]
    C --> M["Native M31 proof component"]
    C --> B["Characteristic-two proof component"]
    M --> L["Authenticated links between the same canonical objects"]
    B --> L
    L --> P["One aggregate proof artifact"]
    P --> V["Independent verifier"]
    E["Independently expected public statement"] --> V`;

// Preserve a complete branching-and-joining topology around the standalone
// LINK identifier. Its quoted label and ordinary edge must not be mistaken
// for a link directive, and authored hard breaks must stay inert SVG text.
const BRANCHED_FLOWCHART = `flowchart TD
    PUB["Published workflow<br/>Task catalog and timing"]
    PRIV["Submitted work items"]
    PUB --> COMPILE["Prepare work schedule"]
    COMPILE --> ADMIT["Validate request"]
    PRIV --> ADMIT
    ADMIT --> EXEC["Run scheduled tasks"]
    EXEC --> TRANS["Record completed stage"]
    TRANS --> REPLAY["Review output and inputs"]
    REPLAY --> ROUTE["Route tasks<br/>Apply routing rules"]
    ROUTE --> ARITH["Primary team<br/>Planning and assignments"]
    ROUTE --> BIN["Secondary team<br/>Messages and documents"]
    ROUTE --> REDUCE["Sources<br/>Teams<br/>Schedule"]
    REDUCE --> TEMPLATE["Delivery template<br/>Packages and handover plan"]
    TEMPLATE --> B0["Shared work log"]
    B0 --> ARITH
    ARITH --> FUNC["Primary task summary"]
    FUNC --> LINK["Link audit<br/>Task checks"]
    B0 --> LINK
    BIN --> PLAN["Final delivery plan"]
    LINK --> PLAN
    PLAN --> SC["Schedule checks"]
    B0 --> OPEN["Shared project checklist<br/>Readiness and handover checks"]
    SC --> OPEN
    OPEN --> ART["Completed delivery package"]
    PUB --> VER["Review published plan"]
    ART --> VER
    VER --> RESULT["Approve or reject"]`;

// These fixtures retain the chart grammar and numeric shapes used in authored
// messages while keeping their labels synthetic. Actual chart geometry matters:
// an admitted source or a title-only SVG would not establish renderer support.
const XY_EXAMPLE = {
  name: "categorical decimal bars",
  source: `xychart-beta
    title "Measured totals and forecast"
    x-axis ["Baseline A", "Baseline B", "Forecast", "Target"]
    y-axis "Decimal units" 0 --> 2400
    bar [2262.804, 2174.792, 360, 400]`,
  labels: ["Measured totals and forecast", "Baseline A", "Baseline B", "Decimal units"],
  bars: 4,
} as const;

const PIE_EXAMPLE = {
  name: "showData with an unquoted colon title and a small entry",
  source: `pie showData
    title Resource allocation: exact unit composition
    "Primary pool" : 610698
    "Secondary pool" : 1563944
    "Header bytes" : 150`,
  labels: ["Resource allocation: exact unit composition", "28%", "72%"],
  // The pinned renderer intentionally omits paths below 1%, but keeps every
  // legend entry. Check the tiny entry's exact value instead of demanding a
  // third path that the real engine does not produce.
  slices: 2,
  legends: ["Primary pool [610698]", "Secondary pool [1563944]", "Header bytes [150]"],
} as const;

function chartSvg(svg: string): { parsed: Document; labels: string; presentation: string } {
  const parsed = new DOMParser().parseFromString(svg, "image/svg+xml");
  expect(parsed.querySelector("parsererror")).toBeNull();
  expect(parsed.querySelector("foreignObject,script,image,a,use")).toBeNull();
  // Renderer IDs vary on every sandbox render. Compare actual declarations
  // and drawing colors so theme coverage cannot pass merely because IDs differ.
  const presentation: string[] = [];
  for (const style of parsed.querySelectorAll("style")) {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(style.textContent ?? "");
    for (const rule of sheet.cssRules) {
      if (rule instanceof CSSStyleRule) presentation.push(rule.style.cssText);
    }
    style.remove();
  }
  for (const element of parsed.querySelectorAll("[fill], [stroke]")) {
    presentation.push(`${element.getAttribute("fill")}:${element.getAttribute("stroke")}`);
  }
  const text = document.createTreeWalker(parsed, NodeFilter.SHOW_TEXT);
  const labels: string[] = [];
  while (text.nextNode()) labels.push(text.currentNode.textContent ?? "");
  return {
    parsed,
    labels: labels.join(" ").replace(/\s+/g, " "),
    presentation: presentation.join("\n"),
  };
}

async function decodeChartImage(svg: string): Promise<void> {
  // Decode the same inert image type the chat UI displays. DOM parsing alone
  // would miss SVG that survives sanitization but cannot become a usable image.
  const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    expect(image.naturalWidth).toBeGreaterThan(0);
    expect(image.naturalHeight).toBeGreaterThan(0);
  } finally {
    URL.revokeObjectURL(url);
  }
}

describe("real isolated Mermaid rendering", () => {
  it.each([
    ["flowchart", EXAMPLE, "Independent verifier"],
    ["sequence", "sequenceDiagram\nAlice->>Bob: Hello", "Hello"],
    ["class", "classDiagram\nAnimal <|-- Duck\nAnimal : +int age", "Animal"],
    ["state", "stateDiagram-v2\n[*] --> Ready\nReady --> Done", "Ready"],
    ["ER", "erDiagram\nCUSTOMER ||--o{ ORDER : places", "CUSTOMER"],
  ])("renders %s locally as a sanitized image", async (_family, source, label) => {
    const result = await renderMermaid(source, "dark");
    expect(result.width).toBeGreaterThan(0);
    expect(result.height).toBeGreaterThan(0);
    const { labels } = chartSvg(result.svg);
    expect(labels).toContain(label);
    expect(result.svg).not.toMatch(/<foreignObject|<script|<image|<a\s|href=/);
    await decodeChartImage(result.svg);
    expect(document.querySelector('iframe[title="Isolated diagram renderer"]')).toBeNull();
  });

  it("renders a complete multiline branching flowchart with a standalone LINK node", async () => {
    const result = await renderMermaid(BRANCHED_FLOWCHART, "dark");
    expect(result.width).toBeGreaterThan(0);
    expect(result.height).toBeGreaterThan(0);
    const { parsed, labels } = chartSvg(result.svg);
    const nodes = Array.from(parsed.querySelectorAll(".nodes .node"));
    expect(nodes).toHaveLength(21);
    expect(parsed.querySelectorAll(".edgePaths .flowchart-link")).toHaveLength(25);
    for (const label of [
      "Published workflow",
      "Task catalog and timing",
      "Final delivery plan",
      "Schedule",
      "Approve or reject",
    ])
      expect(labels).toContain(label);
    for (const expectedLines of [
      ["Link audit", "Task checks"],
      ["Sources", "Teams", "Schedule"],
    ] as const) {
      const matching = nodes.filter(
        (node) =>
          node.querySelector("text > tspan")?.textContent?.replace(/\s+/g, " ").trim() ===
          expectedLines[0],
      );
      expect(matching).toHaveLength(1);
      const lines = Array.from(matching[0]!.querySelectorAll("text > tspan"), (line) =>
        line.textContent?.replace(/\s+/g, " ").trim(),
      );
      expect(lines).toEqual([...expectedLines]);
    }
    expect(result.svg).not.toMatch(/<br\b|&lt;br\b|href=|onclick=/i);
    await decodeChartImage(result.svg);
    expect(document.querySelector('iframe[title="Isolated diagram renderer"]')).toBeNull();
  });

  it("renders XY chart geometry with distinct dark and light theme presentation", async () => {
    const themed: string[] = [];
    for (const theme of ["dark", "light"] as const) {
      const result = await renderMermaid(XY_EXAMPLE.source, theme);
      expect(result.width).toBeGreaterThan(0);
      expect(result.height).toBeGreaterThan(0);
      const { parsed, labels, presentation } = chartSvg(result.svg);
      for (const label of XY_EXAMPLE.labels) expect(labels).toContain(label);
      const bars = Array.from(parsed.querySelectorAll(".plot [class^='bar-plot-'] rect"));
      expect(bars).toHaveLength(XY_EXAMPLE.bars);
      for (const bar of bars) {
        for (const dimension of ["width", "height"] as const) {
          const extent = Number(bar.getAttribute(dimension));
          expect(Number.isFinite(extent)).toBe(true);
          expect(extent).toBeGreaterThan(0);
        }
      }
      await decodeChartImage(result.svg);
      themed.push(presentation);
    }
    expect(themed[0]).not.toBe(themed[1]);
    expect(document.querySelector('iframe[title="Isolated diagram renderer"]')).toBeNull();
  });

  it("renders pie slices and legends in the isolated sandbox", async () => {
    const result = await renderMermaid(PIE_EXAMPLE.source, "dark");
    expect(result.width).toBeGreaterThan(0);
    expect(result.height).toBeGreaterThan(0);
    const { parsed, labels } = chartSvg(result.svg);
    for (const label of PIE_EXAMPLE.labels) expect(labels).toContain(label);
    const slices = Array.from(parsed.querySelectorAll("path.pieCircle"));
    expect(slices).toHaveLength(PIE_EXAMPLE.slices);
    for (const slice of slices) {
      expect(slice.getAttribute("d")).toMatch(/^M/);
      expect(slice.getAttribute("d")).not.toMatch(/NaN|Infinity/);
    }
    const legends = Array.from(parsed.querySelectorAll(".legend text"), (text) => text.textContent);
    expect(legends).toHaveLength(PIE_EXAMPLE.legends.length);
    expect(legends).toEqual(expect.arrayContaining([...PIE_EXAMPLE.legends]));
    await decodeChartImage(result.svg);
    expect(document.querySelector('iframe[title="Isolated diagram renderer"]')).toBeNull();
  });

  it("renders the full parallel Gantt schedule cleanly in the isolated sandbox", async () => {
    const result = await renderMermaid(GANTT_SCHEDULE, "dark");
    expect(result.width).toBeGreaterThan(0);
    expect(result.height).toBeGreaterThan(0);
    const { parsed, labels } = chartSvg(result.svg);
    expect(labels).toContain("Illustrative parallel engineering schedule");
    for (const section of ["Complete transfer", "Original targets", "General system"])
      expect(labels).toContain(section);
    for (const task of GANTT_TASK_DATES) expect(labels).toContain(task.label);
    expect(parsed.querySelectorAll("rect.task")).toHaveLength(GANTT_TASK_DATES.length);
    await decodeChartImage(result.svg);
    expect(document.querySelector('iframe[title="Isolated diagram renderer"]')).toBeNull();
  });

  it.each(["light", "dark"] as const)(
    "aligns numeric and dependent Gantt starts in %s",
    async (theme) => {
      const result = await renderMermaid(GANTT_SECONDS, theme);
      const { parsed, labels } = chartSvg(result.svg);
      expect(labels).toContain("Independent timelines");
      expect(labels).toContain("Heights 1–400");
      expect(labels).toContain("Seal 801–1200");
      expect(parsed.querySelectorAll("rect.task")).toHaveLength(7);
      // Check the schedule encoded by the bars, independent of scale or theme.
      // A renderer interpreting both X and x as milliseconds shifts all three
      // secondary tasks almost a complete interval to the left.
      const start = (id: string) => {
        const value = parsed.querySelector(`rect.task[id$="-${id}"]`)?.getAttribute("x");
        expect(value).toBeTruthy();
        return Number(value);
      };
      expect(start("a2")).toBeGreaterThan(start("a1"));
      for (const index of [1, 2, 3]) expect(start(`b${index}`)).toBe(start(`a${index + 1}`));
      await decodeChartImage(result.svg);
    },
  );

  it("rejects malformed, unsupported and oversized graphs without poisoning the queue", async ({
    signal,
    onTestFinished,
    onTestFailed,
  }) => {
    let retired = false;
    let pendingRender: ReturnType<typeof renderMermaid> | undefined;
    let cleanupPromise: Promise<void> | undefined;
    let phase:
      | "prepared"
      | "refusal-requested"
      | "refusal-settled"
      | "recovery-requested"
      | "recovery-settled" = "prepared";
    let index = 0;
    let reportedFailure = false;
    const reportFailure = () => {
      if (reportedFailure) return;
      reportedFailure = true;
      // One fixed phase/index only: never expose source, parser errors, SVG,
      // identities or paths, and never use this observation to infer a cause.
      console.error("Mermaid queue fixture failed", { phase, index });
    };
    const requireActive = () => {
      if (retired || signal.aborted) throw new Error("Mermaid queue fixture already retired.");
    };
    const cleanup = () => {
      retired = true;
      if (!cleanupPromise) {
        cleanupPromise = (async () => {
          // Expected refusals still reject the original promise. Observe that
          // rejection only for retirement; the body independently checks it.
          // The renderer retains ownership of its exact frame, ports and 15s
          // timer until settlement. Do not remove unrelated native resources.
          await pendingRender?.then(
            () => undefined,
            () => undefined,
          );
          signal.removeEventListener("abort", onAbort);
          if (activeQueueCleanup === cleanup) activeQueueCleanup = undefined;
        })();
      }
      return cleanupPromise;
    };
    const onAbort = () => {
      reportFailure();
      // afterEach joins and reports this same cleanup before the next case.
      void cleanup().catch(() => {
        /* afterEach retains and reports the exact cleanup rejection. */
      });
    };
    activeQueueCleanup = cleanup;
    onTestFinished(cleanup);
    onTestFailed(reportFailure);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    try {
      for (const [sourceIndex, source] of [
        "flowchart TD\nA[unterminated",
        `flowchart TD\n${Array.from({ length: 251 }, (_, i) => `n${i}[Node]`).join("\n")}`,
      ].entries()) {
        requireActive();
        index = sourceIndex;
        phase = "refusal-requested";
        // Retain the original promise before yielding: abort cleanup must join
        // exactly this admission, never a wrapper or a replacement render.
        pendingRender = renderMermaid(source, "dark");
        await expect(pendingRender).rejects.toThrow("Diagram unavailable");
        requireActive();
        phase = "refusal-settled";
      }
      requireActive();
      index = 2;
      phase = "recovery-requested";
      pendingRender = renderMermaid("flowchart LR\nA-->B", "dark");
      const recovered = await pendingRender;
      requireActive();
      phase = "recovery-settled";
      expect(recovered.svg).toContain("<svg");
    } finally {
      await cleanup();
    }
  });

  it("lays out a substantial admitted graph with the real bundled engine", async () => {
    // Exercise real layout near the admission boundary, not only the parser or
    // a mocked renderer. Avoid a timing assertion tied to the CI host's load.
    const source = `flowchart TD\n${Array.from({ length: 239 }, (_, i) => `n${i}-->n${i + 1}`).join("\n")}`;
    const result = await renderMermaid(source, "light");
    expect(result.width).toBeGreaterThan(0);
    expect(result.height).toBeGreaterThan(0);
    expect(result.svg).toContain("n239");
    expect(document.querySelector('iframe[title="Isolated diagram renderer"]')).toBeNull();
  });

  it("retains accessibility text and disables interactive syntax", async () => {
    const result = await renderMermaid(
      "graph TD\naccTitle: Build pipeline\naccDescr: Inputs produce a proof\nA-->B",
      "dark",
    );
    expect(result.title).toContain("Build pipeline");
    expect(result.title).toContain("Inputs produce a proof");
    expect(result.svg).not.toMatch(/href=|<a\s|onclick=|<script/);
  });
});
