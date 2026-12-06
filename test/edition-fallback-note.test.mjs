import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { installFoundryShims } from "./helpers/foundry-shims.mjs";
import { invalidateSources } from "../scripts/data/source-cache.mjs";
import { findRestrictedItems, resolveChoices } from "../scripts/data/choice-resolver.mjs";

/**
 * A choice that lists its options from the compendiums falls back to every edition when the one it
 * asks for has nothing of that kind (a 2014 class in a 2024 world, where dnd5e hides the 2014 packs).
 * The creation Choices page and the species page's lineage panel say so, as the species and
 * background drawers do, so the player knows why the other edition is there and the GM where to
 * turn it on. The level-up screen's note is in levelup-restricted-edition.test.mjs.
 */
const entry = (pack, name, rules) => ({
  uuid: `Compendium.${pack}.Item.${name.replace(/\W/g, "")}`, name, type: "feat", img: "",
  system: { type: { value: "class", subtype: "fightingStyle" }, source: { rules }, prerequisites: { level: 0 } }
});
const pack = (collection, entries) => ({
  collection, visible: true, documentName: "Item", metadata: { type: "Item", system: "dnd5e" }, getIndex: async () => entries
});
const cfg = { type: "feat", allowDrops: true, choices: { 1: { count: 1 } }, pool: [],
  restriction: { type: "class", subtype: "fightingStyle" } };
const MODERN = "dnd5e.classes24";

function fighter(rules) {
  return {
    uuid: "Class.fighter", name: "Fighter", img: "f.webp", type: "class",
    system: { identifier: "fighter", source: { rules }, advancement: [
      { _id: "style", type: "ItemChoice", level: 1, title: "Fighting Style", configuration: cfg }
    ] }
  };
}

describe("a compendium-listed choice that falls back to every edition", () => {
  let cls;
  beforeEach(() => {
    installFoundryShims();
    invalidateSources();
    game.packs = [pack(MODERN, [entry(MODERN, "Archery", "2024"), entry(MODERN, "Defense", "2024")])];
    globalThis.fromUuid = async u => (u === "Class.fighter" ? cls : null);
  });
  const source = { card: () => null, subclasses: async () => [] };
  const blank = () => ({ classUuid: "Class.fighter", speciesUuid: null, backgroundUuid: null, advChoices: {} });
  const styleReq = async () => (await resolveChoices(blank(), source)).sources
    .flatMap(s => s.requirements).find(r => r.advId === "style");

  it("marks the scan with the edition it fell back from, leaving the every-edition list unmarked", async () => {
    const fell = await findRestrictedItems(cfg, 1, "2014");
    expect(fell.map(o => o.label)).toEqual(["Archery", "Defense"]);
    expect(fell.editionFallback).toBe("2014");
    expect((await findRestrictedItems(cfg, 1, null)).editionFallback).toBeUndefined();
    expect((await findRestrictedItems(cfg, 1, "2024")).editionFallback).toBeUndefined();
  });

  it("puts the note on the Choices page's requirement, naming the edition and the choice", async () => {
    cls = fighter("2014");
    const req = await styleReq();
    expect(req.options.map(o => o.label)).toEqual(["Archery", "Defense"]);
    expect(req.editionNote).toContain("choice.editionFallback");
    expect(req.editionNote).toContain("2014");
    expect(req.editionNote).toContain("Fighting Style");
  });

  it("shows no note when the class's own edition has options", async () => {
    cls = fighter("2024");
    expect((await styleReq()).editionNote).toBeNull();
  });
});

describe("the edition note in the templates", () => {
  const read = p => readFileSync(new URL(`../templates/${p}`, import.meta.url), "utf8");
  it("renders on the Choices page, the lineage panel and the level-up choice screen", () => {
    for ( const p of ["steps/choices.hbs", "parts/origin-lineage.hbs", "levelup/choices.hbs"] ) {
      expect(read(p), p).toContain("{{#if editionNote}}<p class=\"creator-choice-edition-note\">");
    }
  });
});
