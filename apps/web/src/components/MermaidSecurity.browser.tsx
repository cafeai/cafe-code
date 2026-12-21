import { afterEach, describe, expect, it } from "vitest";

import { MERMAID_FAILURE, MAX_MERMAID_SVG_BYTES } from "../lib/mermaid/policy";
import { createMermaidSandboxDocument } from "../lib/mermaid/sandboxDocument";
import { sanitizeMermaidSvg } from "../lib/mermaid/sanitizeSvg";
import {
  instrumentMermaidProbeBootstrap,
  mermaidProbePhaseScript,
  readMermaidProbeSentinel,
  runMermaidProbe,
} from "./mermaidProbe.test.fixture";

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

function svgDocument(contents: string, attributes = ""): string {
  return `<svg xmlns="${SVG_NAMESPACE}" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 100 60" ${attributes}>${contents}</svg>`;
}

async function admitsParsedGraph(
  source: string,
  parsedMutation = "",
  signal?: AbortSignal,
): Promise<boolean> {
  const assertActive = () => {
    if (signal?.aborted) throw new Error("Graph admission probe fixture retired");
  };
  assertActive();
  const nonce = crypto.randomUUID();
  const id = crypto.randomUUID();
  // Execute the real pinned parser and production admission code. Replacing
  // only the final layout call gives a direct admission signal without asking
  // every boundary fixture to perform an expensive 250-node graph layout.
  const admittedSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1" />';
  // These mutation bodies are fixed, test-authored code used only to model a
  // future renderer changing its parsed database contract. They execute in the
  // same opaque sandbox as the parser; provider source never becomes script.
  // Tiny freezes mermaidAPI, so replace its reference with a test-only copy
  // rather than silently attempting to overwrite a frozen method.
  // Observe every native parse, including baseline admission, on the exact
  // invocation's one-use port. These finite breadcrumbs neither copy source
  // or parser errors nor renew the original fixed ten-second allowance.
  const parsedOverride = `const getDiagram = mermaid.mermaidAPI.getDiagramFromText.bind(mermaid.mermaidAPI);
       mermaid.mermaidAPI = {
         ...mermaid.mermaidAPI,
         getDiagramFromText: async (source) => {
           probePhase('parser-entered');
           const diagram = await getDiagram(source);
           probePhase('parser-returned');
           ${parsedMutation}
           return diagram;
         }
       };`;
  const instrumentedDocument = createMermaidSandboxDocument(nonce).replace(
    "</script></body>",
    `</script><script nonce="${nonce}">
     const nativePostMessage = MessagePort.prototype.postMessage;
     ${mermaidProbePhaseScript(id)}
     mermaid.render = async () => {
       probePhase('render-entered');
       probePhase('render-returned');
       return { svg: ${JSON.stringify(admittedSvg)} };
     };${parsedOverride}</script></body>`,
  );
  // The same isolated transport used by the family probes retires all exact
  // callbacks/ports, rejects late replies even before timer delivery, and
  // accepts a negative result only for the production { id, failed: true }
  // shape. Malformed replies must fail qualification, never count as refusal.
  const documentSource = instrumentMermaidProbeBootstrap(instrumentedDocument, nonce, id);
  // Document construction is inert but synchronous. Do not append a new owner
  // if this exact test was retired before the continuation enters transport.
  assertActive();
  return runMermaidProbe({
    id,
    documentSource,
    source,
    theme: "dark",
    kind: "Graph admission probe",
    invocation: parsedMutation ? "mutation" : "baseline",
    // Observe the exact engine/receiver/override startup without changing this
    // graph probe's original load gate or renewing its absolute allowance.
    // An expired port message is rejected before its phase is decoded, so a
    // missing parser breadcrumb alone cannot establish that parsing never ran.
    bootstrapObservation: { nonce, admitSourceOnReady: false },
    ...(signal ? { signal } : {}),
    readResult: (data) => readMermaidProbeSentinel(data, [], admittedSvg),
  });
}

afterEach(() => {
  for (const frame of document.querySelectorAll("iframe[data-mermaid-security-fixture]")) {
    frame.remove();
  }
});

describe("Mermaid SVG security boundary", () => {
  it("removes active content, external references, and event handlers before image creation", () => {
    const result = sanitizeMermaidSvg(
      svgDocument(
        `<title>Safe title</title><desc>Safe description</desc>
        <script>window.__mermaidExecuted = true</script>
        <foreignObject><div xmlns="http://www.w3.org/1999/xhtml"><img src="https://example.invalid/tracker" onerror="alert(1)" /></div></foreignObject>
        <image href="https://example.invalid/image" width="10" height="10" />
        <use xlink:href="https://example.invalid/remote.svg#x" />
        <a href="javascript:alert(1)"><text x="5" y="10">Plain label</text></a>
        <animate attributeName="href" values="javascript:alert(1)" />
        <set attributeName="onload" to="alert(1)" />
        <rect width="30" height="20" onclick="alert(1)" onload="alert(1)" data-secret="x" />`,
        'onload="alert(1)" xml:base="https://example.invalid/"',
      ),
    );
    const parsed = new DOMParser().parseFromString(result.svg, "image/svg+xml");
    expect(
      parsed.querySelector("script,foreignObject,image,use,a,animate,set,iframe,img"),
    ).toBeNull();
    for (const element of parsed.querySelectorAll("*")) {
      for (const attribute of element.attributes) {
        expect(attribute.name).not.toMatch(/^(?:on|href$|xlink:|xml:base$|data-)/i);
      }
    }
    expect(result.svg).not.toContain("example.invalid");
    expect(result.svg).not.toContain("javascript:");
    expect(result.title).toBe("Safe title. Safe description");
    expect(result.width).toBe(100);
    expect(result.height).toBe(60);
  });

  it.each([
    '.node { fill: url("https://example.invalid/tracker"); }',
    '.node { fill: url("data:image/svg+xml,evil"); }',
    '.node { fill: u\\72l("https://example.invalid/tracker"); }',
    '.node { fill: u/**/rl("https://example.invalid/tracker"); }',
    '@import "https://example.invalid/style";',
    '.node { background-image: image-set("https://example.invalid/tracker" 1x); }',
    ".node { width: expression(alert(1)); }",
  ])("rejects resource-bearing or disguised generated CSS %s", (css) => {
    expect(() => sanitizeMermaidSvg(svgDocument(`<style>${css}</style><rect />`))).toThrow(
      MERMAID_FAILURE,
    );
  });

  it("rejects hostile presentation attributes and preserves same-image marker references", () => {
    expect(() =>
      sanitizeMermaidSvg(
        svgDocument('<path d="M0 0 L1 1" fill="url(https://example.invalid/x)" />'),
      ),
    ).toThrow(MERMAID_FAILURE);

    const result = sanitizeMermaidSvg(
      svgDocument(
        '<defs><marker id="arrow" viewBox="0 0 10 10"><path d="M0 0 L10 5 L0 10 Z" /></marker></defs><style>.edge { marker-end: url(#arrow); }</style><path class="edge" d="M0 0 L30 30" marker-end="url(#arrow)" />',
      ),
    );
    expect(result.svg).toContain("url(#arrow)");
    expect(result.svg).toContain('id="arrow"');
  });

  it("removes expensive CSS, animation rules, and nested rule declarations", () => {
    const result = sanitizeMermaidSvg(
      svgDocument(
        `<style>
          @keyframes pulse { from { opacity: 0; } to { opacity: 1; } }
          .node {
            fill: red; stroke-width: 2px;
            animation: pulse 1ms infinite;
            transition: all 1ms;
            filter: blur(10000px);
            transform: scale(100000);
            width: 100000px;
            --private-custom: 99999;
            .nested { filter: blur(10000px); animation: pulse 1ms infinite; }
          }
        </style>
        <rect class="node" width="10" height="10" style="fill: blue; filter: blur(10000px); animation: pulse 1ms infinite; transform: scale(100000); position: fixed; --private-custom: 99999" />`,
      ),
    );
    const parsed = new DOMParser().parseFromString(result.svg, "image/svg+xml");
    const css = parsed.querySelector("style")?.textContent ?? "";
    const inline = parsed.querySelector("rect")?.getAttribute("style") ?? "";
    expect(css).toContain("fill: red");
    expect(css).toContain("stroke-width: 2px");
    expect(inline).toContain("fill: blue");
    for (const value of [css, inline]) {
      expect(value).not.toMatch(
        /keyframes|animation|transition|filter|transform|position|--private-custom|100000|\.nested/,
      );
    }
  });

  it("rejects entities, invalid roots, unbounded dimensions, and oversized UTF-8 output", () => {
    const rejected = [
      '<!DOCTYPE svg [<!ENTITY x "payload">]><svg viewBox="0 0 10 10"><text>&x;</text></svg>',
      '<html xmlns="http://www.w3.org/1999/xhtml"><body>not SVG</body></html>',
      `<svg xmlns="${SVG_NAMESPACE}" viewBox="0 0 NaN 10" />`,
      `<svg xmlns="${SVG_NAMESPACE}" viewBox="0 0 100001 10" />`,
      `<svg xmlns="${SVG_NAMESPACE}" viewBox="0 0 0 10" />`,
      svgDocument(`<text>${"界".repeat(Math.floor(MAX_MERMAID_SVG_BYTES / 3))}</text>`),
    ];
    for (const candidate of rejected) {
      expect(() => sanitizeMermaidSvg(candidate)).toThrow(MERMAID_FAILURE);
    }
  });
});

describe("Mermaid parsed-graph sandbox wiring smoke", () => {
  it("admits ordinary labels containing words used by forbidden commands", async () => {
    expect(await admitsParsedGraph('graph TD\nA["click, links, and img are text"]-->B')).toBe(true);
  });

  it("rejects canonical image nodes even when YAML encodes the img property name", async () => {
    expect(
      await admitsParsedGraph('graph TD\nA@{ "i\\u006dg": "https://example.invalid/image" }'),
    ).toBe(false);
    expect(await admitsParsedGraph("graph TD\nA@{ shape: imageSquare }")).toBe(false);
  });

  it("refuses oversized graphs and Gantt dependency cycles inside the sandbox", async () => {
    const oversized = `sequenceDiagram\n${Array.from({ length: 251 }, (_, i) => `participant A${i}`).join("\n")}`;
    expect(await admitsParsedGraph(oversized)).toBe(false);
    expect(await admitsParsedGraph("gantt\nFirst :a, after b, 1d\nSecond :b, after a, 1d")).toBe(
      false,
    );
  });
});

describe("Mermaid opaque-origin iframe boundary", () => {
  it("does not grant parent DOM, storage, Node, or desktop capabilities", async () => {
    const nonce = crypto.randomUUID();
    const token = crypto.randomUUID();
    const frame = document.createElement("iframe");
    frame.dataset.mermaidSecurityFixture = "";
    frame.setAttribute("sandbox", "allow-scripts");

    // This fixed test-only script runs under the production nonce/CSP. It tests
    // browser-enforced authority, not Mermaid's own choice to avoid an API.
    const probe = `<script nonce="${nonce}">
      (async () => {
        let parentDom = false;
        let storage = false;
        let parentBridge = false;
        try { parentDom = !!parent.document; } catch {}
        try { storage = !!localStorage; } catch {}
        try { parentBridge = !!parent.desktopBridge; } catch {}
        const violation = new Promise(resolve => {
          addEventListener("securitypolicyviolation", event => {
            if (event.effectiveDirective === "connect-src") resolve(true);
          });
          setTimeout(() => resolve(false), 1000);
        });
        let subresourceDenied = false;
        try { await fetch("https://example.invalid/mermaid-security-probe"); }
        catch { subresourceDenied = true; }
        parent.postMessage({
          token: ${JSON.stringify(token)},
          parentDom, storage, parentBridge,
          bridge: "desktopBridge" in window,
          node: typeof require !== "undefined" || typeof process !== "undefined",
          origin: globalThis.origin,
          subresourceDenied,
          connectSrcViolated: await violation
        }, "*");
      })();
    </script>`;
    const report = new Promise<Record<string, unknown>>((resolve, reject) => {
      const timeout = setTimeout(() => {
        window.removeEventListener("message", receive);
        reject(new Error("Sandbox security probe did not reply"));
      }, 10_000);
      function receive(event: MessageEvent<unknown>) {
        if (
          event.source !== frame.contentWindow ||
          event.origin !== "null" ||
          !event.data ||
          typeof event.data !== "object" ||
          !("token" in event.data) ||
          event.data.token !== token
        )
          return;
        clearTimeout(timeout);
        window.removeEventListener("message", receive);
        resolve(event.data as Record<string, unknown>);
      }
      window.addEventListener("message", receive);
    });
    frame.srcdoc = createMermaidSandboxDocument(nonce).replace("</head>", `${probe}</head>`);
    document.body.append(frame);
    try {
      expect(await report).toEqual({
        token,
        parentDom: false,
        storage: false,
        parentBridge: false,
        bridge: false,
        node: false,
        origin: "null",
        subresourceDenied: true,
        connectSrcViolated: true,
      });
      expect(frame.contentDocument).toBeNull();
    } finally {
      frame.remove();
    }
  });

  it("admits only a fixed nonce spelling into the trusted sandbox document", () => {
    expect(() => createMermaidSandboxDocument('x" onload="alert(1)')).toThrow();
    const nonce = crypto.randomUUID();
    const document = createMermaidSandboxDocument(nonce);
    expect(document).toContain("default-src 'none'");
    expect(document).toContain("connect-src 'none'");
    expect(document).toContain("form-action 'none'");
    expect(document).toContain(`script-src 'nonce-${nonce}'`);
    expect(document).not.toContain("allow-same-origin");
    expect(document).not.toContain("'unsafe-eval'");
  });
});
