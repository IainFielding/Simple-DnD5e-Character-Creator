import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { resolveChoices, choicesComplete } from "../scripts/data/choice-resolver.mjs";

/**
 * A Trait choice that asks for more than its pool holds, on an advancement that allows replacements.
 * An imported Rogue class can carry Thieves' Cant as "choose 2 languages" from a pool of one
 * (`languages:exotic:cant`), because its second language is a free choice the import could not
 * name. dnd5e fills the first pick from the pool and, the pool spent, offers every language for the
 * second (`TraitAdvancement#availableChoices`). The Choices page offered only Thieves' Cant and could
 * never be finished.
 */

const LANGUAGES = {
  "languages:standard": { label: "Standard", children: {
    "languages:standard:common": { label: "Common" },
    "languages:standard:gnomish": { label: "Gnomish" }
  } },
  "languages:exotic": { label: "Exotic", children: {
    "languages:exotic:cant": { label: "Thieves' Cant" }
  } },
  "languages:ALL": { label: "All Languages" }
};

function rogue({ allowReplacements = true, pool = ["languages:exotic:cant"], count = 2, extra = [] } = {}) {
  return {
    uuid: "Class.rogue", name: "Rogue", img: "r.webp", type: "class",
    system: { identifier: "rogue", source: { rules: "2024" }, advancement: [
      ...extra,
      { _id: "cant", type: "Trait", level: 1, title: "Thieves' Cant",
        configuration: { mode: "default", allowReplacements, grants: [], choices: [{ count, pool }] } }
    ] }
  };
}

const source = { card: () => null, subclasses: async () => [] };
const blank = () => ({ classUuid: "Class.rogue", speciesUuid: null, backgroundUuid: null, advChoices: {} });
const cantReq = resolved => resolved.sources.flatMap(s => s.requirements).find(r => r.advId === "cant");

describe("a Trait choice too big for its pool, with replacements allowed", () => {
  let cls;
  beforeEach(() => {
    vi.stubGlobal("fromUuid", async u => (u === "Class.rogue" ? cls : null));
    vi.stubGlobal("dnd5e", { documents: { Trait: {
      keyLabel: k => k.split(":").pop(), keyIcon: () => null,
      choices: async () => LANGUAGES
    } } });
    vi.stubGlobal("game", { ...globalThis.game, i18n: {
      localize: k => k.split(".").pop(),
      format: (k, d) => `${k.split(".").pop()}:${Object.values(d ?? {}).join(",")}`
    } });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("offers every language for the picks the pool cannot fill", async () => {
    cls = rogue();
    const req = cantReq(await resolveChoices(blank(), source));
    expect(req.count).toBe(2);
    expect(req.options.map(o => o.key).sort()).toEqual(
      ["languages:exotic:cant", "languages:standard:common", "languages:standard:gnomish"]);
  });

  it("never offers dnd5e's All Languages entry", async () => {
    cls = rogue();
    const req = cantReq(await resolveChoices(blank(), source));
    expect(req.options.some(o => o.key.endsWith(":ALL"))).toBe(false);
  });

  it("can be finished with Thieves' Cant and one other language", async () => {
    cls = rogue();
    const state = blank();
    state.advChoices.class = { "cant#0": ["languages:exotic:cant", "languages:standard:gnomish"] };
    const resolved = await resolveChoices(state, source);
    expect(cantReq(resolved).complete).toBe(true);
    expect(choicesComplete(resolved)).toBe(true);
    expect(state.advChoices.class["cant#0"]).toEqual(["languages:exotic:cant", "languages:standard:gnomish"]);
  });

  it("widens when another source already gives the pool's only option", async () => {
    // The class also grants Thieves' Cant outright elsewhere, so the one-language pool is spent.
    cls = rogue({ count: 1, extra: [{ _id: "grant", type: "Trait", level: 1, title: "",
      configuration: { mode: "default", grants: ["languages:exotic:cant"], choices: [] } }] });
    const req = cantReq(await resolveChoices(blank(), source));
    expect(req.options.filter(o => !o.disabled).map(o => o.key).sort())
      .toEqual(["languages:standard:common", "languages:standard:gnomish"]);
    expect(req.count).toBe(1);
  });

  it("leaves a pool with room for every pick alone", async () => {
    cls = rogue({ pool: ["languages:exotic:cant", "languages:standard:gnomish"], count: 2 });
    const req = cantReq(await resolveChoices(blank(), source));
    expect(req.options.map(o => o.key).sort()).toEqual(["languages:exotic:cant", "languages:standard:gnomish"]);
  });

  it("does not widen without allowReplacements, as dnd5e does not", async () => {
    cls = rogue({ allowReplacements: false });
    const req = cantReq(await resolveChoices(blank(), source));
    expect(req.options.map(o => o.key)).toEqual(["languages:exotic:cant"]);
  });
});
