import { beforeEach, describe, expect, it, vi } from "vitest";
import { installFoundryShims } from "./helpers/foundry-shims.mjs";
import { LevelUpDriver } from "../scripts/levelup/manager-driver.mjs";
import { levelStep } from "../scripts/levelup/steps/level-step.mjs";
import { giveToContext, giveToPlayer } from "../scripts/build/give-to-player.mjs";
import { readFileSync } from "node:fs";
import { CreatorState } from "../scripts/state/creator-state.mjs";

beforeEach(() => installFoundryShims());

/* -------------------------------------------- */
/*  The class's suggested subclass               */
/* -------------------------------------------- */

/**
 * dnd5e's Subclass advancement starts its step on `configuration.suggested.uuid`. The driver walks
 * the advancements itself, so it applies the same suggestion once the walk is over; the player can
 * still change it.
 */
describe("suggested subclass", () => {
  /** A subclass decision as `prepare()` records it, with an advancement that remembers its pick. */
  function subclassRecord(suggested, value = {}) {
    return {
      level: 3, screenLevel: 3, classLevel: 3, featSynth: null, item: null,
      advancement: { type: "Subclass", configuration: { suggested }, value }
    };
  }

  /** A driver with no walk left, so `prepare()` goes straight to its after-walk work. */
  function makeDriver(subclassSteps) {
    class AdvancementManagerStub {
      static flowsForLevel() { return []; }
    }
    const manager = new AdvancementManagerStub();
    manager.actor = { system: { details: { level: 2 } }, items: { get: () => null } };
    manager.clone = { items: { get: () => null, [Symbol.iterator]: () => [][Symbol.iterator]() }, reset: () => {} };
    manager.steps = [];
    const driver = new LevelUpDriver(manager);
    driver.subclassSteps = subclassSteps;
    driver.resolveSubclass = vi.fn(async (rec, uuid) => { rec.advancement.value = { uuid }; });
    driver.selectSubclass = vi.fn(async () => {});
    return driver;
  }

  it("starts an open decision on the class's suggestion", async () => {
    const rec = subclassRecord({ uuid: "Compendium.x.Item.suggested" });
    const driver = makeDriver([rec]);
    await driver.prepare();
    expect(driver.resolveSubclass).toHaveBeenCalledWith(rec, "Compendium.x.Item.suggested");
    expect(rec.advancement.value.uuid).toBe("Compendium.x.Item.suggested");
  });

  it("leaves a decision that already holds a subclass alone", async () => {
    const rec = subclassRecord({ uuid: "Compendium.x.Item.suggested" }, { uuid: "Compendium.x.Item.kept" });
    const driver = makeDriver([rec]);
    await driver.prepare();
    expect(driver.resolveSubclass).not.toHaveBeenCalled();
    expect(rec.advancement.value.uuid).toBe("Compendium.x.Item.kept");
  });

  it("does nothing for a class with no suggestion", async () => {
    const rec = subclassRecord(undefined);
    const driver = makeDriver([rec]);
    await driver.prepare();
    expect(driver.resolveSubclass).not.toHaveBeenCalled();
  });

  // `selectSubclass` toggles: answering the subclass already held would clear it.
  it("a headless answer naming the held subclass leaves it in place", async () => {
    const rec = subclassRecord({ uuid: "Compendium.x.Item.suggested" }, { uuid: "Compendium.x.Item.suggested" });
    const driver = makeDriver([rec]);
    await driver.autoResolve({
      hp: () => "avg", size: () => null, grantAbility: () => null,
      subclass: () => "Compendium.x.Item.suggested",
      asi: () => null, traitKeys: () => [], defer: () => false, choiceUuids: () => []
    });
    expect(driver.selectSubclass).not.toHaveBeenCalled();
  });

  it("a headless answer naming another subclass still switches to it", async () => {
    const rec = subclassRecord({ uuid: "Compendium.x.Item.suggested" }, { uuid: "Compendium.x.Item.suggested" });
    const driver = makeDriver([rec]);
    await driver.autoResolve({
      hp: () => "avg", size: () => null, grantAbility: () => null,
      subclass: () => "Compendium.x.Item.other",
      asi: () => null, traitKeys: () => [], defer: () => false, choiceUuids: () => []
    });
    expect(driver.selectSubclass).toHaveBeenCalledWith(rec, "Compendium.x.Item.other");
  });
});

/* -------------------------------------------- */
/*  Quiet levels                                 */
/* -------------------------------------------- */

describe("a level with nothing to choose", () => {
  const hp = (level, value = "avg") => ({ level, screenLevel: level, value });
  const state = (extra = {}) => ({
    hpSteps: [hp(4), hp(5)], subclassSteps: [], asiSteps: [], choiceSteps: [], traitSteps: [],
    grantSteps: [], optionalGrantSteps: [], nativeSteps: [], ...extra
  });

  it("is quiet when hit points are its only decision and they start answered", () => {
    expect(levelStep(5).isQuiet(state())).toBe(true);
  });

  it("is not quiet when it carries any other decision", () => {
    const asi = { level: 4, screenLevel: 4 };
    expect(levelStep(4).isQuiet(state({ asiSteps: [asi] }))).toBe(false);
    expect(levelStep(5).isQuiet(state({ asiSteps: [asi] }))).toBe(true);
  });

  it("is not quiet while its hit points are unanswered", () => {
    expect(levelStep(5).isQuiet(state({ hpSteps: [hp(5, null)] }))).toBe(false);
  });

  it("is off unless the GM turns it on", () => {
    expect(game.settings.get("sogrom-dnd5e-character-creator", "levelUpSkipQuiet")).toBe(false);
  });
});

/* -------------------------------------------- */
/*  Give to a player                             */
/* -------------------------------------------- */

describe("give a GM-built character to a player", () => {
  const users = list => ({
    filter: fn => list.filter(fn),
    get: id => list.find(u => u.id === id)
  });
  let errors;

  beforeEach(() => {
    errors = [];
    globalThis.ui = { notifications: { error: msg => errors.push(msg) } };
    globalThis.CONST = { DOCUMENT_OWNERSHIP_LEVELS: { OWNER: 3 } };
  });

  function world({ isGM = true } = {}) {
    const ann = { id: "uAnn", name: "Ann", isGM: false, character: null, update: vi.fn(async function(d) { Object.assign(this, d); }) };
    const bo = { id: "uBo", name: "Bo", isGM: false, character: { id: "old" }, update: vi.fn(async () => {}) };
    const gm = { id: "uGm", name: "GM", isGM: true };
    game.user = { isGM };
    game.users = users([bo, gm, ann]);
    return { ann, bo, gm };
  }

  it("lists the players, not the GMs, sorted by name, with keeping it first", () => {
    world();
    const ctx = giveToContext({ actor: null, giveTo: "" });
    expect(ctx.options.map(o => o.value)).toEqual(["", "uAnn", "uBo"]);
    expect(ctx.options[0].selected).toBe(true);
  });

  it("is offered only to a GM building a new character", () => {
    world({ isGM: false });
    expect(giveToContext({ actor: null, giveTo: "" })).toBeNull();
    world();
    expect(giveToContext({ actor: { id: "blank" }, giveTo: "" })).toBeNull();
  });

  it("forgets a player who has left the world", () => {
    world();
    const ctx = giveToContext({ actor: null, giveTo: "uGone" });
    expect(ctx.options[0].selected).toBe(true);
  });

  it("starts a new build keeping the character", () => {
    expect(new CreatorState().giveTo).toBe("");
  });

  // Create on the quick screen and on a Foundry ready-made character never reaches Review, so the
  // list has to be on those screens too, and all three must be the same shared partial.
  it("is offered on Review, the quick screen and the ready-made screen alike", () => {
    const partial = "modules/sogrom-dnd5e-character-creator/templates/parts/give-to.hbs";
    for ( const file of ["templates/steps/review.hbs", "templates/parts/threshold.hbs", "templates/parts/entry-chooser.hbs"] ) {
      expect(readFileSync(file, "utf8"), file).toContain(partial);
    }
    expect(readFileSync("templates/parts/give-to.hbs", "utf8")).toContain("data-give-to");
  });

  it("makes the player owner and assigns the character when they have none", async () => {
    const { ann } = world();
    const actor = { id: "aNew", update: vi.fn(async () => {}) };
    expect(await giveToPlayer(actor, "uAnn")).toBe(true);
    expect(actor.update).toHaveBeenCalledWith({ "ownership.uAnn": 3 });
    expect(ann.update).toHaveBeenCalledWith({ character: "aNew" });
  });

  it("leaves a player's existing character assignment alone", async () => {
    const { bo } = world();
    const actor = { id: "aNew", update: vi.fn(async () => {}) };
    expect(await giveToPlayer(actor, "uBo")).toBe(true);
    expect(bo.update).not.toHaveBeenCalled();
  });

  it("reports a failed hand-over without throwing", async () => {
    world();
    const actor = { id: "aNew", update: vi.fn(async () => { throw new Error("denied"); }) };
    expect(await giveToPlayer(actor, "uAnn")).toBe(false);
    expect(errors).toHaveLength(1);
  });
});
