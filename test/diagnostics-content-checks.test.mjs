import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  formatContentChecks, formatDiagnostics, traitProblem, checkItem
} from "../scripts/data/diagnostics.mjs";

/**
 * The Diagnostics report's content checks: choices in the offered content that no player can finish
 * as written, and references to items that don't exist. Issue #94's Thieves' Cant (two languages
 * asked from a list of one) is the model case.
 */

/** dnd5e's Trait.mixedChoices, enough of it: a wildcard expands to a fixed list per type. */
const EXPANSIONS = {
  "languages:*": ["languages:standard:common", "languages:standard:dwarvish", "languages:cant", "languages:ALL"],
  "skills:*": ["skills:acr", "skills:ath", "skills:ste"]
};
function stubTrait() {
  globalThis.dnd5e = { documents: { Trait: {
    mixedChoices: async set => {
      const out = new Set();
      for ( const k of set ) for ( const e of (EXPANSIONS[k] ?? [k]) ) out.add(e);
      return { asSet: () => out };
    }
  } } };
}

describe("traitProblem", () => {
  beforeEach(stubTrait);
  afterEach(() => { delete globalThis.dnd5e; });

  it("reports a short pool that replacements rescue", async () => {
    const p = await traitProblem({ allowReplacements: true, choices: [{ count: 2, pool: ["languages:cant"] }] });
    expect(p).toContain("asks for 2 from [languages:cant] but that offers 1");
    expect(p).toContain("offer any languages for the rest");
  });

  it("reports a short pool without replacements as unfinishable", async () => {
    const p = await traitProblem({ choices: [{ count: 2, pool: ["languages:cant"] }] });
    expect(p).toContain("can't be finished");
  });

  it("takes the advancement's own grants out of the pool", async () => {
    const p = await traitProblem({ grants: ["skills:ath"], choices: [{ count: 3, pool: ["skills:*"] }] });
    expect(p).toContain("offers 2");
  });

  it("counts a wildcard as everything it stands for, without the ALL entry", async () => {
    expect(await traitProblem({ choices: [{ count: 3, pool: ["languages:*"] }] })).toBeNull();
    expect(await traitProblem({ choices: [{ count: 4, pool: ["languages:*"] }] })).toContain("offers 3");
  });

  it("skips expertise, whose options depend on the character", async () => {
    expect(await traitProblem({ mode: "expertise", choices: [{ count: 2, pool: ["skills:ath"] }] })).toBeNull();
  });

  it("stays quiet without dnd5e's Trait helper", async () => {
    delete globalThis.dnd5e;
    expect(await traitProblem({ choices: [{ count: 2, pool: ["languages:cant"] }] })).toBeNull();
  });
});

describe("checkItem", () => {
  const known = new Set(["Compendium.a.b.Item.good1", "Compendium.a.b.Item.good2"]);
  beforeEach(() => {
    stubTrait();
    globalThis.fromUuidSync = uuid => (known.has(uuid) ? { uuid } : null);
  });
  afterEach(() => { delete globalThis.dnd5e; delete globalThis.fromUuidSync; });

  const uuid = "Compendium.my-import.classes.Item.rogue";
  const item = advancement => ({ name: "Rogue", _source: { system: { advancement } } });

  it("reports a grant of a missing item and hands on the rest", async () => {
    const granted = [];
    const out = await checkItem(item([{ type: "ItemGrant", level: 1, title: "Features", configuration: {
      items: [{ uuid: "Compendium.a.b.Item.good1" }, { uuid: "Compendium.a.b.Item.gone" }]
    } }]), uuid, u => granted.push(u));
    expect(granted).toEqual(["Compendium.a.b.Item.good1"]);
    expect(out).toEqual([{ item: "Rogue", pack: "my-import.classes", level: 1, advancement: "Features",
      problem: "grants Compendium.a.b.Item.gone, which doesn't exist" }]);
  });

  it("reports an item choice that asks for more than it lists, unless drops are allowed", async () => {
    const adv = allowDrops => ({ type: "ItemChoice", level: 2, title: "Pick", configuration: {
      allowDrops, choices: { 2: { count: 2 }, 5: { count: 1 } },
      pool: [{ uuid: "Compendium.a.b.Item.good1" }, { uuid: "Compendium.a.b.Item.good2" }]
    } });
    const out = await checkItem(item([adv(false)]), uuid);
    expect(out[0].problem).toContain("asks for 3 item(s) across its levels but lists only 2");
    expect(await checkItem(item([adv(true)]), uuid)).toEqual([]);
  });

  it("reads advancement stored keyed by id, and names it by type when untitled", async () => {
    const out = await checkItem(item({ x1: { type: "Trait", level: 1,
      configuration: { choices: [{ count: 2, pool: ["languages:cant"] }] } } }), uuid);
    expect(out).toHaveLength(1);
    expect(out[0].advancement).toBe("Trait");
  });
});

describe("formatContentChecks", () => {
  const finding = n => ({ item: `Item ${n}`, pack: "p.q", level: 1, advancement: "Languages", problem: "x" });

  it("lists findings with their pack and level", () => {
    const lines = formatContentChecks({ contentChecks: [{ item: "Rogue", pack: "my-import.classes", level: 1,
      advancement: "Thieves' Cant", problem: "asks for 2" }] });
    expect(lines).toContain(`- Rogue (my-import.classes, level 1), "Thieves' Cant": asks for 2`);
  });

  it("caps a long list", () => {
    const lines = formatContentChecks({ contentChecks: Array.from({ length: 65 }, (_, i) => finding(i)) });
    expect(lines.at(-1)).toBe("- …and 5 more");
  });

  it("says when nothing was found, when it didn't run, and when it failed", () => {
    expect(formatContentChecks({ contentChecks: [] }).join("\n")).toContain("No problems found");
    expect(formatContentChecks({ contentChecks: null }).join("\n")).toContain("Not run");
    expect(formatContentChecks({ contentChecksError: "boom" }).join("\n")).toContain("could not run: boom");
  });

  it("appears in the full report", () => {
    const text = formatDiagnostics({ generated: "x", system: {}, modules: [], packs: [], settings: {},
      messages: [], warm: { phases: [] }, contentChecks: [] });
    expect(text).toContain("#### Content checks");
  });
});
