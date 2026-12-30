import { describe, it, expect, beforeEach } from "vitest";
import { installFoundryShims } from "./helpers/foundry-shims.mjs";
import {
  heroClassesFor, applyHeroClass, addRenown, transformItemData, chosenHeroClass, exclusiveGrantPair, stripLeadingEmbed, artFirst,
  prerequisiteSpellGates, prerequisiteKeysOf, prerequisiteKeysOfBuild, isUnmetPrereqSpell, markUnmetPrereqSpells,
  resetWarcraftDocs, prerequisiteText, heroForPrerequisite, lineageForPrerequisite
} from "../scripts/data/warcraft.mjs";

/**
 * World of Warcraft's hero classes and Renown, applied to the item data the creator stages.
 *
 * The module does both in its sheet-drop handler, which the creator never goes through, so these
 * transforms have to leave an item exactly as that handler would: the e2e hero axis compares a
 * creator build against the module's own handler, and these pin the pieces of that contract down
 * without a world.
 */
const WOW = "dnd-world-warcraft";
const LAY_ON_HANDS = "Compendium.x.classes.Item.layOnHands000000";
const DEATH_COIL = "Compendium.dnd-world-warcraft.classes.Item.wowpdnDeathCoil0";
const EBON_BLADE = "Compendium.dnd-world-warcraft.classes.Item.wowpdnOathEbonBl";

const CONFIG_TABLES = {
  classIcons: { paladin: "badge-paladin.webp" },
  heroClasses: {
    paladin: [{
      name: "WOW.HeroClasses.DeathKnight", img: "badge-death-knight.webp", identifier: "death-knight",
      subclass: EBON_BLADE,
      replacedClassFeatures: { 1: { "lay-on-hands": DEATH_COIL } }
    }]
  },
  renownAdvancement: {
    class: {
      barbarian: { description: "<p>Earthen Ring</p>", heroClass: "shaman", options: ["Compendium.w.Item.ring"] },
      druid: { description: "<p>Cenarion</p>", options: ["Compendium.w.Item.cenarion"] }
    },
    race: { dwarf: { embed: "Compendium.w.book.JournalEntry.dwarf", options: ["Compendium.w.Item.ironforge"] } }
  }
};

/** A 2024-style Paladin, its advancement in dnd5e's id-keyed source shape. */
function paladin() {
  return {
    name: "Paladin", type: "class", img: "paladin.webp", flags: {},
    system: {
      identifier: "paladin",
      advancement: {
        grant1: { _id: "grant1", type: "ItemGrant", level: 1, configuration: { items: [{ uuid: LAY_ON_HANDS }] } },
        sub3: { _id: "sub3", type: "Subclass", level: 3, configuration: {} }
      }
    }
  };
}

describe("World of Warcraft hero classes and Renown", () => {
  beforeEach(() => {
    installFoundryShims();
    game.modules = { get: id => (id === WOW) ? { active: true, config: CONFIG_TABLES } : null };
    dnd5e.utils.staticID = id => `${id}`.padEnd(16, "0").slice(0, 16);
    dnd5e.settings.renownScore = false;
    globalThis.fromUuid = async uuid => (uuid === LAY_ON_HANDS) ? { system: { identifier: "lay-on-hands" } } : null;
  });

  it("offers nothing without the module", async () => {
    game.modules = { get: () => null };
    expect(heroClassesFor("paladin")).toEqual([]);
    const data = paladin();
    await transformItemData(data, { heroClass: "death-knight" });
    expect(data).toEqual(paladin());
  });

  it("lists a class's hero classes, localised", () => {
    expect(heroClassesFor("paladin")).toEqual([{
      identifier: "death-knight", name: "WOW.HeroClasses.DeathKnight", img: "badge-death-knight.webp", subclass: EBON_BLADE
    }]);
    expect(heroClassesFor("wizard")).toEqual([]);
  });

  it("makes the class the hero: name, badge, flag, locked subclass, swapped feature", async () => {
    const data = await applyHeroClass(paladin(), "death-knight");
    expect(data.name).toBe("WOW.HeroClasses.DeathKnight");
    expect(data.img).toBe("badge-death-knight.webp");
    expect(data.flags[WOW].heroClass).toBe("death-knight");
    expect(data.system.advancement.sub3.configuration.suggested).toEqual({ fixed: true, uuid: EBON_BLADE });
    expect(data.system.advancement.grant1.configuration.items).toEqual([{ uuid: DEATH_COIL }]);
  });

  it("works on the array advancement shape too", async () => {
    const data = paladin();
    data.system.advancement = Object.values(data.system.advancement);
    await applyHeroClass(data, "death-knight");
    expect(data.system.advancement[0].configuration.items[0].uuid).toBe(DEATH_COIL);
  });

  it("gives the plain class its badge, as the module's 'customize classes' drop does", async () => {
    const data = await transformItemData(paladin());
    expect(data.img).toBe("badge-paladin.webp");
    expect(data.name).toBe("Paladin");
  });

  it("adds no Renown while dnd5e's Renown rule is off", () => {
    const data = addRenown({ name: "Druid", type: "class", flags: {}, system: { identifier: "druid", advancement: {} } });
    expect(data.system.advancement).toEqual({});
  });

  it("adds the module's Renown choice: level 1 on a class, level 0 on a species", () => {
    dnd5e.settings.renownScore = true;
    const druid = addRenown({ name: "Druid", type: "class", flags: {}, system: { identifier: "druid", advancement: {} } });
    const [adv] = Object.values(druid.system.advancement);
    expect(adv.type).toBe("ItemChoice");
    expect(adv.configuration).toEqual({
      allowDrops: false, choices: { 1: { count: 1 } }, pool: [{ uuid: "Compendium.w.Item.cenarion" }], type: "renown"
    });
    const dwarf = addRenown({ name: "Dwarf", type: "race", flags: {}, system: { identifier: "dwarf", advancement: [] } });
    expect(dwarf.system.advancement[0].configuration.choices).toEqual({ 0: { count: 1 } });
    expect(dwarf.system.advancement[0].hint).toContain("@Embed[Compendium.w.book.JournalEntry.dwarf inline]");
  });

  it("adds Renown only once, and a hero-only Renown only to that hero", () => {
    dnd5e.settings.renownScore = true;
    const druid = { name: "Druid", type: "class", flags: {}, system: { identifier: "druid", advancement: {} } };
    addRenown(addRenown(druid));
    expect(Object.keys(druid.system.advancement)).toHaveLength(1);
    const barbarian = { name: "Barbarian", type: "class", flags: {}, system: { identifier: "barbarian", advancement: {} } };
    expect(Object.keys(addRenown(barbarian).system.advancement)).toHaveLength(0);
    barbarian.flags[WOW] = { heroClass: "shaman" };
    expect(Object.keys(addRenown(barbarian).system.advancement)).toHaveLength(1);
  });

  it("pairs Roving with Pet Specialization as one-or-the-other", () => {
    const PET = "Compendium.dnd-world-warcraft.classes.Item.wowrngPetSpecial";
    const ROVING = "Compendium.p.classes.Item.roving";
    const grant = items => ({ configuration: { optional: true, items } });
    expect(exclusiveGrantPair(grant([{ uuid: ROVING }, { uuid: PET, optional: true }]))).toEqual({ [ROVING]: PET });
    // Any other optional grant stays a list of independent boxes.
    expect(exclusiveGrantPair(grant([{ uuid: ROVING }, { uuid: "Compendium.x.Item.other", optional: true }]))).toBeNull();
    // Not one base to pair against: leave it alone rather than guess.
    expect(exclusiveGrantPair(grant([{ uuid: ROVING }, { uuid: "Compendium.x.Item.b" }, { uuid: PET, optional: true }]))).toBeNull();
    // A grant the module has not made optional is not its choice.
    expect(exclusiveGrantPair({ configuration: { items: [{ uuid: ROVING }, { uuid: PET }] } })).toBeNull();
    game.modules = { get: () => null };
    expect(exclusiveGrantPair(grant([{ uuid: ROVING }, { uuid: PET, optional: true }]))).toBeNull();
  });

  it("names the hero a creator build is played as", () => {
    const source = { card: () => ({ identifier: "paladin" }) };
    expect(chosenHeroClass({ classUuid: "x", heroClass: "death-knight" }, source)?.name).toBe("WOW.HeroClasses.DeathKnight");
    expect(chosenHeroClass({ classUuid: "x", heroClass: null }, source)).toBeNull();
  });
});

describe("hero class description", () => {
  it("drops the art a hero's page opens with, and nothing else", () => {
    const html = '<p>@Embed[Compendium.x.book.JournalEntry.a.JournalEntryPage.b caption=false classes="size-four"]</p><p>The Lich King created death knights.</p>';
    expect(stripLeadingEmbed(html)).toBe("<p>The Lich King created death knights.</p>");
    expect(stripLeadingEmbed("<p>No art here. @Embed[x]</p>")).toBe("<p>No art here. @Embed[x]</p>");
    expect(stripLeadingEmbed(null)).toBe("");
  });

  it("moves the art further down a page to the front, so it can sit beside the text", () => {
    const html = '<p>First.</p><p>@Embed[Compendium.x.Page.a classes="noborder"]</p><p>Second.</p>';
    expect(artFirst(html)).toBe('<p>@Embed[Compendium.x.Page.a classes="noborder"]</p><p>First.</p><p>Second.</p>');
    expect(artFirst("<p>Plain.</p>")).toBe("<p>Plain.</p>");
  });
});

/**
 * Spells with a prerequisite. The module files them on ordinary class lists (Frost Nova and Arcane
 * Pulse are both on the Wizard list); what makes one the Mage's or the Nightborne's is its
 * description: "Prerequisite: Mage Subclass", "Prerequisite: Nightborne Elf".
 */
describe("spells with a hero-class or lineage prerequisite", () => {
  const P = text => `<p><em>Prerequisite: ${text}</em></p><p>Body.</p>`;
  const ITEMS = [
    { _id: "frostNova", type: "spell", description: P("Mage Subclass") },
    { _id: "serpentSting", type: "spell", description: P("Hunter Subclass") },
    { _id: "felRush", type: "spell", description: P("Demon Hunter Subclass") },
    { _id: "livingFlame", type: "spell", description: P("Evoker Subclass") },
    { _id: "arcanePulse", type: "spell", description: P("Nightborne Elf") },
    { _id: "entropicEmbrace", type: "spell", description: P("Void Elf") },
    { _id: "dwarfThing", type: "spell", description: P("Dwarf") },
    { _id: "moonfire", type: "spell", description: "<p>A beam of moonlight.</p>" },
    { _id: "notASpell", type: "feat", description: P("Mage Subclass") },
    { _id: "nightborne", type: "feat", name: "Nightborne", system: { identifier: "nightborne-lineage", type: { value: "race", subtype: "lineage" } } },
    { _id: "nightElf", type: "feat", name: "Night Elf", system: { identifier: "night-elf-lineage", type: { value: "race", subtype: "lineage" } } },
    { _id: "voidElf", type: "feat", name: "Void Elf", system: { identifier: "void-elf-lineage", type: { value: "race", subtype: "lineage" } } }
  ];
  const HEROES = {
    wizard: [{ name: "WOW.HeroClasses.Mage", identifier: "mage", img: "" }],
    ranger: [{ name: "WOW.HeroClasses.DemonHunter", identifier: "demon-hunter", img: "" },
      { name: "WOW.HeroClasses.Hunter", identifier: "hunter", img: "" }],
    sorcerer: [{ name: "WOW.HeroClasses.Evoker", identifier: "evoker", img: "" }]
  };
  const pack = {
    metadata: { packageName: WOW }, documentName: "Item", collection: "dnd-world-warcraft.items",
    getIndex: async () => ITEMS.map(({ _id, type, name, system }) => ({ _id, type, name, system })),
    getDocuments: async ({ _id__in }) => ITEMS.filter(x => _id__in.includes(x._id))
      .map(x => ({ uuid: `Compendium.dnd-world-warcraft.items.Item.${x._id}`, system: { description: { value: x.description } } }))
  };
  const gated = async () => Object.fromEntries([...await prerequisiteSpellGates()].map(([u, g]) => [u.split(".").pop(), g.key]));

  beforeEach(() => {
    installFoundryShims();
    resetWarcraftDocs();
    game.modules = { get: id => (id === WOW) ? { active: true, config: { heroClasses: HEROES } } : null };
    game.packs = [pack, { metadata: { packageName: "dnd5e" }, documentName: "Item", getIndex: async () => { throw new Error("not read"); } }];
  });

  it("gates exactly the spells whose description names a hero class or a lineage", async () => {
    expect(await gated()).toEqual({
      frostNova: "hero:mage", serpentSting: "hero:hunter", felRush: "hero:demon-hunter", livingFlame: "hero:evoker",
      arcanePulse: "lineage:nightborne-lineage", entropicEmbrace: "lineage:void-elf-lineage"
    });
  });

  it("gates nothing without the module", async () => {
    game.modules = { get: () => null };
    expect((await prerequisiteSpellGates()).size).toBe(0);
  });

  it("reads the prerequisite line, in English or as the book's leading italic line", () => {
    expect(prerequisiteText(P("Mage Subclass"))).toBe("Mage Subclass");
    expect(prerequisiteText("<p><em>Voraussetzung: Magier-Unterklasse</em></p><p>…</p>")).toBe("Magier-Unterklasse");
    expect(prerequisiteText("<p>Text.</p><p>Prerequisite: Priest Subclass</p>")).toBe("Priest Subclass");
    expect(prerequisiteText("<p>A beam of moonlight.</p>")).toBe("");
  });

  it("matches the hero the prerequisite starts with — never Hunter for Demon Hunter", () => {
    const heroes = [...HEROES.ranger, ...HEROES.wizard].map(h => ({ ...h, name: h.name.split(".").pop() }));
    expect(heroForPrerequisite("Demon Hunter Subclass", heroes)?.identifier).toBe("demon-hunter");
    expect(heroForPrerequisite("Hunter Subclass", heroes)?.identifier).toBe("hunter");
    expect(heroForPrerequisite("Nightborne Elf", heroes)).toBeNull();
    expect(heroForPrerequisite("Magier-Unterklasse", [{ identifier: "mage", name: "Magier" }])?.identifier).toBe("mage");
    expect(heroForPrerequisite("Magierin", [{ identifier: "mage", name: "Magier" }])).toBeNull();
  });

  it("matches the lineage the prerequisite starts with — never Night Elf for Nightborne", () => {
    const lineages = [{ identifier: "night-elf-lineage", name: "Night Elf" }, { identifier: "nightborne-lineage", name: "Nightborne" },
      { identifier: "void-elf-lineage", name: "Void Elf" }];
    expect(lineageForPrerequisite("Nightborne Elf", lineages)?.identifier).toBe("nightborne-lineage");
    expect(lineageForPrerequisite("Night Elf", lineages)?.identifier).toBe("night-elf-lineage");
    expect(lineageForPrerequisite("Void Elf", lineages)?.identifier).toBe("void-elf-lineage");
    expect(lineageForPrerequisite("Blood Elf", lineages)).toBeNull();
  });

  it("reads what a character meets off its items: hero flags and lineage feats, the incoming class included", () => {
    const cls = hero => ({ type: "class", getFlag: (scope, key) => ((scope === WOW) && (key === "heroClass") ? hero : undefined) });
    const lineage = id => ({ type: "feat", system: { identifier: id, type: { value: "race", subtype: "lineage" } } });
    const actor = { items: [cls("death-knight"), cls(undefined), lineage("void-elf-lineage"), { type: "feat", system: { identifier: "alert" } }] };
    expect([...prerequisiteKeysOf(actor, cls("mage"))]).toEqual(["hero:death-knight", "lineage:void-elf-lineage", "hero:mage"]);
    expect(prerequisiteKeysOf(null).size).toBe(0);
  });

  it("reads what a creator build meets: its hero class and the lineage picked for its species", async () => {
    await prerequisiteSpellGates();
    const state = {
      heroClass: "mage",
      choiceCache: { sources: [{ key: "species", requirements: [{ lineage: true, selKey: "lin", source: "species",
        options: [{ key: "Compendium.dnd-world-warcraft.items.Item.nightborne", label: "Nightborne" }] }] }] },
      advChoices: { species: { lin: ["Compendium.dnd-world-warcraft.items.Item.nightborne"] } }
    };
    expect([...prerequisiteKeysOfBuild(state)]).toEqual(["hero:mage", "lineage:nightborne-lineage"]);
    expect([...prerequisiteKeysOfBuild({ heroClass: null })]).toEqual([]);
  });

  it("flags only the spells whose prerequisite is unmet", () => {
    const rows = [{ name: "Frost Nova", prereqKey: "hero:mage" }, { name: "Arcane Pulse", prereqKey: "lineage:nightborne-lineage" }, { name: "Shield" }];
    expect(isUnmetPrereqSpell(rows[0], new Set(["hero:mage"]))).toBe(false);
    expect(isUnmetPrereqSpell(rows[2], new Set())).toBe(false);
    expect(markUnmetPrereqSpells(rows, new Set(["lineage:nightborne-lineage"]))).toBe(true);
    expect(rows.map(r => !!r.prereqUnmet)).toEqual([true, false, false]);
    expect(markUnmetPrereqSpells([{ prereqKey: "hero:mage" }], new Set(["hero:mage"]))).toBe(false);
  });
});
