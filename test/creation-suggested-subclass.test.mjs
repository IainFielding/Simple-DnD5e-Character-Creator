import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { resolveChoices } from "../scripts/data/choice-resolver.mjs";

/**
 * A class that takes its subclass at level 1 (the 2014 Cleric, Sorcerer and Warlock) and names a
 * suggested one in its Subclass advancement. dnd5e's manager starts the step on the suggestion, so
 * the Choices page does too: picked once, recommended, and changeable unless it is fixed.
 */

const SUBCLASSES = [
  { uuid: "Sub.life", name: "Life Domain", img: "l.webp" },
  { uuid: "Sub.light", name: "Light Domain", img: "g.webp" }
];

function cleric(suggested) {
  return {
    uuid: "Class.cleric", name: "Cleric", img: "c.webp", type: "class",
    system: { identifier: "cleric", source: { rules: "2014" }, advancement: [
      { _id: "sub", type: "Subclass", level: 1, title: "Divine Domain", configuration: { suggested } }
    ] }
  };
}

const source = { card: () => null, subclasses: async () => SUBCLASSES };
const blank = () => ({ classUuid: "Class.cleric", speciesUuid: null, backgroundUuid: null, advChoices: {} });
const subclassReq = resolved => resolved.sources.flatMap(s => s.requirements).find(r => r.type === "Subclass");

describe("creation: the class's suggested subclass", () => {
  let cls;
  beforeEach(() => {
    vi.stubGlobal("fromUuid", async u => (u === "Class.cleric" ? cls : null));
    vi.stubGlobal("game", { ...globalThis.game, i18n: {
      localize: k => k.split(".").pop(),
      format: (k, d) => `${k.split(".").pop()}:${Object.values(d ?? {}).join(",")}`
    } });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("starts on the suggestion and marks it recommended", async () => {
    cls = cleric({ uuid: "Sub.light" });
    const state = blank();
    const req = subclassReq(await resolveChoices(state, source));
    expect(state.advChoices.class.sub).toEqual(["Sub.light"]);
    expect(req.options.map(o => o.key)).toEqual(["Sub.life", "Sub.light"]);
    expect(req.options.find(o => o.key === "Sub.light").recommended).toBe(true);
    expect(req.options.find(o => o.key === "Sub.light").recommendTip).toBe("suggested:Cleric");
  });

  it("does not put the suggestion back after the player clears it", async () => {
    cls = cleric({ uuid: "Sub.light" });
    const state = blank();
    state.advChoices.class = { sub: [] };
    await resolveChoices(state, source);
    expect(state.advChoices.class.sub).toEqual([]);
  });

  it("keeps a different pick the player made", async () => {
    cls = cleric({ uuid: "Sub.light" });
    const state = blank();
    state.advChoices.class = { sub: ["Sub.life"] };
    await resolveChoices(state, source);
    expect(state.advChoices.class.sub).toEqual(["Sub.life"]);
  });

  it("offers only a fixed suggestion", async () => {
    cls = cleric({ uuid: "Sub.light", fixed: true });
    const req = subclassReq(await resolveChoices(blank(), source));
    expect(req.options.map(o => o.key)).toEqual(["Sub.light"]);
  });

  it("ignores a suggestion the list does not carry", async () => {
    cls = cleric({ uuid: "Sub.missing", fixed: true });
    const state = blank();
    const req = subclassReq(await resolveChoices(state, source));
    expect(req.options).toHaveLength(2);
    expect(state.advChoices.class.sub).toBeUndefined();
  });

  it("asks as before when the class suggests nothing", async () => {
    cls = cleric(undefined);
    const state = blank();
    const req = subclassReq(await resolveChoices(state, source));
    expect(req.options).toHaveLength(2);
    expect(state.advChoices.class.sub).toBeUndefined();
  });
});
