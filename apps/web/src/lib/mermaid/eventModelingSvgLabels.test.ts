import { Script } from "node:vm";
import { describe, expect, it } from "vitest";
import eventModelingSource from "./eventModelingSvgLabels.js?raw";
import infoViewportSource from "./infoSvgViewport.js?raw";

const SVG_NS = "http://www.w3.org/2000/svg";
const HTML_NS = "http://www.w3.org/1999/xhtml";

interface Boundary {
  cafeMermaidEventModelingSvgLabels: (value: unknown) => string;
}

function boundary() {
  const result = {} as Boundary;
  let documentReads = 0;
  const realm = {
    globalThis: result,
    TextEncoder,
    get document(): never {
      documentReads++;
      throw new Error("Unexpected DOM access in early admission");
    },
  };
  new Script(eventModelingSource, { filename: "eventModelingSvgLabels.js" }).runInNewContext(
    realm,
    { timeout: 1000 },
  );
  return { convert: result.cafeMermaidEventModelingSvgLabels, documentReads: () => documentReads };
}

// Lightweight Node DOM/SVG tree supporting DOMParser, template.innerHTML,
// XMLSerializer, style reflection, and Canvas 2D measureText so the exact
// inert post-processing scripts can be mutated and tested without Chromium.
type FakeNode = FakeElement | FakeText | FakeComment;

class FakeText {
  readonly nodeType = 3;
  parentNode: FakeElement | FakeDocument | null = null;
  constructor(public textContent: string) {}
}

class FakeComment {
  readonly nodeType = 8;
  parentNode: FakeElement | FakeDocument | null = null;
  constructor(public textContent: string) {}
}

interface FakeAttr {
  name: string;
  value: string;
}

class FakeAttrList extends Array<FakeAttr> {}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function unescapeXml(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function toKebabCase(prop: string): string {
  return prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
}

class FakeElement {
  readonly nodeType = 1;
  parentNode: FakeElement | FakeDocument | null = null;
  readonly childNodes: FakeNode[] = [];
  private readonly attrs = new Map<string, string>();
  readonly style: Record<string, string>;

  constructor(
    public readonly localName: string,
    public namespaceURI: string,
  ) {
    const self = this;
    this.style = new Proxy(
      {},
      {
        get(_target, prop: string) {
          const css = self.getAttribute("style") ?? "";
          const key = toKebabCase(prop);
          for (const part of css.split(";")) {
            const colon = part.indexOf(":");
            if (colon > 0 && part.slice(0, colon).trim() === key) {
              return part.slice(colon + 1).trim();
            }
          }
          return "";
        },
        set(_target, prop: string, val: string) {
          const key = toKebabCase(prop);
          const entries = (self.getAttribute("style") ?? "")
            .split(";")
            .map((p) => p.trim())
            .filter(Boolean)
            .filter((p) => p.slice(0, p.indexOf(":")).trim() !== key);
          entries.push(`${key}: ${val}`);
          self.setAttribute("style", `${entries.join("; ")};`);
          return true;
        },
      },
    );
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }

  get attributes(): FakeAttrList {
    const list = new FakeAttrList();
    for (const [name, value] of this.attrs) list.push({ name, value });
    return list;
  }

  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join("");
  }

  set textContent(value: string) {
    this.replaceChildren(new FakeText(value));
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  setAttribute(name: string, value: string): void {
    const text = String(value);
    this.attrs.set(name, text);
    if (name === "xmlns") this.namespaceURI = text;
  }

  append(...nodes: FakeNode[]): void {
    for (const node of nodes) {
      node.parentNode = this;
      this.childNodes.push(node);
    }
  }

  replaceChildren(...nodes: FakeNode[]): void {
    for (const existing of this.childNodes) existing.parentNode = null;
    this.childNodes.length = 0;
    this.append(...nodes);
  }

  replaceWith(replacement: FakeNode): void {
    const parent = this.parentNode;
    if (!parent) return;
    const index = parent.childNodes.indexOf(this);
    if (index >= 0) {
      replacement.parentNode = parent;
      parent.childNodes.splice(index, 1, replacement);
      this.parentNode = null;
    }
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const matches: FakeElement[] = [];
    const parts = selector.trim().split(/\s+/);
    const matchSimple = (el: FakeElement, simple: string): boolean => {
      const [tagPart, ...classes] = simple.split(".");
      if (tagPart && el.localName !== tagPart) return false;
      const cls = el.getAttribute("class")?.split(/\s+/) ?? [];
      return classes.every((c) => cls.includes(c));
    };
    const visit = (el: FakeElement) => {
      for (const child of el.childNodes) {
        if (child instanceof FakeElement) {
          if (parts.length === 1 && matchSimple(child, parts[0]!)) matches.push(child);
          else if (parts.length === 2 && parts[0] === ">" && matchSimple(child, parts[1]!))
            matches.push(child);
          visit(child);
        }
      }
    };
    if (parts.length === 1) visit(this);
    else if (parts.length === 2) {
      for (const ancestor of this.querySelectorAll(parts[0]!)) {
        for (const desc of ancestor.querySelectorAll(parts[1]!)) {
          if (!matches.includes(desc)) matches.push(desc);
        }
      }
    } else if (parts.length === 3 && parts[1] === ">") {
      for (const ancestor of this.querySelectorAll(parts[0]!)) {
        for (const child of ancestor.childNodes) {
          if (
            child instanceof FakeElement &&
            matchSimple(child, parts[2]!) &&
            !matches.includes(child)
          )
            matches.push(child);
        }
      }
    }
    return matches;
  }
}

class FakeDocument {
  readonly childNodes: FakeNode[] = [];
  constructor(public readonly parserError = false) {}
  get documentElement(): FakeElement {
    const el = this.childNodes.find((n): n is FakeElement => n instanceof FakeElement);
    return el ?? new FakeElement("parsererror", "");
  }
  querySelector(selector: string): FakeElement | null {
    if (selector === "parsererror")
      return this.parserError ? new FakeElement("parsererror", "") : null;
    return this.documentElement.querySelector(selector);
  }
}

function parseMarkup(input: string, htmlMode: boolean): FakeNode[] {
  const stack: { el: FakeElement | null; ns: string; nodes: FakeNode[] }[] = [
    { el: null, ns: htmlMode ? HTML_NS : SVG_NS, nodes: [] },
  ];
  let index = 0;
  const voidHtmlTags = new Set(["br", "img"]);
  while (index < input.length) {
    const lt = input.indexOf("<", index);
    if (lt < 0) {
      const text = input.slice(index);
      if (text) stack.at(-1)!.nodes.push(new FakeText(unescapeXml(text)));
      break;
    }
    if (lt > index) {
      stack.at(-1)!.nodes.push(new FakeText(unescapeXml(input.slice(index, lt))));
    }
    if (input.startsWith("<!--", lt)) {
      const end = input.indexOf("-->", lt + 4);
      if (end < 0) throw new Error("Unterminated comment");
      stack.at(-1)!.nodes.push(new FakeComment(input.slice(lt + 4, end)));
      index = end + 3;
      continue;
    }
    const gt = input.indexOf(">", lt + 1);
    if (gt < 0) throw new Error("Malformed tag");
    const raw = input.slice(lt + 1, gt).trim();
    index = gt + 1;
    if (raw.startsWith("/")) {
      const closing = raw.slice(1).trim();
      const top = stack.at(-1)!;
      if (!top.el || top.el.localName !== closing) throw new Error(`Mismatched </${closing}>`);
      top.el.append(...top.nodes);
      stack.pop();
      continue;
    }
    const selfClosing = raw.endsWith("/");
    const body = selfClosing ? raw.slice(0, -1).trim() : raw;
    const space = body.search(/\s/);
    const tag = space < 0 ? body : body.slice(0, space);
    const attrStr = space < 0 ? "" : body.slice(space + 1);
    const parentFrame = stack.at(-1)!;
    let ns = parentFrame.ns;
    if (tag === "svg") ns = SVG_NS;
    else if (parentFrame.el?.localName === "foreignObject") ns = HTML_NS;
    const attrs: [string, string][] = [];
    for (const m of attrStr.matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
      const val = unescapeXml(m[2] ?? m[3] ?? "");
      attrs.push([m[1]!, val]);
      if (m[1] === "xmlns") ns = val;
    }
    const el = new FakeElement(tag, ns);
    for (const [k, v] of attrs) el.setAttribute(k, v);
    if (selfClosing || (htmlMode && voidHtmlTags.has(tag))) {
      parentFrame.nodes.push(el);
    } else {
      parentFrame.nodes.push(el);
      stack.push({ el, ns, nodes: [] });
    }
  }
  if (stack.length !== 1) throw new Error("Unclosed elements");
  return stack[0]!.nodes;
}

function serializeNode(node: FakeNode, parentNs?: string): string {
  if (node instanceof FakeText) return escapeXml(node.textContent);
  if (node instanceof FakeComment) return `<!--${node.textContent}-->`;
  const attrs: string[] = [];
  let hasXmlns = false;
  for (const attr of node.attributes) {
    if (attr.name === "xmlns") hasXmlns = true;
    attrs.push(`${attr.name}="${escapeXml(attr.value)}"`);
  }
  if (!hasXmlns && node.namespaceURI !== parentNs) {
    attrs.push(`xmlns="${escapeXml(node.namespaceURI)}"`);
  }
  const open = attrs.length ? `<${node.localName} ${attrs.join(" ")}` : `<${node.localName}`;
  if (node.childNodes.length === 0) return `${open}/>`;
  const children = node.childNodes.map((c) => serializeNode(c, node.namespaceURI)).join("");
  return `${open}>${children}</${node.localName}>`;
}

function createFakeDomEnvironment() {
  const document = {
    createElement(tag: string): FakeElement {
      const element = new FakeElement(tag, HTML_NS);
      if (tag === "template") {
        const content = new FakeElement("template-content", HTML_NS);
        Object.defineProperties(element, {
          content: { value: content },
          innerHTML: {
            set(html: string) {
              content.replaceChildren(...parseMarkup(html, true));
            },
          },
        });
      } else if (tag === "canvas") {
        Object.defineProperty(element, "getContext", {
          value: (kind: string) =>
            kind === "2d"
              ? { font: "", measureText: (text: string) => ({ width: text.length * 8 }) }
              : null,
        });
      }
      return element;
    },
    createElementNS(ns: string, tag: string) {
      return new FakeElement(tag, ns);
    },
    createComment(text: string) {
      return new FakeComment(text);
    },
    createTextNode(text: string) {
      return new FakeText(text);
    },
  };
  class DOMParser {
    parseFromString(input: string, _mime: string) {
      try {
        const nodes = parseMarkup(input.trim(), false);
        const doc = new FakeDocument(false);
        for (const n of nodes) {
          n.parentNode = doc;
          doc.childNodes.push(n);
        }
        return doc;
      } catch {
        return new FakeDocument(true);
      }
    }
  }
  class XMLSerializer {
    serializeToString(node: FakeNode) {
      return serializeNode(node);
    }
  }
  const realm: Record<string, unknown> = {
    document,
    DOMParser,
    XMLSerializer,
    TextEncoder,
  };
  realm.globalThis = realm;
  new Script(eventModelingSource, { filename: "eventModelingSvgLabels.js" }).runInNewContext(
    realm,
    { timeout: 1000 },
  );
  new Script(infoViewportSource, { filename: "infoSvgViewport.js" }).runInNewContext(realm, {
    timeout: 1000,
  });
  return {
    document,
    DOMParser,
    XMLSerializer,
    convertEventModeling: realm.cafeMermaidEventModelingSvgLabels as (input: unknown) => string,
    bindInfoViewport: realm.cafeMermaidInfoSvgViewport as (input: unknown) => string,
  };
}

const VALID_EVENTMODELING_SVG =
  `<svg xmlns="${SVG_NS}" viewBox="0 0 800 300" width="100%">` +
  `<style>.em-box { fill: #fff; }</style>` +
  `<defs><marker id="arrow" markerWidth="10" markerHeight="10" refX="9" refY="5"><polygon points="0,0 10,5 0,10"/></marker></defs>` +
  `<path class="em-relation" d="M 170 60 L 210 60"/>` +
  [
    { x: 10, label: "TaskForm", data: null },
    { x: 210, label: "CreateTask", data: "title: string" },
    { x: 410, label: "TaskCreated", data: "title: string" },
    { x: 610, label: "TaskList", data: null },
  ]
    .map(
      ({ x, label, data }) =>
        `<g class="em-box">` +
        `<rect x="${x}" y="10" rx="3" width="160" height="100" stroke="#333" fill="#fff"/>` +
        `<foreignObject x="${x + 10}" y="20" width="140" height="80">` +
        `<div xmlns="${HTML_NS}" style="display: table; height: 100%; width: 100%;">` +
        `<span style="display: table-cell; text-align: center; vertical-align: middle;">` +
        `<b>${label}</b>` +
        (data
          ? `<br/><br/><code style="text-align: left; display: block; max-width: 430px;">${data}</code>`
          : "") +
        `</span></div></foreignObject></g>`,
    )
    .join("") +
  `</svg>`;

const VALID_INFO_SVG =
  `<svg id="cafe-diagram" width="100%" xmlns="${SVG_NS}" style="max-width: 400px;" role="graphics-document document" aria-roledescription="info">` +
  `<style>.version{fill:#333;}</style>` +
  `<g/>` +
  `<g><text x="100" y="40" class="version" font-size="32" style="text-anchor: middle;">v12.0.0</text></g>` +
  `</svg>`;

describe("event-modeling label conversion early boundary", () => {
  // Native HTML parsing, exact geometry/markup, immutable labels, and raster
  // output are qualified with the real opaque browser pipeline. These Node
  // checks separately prove byte/entity admission precedes ANY DOM access.
  it.each([
    undefined,
    null,
    1,
    {},
    "\u0000",
    "<!DOCTYPE svg><svg/>",
    "<!ENTITY private SYSTEM 'file:///private'>",
  ])("refuses malformed input before parsing %j", (value) => {
    const test = boundary();
    expect(() => test.convert(value)).toThrow();
    expect(test.documentReads()).toBe(0);
  });

  it("counts the UTF-8 byte bound separately from JavaScript character length", () => {
    const test = boundary();
    expect(() => test.convert("界".repeat(699051))).toThrow();
    expect(test.documentReads()).toBe(0);
  });

  it("refuses oversized ASCII input before parsing", () => {
    const test = boundary();
    expect(() => test.convert("a".repeat(2097153))).toThrow();
    expect(test.documentReads()).toBe(0);
  });
});

describe("event-modeling SVG label post-processing", () => {
  it("preserves all native event labels and inline data as inert SVG text", () => {
    const env = createFakeDomEnvironment();
    const output = env.convertEventModeling(VALID_EVENTMODELING_SVG);
    const parsed = new env.DOMParser().parseFromString(output, "image/svg+xml");
    expect(parsed.querySelector("parsererror")).toBeNull();
    expect(parsed.documentElement.querySelectorAll("foreignObject")).toHaveLength(0);
    expect(parsed.documentElement.querySelectorAll("g.em-box")).toHaveLength(4);
    expect(parsed.documentElement.querySelectorAll("g.em-box > text")).toHaveLength(4);
    const tspans = parsed.documentElement.querySelectorAll("g.em-box tspan");
    const texts = tspans.map((t) => t.textContent);
    for (const label of ["TaskForm", "CreateTask", "TaskCreated", "TaskList"]) {
      expect(texts).toContain(label);
    }
    expect(texts.filter((line) => line === "title: string")).toHaveLength(2);
  });

  it.each<
    [
      string,
      (ctx: {
        document: ReturnType<typeof createFakeDomEnvironment>["document"];
        svg: FakeElement;
        foreignObject: FakeElement;
        bold: FakeElement;
        code: FakeElement;
      }) => void,
    ]
  >([
    ["resource-bearing HTML", ({ document, bold }) => bold.append(document.createElement("img"))],
    ["interactive HTML", ({ document, bold }) => bold.append(document.createElement("a"))],
    ["script HTML", ({ document, bold }) => bold.append(document.createElement("script"))],
    [
      "nested arbitrary formatting",
      ({ document, bold }) => bold.append(document.createElement("i")),
    ],
    [
      "HTML comments",
      ({ document, bold }) => bold.append(document.createComment("private-synthetic-label")),
    ],
    ["HTML event handlers", ({ bold }) => bold.setAttribute("onclick", "private-synthetic-label")],
    ["HTML links", ({ bold }) => bold.setAttribute("href", "https://example.invalid/synthetic")],
    [
      "unqualified native wrapper style",
      ({ foreignObject }) => {
        foreignObject.querySelector("span")!.style.color = "red";
      },
    ],
    [
      "unqualified inline data style",
      ({ code }) => {
        code.style.maxWidth = "100000px";
      },
    ],
    [
      "unknown foreign-object attributes",
      ({ foreignObject }) => foreignObject.setAttribute("class", "unexpected"),
    ],
    [
      "non-finite box geometry",
      ({ foreignObject }) => foreignObject.setAttribute("width", "Infinity"),
    ],
    ["non-finite native viewport", ({ svg }) => svg.setAttribute("viewBox", "0 0 Infinity 100")],
    ["non-decimal native viewport", ({ svg }) => svg.setAttribute("viewBox", "0 0 0x100 100")],
    [
      "non-finite native relation geometry",
      ({ svg }) => svg.querySelector("path.em-relation")!.setAttribute("d", "M0 0 LNaN 100"),
    ],
    [
      "overflowing native rectangle coordinates",
      ({ foreignObject }) =>
        (foreignObject.parentNode as FakeElement).querySelector("rect")!.setAttribute("x", "1e308"),
    ],
    ["zero box geometry", ({ foreignObject }) => foreignObject.setAttribute("height", "0")],
    [
      "mismatched native box coordinates",
      ({ foreignObject }) =>
        foreignObject.setAttribute("x", String(Number(foreignObject.getAttribute("x")) + 1)),
    ],
    [
      "mismatched native rectangle geometry",
      ({ foreignObject }) =>
        (foreignObject.parentNode as FakeElement)
          .querySelector("rect")!
          .setAttribute("width", "99999"),
    ],
    [
      "unknown native rounding",
      ({ foreignObject }) =>
        (foreignObject.parentNode as FakeElement).querySelector("rect")!.setAttribute("rx", "4"),
    ],
    [
      "unqualified foreign-object parent",
      ({ foreignObject }) =>
        (foreignObject.parentNode as FakeElement).setAttribute("class", "ordinary-html-box"),
    ],
    [
      "unexpected native box siblings",
      ({ document, foreignObject }) =>
        (foreignObject.parentNode as FakeElement).append(document.createElementNS(SVG_NS, "text")),
    ],
    [
      "HTML outside native foreign objects",
      ({ document, svg }) => svg.append(document.createElement("div")),
    ],
    [
      "unqualified label line count",
      ({ document, bold }) =>
        bold.replaceChildren(...Array.from({ length: 251 }, () => document.createElement("br"))),
    ],
    [
      "unreadably overwide labels",
      ({ bold }) => {
        bold.textContent = "W".repeat(1000);
      },
    ],
  ])("refuses %s without widening event HTML or SVG admission", (_name, mutate) => {
    const env = createFakeDomEnvironment();
    const doc = new env.DOMParser().parseFromString(VALID_EVENTMODELING_SVG, "image/svg+xml");
    const svg = doc.documentElement;
    const foreignObject = svg.querySelector("foreignObject")!;
    const bold = foreignObject.querySelector("b")!;
    const code = svg.querySelector("foreignObject code")!;
    mutate({ document: env.document, svg, foreignObject, bold, code });
    const mutated = new env.XMLSerializer().serializeToString(svg);
    expect(() => env.convertEventModeling(mutated)).toThrow();
  });
});

describe("info SVG viewport post-processing", () => {
  it("binds only the exact pinned native info label to its fixed viewport", () => {
    const env = createFakeDomEnvironment();
    const output = env.bindInfoViewport(VALID_INFO_SVG);
    const parsed = new env.DOMParser().parseFromString(output, "image/svg+xml");
    expect(parsed.querySelector("parsererror")).toBeNull();
    expect(parsed.documentElement.getAttribute("viewBox")).toBe("0 0 400 100");
    expect(parsed.documentElement.querySelectorAll("text")).toHaveLength(1);
    expect(parsed.documentElement.querySelector("text")?.textContent).toBe("v12.0.0");
  });

  it.each<
    [
      string,
      (ctx: {
        document: ReturnType<typeof createFakeDomEnvironment>["document"];
        svg: FakeElement;
      }) => void,
    ]
  >([
    ["a source-shaped viewport", ({ svg }) => svg.setAttribute("viewBox", "0 0 99999 99999")],
    [
      "a future version label",
      ({ svg }) => {
        svg.querySelector("text")!.textContent = "v13.0.0";
      },
    ],
    [
      "a foreign fixed width",
      ({ svg }) => {
        svg.style.maxWidth = "500px";
      },
    ],
    ["a foreign namespace", ({ svg }) => svg.setAttribute("xmlns", "urn:unqualified")],
    ["extra HTML", ({ document, svg }) => svg.append(document.createElement("div"))],
    [
      "extra SVG drawings",
      ({ document, svg }) => svg.append(document.createElementNS(SVG_NS, "circle")),
    ],
    [
      "nested version markup",
      ({ document, svg }) =>
        svg.querySelector("text")!.append(document.createElementNS(SVG_NS, "tspan")),
    ],
    [
      "version event handlers",
      ({ svg }) => svg.querySelector("text")!.setAttribute("onclick", "private-synthetic-label"),
    ],
    [
      "a changed native label origin",
      ({ svg }) => svg.querySelector("text")!.setAttribute("x", "101"),
    ],
    [
      "non-finite version font geometry",
      ({ svg }) => svg.querySelector("text")!.setAttribute("font-size", "NaN"),
    ],
    [
      "extra native container text",
      ({ document, svg }) =>
        svg.querySelector("g")!.append(document.createTextNode("private-synthetic-label")),
    ],
    [
      "unqualified version links",
      ({ svg }) =>
        svg.querySelector("text")!.setAttribute("href", "https://example.invalid/synthetic"),
    ],
  ])("refuses %s instead of inventing a generic info viewport", (_name, mutate) => {
    const env = createFakeDomEnvironment();
    const doc = new env.DOMParser().parseFromString(VALID_INFO_SVG, "image/svg+xml");
    const svg = doc.documentElement;
    mutate({ document: env.document, svg });
    const mutated = new env.XMLSerializer().serializeToString(svg);
    expect(() => env.bindInfoViewport(mutated)).toThrow();
  });
});
