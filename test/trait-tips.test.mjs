import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { traitTip, strongAbilities, withTraitTips, abilityLegend } from "../scripts/data/trait-tips.mjs";
import { resolveChoices } from "../scripts/data/choice-resolver.mjs";

/**
 * Hover explainers and ability tags on trait options. The text is always dnd5e's (a rules page or a
 * compendium item named in CONFIG), so what is pinned here is which key reaches which uuid, which
 * keys get nothing, and when an ability counts as one of the character's best.
 */

const RULE = id => `Compendium.dnd5e.content24.JournalEntry.rules.JournalEntryPage.${id}`;
const DND5E = {
  skills: { arc: { ability: "int", reference: RULE("arcana") }, sur: { ability: "wis", reference: RULE("survival") } },
  abilities: {
    str: { label: "Strength", abbreviation: "STR", reference: RULE("str") },
    int: { label: "Intelligence", abbreviation: "INT", reference: RULE("int") },
    wis: { label: "Wisdom", abbreviation: "WIS", reference: RULE("wis") },
    con: { label: "Constitution", abbreviation: "CON" },
    dex: { label: "Dexterity", abbreviation: "DEX" }
  },
  tools: { smith: { ability: "str", id: "Compendium.dnd5e.equipment24.Item.smith" } },
  weaponIds: { longsword: "Compendium.dnd5e.equipment24.Item.longsword" }
};

beforeEach(() => {
  vi.stubGlobal("CONFIG", { ...globalThis.CONFIG, DND5E });
  vi.stubGlobal("game", { ...globalThis.game, i18n: {
    lang: "en",
    localize: k => k.split(".").pop(),
    format: (k, d) => `${k.split(".").pop()}:${Object.values(d).join(",")}`
  } });
});
afterEach(() => vi.unstubAllGlobals());

describe("traitTip", () => {
  it("points a skill and a save at their rules pages, with their ability", () => {
    expect(traitTip("skills:arc")).toEqual({ tipUuid: RULE("arcana"), tipKind: "rule", ability: "int" });
    expect(traitTip("saves:str")).toEqual({ tipUuid: RULE("str"), tipKind: "rule", ability: "str" });
  });

  it("points a tool and a weapon at their items, through the category segments", () => {
    expect(traitTip("tool:art:smith")).toEqual({ tipUuid: DND5E.tools.smith.id, tipKind: "item", ability: "str" });
    expect(traitTip("weapon:mar:longsword")).toEqual({ tipUuid: DND5E.weaponIds.longsword, tipKind: "item" });
  });

  it("gives nothing for languages, armour, unknown keys and wildcards", () => {
    for ( const k of ["languages:standard:elvish", "armor:lgt", "skills:zzz", "skills:*", "med", null] ) {
      expect(traitTip(k)).toEqual({});
    }
  });

  it("keeps the ability but no tip when dnd5e names no page", () => {
    expect(traitTip("saves:con")).toEqual({ ability: "con" });
  });
});

describe("strongAbilities", () => {
  it("is the two highest, plus any tied with the second", () => {
    expect(strongAbilities({ str: 8, dex: 14, con: 13, int: 17, wis: 12, cha: 10 })).toEqual(new Set(["int", "dex"]));
    expect(strongAbilities({ str: 15, dex: 15, con: 15, int: 8 })).toEqual(new Set(["str", "dex", "con"]));
  });

  it("is empty while every score is equal, or with no scores", () => {
    expect(strongAbilities({ str: 8, dex: 8, con: 8 })).toEqual(new Set());
    expect(strongAbilities(null)).toEqual(new Set());
  });
});

describe("withTraitTips", () => {
  it("stamps the tip, the tooltip class and the ability tag", () => {
    const [arc, sur] = withTraitTips([{ key: "skills:arc" }, { key: "skills:sur" }], new Set(["int"]));
    expect(arc).toMatchObject({ tipUuid: RULE("arcana"), tipClass: "rule-tooltip", abilityAbbr: "INT", abilityStrong: true });
    expect(sur).toMatchObject({ abilityAbbr: "WIS", abilityStrong: false });
  });

  it("leaves an option's own document link as its tooltip", () => {
    const [tool] = withTraitTips([{ key: "tool:art:smith", uuid: "Compendium.x.Item.smith" }]);
    expect(tool.tipUuid).toBeUndefined();
    expect(tool.abilityAbbr).toBe("STR");
  });

  it("writes a legend only when something is highlighted", () => {
    const t = (k, d) => game.i18n.format(k, d);
    const strong = new Set(["int", "wis"]);
    expect(abilityLegend(withTraitTips([{ key: "skills:arc" }], strong), strong, t)).toBe("abilityLegend:Intelligence and Wisdom");
    expect(abilityLegend(withTraitTips([{ key: "skills:arc" }], new Set()), new Set(), t)).toBeNull();
  });
});

describe("on the creation Choices page", () => {
  it("tags a class's skill choice from the character's final scores", async () => {
    const cls = { uuid: "Class.wizard", name: "Wizard", type: "class", system: { identifier: "wizard", advancement: [
      { _id: "skills", type: "Trait", level: 1, title: "Skills",
        configuration: { mode: "default", grants: [], choices: [{ count: 1, pool: ["skills:arc", "skills:sur"] }] } }
    ] } };
    vi.stubGlobal("fromUuid", async u => (u === cls.uuid ? cls : null));
    vi.stubGlobal("dnd5e", { documents: { Trait: { keyLabel: k => k, keyIcon: () => null } } });
    const state = {
      classUuid: cls.uuid, speciesUuid: null, backgroundUuid: null, advChoices: {},
      finalScores: () => ({ str: 8, dex: 14, con: 13, int: 17, wis: 12, cha: 10 })
    };
    const resolved = await resolveChoices(state, { card: () => null, subclasses: async () => [] });
    const req = resolved.sources.flatMap(s => s.requirements).find(r => r.type === "Trait");
    expect(req.options.map(o => [o.key, o.abilityAbbr, o.abilityStrong, o.tipUuid])).toEqual([
      ["skills:arc", "INT", true, RULE("arcana")],
      ["skills:sur", "WIS", false, RULE("survival")]
    ]);
    expect(req.abilityLegend).toBe("abilityLegend:Dexterity and Intelligence");
  });
});
