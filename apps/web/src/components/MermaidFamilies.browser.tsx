import "../index.css";
import { describe, expect, it } from "vitest";
import { renderMermaid } from "../lib/mermaid/renderService";
import { MERMAID_FAMILY_FIXTURES } from "./mermaidFamilies.test.fixture";
import { ownedParsedFamilyProbe } from "./mermaidFamilyProbe.test.fixture";
import { decodeSvg, parsedSvg, textLabels } from "./mermaidFamilyRendering.test.fixture";
import { installMermaidFamilyCleanup } from "./mermaidFamilyCleanup.test.fixture";

installMermaidFamilyCleanup();

const REPRESENTATIVE_FAMILIES = new Set([
  "mindmap",
  "kanban",
  "architecture-beta",
  "sankey-beta",
  "eventmodeling",
  "wardley-beta",
  "C4Context",
  "railroad-beta",
]);

describe("representative Mermaid family sandbox smoke", () => {
  it.each(MERMAID_FAMILY_FIXTURES.filter((fixture) => REPRESENTATIVE_FAMILIES.has(fixture.family)))(
    "renders and sanitizes $family in the opaque sandbox",
    async ({ source, labels, geometry }) => {
      const result = await renderMermaid(source, "dark");
      expect(result.width).toBeGreaterThan(0);
      expect(result.height).toBeGreaterThan(0);
      const parsed = parsedSvg(result.svg);
      const visibleLabels = textLabels(parsed);
      for (const label of labels) expect(visibleLabels).toContain(label);
      for (const shape of geometry) {
        const retained = parsed.querySelectorAll(shape.selector);
        expect(retained.length).toBeGreaterThanOrEqual(shape.minimum);
      }
      await decodeSvg(result.svg);
      expect(document.querySelector('iframe[title="Isolated diagram renderer"]')).toBeNull();
    },
  );

  it("refuses mutated parsed family data before layout in the real sandbox", async ({ signal }) => {
    const probe = ownedParsedFamilyProbe(signal);
    const fixture = MERMAID_FAMILY_FIXTURES.find((entry) => entry.family === "mindmap")!;
    expect(await probe(fixture.source)).toBe(true);
    expect(
      await probe(
        fixture.source,
        "const native = diagram.db.getMindmap.bind(diagram.db); diagram.db.getMindmap = () => { const value = native(); value.children = [value]; return value; };",
      ),
    ).toBe(false);
  });

  it("refuses pre-parse allocating packet syntax before entering the native parser", async ({
    signal,
  }) => {
    const probe = ownedParsedFamilyProbe(signal);
    const fixture = MERMAID_FAMILY_FIXTURES.find(
      (entry) => entry.family === "packet relative lengths",
    )!;
    expect(await probe(fixture.source, "", fixture.source, undefined, 1)).toBe(true);
    expect(await probe('packet +1000000000: "Huge field"', "", fixture.source, undefined, 0)).toBe(
      false,
    );
  });
});
