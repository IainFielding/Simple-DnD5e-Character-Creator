import { describe, it, expect, beforeEach } from "vitest";
import {
  formatDiagnostics, record, capturedMessages, clearCapturedMessages, packOf
} from "../scripts/data/diagnostics.mjs";

/**
 * The Diagnostics report (settings menu → Diagnostics), which the bug report template asks for.
 * Issue #94's cause, a 2014 class offered no 2014 backgrounds because dnd5e hides the 2014 packs in
 * a 2024 world, has to be readable from the report alone: the class row shows the zero (or the
 * other-edition fallback), and the pack list says why a pack is hidden.
 */
function sample(overrides = {}) {
  return {
    generated: "2026-12-05T08:00:00.000Z",
    foundry: "14.367",
    system: { id: "dnd5e", version: "6.1.1" },
    creator: "3.6.0",
    rulesSetting: "modern",
    edition: "2024",
    viewer: "GM",
    browser: "TestBrowser/1.0",
    modules: [{ id: "dnd-tashas-cauldron", version: "4.0.0" }],
    packs: [
      { collection: "dnd5e.classes", type: "Item", packageType: "system", edition: "legacy",
        setting: null, enabled: false, visible: true },
      { collection: "dnd5e.classes24", type: "Item", packageType: "system", edition: "modern",
        setting: null, enabled: true, visible: true },
      { collection: "dnd5e.backgrounds", type: "Item", packageType: "system", edition: "legacy",
        setting: false, enabled: false, visible: true },
      { collection: "dnd-tashas-cauldron.classes", type: "Item", packageType: "module", edition: null,
        setting: null, enabled: true, visible: true }
    ],
    settings: { allowLegacySubclasses: false, storeConfig: { priceMultiplier: 1, inventory: "default" } },
    creatorView: {
      classes: [
        { name: "Artificer", identifier: "artificer", rules: "2014", pack: "dnd-tashas-cauldron.classes",
          species: 9, backgrounds: 4, speciesFallback: true, backgroundFallback: true,
          subclasses: 4, allSubclasses: 4 },
        { name: "Druid", identifier: "druid", rules: "2024", pack: "dnd5e.classes24",
          species: 9, backgrounds: 4, speciesFallback: false, backgroundFallback: false,
          subclasses: 1, allSubclasses: 4 }
      ],
      species: { 2024: 9 },
      backgrounds: { 2024: 4 }
    },
    creatorError: null,
    warm: { phases: [{ name: "origins", done: true, ms: 10, error: null }] },
    messages: [],
    ...overrides
  };
}

describe("formatDiagnostics", () => {
  it("leads with the versions and the rules setting", () => {
    const text = formatDiagnostics(sample());
    expect(text).toContain("- Foundry: 14.367");
    expect(text).toContain("- System: dnd5e 6.1.1");
    expect(text).toContain("- Character Creator: 3.6.0");
    expect(text).toContain("- Rules version: modern (the creator reads it as 2024)");
  });

  it("shows each class's origins and subclasses, flagging an other-edition fallback", () => {
    const text = formatDiagnostics(sample());
    expect(text).toContain("| Artificer | 2014 | dnd-tashas-cauldron.classes | 9 (other edition) | 4 (other edition) | 4 (of 4) |");
    expect(text).toContain("| Druid | 2024 | dnd5e.classes24 | 9 | 4 | 1 (of 4) |");
  });

  it("says why each hidden pack is hidden", () => {
    const text = formatDiagnostics(sample());
    expect(text).toContain("dnd5e.classes (Item, system, 2014 rules, hidden by default as the other rules edition)");
    expect(text).toContain("dnd5e.backgrounds (Item, system, 2014 rules, switched off in Compendium Browser Sources)");
    expect(text).toContain("- Read: 2\n  - dnd5e.classes24 (Item, system, 2024 rules)\n  - dnd-tashas-cauldron.classes (Item, module)");
    expect(text).toContain("- Hidden: 2");
  });

  it("reports a failed compendium read instead of the class table", () => {
    const text = formatDiagnostics(sample({ creatorView: null, creatorError: "Error: boom" }));
    expect(text).toContain("The creator could not read the compendiums:");
    expect(text).toContain("Error: boom");
    expect(text).not.toContain("| Class |");
  });

  it("lists a warm phase that failed or never finished", () => {
    const text = formatDiagnostics(sample({ warm: { phases: [
      { name: "spells", done: true, ms: 5, error: "fetch failed" },
      { name: "equipment", done: false, ms: 30000, error: null }
    ] } }));
    expect(text).toContain("- spells: fetch failed");
    expect(text).toContain("- equipment: still running after 30000 ms");
  });

  it("fences the console messages, with repeat counts", () => {
    const text = formatDiagnostics(sample({ messages: [
      { level: "error", time: "08:00:01", text: "Item does not exist", count: 3 }
    ] }));
    expect(text).toContain("```text\n[08:00:01] error (x3): Item does not exist\n```");
    expect(formatDiagnostics(sample())).toContain("None since the page was loaded.");
  });

  it("summarises object settings as JSON and leaves no world or user names in", () => {
    const text = formatDiagnostics(sample());
    expect(text).toContain('- storeConfig: {"priceMultiplier":1,"inventory":"default"}');
    expect(text).toContain("- allowLegacySubclasses: false");
    expect(text).not.toMatch(/world|user name/i);
  });
});

describe("console capture buffer", () => {
  beforeEach(() => clearCapturedMessages());

  it("keeps an error's stack and folds an immediate repeat into a count", () => {
    const err = new Error("boom");
    record("error", ["while loading", err]);
    record("error", ["while loading", err]);
    record("warn", ["something else"]);
    const got = capturedMessages();
    expect(got).toHaveLength(2);
    expect(got[0].count).toBe(2);
    expect(got[0].text).toContain("while loading Error: boom");
    expect(got[1]).toMatchObject({ level: "warn", text: "something else", count: 1 });
  });

  it("keeps only the most recent forty, each cut to a readable length", () => {
    for ( let i = 0; i < 60; i++ ) record("error", [`message ${i}`]);
    record("error", ["x".repeat(5000)]);
    const got = capturedMessages();
    expect(got).toHaveLength(40);
    expect(got[0].text).toBe("message 21");
    expect(got.at(-1).text).toHaveLength(800);
  });

  it("never throws on an argument that cannot be stringified", () => {
    const cyclic = {};
    cyclic.self = cyclic;
    expect(() => record("error", [cyclic])).not.toThrow();
    expect(capturedMessages()).toHaveLength(1);
  });
});

describe("packOf", () => {
  it("names a compendium uuid's pack, and passes anything else through", () => {
    expect(packOf("Compendium.dnd-tashas-cauldron.classes.Item.abc")).toBe("dnd-tashas-cauldron.classes");
    expect(packOf("Item.abc")).toBe("Item.abc");
    expect(packOf(null)).toBe("");
  });
});
