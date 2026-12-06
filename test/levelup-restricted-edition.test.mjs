import { describe, it, expect, beforeEach } from "vitest";
import { installFoundryShims } from "./helpers/foundry-shims.mjs";
import { invalidateSources } from "../scripts/data/source-cache.mjs";
import { choicesStep } from "../scripts/levelup/steps/choices-step.mjs";

/**
 * A level-up `allowDrops` choice is scanned from the packs, and the scan is scoped to the edition of
 * the item that asks — as creation's already was. Reported against 3.7.0 work: a 2024 Artificer's
 * Magic Item Plans (Forge of the Artificer's Replicate Magic Item, restricted to `artificerInfusion`
 * class features) offered Tasha's 2014 "Infuse Item", which shares the subtype and, unlike the other
 * 2014 infusions, no name with any 2024 plan.
 */
describe("level-up restricted scan follows the asking item's edition", () => {
  const entry = (pack, name, rules) => ({
    uuid: `Compendium.${pack}.Item.${name.replace(/\W/g, "")}`, name, type: "feat", img: "",
    system: { type: { value: "class", subtype: "artificerInfusion" }, source: { rules }, prerequisites: { level: 2 } }
  });
  const pack = (collection, entries) => ({
    collection, visible: true, documentName: "Item", metadata: { type: "Item", system: "dnd5e" }, getIndex: async () => entries
  });

  /** The Magic Item Plans decision, on an item of the given edition. */
  function plans(rules) {
    const record = {
      level: 2, screenLevel: 2,
      advancement: {
        title: "Magic Item Plans",
        item: { system: { source: { rules } } },
        actor: { system: { details: { level: 2 } } },
        configuration: {
          allowDrops: true, choices: { 2: { count: 4, replacement: true } }, pool: [], type: "feat",
          restriction: { type: "class", subtype: "artificerInfusion" }
        }
      }
    };
    const st = { current: 0, max: 4, full: false, selected: new Set(), replaceable: false, replacing: null, priorEntries: [] };
    const state = { choiceSteps: [record], driver: { choiceState: () => st } };
    return { state, driver: state.driver };
  }

  beforeEach(() => {
    installFoundryShims();
    invalidateSources();
    game.packs = [
      pack("dnd-forge-artificer.options", [entry("dnd-forge-artificer.options", "Alchemy Jug", "2024")]),
      pack("dnd-tashas-cauldron.tcoe-character-options", [entry("dnd-tashas-cauldron.tcoe-character-options", "Infuse Item", "2014")])
    ];
  });

  const names = async rules => {
    const { state, driver } = plans(rules);
    const blocks = await choicesStep.sectionsAt({ state, driver, spells: null }, 2);
    return blocks[0].sections[0].options.map(o => o.name);
  };

  it("offers a 2024 item's plans from 2024 content only", async () => {
    expect(await names("2024")).toEqual(["Alchemy Jug"]);
  });

  it("offers a 2014 item's infusions from 2014 content only", async () => {
    expect(await names("2014")).toEqual(["Infuse Item"]);
  });

  it("still scans every edition for an item that declares none", async () => {
    expect(await names(undefined)).toEqual(["Alchemy Jug", "Infuse Item"]);
  });

  it("falls back to every edition when the asking edition has none of this kind at all", async () => {
    // A 2014 feature in a 2024 world whose 2014 packs are hidden: an empty pool would be marked
    // exhausted and the pick silently lost, so offer what the world does have.
    game.packs = [pack("dnd-forge-artificer.options", [entry("dnd-forge-artificer.options", "Alchemy Jug", "2024")])];
    expect(await names("2014")).toEqual(["Alchemy Jug"]);
  });

  const note = async rules => {
    const { state, driver } = plans(rules);
    const blocks = await choicesStep.sectionsAt({ state, driver, spells: null }, 2);
    return blocks[0].sections[0].editionNote;
  };

  it("says so when it falls back, naming the edition and the choice", async () => {
    game.packs = [pack("dnd-forge-artificer.options", [entry("dnd-forge-artificer.options", "Alchemy Jug", "2024")])];
    const text = await note("2014");
    expect(text).toContain("choice.editionFallback");
    expect(text).toContain("2014");
    expect(text).toContain("Magic Item Plans");
  });

  it("shows no note when the edition has its own options, or none was asked", async () => {
    expect(await note("2024")).toBeNull();
    expect(await note(undefined)).toBeNull();
  });

  it("does not fall back when the edition's items merely sit above the character's level", async () => {
    const high = entry("dnd-tashas-cauldron.tcoe-character-options", "Arcane Propulsion Armor", "2014");
    high.system.prerequisites.level = 14;
    game.packs = [
      pack("dnd-forge-artificer.options", [entry("dnd-forge-artificer.options", "Alchemy Jug", "2024")]),
      pack("dnd-tashas-cauldron.tcoe-character-options", [high])
    ];
    expect(await names("2014")).toEqual([]);
  });
});
