import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { resolveChoices, choicesComplete } from "../scripts/data/choice-resolver.mjs";

/**
 * A Trait choice whose pool the character already holds. dnd5e drops held traits from the pool and
 * stops asking once none remain (`TraitAdvancement#availableChoices`); the creator used to keep the
 * full "Choose N" over greyed-out cards, which blocked Next for good. Reported against a user's
 * homebrew Artificer that both grants Light/Medium/Shields and pools the same three as "Choose 3".
 */

const ARMOR = ["armor:lgt", "armor:med", "armor:shl"];

function artificer({ choicePool = ARMOR, count = 3 } = {}) {
  return {
    uuid: "Class.artificer", name: "Artificer", img: "a.webp", type: "class",
    system: { identifier: "artificer", source: { rules: "2024" }, advancement: [
      { _id: "grant", type: "Trait", level: 1, title: "",
        configuration: { mode: "default", grants: ARMOR, choices: [] } },
      { _id: "pick", type: "Trait", level: 1, title: "Armor Training",
        configuration: { mode: "default", grants: [], choices: [{ count, pool: choicePool }] } }
    ] }
  };
}

const source = { card: () => null, subclasses: async () => [] };
const blank = () => ({ classUuid: "Class.artificer", speciesUuid: null, backgroundUuid: null, advChoices: {} });
const traitReqs = resolved => resolved.sources.flatMap(s => s.requirements).filter(r => r.type === "Trait");

describe("trait choice over a pool the build already holds", () => {
  let cls;
  beforeEach(() => {
    vi.stubGlobal("fromUuid", async u => (u === "Class.artificer" ? cls : null));
    vi.stubGlobal("dnd5e", { documents: { Trait: { keyLabel: k => k, keyIcon: () => null } } });
    // Echo the key's last segment and its data, so the source name reaching the tooltip is checkable.
    vi.stubGlobal("game", { ...globalThis.game, i18n: {
      localize: k => k.split(".").pop(),
      format: (k, d) => `${k.split(".").pop()}:${Object.values(d).join(",")}`
    } });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("keeps the row, ticked and explained, when every option is already granted", async () => {
    cls = artificer();
    const resolved = await resolveChoices(blank(), source);
    const [req] = traitReqs(resolved);
    expect(req.count).toBe(0);
    expect(req.complete).toBe(true);
    expect(req.allHeld).toBe(true);
    expect(req.heldNote).toBeTruthy();
    // Every card badged "Known", the tooltip naming the class that grants it.
    expect(req.options.every(o => o.known && o.disabled)).toBe(true);
    expect(req.options[0].disabledReason).toBe("grantedBy:Artificer");
    // The hint describes the choice without asking for picks that cannot be made.
    expect(req.hint).not.toMatch(/choose/i);
    expect(choicesComplete(resolved)).toBe(true);
  });

  it("names the origin, not the granting feature, in the tooltip", async () => {
    // The Thieves' Cant shape: the grant sits on a feature named for what it grants, so naming the
    // feature would read "Already granted by Thieves' Cant". The row's own source chip says "Rogue".
    const feature = { uuid: "Feature.cant", name: "Armor Training", type: "feat", system: { advancement: [
      { _id: "grant", type: "Trait", level: 1, title: "", configuration: { mode: "default", grants: ARMOR, choices: [] } }
    ] } };
    cls = artificer();
    cls.system.advancement[0] = { _id: "feat", type: "ItemGrant", level: 1, configuration: { items: [{ uuid: feature.uuid }] } };
    vi.stubGlobal("fromUuid", async u => ({ "Class.artificer": cls, [feature.uuid]: feature })[u] ?? null);
    const [req] = traitReqs(await resolveChoices(blank(), source));
    expect(req.options[0].disabledReason).toBe("grantedBy:Artificer");
  });

  it("asks only for what is left when part of the pool is held", async () => {
    cls = artificer({ choicePool: [...ARMOR, "armor:hvy"], count: 3 });
    const resolved = await resolveChoices(blank(), source);
    const [req] = traitReqs(resolved);
    expect(req.count).toBe(1);
    expect(req.options.filter(o => !o.disabled).map(o => o.key)).toEqual(["armor:hvy"]);
    expect(req.options.every(o => o.count === 1)).toBe(true);
    expect(req.options.filter(o => o.known).map(o => o.key)).toEqual(ARMOR);
    expect(req.allHeld).toBe(false);
    expect(req.complete).toBe(false);
  });
});
