import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

import { GANTT_SCHEDULE, GANTT_SECONDS } from "../../components/mermaidGantt.test.fixture";
import extendedFamilySource from "./extendedFamilyAdmission.js?raw";
import familyAdmissionSource from "./familyAdmission.js?raw";
import { admitMermaidSource, MERMAID_FAILURE } from "./policy";
import runtimeSource from "./sandboxRuntime.js?raw";

const require = createRequire(import.meta.url);
const mermaidLibrarySource = readFileSync(require.resolve("mermaid/dist/mermaid.min.js"), "utf8");
const SENTINEL_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1" />';

interface ProbeRealm {
  ctx: vm.Context;
  nativeGetDiagram: (source: string) => Promise<{ type: string; db: Record<string, unknown> }>;
}

function createMermaidRealm(): ProbeRealm {
  const noop = () => {};
  const stubElement = () => ({
    style: {},
    setAttribute: noop,
    appendChild: noop,
    innerHTML: "",
  });
  const doc: Record<string, unknown> = {
    createElement: stubElement,
    createElementNS: stubElement,
    querySelectorAll: () => [],
    getElementById: () => null,
    head: { appendChild: noop },
    body: { appendChild: noop },
  };
  doc.implementation = { createHTMLDocument: () => doc };
  const ctx = vm.createContext({
    document: doc,
    navigator: { userAgent: "node" },
    location: { href: "about:blank" },
    DOMParser: class {
      parseFromString() {
        return { documentElement: { localName: "svg" }, querySelector: () => null };
      }
    },
    XMLSerializer: class {
      serializeToString() {
        return "";
      }
    },
    Element: class {},
    HTMLElement: class {},
    SVGElement: class {},
    Node: class {},
    DocumentFragment: class {},
    NodeFilter: { SHOW_ELEMENT: 1 },
    addEventListener: noop,
    removeEventListener: noop,
    structuredClone,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    TextEncoder,
    TextDecoder,
    URL,
    Option: class {
      value: string;
      textContent: string;
      style: Record<string, string> = {};
      constructor(text = "") {
        this.value = text;
        this.textContent = text;
      }
    },
    parent: {},
  });
  ctx.window = ctx;
  ctx.self = ctx;
  ctx.globalThis = ctx;

  vm.runInContext(
    `${mermaidLibrarySource}\n${familyAdmissionSource}\n${extendedFamilySource}`,
    ctx,
    { timeout: 5000 },
  );
  // Real SVG post-processing is tested separately in eventModelingSvgLabels.test.ts
  // and browser smoke tests; pre-layout probes return the sentinel SVG.
  ctx.cafeMermaidEventModelingSvgLabels = (svg: string) => svg;
  ctx.cafeMermaidInfoSvgViewport = (svg: string) => svg;

  const mermaid = ctx.mermaid as {
    mermaidAPI: {
      getDiagramFromText: (
        source: string,
      ) => Promise<{ type: string; db: Record<string, unknown> }>;
    };
    render: () => Promise<{ svg: string }>;
  };
  const nativeGetDiagram = mermaid.mermaidAPI.getDiagramFromText.bind(mermaid.mermaidAPI);
  return { ctx, nativeGetDiagram };
}

let cachedRealm: ProbeRealm | undefined;
function getMermaidRealm(): ProbeRealm {
  return (cachedRealm ??= createMermaidRealm());
}

/**
 * Execute the exact inert sandboxRuntime.js receiver against the pinned
 * Mermaid parser inside the VM realm. Only final rendering returns a sentinel;
 * optional parsed-DB mutations or synthetic diagram overrides model upstream
 * database contract drift without booting Chromium.
 */
async function admitsInSandbox(
  source: string,
  options: {
    readonly parsedMutation?: string;
    readonly syntheticDiagram?: string;
    readonly spyGetTasks?: boolean;
    readonly spyParserCalls?: boolean;
  } = {},
): Promise<{
  readonly admitted: boolean;
  readonly getTasksCalls: number;
  readonly parserCalls: number;
}> {
  const { ctx, nativeGetDiagram } = getMermaidRealm();
  let getTasksCalls = 0;
  let parserCalls = 0;
  let receive!: (event: unknown) => Promise<void>;

  ctx.addEventListener = (name: string, callback: typeof receive) => {
    if (name === "message") receive = callback;
  };
  ctx.removeEventListener = () => {};

  const mermaid = ctx.mermaid as {
    mermaidAPI: Record<string, unknown>;
    render: () => Promise<{ svg: string }>;
  };
  mermaid.render = async () => ({ svg: SENTINEL_SVG });
  mermaid.mermaidAPI = {
    ...mermaid.mermaidAPI,
    getDiagramFromText: async (input: string) => {
      parserCalls += 1;
      const diagram = options.syntheticDiagram
        ? (vm.runInContext(`(${options.syntheticDiagram})`, ctx) as {
            type: string;
            db: Record<string, unknown>;
          })
        : await nativeGetDiagram(input);
      if (options.spyGetTasks && typeof diagram.db.getTasks === "function") {
        const resolveTasks = diagram.db.getTasks.bind(diagram.db);
        diagram.db.getTasks = () => {
          getTasksCalls += 1;
          return resolveTasks();
        };
      }
      if (options.parsedMutation) {
        ctx.__probeDiagram = diagram;
        try {
          vm.runInContext(`((diagram) => { ${options.parsedMutation} })(__probeDiagram)`, ctx);
        } finally {
          delete ctx.__probeDiagram;
        }
      }
      return diagram;
    },
  };

  vm.runInContext(runtimeSource, ctx, { timeout: 2000 });

  let reply: Record<string, unknown> | undefined;
  const port = {
    onmessage: null as null | ((event: unknown) => Promise<void>),
    postMessage: (value: Record<string, unknown>) => {
      reply = value;
    },
    close: () => {},
    start: () => {},
  };
  await receive({ source: ctx.parent, data: "cafe-mermaid-render", ports: [port] });
  await port.onmessage!({ data: { id: "guard-probe", source, theme: "dark" } });

  const admitted = reply?.id === "guard-probe" && reply.svg === SENTINEL_SVG;
  if (!admitted && (reply?.id !== "guard-probe" || reply?.failed !== true)) {
    throw new Error(`Unexpected sandbox probe reply: ${JSON.stringify(reply)}`);
  }
  return { admitted, getTasksCalls, parserCalls };
}

/**
 * Evaluate familyAdmission.js + extendedFamilyAdmission.js directly in a clean
 * VM realm for synthetic family DB mutations and boundary counts.
 */
function createFamilyAdmissionRealm() {
  const ctx = vm.createContext({ TextEncoder });
  ctx.globalThis = ctx;
  vm.runInContext(`${familyAdmissionSource}\n${extendedFamilySource}`, ctx, { timeout: 2000 });
  return {
    preflight: ctx.cafeMermaidFamilyPreflight as (source: string) => void,
    familySize: ctx.cafeMermaidFamilySize as (
      type: string,
      db: unknown,
    ) => readonly [number, number] | undefined,
    extendedSize: ctx.cafeMermaidExtendedFamilySize as (
      type: string,
      db: unknown,
      source: string,
    ) => readonly [number, number] | undefined,
    runInRealm: <T>(expr: string): T => vm.runInContext(`(${expr})`, ctx) as T,
  };
}

describe("Mermaid source and parsed-graph admission (Node)", () => {
  it.each([
    '%%{init: {"securityLevel":"loose"}}%%\ngraph TD\nA-->B',
    "---\nconfig:\n  securityLevel: loose\n---\ngraph TD\nA-->B",
    'graph TD\nA-->B\nclick A "https://example.invalid/"',
    "graph TD; A-->B; click A callback",
    "sequenceDiagram\nparticipant A\nlink A: Website @ https://example.invalid/",
    'sequenceDiagram\nparticipant A\nlinks A: {"Website":"https://example.invalid/"}',
    "sequenceDiagram\nparticipant A\nLINK A: Website @ https://example.invalid/",
    'sequenceDiagram\nparticipant A\nLINKS A: {"Website":"https://example.invalid/"}',
    'classDiagram\nclass Node\nlink Node "https://example.invalid/"',
    'graph TD\nA@{ img: "https://example.invalid/image" }',
    'graph TD\nA@{ "img": "https://example.invalid/image" }',
    "graph TD\nA@{ 'img': 'https://example.invalid/image' }",
    'gantt\nBuild :a, 2026-10-12, 1d\nclick a href "https://example.invalid/"',
    "gantt\nBuild :a, 2026-10-12, 1d\nclick a call callback()",
  ])(
    "rejects interactive, image, or configuration syntax at both boundaries: %s",
    async (source) => {
      expect(() => admitMermaidSource(source)).toThrow(MERMAID_FAILURE);
      expect((await admitsInSandbox(source)).admitted).toBe(false);
    },
  );

  it("preserves ordinary labels and flowchart LINK/LINKS identifiers", async () => {
    const labelSource = 'graph TD\nA["click, links, and img are text"]-->B';
    expect(() => admitMermaidSource(labelSource)).not.toThrow();
    expect(
      (
        await admitsInSandbox(labelSource, {
          syntheticDiagram: `{ type: "flowchart-v2", db: { getData: () => ({ nodes: [{ id: "A" }, { id: "B" }], edges: [{ start: "A", end: "B" }] }) } }`,
        })
      ).admitted,
    ).toBe(true);

    for (const source of ["flowchart TD\nLINK --> PLAN", "graph TD\nLINKS --> PLAN"]) {
      expect(() => admitMermaidSource(source)).not.toThrow();
      expect(
        (
          await admitsInSandbox(source, {
            syntheticDiagram: `{ type: "flowchart-v2", db: { getData: () => ({ nodes: [{ id: "LINK" }, { id: "PLAN" }], edges: [{ start: "LINK", end: "PLAN" }] }) } }`,
          })
        ).admitted,
      ).toBe(true);
    }
  });

  it("rejects canonical image nodes even when YAML encodes the img property name", async () => {
    expect(
      (await admitsInSandbox('graph TD\nA@{ "i\\u006dg": "https://example.invalid/image" }'))
        .admitted,
    ).toBe(false);
    expect(
      (
        await admitsInSandbox("graph TD\nA@{ shape: imageSquare }", {
          syntheticDiagram: `{ type: "flowchart-v2", db: { getData: () => ({ nodes: [{ id: "A", shape: "imageSquare" }], edges: [] }) } }`,
        })
      ).admitted,
    ).toBe(false);
  });

  it("handles bounded repeated malformed config openers without weakening image admission", async () => {
    const malformed = `graph TD\n${"@{".repeat(15_000)}`;
    expect(() => admitMermaidSource(malformed)).not.toThrow();
    expect((await admitsInSandbox(malformed)).admitted).toBe(false);

    const withImage = `${malformed} "img": "https://example.invalid/image" }`;
    expect(() => admitMermaidSource(withImage)).toThrow(MERMAID_FAILURE);
    expect((await admitsInSandbox(withImage)).admitted).toBe(false);
  });

  it.each([
    [
      "flowchart subgraph containers",
      "flowchart-v2",
      (count: number) =>
        `{ type: "flowchart-v2", db: { getData: () => ({ nodes: Array.from({ length: ${count} * 2 }, (_, i) => ({ id: "N" + i })), edges: [] }) } }`,
      125,
      126,
    ],
    [
      "nested class namespaces",
      "classDiagram",
      (count: number) =>
        `{ type: "classDiagram", db: { getData: () => ({ nodes: Array.from({ length: ${count} + 2 }, (_, i) => ({ id: "C" + i })), edges: [] }) } }`,
      248,
      249,
    ],
    [
      "class lollipop interface nodes",
      "classDiagram",
      (count: number) =>
        `{ type: "classDiagram", db: { getData: () => ({ nodes: Array.from({ length: ${count} + 1 }, (_, i) => ({ id: "I" + i })), edges: [] }) } }`,
      249,
      250,
    ],
    [
      "class note attachment edges",
      "classDiagram",
      (count: number) =>
        `{ type: "classDiagram", db: { getData: () => ({ nodes: [{ id: "A" }, { id: "B" }], edges: Array.from({ length: ${count} + 1 }, () => ({ start: "A", end: "B" })) }) } }`,
      249,
      250,
    ],
    [
      "nested state containers",
      "stateDiagram",
      (count: number) =>
        `{ type: "stateDiagram", db: { getData: () => ({ nodes: Array.from({ length: ${count} + 2 }, (_, i) => ({ id: "S" + i })), edges: [] }) } }`,
      248,
      249,
    ],
    [
      "expanded flowchart edges",
      "flowchart-v2",
      (count: number) =>
        `{ type: "flowchart-v2", db: { getData: () => ({ nodes: [{ id: "A" }], edges: Array.from({ length: ${count} }, () => ({ start: "A", end: "A" })) }) } }`,
      240,
      256,
    ],
  ] as const)(
    "counts %s in the 250-item layout limit",
    async (_name, header, makeSynthetic, admitted, rejected) => {
      const source = `${header}\nA-->B`;
      expect(
        (await admitsInSandbox(source, { syntheticDiagram: makeSynthetic(admitted) })).admitted,
      ).toBe(true);
      expect(
        (await admitsInSandbox(source, { syntheticDiagram: makeSynthetic(rejected) })).admitted,
      ).toBe(false);
    },
  );

  it.each([
    [
      "sequence participant boxes",
      (count: number) =>
        `sequenceDiagram\n${Array.from({ length: count }, (_, i) => `box Box${i}\nparticipant A${i}\nend`).join("\n")}`,
      125,
      126,
    ],
    [
      "sequence message edges",
      (count: number) =>
        `sequenceDiagram\n${Array.from({ length: count }, () => "A->>B: hello").join("\n")}`,
      250,
      251,
    ],
    [
      "ER relationship edges",
      (count: number) =>
        `erDiagram\n${Array.from({ length: count }, (_, i) => `A ||--o{ B : relation${i}`).join("\n")}`,
      250,
      251,
    ],
  ] as const)(
    "counts %s with the real Mermaid parser in the 250-item layout limit",
    async (_name, source, admitted, rejected) => {
      expect((await admitsInSandbox(source(admitted))).admitted).toBe(true);
      expect((await admitsInSandbox(source(rejected))).admitted).toBe(false);
    },
  );

  it.each([
    [
      "XY categories plus series and numeric axis ticks",
      (count: number) =>
        `{ type: "xychart", db: { getXYChartData: () => ({ xAxis: { type: "band", title: "", categories: Array.from({ length: ${count} }, (_, i) => "C" + i) }, yAxis: { type: "linear", title: "", min: 1, max: 1 }, plots: [{ type: "bar", title: "", data: Array.from({ length: ${count} }, (_, i) => ["C" + i, 1]) }] }) } }`,
      248,
      249,
    ],
    [
      "XY aggregate original point labels across truncated series",
      (count: number) =>
        `{ type: "xychart", db: { getXYChartData: () => ({ xAxis: { type: "band", title: "", categories: ["Only"] }, yAxis: { type: "linear", title: "", min: 0, max: 1 }, plots: [{ type: "line", title: "", data: [["Only", 1]], pointLabels: Array.from({ length: Math.floor(${count} / 2) }, (_, i) => "First" + i) }, { type: "line", title: "", data: [["Only", 1]], pointLabels: Array.from({ length: ${count} - Math.floor(${count} / 2) }, (_, i) => "Second" + i) }] }) } }`,
      250,
      251,
    ],
    [
      "XY series plus both constant numeric axis ticks",
      (count: number) =>
        `{ type: "xychart", db: { getXYChartData: () => ({ xAxis: { type: "linear", title: "", min: 1, max: 1 }, yAxis: { type: "linear", title: "", min: 1, max: 1 }, plots: Array.from({ length: ${count} }, (_, i) => ({ type: "bar", title: "S" + i, data: [["1", 1]] })) }) } }`,
      248,
      249,
    ],
    [
      "XY category expansion across multiple series",
      (count: number) =>
        `{ type: "xychart", db: { getXYChartData: () => ({ xAxis: { type: "band", title: "", categories: Array.from({ length: ${count} }, (_, i) => "C" + i) }, yAxis: { type: "linear", title: "", min: 0, max: 1 }, plots: [{ type: "bar", title: "", data: Array.from({ length: ${count} }, (_, i) => ["C" + i, 1]) }, { type: "line", title: "", data: Array.from({ length: ${count} }, (_, i) => ["C" + i, 1]) }] }) } }`,
      125,
      126,
    ],
    [
      "XY original point labels retained after numeric data truncation",
      (count: number) =>
        `{ type: "xychart", db: { getXYChartData: () => ({ xAxis: { type: "band", title: "", categories: ["Only"] }, yAxis: { type: "linear", title: "", min: 0, max: 1 }, plots: [{ type: "line", title: "", data: [["Only", 1]], pointLabels: Array.from({ length: ${count} }, (_, i) => "Label" + i) }] }) } }`,
      250,
      251,
    ],
  ] as const)(
    "counts %s in the 250-item chart limits",
    async (_name, makeSynthetic, admitted, rejected) => {
      expect(
        (
          await admitsInSandbox("xychart-beta\nbar [1]", {
            syntheticDiagram: makeSynthetic(admitted),
          })
        ).admitted,
      ).toBe(true);
      expect(
        (
          await admitsInSandbox("xychart-beta\nbar [1]", {
            syntheticDiagram: makeSynthetic(rejected),
          })
        ).admitted,
      ).toBe(false);
    },
  );

  it.each([
    [
      "XY aggregate numeric plot points",
      (count: number) => `xychart\nline [${Array.from({ length: count }, () => "1").join(",")}]`,
      250,
      251,
    ],
    [
      "pie sections including those omitted from visible arcs",
      (count: number) =>
        `pie showData\n"Dominant" : 1000000\n${Array.from({ length: count - 1 }, (_, i) => `"Section${i}" : 1`).join("\n")}`,
      250,
      251,
    ],
  ] as const)(
    "counts %s with the real Mermaid parser in the 250-item chart limits",
    async (_name, source, admitted, rejected) => {
      expect((await admitsInSandbox(source(admitted))).admitted).toBe(true);
      expect((await admitsInSandbox(source(rejected))).admitted).toBe(false);
    },
  );

  it("retains bounded chart cases with constant axes, negative values, and zero slices", async () => {
    for (const source of [
      "xychart-beta\nbar [0]",
      "xychart horizontal\nx-axis 1 --> 3\ny-axis -3 --> 3\nline [-3,0,3]",
      'pie showData\n"Empty" : 0\n"Used" : 1',
    ]) {
      expect((await admitsInSandbox(source)).admitted).toBe(true);
    }
  });

  it.each([
    "gantt\nBuild :a, 2026-10-12, 1d",
    "gantt\ndateFormat YYYY-MM-DD\nsection Delivery\nBuild :done, a, 2026-10-12, 1d\nReview :active, b, after a, 2d\nPublish :crit, p, after b, 1d",
    "gantt\nBuild :2026-10-12, 1d\nReview :2d",
    "gantt\ndateFormat YYYY-MM-DD\nLeap day :a, 2028-02-29, 2028-03-01\nReview :b, after a, 1w",
    "gantt\nFirst :a, 2026-10-12, 2d\nSecond :b, 2026-10-12, 3d\nJoin :c, after a b, 1d",
    "gantt\ndateFormat YYYY-MM-DD\ninclusiveEndDates\nBuild :a, 2026-10-12, 2026-10-13",
    "gantt\nFuture :later, 2026-10-15, 1d\nBuild :a, 2026-10-12, until later",
    "gantt\nweekday monday\ntickInterval 1week\ntodayMarker off\nBuild :a, 2026-10-12, 14d",
    "gantt\nBuild :a, 2026-10-12, 1h\nReview :b, after a, 1m\nPublish :c, after b, 1ms",
    "gantt\ndateFormat x\nStart :0, 1s\nJoin :1000, 50ms",
    "gantt\ndateFormat X\nStart :done, a, 1700000000.001, 500ms\nJoin :b, after a, 1s",
    // The parser's title sanitizer needs a browser DOM. Chromium exercises
    // both complete sources, including the actual titles and bar alignment.
    GANTT_SECONDS.replace(/^\s*title .*$/m, ""),
    GANTT_SCHEDULE.replace(/^\s*title .*$/m, ""),
  ])("admits ordinary Gantt schedule: %s", async (source) => {
    expect((await admitsInSandbox(source)).admitted).toBe(true);
  });

  it.each([
    ["Gantt without tasks", "gantt\ntitle Empty schedule"],
    [
      "Gantt milestone requiring stripped CSS transforms",
      "gantt\nBuild :a, 2026-10-12, 1d\nPublish :milestone, p, after a, 0d",
    ],
    ["Gantt invalid calendar date", "gantt\nBuild :a, 2026-02-29, 1d"],
    ["Gantt invalid month", "gantt\nBuild :a, 2026-13-01, 1d"],
    [
      "Gantt reversed explicit end",
      "gantt\ndateFormat YYYY-MM-DD\nBuild :a, 2026-10-12, 2026-10-11",
    ],
    ["Gantt negative duration", "gantt\nBuild :a, 2026-10-12, -1d"],
    ["Gantt unbounded duration", "gantt\nBuild :a, 2026-10-12, 999999999d"],
    ["Gantt unbounded domain", "gantt\ndateFormat YYYY-MM-DD\nBuild :a, 2026-10-12, 2040-10-12"],
    ["Gantt duplicate identity", "gantt\nFirst :a, 2026-10-12, 1d\nSecond :a, after a, 1d"],
    ["Gantt repeated status tags", "gantt\nBuild :active, active, a, 2026-10-12, 1d"],
    ["Gantt prototype identity", "gantt\nBuild :__proto__, 2026-10-12, 1d"],
    ["Gantt prototype section", "gantt\nsection constructor\nBuild :a, 2026-10-12, 1d"],
    [
      "Gantt reordered numeric categories",
      "gantt\nsection 2\nFirst :a, 2026-10-12, 1d\nsection 1\nSecond :b, after a, 1d",
    ],
    ["Gantt unsupported date format", "gantt\ndateFormat MM/DD/YYYY\nBuild :a, 10/12/2026, 1d"],
    ["Gantt unsafe top axis", "gantt\ntopAxis\nBuild :a, 2026-10-12, 1d"],
    [
      "Gantt unbounded native week filter",
      "gantt\ntickInterval 999999999week\nBuild :a, 2026-10-12, 1d",
    ],
    ["Gantt missing predecessor", "gantt\nBuild :a, after missing, 1d"],
    ["Gantt self dependency", "gantt\nBuild :a, after a, 1d"],
    ["Gantt dependency cycle", "gantt\nFirst :a, after b, 1d\nSecond :b, after a, 1d"],
    ["Gantt missing until task", "gantt\nBuild :a, 2026-10-12, until missing"],
    [
      "Gantt exclusion loop",
      "gantt\nexcludes monday,tuesday,wednesday,thursday,friday,saturday,sunday\nBuild :a, 2026-10-12, 1d",
    ],
    [
      "Gantt excessive millisecond ticks",
      "gantt\ntickInterval 1millisecond\nBuild :a, 2026-10-12, 1d",
    ],
    ["Gantt zero tick interval", "gantt\ntickInterval 0day\nBuild :a, 2026-10-12, 1d"],
    [
      "Gantt resource-bearing marker CSS",
      "gantt\ntodayMarker stroke:url(https://example.invalid/x)\nBuild :a, 2026-10-12, 1d",
    ],
  ])("rejects %s without invoking Gantt layout", async (_name, source) => {
    expect((await admitsInSandbox(source)).admitted).toBe(false);
  });

  it("counts all Gantt task, section and dependency work before rendering", async () => {
    const tasks = Array.from(
      { length: 251 },
      (_, index) => `Task${index} :t${index}, 2026-10-12, 1d`,
    );
    expect((await admitsInSandbox(`gantt\n${tasks.join("\n")}`)).admitted).toBe(false);

    const sections = Array.from({ length: 251 }, (_, index) => `section Section${index}`);
    expect(
      (await admitsInSandbox(`gantt\n${sections.join("\n")}\nBuild :a, 2026-10-12, 1d`)).admitted,
    ).toBe(false);

    const roots = Array.from(
      { length: 12 },
      (_, index) => `Root${index} :r${index}, 2026-10-12, 1d`,
    );
    const predecessors = Array.from({ length: 12 }, (_, index) => `r${index}`).join(" ");
    const joins = Array.from(
      { length: 21 },
      (_, index) => `Join${index} :j${index}, after ${predecessors}, 1d`,
    );
    expect(
      (await admitsInSandbox(`gantt\n${roots.concat(joins.slice(0, 20)).join("\n")}`)).admitted,
    ).toBe(true);
    expect((await admitsInSandbox(`gantt\n${roots.concat(joins).join("\n")}`)).admitted).toBe(
      false,
    );

    const dense = Array.from(
      { length: 245 },
      (_, index) => `Task${index} :t${index}, 2026-10-12, 10d`,
    );
    expect((await admitsInSandbox(`gantt\n${dense.slice(0, 230).join("\n")}`)).admitted).toBe(true);
    expect((await admitsInSandbox(`gantt\n${dense.join("\n")}`)).admitted).toBe(false);
  });

  it("rejects dangerous Gantt inputs before invoking the native resolving accessor", async () => {
    for (const source of [
      "gantt\ndateFormat X\nStart :0, 1s\nFar away :400000000, 1s",
      "gantt\ndateFormat X\ntickInterval 1second\nStart :0, 300s",
      "gantt\ndateFormat X\nStart :0.0001, 1s",
      "gantt\ndateFormat X\nStart :253402300800, 1s",
      "gantt\ndateFormat x\nStart :9007199254740993, 1s",
      "gantt\ndateFormat x\nStart :1e10, 1s",
      "gantt\ndateFormat X\nStart :0, 2026-01-01",
      "gantt\ndateFormat X\nStart :2026-01-01, 1s",
      "gantt\nStart :100, 1s",
      "gantt\nexcludes monday,tuesday,wednesday,thursday,friday,saturday,sunday\nBuild :a, 2026-10-12, 1d",
      "gantt\ntickInterval 1millisecond\nBuild :a, 2026-10-12, 1d",
      "gantt\nBuild :a, 2026-02-29, 1d",
      "gantt\nFirst :a, after b, 1d\nSecond :b, after a, 1d",
    ]) {
      const result = await admitsInSandbox(source, { spyGetTasks: true });
      expect(result.admitted).toBe(false);
      expect(result.getTasksCalls).toBe(0);
    }
    const safe = await admitsInSandbox("gantt\nBuild :a, 2026-10-12, 1d", { spyGetTasks: true });
    expect(safe.admitted).toBe(true);
    expect(safe.getTasksCalls).toBe(1);
  });

  it.each([
    ["task list as a map", "diagram.db.getTasks = () => new Map();"],
    ["sparse task list", "diagram.db.getTasks = () => new Array(1);"],
    ["section list as a set", "diagram.db.getSections = () => new Set(['Build']);"],
    ["sparse section list", "diagram.db.getSections = () => new Array(1);"],
    ["foreign section label", "diagram.db.getSections = () => [1];"],
    ["changed date format", "diagram.db.getDateFormat = () => 'MM/DD/YYYY';"],
    ["missing raw task identity", "diagram.db.findTaskById = () => undefined;"],
    [
      "replaced resolved task identity",
      "const tasks = diagram.db.getTasks.bind(diagram.db); diagram.db.getTasks = () => tasks().map((task) => ({ ...task }));",
    ],
    [
      "nonfinite resolved end date",
      "const tasks = diagram.db.getTasks.bind(diagram.db); diagram.db.getTasks = () => { const rows = tasks(); rows[0].endTime = new Date(NaN); return rows; };",
    ],
    [
      "resolved dates inconsistent with the admitted dependencies",
      "const tasks = diagram.db.getTasks.bind(diagram.db); diagram.db.getTasks = () => { const rows = tasks(); rows[0].endTime = new Date(rows[0].endTime.getTime() + 1); return rows; };",
    ],
  ])("rejects unfamiliar Gantt parsed contracts: %s", async (_name, parsedMutation) => {
    const source = "gantt\ndateFormat YYYY-MM-DD\nsection Build\nCompile :a, 2026-10-12, 1d";
    expect((await admitsInSandbox(source, { parsedMutation })).admitted).toBe(false);
  });

  it.each([
    ["XY without a plot", "xychart-beta"],
    ["XY missing category values", "xychart-beta\nx-axis [First,Second]\nbar [1]"],
    [
      "XY category replacement after plot parsing",
      "xychart-beta\nx-axis [First,Second]\nbar [1,2]\nx-axis [Other,Last]",
    ],
    [
      "XY numeric range replacement after plot parsing",
      "xychart-beta\nx-axis 1 --> 2\nline [1,2]\nx-axis 1 --> 1",
    ],
    [
      "XY narrow range with a finite huge outlier",
      `xychart-beta\ny-axis 0 --> 1\nbar [${"1" + "0".repeat(308)}]`,
    ],
    ["XY nonfinite parsed value", `xychart-beta\nbar [${"9".repeat(400)}]`],
    [
      "XY finite endpoints with an overflowing axis span",
      `xychart-beta\ny-axis -${"1" + "0".repeat(308)} --> ${"1" + "0".repeat(308)}\nbar [0]`,
    ],
    [
      "XY reciprocal tick increment overflow",
      `xychart-beta\ny-axis 0 --> 0.${"0".repeat(310)}1\nbar [0]`,
    ],
    [
      "XY subnormal tick-step underflow",
      `xychart-beta\ny-axis 0 --> 0.${"0".repeat(322)}1\nbar [0]`,
    ],
    ["pie without sections", "pie showData"],
    ["pie without a positive total", 'pie\n"First" : 0\n"Second" : 0'],
    ["pie negative value", 'pie\n"Negative" : -1'],
    ["pie nonfinite parsed value", `pie\n"Overflow" : ${"9".repeat(400)}`],
    [
      "pie finite values with an overflowing total",
      `pie\n"First" : ${"1" + "0".repeat(308)}\n"Second" : ${"1" + "0".repeat(308)}`,
    ],
    ["pie tiny total with an infinite angular multiplier", `pie\n"Tiny" : 0.${"0".repeat(310)}1`],
  ])("rejects %s before invoking chart layout", async (_name, source) => {
    expect(() => admitMermaidSource(source)).not.toThrow();
    expect((await admitsInSandbox(source)).admitted).toBe(false);
  });

  it.each([
    [
      "pie sections as a plain object",
      'pie\n"Slice" : 1',
      "diagram.db.getSections = () => ({ Slice: 1 });",
    ],
    [
      "pie labels with a foreign type",
      'pie\n"Slice" : 1',
      "diagram.db.getSections = () => new Map([[1, 1]]);",
    ],
    [
      "pie values with a foreign type",
      'pie\n"Slice" : 1',
      'diagram.db.getSections = () => new Map([["Slice", "1"]]);',
    ],
    ["XY chart data as an array", "xychart-beta\nbar [1]", "diagram.db.getXYChartData = () => [];"],
    [
      "XY unknown axis kind",
      "xychart-beta\nbar [1]",
      'diagram.db.getXYChartData().xAxis = { type: "log", title: "", min: 1, max: 1 };',
    ],
    [
      "XY categorical Y axis",
      "xychart-beta\nbar [1]",
      'diagram.db.getXYChartData().yAxis = { type: "band", title: "", categories: ["Only"] };',
    ],
    [
      "XY plots as a map",
      "xychart-beta\nbar [1]",
      "diagram.db.getXYChartData().plots = new Map();",
    ],
    [
      "XY unknown plot kind",
      "xychart-beta\nbar [1]",
      'diagram.db.getXYChartData().plots[0].type = "scatter";',
    ],
    [
      "XY point data as an object",
      "xychart-beta\nbar [1]",
      'diagram.db.getXYChartData().plots[0].data = { "1": 1 };',
    ],
    [
      "XY tuple with extra fields",
      "xychart-beta\nbar [1]",
      'diagram.db.getXYChartData().plots[0].data = [["1", 1, 2]];',
    ],
    [
      "XY numeric tuple key",
      "xychart-beta\nbar [1]",
      "diagram.db.getXYChartData().plots[0].data = [[1, 1]];",
    ],
    [
      "XY foreign point labels",
      "xychart-beta\nline [1]",
      "diagram.db.getXYChartData().plots[0].pointLabels = [1];",
    ],
    [
      "XY sparse point labels",
      "xychart-beta\nline [1]",
      "diagram.db.getXYChartData().plots[0].pointLabels = new Array(1);",
    ],
    [
      "XY sparse categories",
      "xychart-beta\nbar [1]",
      'diagram.db.getXYChartData().xAxis = { type: "band", title: "", categories: ["1", ,] };',
    ],
  ])("rejects unfamiliar chart parsed contracts: %s", async (_name, source, parsedMutation) => {
    expect((await admitsInSandbox(source, { parsedMutation })).admitted).toBe(false);
  });
});

describe("Mermaid family parsed-DB mutations and allocation guards (Node)", () => {
  it.each([
    {
      family: "info",
      type: "info",
      source: "info",
      validDb: `{ getVersion: () => "12.0.0" }`,
      mutate: `db.getVersion = () => "13.0.0";`,
    },
    {
      family: "journey",
      type: "journey",
      source: "journey\nTask: 5: User",
      validDb: `{ getTasks: () => [{ task: "Task", section: "S", type: "S", score: 5, people: ["User"] }], getSections: () => ["S"], getActors: () => ["User"] }`,
      mutate: `db.getTasks = () => null;`,
    },
    {
      family: "quadrantChart",
      type: "quadrantChart",
      source: "quadrantChart",
      validDb: `(() => {
        const lbl = { text: "L", x: 10, y: 10, fontSize: 12, rotation: 0 };
        return { getQuadrantData: () => ({ points: [{ x: 10, y: 10, radius: 5, text: lbl }], quadrants: Array.from({ length: 4 }, () => ({ x: 0, y: 0, width: 100, height: 100, text: lbl })), axisLabels: [], borderLines: [] }) };
      })()`,
      mutate: `const orig = db.getQuadrantData; db.getQuadrantData = () => { const v = orig(); v.points[0].x = Infinity; return v; };`,
    },
    {
      family: "requirementDiagram",
      type: "requirement",
      source: "requirementDiagram",
      validDb: `{ getRequirements: () => new Map([["r", { name: "r", type: "Requirement", requirementId: "R1", text: "t", risk: "Low", verifyMethod: "Test", cssStyles: [], classes: [] }]]), getElements: () => new Map(), getRelationships: () => [], getClasses: () => new Map() }`,
      mutate: `db.getRequirements = () => [];`,
    },
    {
      family: "gitGraph",
      type: "gitGraph",
      source: "gitGraph",
      validDb: `{ getCommits: () => new Map([["c0", { id: "c0", seq: 0, type: 0, branch: "main", message: "m", tags: [], parents: [] }]]), getBranches: () => new Map([["main", "c0"]]), getDirection: () => "LR", getOptions: () => ({}) }`,
      mutate: `const orig = db.getCommits; db.getCommits = () => { const m = orig(); m.get("c0").seq = NaN; return m; };`,
    },
    {
      family: "timeline",
      type: "timeline",
      source: "timeline",
      validDb: `{ getTasks: () => [{ id: 1, task: "T", section: "S", type: "S", score: 0, events: ["E"] }], getSections: () => ["S"] }`,
      mutate: `db.getTasks = () => [undefined];`,
    },
    {
      family: "sankey-beta",
      type: "sankey",
      source: "sankey-beta",
      validDb: `(() => { const a = { ID: "A" }, b = { ID: "B" }; return { getNodes: () => [a, b], getLinks: () => [{ source: a, target: b, value: 1 }] }; })()`,
      mutate: `const orig = db.getLinks; db.getLinks = () => { const l = orig(); l[0].value = Infinity; return l; };`,
    },
    {
      family: "block-beta",
      type: "block",
      source: "block-beta",
      validDb: `(() => { const b = { id: "a", type: "square", label: "A", widthInColumns: 1 }; return { getBlocksFlat: () => [b], getBlocks: () => [b], getEdges: () => [], getBlock: () => b, getClasses: () => new Map() }; })()`,
      mutate: `const orig = db.getBlocksFlat; db.getBlocksFlat = () => { const v = orig(); v[0].widthInColumns = 1000000000; return v; };`,
    },
    {
      family: "packet",
      type: "packet",
      source: "packet",
      validDb: `{ getPacket: () => [[{ start: 0, end: 7, bits: 8, label: "V" }]] }`,
      mutate: `const orig = db.getPacket; db.getPacket = () => { const v = orig(); v[0][0].bits = NaN; return v; };`,
    },
    {
      family: "kanban",
      type: "kanban",
      source: "kanban",
      validDb: `{ getData: () => ({ nodes: [{ id: "s", label: "S", isGroup: true, shape: "kanbanSection", level: 1 }], edges: [] }), getSections: () => [{ id: "s" }] }`,
      mutate: `const orig = db.getData; db.getData = () => { const v = orig(); v.nodes[0].label = {}; return v; };`,
    },
    {
      family: "radar-beta",
      type: "radar",
      source: "radar-beta",
      validDb: `{ getAxes: () => ["a", "b", "c"].map((n) => ({ name: n, label: n })), getCurves: () => [{ name: "c", label: "C", entries: [1, 2, 3] }], getOptions: () => ({ min: 0, max: 10, ticks: 5, showLegend: true, graticule: "polygon" }) }`,
      mutate: `const orig = db.getCurves; db.getCurves = () => { const v = orig(); v[0].entries[0] = Infinity; return v; };`,
    },
    {
      family: "treemap-beta",
      type: "treemap",
      source: "treemap-beta",
      validDb: `(() => { const leaf = { name: "L", value: 1 }; const root = { name: "R", children: [leaf] }; return { getNodes: () => [root, leaf], getRoot: () => root, getClasses: () => new Map() }; })()`,
      mutate: `const orig = db.getRoot; db.getRoot = () => { const r = orig(); r.children = [r]; return r; };`,
    },
    {
      family: "mindmap",
      type: "mindmap",
      source: "mindmap",
      validDb: `{ getMindmap: () => ({ id: 0, nodeId: "r", descr: "R", type: 0, level: 0, children: [] }) }`,
      mutate: `const orig = db.getMindmap; db.getMindmap = () => { const m = orig(); m.children = [m]; return m; };`,
    },
    {
      family: "architecture-beta",
      type: "architecture",
      source: "architecture-beta",
      validDb: `{ getNodes: () => [{ id: "app", type: "service", icon: "server", edges: [] }], getGroups: () => [], getEdges: () => [], getLayoutHints: () => [] }`,
      mutate: `const orig = db.getNodes; db.getNodes = () => { const v = orig(); v[0].icon = "external:unqualified"; return v; };`,
    },
    {
      family: "C4Context",
      type: "c4",
      source: "C4Context",
      validDb: `{ getC4ShapeArray: () => [{ alias: "app", label: { text: "App" }, parentBoundary: "" }], getBoundaries: () => [], getRels: () => [], getC4ShapeInRow: () => 4, getC4BoundaryInRow: () => 2 }`,
      mutate: `const orig = db.getC4ShapeArray; db.getC4ShapeArray = () => { const v = orig(); v[0].label = { text: {} }; return v; };`,
    },
    {
      family: "swimlane-beta",
      type: "swimlane",
      source: "swimlane-beta LR",
      validDb: `{ getData: () => ({ nodes: [{ id: "a", label: "A" }], edges: [] }) }`,
      mutate: `const orig = db.getData; db.getData = () => { const v = orig(); v.nodes[0].parentId = v.nodes[0].id; return v; };`,
    },
    {
      family: "agentflow-beta",
      type: "agentflow",
      source: "agentflow-beta LR",
      validDb: `{ getVertices: () => new Map([["a", { id: "a" }]]), getSubGraphs: () => [], getEdges: () => [], getData: () => ({ nodes: [{ id: "a" }], edges: [] }) }`,
      mutate: `const orig = db.getVertices; db.getVertices = () => { const v = orig(); v.values().next().value.img = "https://example.invalid/hidden"; return v; };`,
    },
    {
      family: "usecase-beta",
      type: "usecase",
      source: "usecase-beta",
      validDb: `{ getActors: () => new Map([["a", { id: "a", type: "normal" }]]), getUseCases: () => new Map(), getSystemBoundaries: () => new Map(), getNotes: () => new Map(), getJsonNodes: () => new Map(), getRelationships: () => [], getData: () => ({ nodes: [{ id: "a" }], edges: [] }) }`,
      mutate: `db.getJsonNodes = () => new Map([["hidden", {}]]);`,
    },
    {
      family: "eventmodeling",
      type: "eventmodeling",
      source: "eventmodeling\ntf 01 ui Task",
      validDb: `{ getState: () => ({ boxes: [{ text: "Task", r: 0, x: 0, y: 0, index: 0, dimension: { width: 80, height: 80 } }], swimlanes: {}, relations: [] }) }`,
      mutate: `const orig = db.getState; db.getState = () => { const v = orig(); v.boxes[0].x = Infinity; return v; };`,
    },
    {
      family: "venn-beta",
      type: "venn",
      source: "venn-beta",
      validDb: `{ getSubsetData: () => [{ sets: ["A"], size: 10 }], getTextData: () => [], getStyleData: () => [] }`,
      mutate: `const orig = db.getSubsetData; db.getSubsetData = () => { const v = orig(); v[0].size = Infinity; return v; };`,
    },
    {
      family: "ishikawa-beta",
      type: "ishikawa",
      source: "ishikawa-beta",
      validDb: `{ getRoot: () => ({ text: "Effect", children: [] }) }`,
      mutate: `const orig = db.getRoot; db.getRoot = () => { const v = orig(); v.children = [v]; return v; };`,
    },
    {
      family: "wardley-beta",
      type: "wardley",
      source: "wardley-beta",
      validDb: `{ getWardleyData: () => ({ nodes: [{ id: "a", label: "A", x: 50, y: 80 }], links: [], trends: [], pipelines: [], annotations: [], notes: [], accelerators: [], deaccelerators: [], axes: {} }) }`,
      mutate: `const orig = db.getWardleyData; db.getWardleyData = () => { const v = orig(); v.nodes[0].x = Infinity; return v; };`,
    },
    {
      family: "cynefin-beta",
      type: "cynefin",
      source: "cynefin-beta",
      validDb: `{ getDomains: () => new Map([["clear", { name: "clear", items: [{ label: "Known" }] }]]), getTransitions: () => [] }`,
      mutate: `db.getDomains = () => ({});`,
    },
    {
      family: "treeView-beta",
      type: "treeView",
      source: "treeView-beta",
      validDb: `{ getRoot: () => ({ id: 0, name: "/", nodeType: "directory", children: [] }), getCount: () => 1 }`,
      mutate: `db.getCount = () => NaN;`,
    },
    ...(["railroad", "railroadEbnf", "railroadAbnf", "railroadPeg"] as const).map((type) => ({
      family: type,
      type,
      source: "railroad-beta",
      validDb: `{ getRules: () => [{ name: "r", definition: { type: "terminal", value: "a" } }] }`,
      mutate: `const orig = db.getRules; db.getRules = () => { const v = orig(); v[0].definition = { type: "sequence", elements: [] }; v[0].definition.elements = [v[0].definition]; return v; };`,
    })),
  ])(
    "fails closed before layout for changed $family parsed data",
    async ({ type, source, validDb, mutate }) => {
      expect(
        (
          await admitsInSandbox(source, {
            syntheticDiagram: `{ type: ${JSON.stringify(type)}, db: ${validDb} }`,
          })
        ).admitted,
      ).toBe(true);
      expect(
        (
          await admitsInSandbox(source, {
            syntheticDiagram: `{ type: ${JSON.stringify(type)}, db: ${validDb} }`,
            parsedMutation: `const db = diagram.db; ${mutate}`,
          })
        ).admitted,
      ).toBe(false);
    },
  );

  it("refuses aggregate rank amplification in swimlane, agentflow, and usecase", () => {
    const realm = createFamilyAdmissionRealm();
    for (const [type, dbExpr, mutateExpr] of [
      [
        "swimlane",
        `{ getData: () => ({ nodes: [{ id: "a" }, { id: "b" }], edges: [{ start: "a", end: "b", minlen: 1 }, { start: "b", end: "a", minlen: 1 }] }) }`,
        `(db) => { const d = db.getData(); d.edges[0].minlen = 125; d.edges[1].minlen = 126; db.getData = () => d; }`,
      ],
      [
        "agentflow",
        `{ getVertices: () => new Map([["a", { id: "a" }], ["b", { id: "b" }]]), getSubGraphs: () => [], getEdges: () => [{ start: "a", end: "b" }, { start: "b", end: "a" }], getData: () => ({ nodes: [{ id: "a" }, { id: "b" }], edges: [{ start: "a", end: "b", minlen: 1 }, { start: "b", end: "a", minlen: 1 }] }) }`,
        `(db) => { const d = db.getData(); d.edges[0].minlen = 125; d.edges[1].minlen = 126; db.getData = () => d; }`,
      ],
      [
        "usecase",
        `{ getActors: () => new Map([["a", { id: "a", type: "normal" }]]), getUseCases: () => new Map([["b", { id: "b" }]]), getSystemBoundaries: () => new Map(), getNotes: () => new Map(), getJsonNodes: () => new Map(), getRelationships: () => [{ minlen: 1 }, { minlen: 1 }], getData: () => ({ nodes: [{ id: "a" }, { id: "b" }], edges: [{ start: "a", end: "b" }] }) }`,
        `(db) => { const r = db.getRelationships(); r[0].minlen = 125; r[1].minlen = 126; db.getRelationships = () => r; }`,
      ],
    ] as const) {
      const db = realm.runInRealm<Record<string, unknown>>(dbExpr);
      expect(realm.extendedSize(type, db, type)).toBeDefined();
      const mutate = realm.runInRealm<(value: unknown) => void>(mutateExpr);
      mutate(db);
      expect(() => realm.extendedSize(type, db, type)).toThrow();
    }
  });

  it("enforces family-specific 250-item, depth-64, and 8-circle bounds", () => {
    const realm = createFamilyAdmissionRealm();
    // Mindmap 64 vs 65 depth
    const mindmapDepth = (depth: number) =>
      realm.runInRealm<{ getMindmap: () => unknown }>(`(() => {
        let cur = { id: ${depth}, nodeId: "d${depth}", descr: "D", type: 0, level: ${depth}, children: [] };
        for (let i = ${depth} - 1; i >= 0; i--) cur = { id: i, nodeId: "d" + i, descr: "D", type: 0, level: i, children: [cur] };
        return { getMindmap: () => cur };
      })()`);
    expect(realm.extendedSize("mindmap", mindmapDepth(64), "mindmap")).toEqual([65, 64]);
    expect(() => realm.extendedSize("mindmap", mindmapDepth(65), "mindmap")).toThrow();

    // Venn 8 vs 9 single circles
    const vennCircles = (count: number) =>
      realm.runInRealm<{ getSubsetData: () => unknown }>(
        `{ getSubsetData: () => Array.from({ length: ${count} }, (_, i) => ({ sets: ["C" + i], size: 1 })), getTextData: () => [], getStyleData: () => [] }`,
      );
    expect(realm.extendedSize("venn", vennCircles(8), "venn-beta")).toEqual([8, 8]);
    expect(() => realm.extendedSize("venn", vennCircles(9), "venn-beta")).toThrow();

    // Sankey 250 vs 251 nodes along a directed path
    const sankeyPath = (count: number) =>
      realm.runInRealm<unknown>(`(() => {
        const nodes = Array.from({ length: ${count} }, (_, i) => ({ ID: "N" + i }));
        const links = Array.from({ length: ${count} - 1 }, (_, i) => ({ source: nodes[i], target: nodes[i + 1], value: 1 }));
        return { getNodes: () => nodes, getLinks: () => links };
      })()`);
    expect(realm.familySize("sankey", sankeyPath(250))).toEqual([250, 249]);
    expect(() => realm.familySize("sankey", sankeyPath(251))).toThrow();

    // Requirement 250 vs 251 declarations
    const requirements = (count: number) =>
      realm.runInRealm<unknown>(
        `{ getRequirements: () => new Map(Array.from({ length: ${count} }, (_, i) => ["R" + i, { name: "R" + i, type: "Requirement", requirementId: "R" + i, text: "T", risk: "Low", verifyMethod: "Test", cssStyles: [], classes: [] }])), getElements: () => new Map(), getRelationships: () => [], getClasses: () => new Map() }`,
      );
    expect(realm.familySize("requirement", requirements(250))).toEqual([250, 0]);
    expect(() => realm.familySize("requirement", requirements(251))).toThrow();
  });

  it("enforces allocation preflight and style resource guards before parsing", async () => {
    const realm = createFamilyAdmissionRealm();
    // Event modeling inline brace whitespace preservation
    const emDb = realm.runInRealm<unknown>(
      `{ getState: () => ({ boxes: [{ text: "Task", r: 0, x: 0, y: 0, index: 0, dimension: { width: 80, height: 80 } }], swimlanes: { ui: { label: "UI", r: 0, y: 0, height: 80, maxHeight: 80, index: 0 } }, relations: [] }) }`,
    );
    expect(
      realm.extendedSize("eventmodeling", emDb, "eventmodeling\ntf 01 ui Task { title: string }"),
    ).toEqual([2, 0]);
    expect(() =>
      realm.extendedSize("eventmodeling", emDb, "eventmodeling\ntf 01 ui Task {title:string}"),
    ).toThrow();

    // Block external style url()
    expect(() =>
      realm.familySize(
        "block",
        realm.runInRealm<unknown>(
          `(() => { const b = { id: "A", type: "square", label: "Item", styles: ['fill:url("https://example.invalid/paint")'] }; return { getBlocksFlat: () => [b], getBlocks: () => [b], getEdges: () => [], getBlock: () => b, getClasses: () => new Map() }; })()`,
        ),
      ),
    ).toThrow();

    // Packet zero-length and reversed fields
    expect(() =>
      realm.familySize(
        "packet",
        realm.runInRealm<unknown>(
          `{ getPacket: () => [[{ start: 0, end: 0, bits: 0, label: "E" }]] }`,
        ),
      ),
    ).toThrow();
    expect(() =>
      realm.familySize(
        "packet",
        realm.runInRealm<unknown>(
          `{ getPacket: () => [[{ start: 8, end: 3, bits: 1, label: "R" }]] }`,
        ),
      ),
    ).toThrow();

    // Pre-parser allocation fence: packet & block-beta huge inputs must fail BEFORE getDiagramFromText
    for (const header of ["packet", "packet-beta"] as const) {
      for (const syntax of ["relative", "absolute"] as const) {
        for (const position of ["first-header-line", "later-line"] as const) {
          const prefix =
            position === "later-line"
              ? syntax === "relative"
                ? '+8: "First"\n'
                : '0-7: "First"\n'
              : "";
          const huge =
            syntax === "relative"
              ? '+1000000000: "Huge field"'
              : `${position === "later-line" ? 8 : 0}-1000000000: "Huge field"`;
          const source = `${header} ${prefix}${huge}`;
          const res = await admitsInSandbox(source, { spyParserCalls: true });
          expect(res.admitted).toBe(false);
          expect(res.parserCalls).toBe(0);
        }
      }
    }

    for (const allocating of [
      "block-beta\nspace:1000000000",
      "block-beta\ncolumns 1000000000\nA[Item]",
      "block-beta\nA[Item]:1000000000",
      "block-beta\nspace:250\nspace:250",
    ]) {
      const res = await admitsInSandbox(allocating, { spyParserCalls: true });
      expect(res.admitted).toBe(false);
      expect(res.parserCalls).toBe(0);
    }
  });
});
