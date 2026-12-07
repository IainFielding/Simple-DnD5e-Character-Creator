import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolveChoices, choicesComplete } from "../scripts/data/choice-resolver.mjs";
import { checkItem } from "../scripts/data/diagnostics.mjs";

/**
 * A real imported 2024 Rogue class, from issue #94, run through the creation Choices page and the
 * Diagnostics content checks. Imported classes differ from dnd5e's own in ways hand-written stubs
 * miss, and this file keeps the creator honest against one exactly as a user's world held it:
 *
 * - Thieves' Cant is a Trait on the class asking for 2 languages from a pool of one, with
 *   replacements allowed. The #94 bug: on 3.6.1 the Choices page could never be finished, and
 *   from 3.6.2 it finished with only Thieves' Cant, one language short.
 * - Skills, tools and armor each come twice, once for the original class and once for
 *   multiclassing (`classRestriction`), so only one of each pair may reach creation.
 * - Advancements are keyed by id and named with `name`, not `title`.
 *
 * The fixture is trimmed to what the creator reads (no description or hint text), and the source
 * world's pack name is replaced with `world.imported-classes`.
 */
const ROGUE = JSON.parse(readFileSync(new URL("./fixtures/imported-rogue-2024.json", import.meta.url), "utf8"));
const advs = Object.values(ROGUE.system.advancement);
const CANT_ID = advs.find(a => a.name?.startsWith("Thieves"))._id;
const FEATURES = advs.filter(a => a.type === "ItemGrant").flatMap(a => a.configuration.items.map(i => i.uuid));

const SKILLS = Object.fromEntries(["acr", "ani", "arc", "ath", "dec", "his", "ins", "itm", "inv", "med", "nat",
  "prc", "prf", "per", "rel", "slt", "ste", "sur"].map(k => [`skills:${k}`, { label: k }]));
const CHOICES = {
  skills: SKILLS,
  languages: {
    "languages:standard": { label: "Standard", children: {
      "languages:standard:common": { label: "Common" },
      "languages:standard:elvish": { label: "Elvish" }
    } },
    "languages:exotic": { label: "Exotic", children: { "languages:exotic:cant": { label: "Thieves' Cant" } } },
    "languages:ALL": { label: "All Languages" }
  },
  tool: { "tool:thief": { label: "Thieves' Tools" } }
};
const flat = (sc, out = new Set()) => {
  for ( const [k, v] of Object.entries(sc) ) {
    if ( v.children ) flat(v.children, out);
    else out.add(k);
  }
  return out;
};

const source = { card: () => null, subclasses: async () => [] };
const blank = () => ({ classUuid: "Class.rogue", speciesUuid: null, backgroundUuid: null, advChoices: {} });
const reqs = resolved => resolved.sources.flatMap(s => s.requirements);

beforeEach(() => {
  vi.stubGlobal("fromUuid", async u => {
    if ( u === "Class.rogue" ) return ROGUE;
    if ( FEATURES.includes(u) ) return { uuid: u, name: "Feature", type: "feat", system: { advancement: {} } };
    return null;
  });
  vi.stubGlobal("fromUuidSync", u => (FEATURES.includes(u) ? { uuid: u } : null));
  vi.stubGlobal("dnd5e", { documents: { Trait: {
    keyLabel: k => k.split(":").pop(), keyIcon: () => null,
    choices: async type => CHOICES[type] ?? {},
    mixedChoices: async set => {
      const out = new Set();
      for ( const k of set ) {
        if ( k.endsWith(":*") ) for ( const e of flat(CHOICES[k.split(":")[0]] ?? {}) ) out.add(e);
        else out.add(k);
      }
      out.add("languages:ALL");
      return { asSet: () => out, ...Object.fromEntries([...out].map(k => [k, { label: k }])) };
    }
  } } });
  vi.stubGlobal("game", { ...globalThis.game, i18n: {
    localize: k => k.split(".").pop(),
    format: (k, d) => `${k.split(".").pop()}:${Object.values(d ?? {}).join(",")}`
  } });
});
afterEach(() => vi.unstubAllGlobals());

describe("an imported 2024 Rogue on the Choices page", () => {
  it("asks Thieves' Cant for 2 languages and offers every language, without All Languages", async () => {
    const cant = reqs(await resolveChoices(blank(), source)).find(r => r.advId === CANT_ID);
    expect(cant.count).toBe(2);
    const keys = cant.options.map(o => o.key);
    expect(keys).toEqual(expect.arrayContaining(
      ["languages:exotic:cant", "languages:standard:common", "languages:standard:elvish"]));
    expect(keys.some(k => k.endsWith(":ALL"))).toBe(false);
  });

  it("offers only the original-class skill choice, of 4", async () => {
    const skillReqs = reqs(await resolveChoices(blank(), source))
      .filter(r => (r.advId !== CANT_ID) && r.options?.some(o => o.key === "skills:acr") && (r.count !== 2));
    expect(skillReqs.map(r => r.count)).toEqual([4]);
  });

  it("can be finished by answering every choice it asks", async () => {
    const state = blank();
    let resolved = await resolveChoices(state, source);
    // Answer whatever is open with the first options still free, then re-resolve, as a player
    // working down the page would; expertise only opens up once skills are chosen.
    for ( let pass = 0; (pass < 5) && !choicesComplete(resolved); pass++ ) {
      for ( const r of reqs(resolved) ) {
        if ( r.complete || !r.options?.length ) continue;
        const { source: from, selKey } = r.options[0];
        const free = r.options.filter(o => !o.disabled).map(o => o.key);
        (state.advChoices[from] ??= {})[selKey] = free.slice(0, r.count);
      }
      resolved = await resolveChoices(state, source);
    }
    expect(reqs(resolved).filter(r => !r.complete).map(r => r.title)).toEqual([]);
    expect(choicesComplete(resolved)).toBe(true);
    // Thieves' Cant and a second language. Without widening, the choice shrinks to the one option
    // its pool holds (a choice asks only for what can still be picked) and the Rogue finishes a
    // language short, which is what 3.6.2 alone does.
    const cant = state.advChoices.class[`${CANT_ID}#0`];
    expect(cant).toHaveLength(2);
    expect(cant).toContain("languages:exotic:cant");
  });
});

describe("an imported 2024 Rogue in the Diagnostics content checks", () => {
  const uuid = "Compendium.world.imported-classes.Item.bMCkbOoJSrEAC9Hx";

  it("flags only Thieves' Cant, by name, and says replacements rescue it", async () => {
    const found = await checkItem(ROGUE, uuid);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ item: "Rogue", pack: "world.imported-classes", level: 1 });
    expect(found[0].advancement).toMatch(/^Thieves. Cant$/);
    expect(found[0].problem).toContain("asks for 2 from [languages:exotic:cant] but that offers 1");
    expect(found[0].problem).toContain("any languages for the rest");
  });

  it("hands on every granted feature to check next, and reports a missing one", async () => {
    const granted = [];
    expect(await checkItem(ROGUE, uuid, u => granted.push(u))).toHaveLength(1);
    expect(granted).toEqual(FEATURES);
    vi.stubGlobal("fromUuidSync", u => ((FEATURES.includes(u) && (u !== FEATURES[0])) ? { uuid: u } : null));
    const found = await checkItem(ROGUE, uuid);
    expect(found.map(f => f.problem)).toContainEqual(`grants ${FEATURES[0]}, which doesn't exist`);
  });
});
