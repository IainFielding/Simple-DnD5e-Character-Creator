import { DEFAULT_CANTRIPS, DEFAULT_LEVEL1_SPELLS, FALLBACK_CANTRIP_SCALES, log } from "../config.mjs";
import { spellbookRule } from "./spellbook.mjs";
import { advancementArray, advancementTitle} from "./advancement-util.mjs";
import { getEnabledPacks, indexEntryFor, isUsableItemPack, loadDocument, packIndex, itemIndexFields } from "./compendium-util.mjs";
import { forEachLimit, WARM_CONCURRENCY } from "./concurrency.mjs";
import { prerequisiteSpellGates } from "./warcraft.mjs";

/** The class spell lists a Magic Initiate-style feat can draw from — warmed up front so the
 *  feat-spells step opens instantly. Kept in sync with feat-spells-step's CLASS_LISTS. */
export const MAGIC_INITIATE_LISTS = ["cleric", "druid", "wizard"];

/**
 * Class spell lists a spellcasting *subclass* borrows when dnd5e registers no list of its own,
 * keyed `<classIdentifier>:<subclassIdentifier>`. Most subclass casters (the domains, the Circles,
 * the Oaths) ship a `subclass:` spell list, but the third-casters don't: the Eldritch Knight and
 * the Arcane Trickster prepare from the Wizard list, and that fact lives only in the prose of their
 * Spellcasting feature. Without this their pool resolves to nothing at all.
 */
export const SUBCLASS_SPELL_LISTS = {
  "fighter:eldritch-knight": "wizard",
  "rogue:trickster": "wizard",       // the PHB Arcane Trickster's identifier before PHB 3.0.0
  "rogue:arcane-trickster": "wizard" // …and from PHB 3.0.0 on (Nov 2026)
};

/**
 * Every class spell list the world has registered, as picker options.
 *
 * The map above can only ever name casters we have heard of, and dnd5e's subclass schema has no
 * field naming the list a caster borrows — `system.spellcasting` is progression, ability and a
 * preparation formula, nothing more. So a third-party third-caster resolves to an empty pool, and
 * no amount of extending that map fixes the next one. This is the general answer: when we cannot
 * work out which list a caster draws from, show the player the lists that exist and let them say.
 *
 * Reads the registry's own options rather than scanning packs, so a list registered by any module
 * (or authored in the world) is offered on the same footing as the system's.
 * @returns {{id: string, label: string}[]}  Sorted by label, as the registry sorts them.
 */
export function registeredClassLists() {
  try {
    return (dnd5e.registry?.spellLists?.options ?? [])
      .filter(option => String(option.value ?? "").startsWith("class:"))
      .map(option => ({ id: option.value.slice("class:".length), label: option.label }))
      // An empty list would be a dead option: picking it changes nothing the player can see.
      .filter(option => registeredList("class", option.id));
  } catch ( err ) {
    log("could not read the spell list registry's options", err);
    return [];
  }
}

/**
 * The alternatives to a feat-granted spell the character already knows — Cold Caster's "you learn a
 * different **Wizard** cantrip of your choice".
 *
 * The feat never names that list in data: an `ItemGrant` carries a uuid, not a `restriction.list`
 * the way an `ItemChoice` does. So the list is inferred from the granted spell's own membership —
 * whichever registered class lists hold it — and the alternatives are that list's other spells at
 * the same level. For Ray of Frost that resolves to the Wizard list, which is exactly what the feat
 * says.
 *
 * **When the spell belongs to no registered list** the honest answer is not "offer nothing", which
 * would strand a player the rules do give a choice; it is to widen to every registered class list
 * at that level. That happens only where the world's content has not registered the list the feat
 * assumes, and a slightly wide pool is a better failure than a dead control.
 *
 * @param {string} uuid    The granted spell's uuid.
 * @param {number} level   Its spell level; alternatives are drawn at the same level.
 * @returns {Promise<{uuid: string, name: string, img: string, level: number, listLabel: string}[]>}
 *   Sorted by name, excluding the granted spell itself.
 */
export async function spellAlternatives(uuid, level) {
  const lists = registeredClassLists();
  const forId = id => dnd5e.registry?.spellLists?.forType?.("class", id)?.uuids ?? new Set();
  const owning = lists.filter(l => forId(l.id).has(uuid));
  const pool = owning.length ? owning : lists;

  const seen = new Map();
  for ( const list of pool ) {
    for ( const candidate of forId(list.id) ) {
      if ( (candidate === uuid) || seen.has(candidate) ) continue;
      seen.set(candidate, list.label);
    }
  }
  const docs = await Promise.all([...seen.keys()].map(u => loadDocument(u)));
  const out = [];
  [...seen.keys()].forEach((u, i) => {
    const doc = docs[i];
    if ( !doc || (Number(doc.system?.level ?? -1) !== level) ) return;
    out.push({
      uuid: u, name: doc.name, img: doc.img || "icons/svg/book.svg",
      level, listLabel: seen.get(u)
    });
  });
  return out.sort((a, b) => a.name.localeCompare(b.name, game.i18n.lang));
}

/**
 * The registry's own display name for a list — "Wizard", "Life Domain" — for the line that tells a
 * player which list they are looking at. Falls back to the identifier, which is at least true.
 * @param {string} type
 * @param {string} identifier
 * @returns {string}
 */
function listLabel(type, identifier) {
  try {
    return dnd5e.registry?.spellLists?.forType?.(type, identifier)?.name || identifier;
  } catch {
    return identifier;
  }
}

/** The " from the class \"wizard\" list" fragment the debug log appends, or "" when it isn't borrowed. */
function listNote(list, classId) {
  return list.id === classId ? "" : ` from the ${list.type} "${list.id}" list`;
}

/**
 * What a spell step needs to explain the pool it is about to show.
 *
 * Three states, and each wants different words on screen:
 *  - the ordinary one, where a caster draws from its own list and there is nothing to say;
 *  - **borrowed** — an Eldritch Knight preparing from the Wizard list. Saying so is what stops the
 *    grid reading as "why is my Fighter being shown wizard spells";
 *  - **missing** — every lookup and both pack scans came back with nothing, which for a caster is
 *    never the right answer, only an unanswerable one. The step turns this into the picker.
 *
 * `chosen` rides along so the step can word a borrowed list the player picked themselves
 * differently from one we worked out for them.
 * @param {{id: string, type: string, chosen?: boolean}} list
 * @param {string} classId  The caster's own identifier.
 * @param {number} found    How many spells the list actually yielded.
 * @returns {{listId: string, listSource: string, listLabel: string, listBorrowed: boolean,
 *   listChosen: boolean, listMissing: boolean}}
 */
function listProvenance(list, classId, found) {
  return {
    listId: list.id,
    listSource: list.type,
    listLabel: listLabel(list.type, list.id),
    listBorrowed: list.id !== classId,
    listChosen: !!list.chosen,
    listMissing: found === 0
  };
}

/** Index fields fetched for spells, so cards can show components/range without the full doc. */
const SPELL_INDEX_FIELDS = new Set([
  "system.level", "system.school", "system.identifier", "system.properties",
  "system.activation.type", "system.activation.value", "system.range.units", "system.range.value"
]);

/**
 * Resolves the cantrips and level-1 spells a spellcasting class can learn at level 1,
 * and how many of each it knows. One instance per builder session; results are
 * memoised per class UUID so re-entering the Spells step is cheap.
 *
 * This is the spell counterpart of {@link SourceIndex}: it reads dnd5e's spell-list
 * registry (with pack-scan fallbacks) and presents lightweight spell cards. It never
 * touches state or the DOM.
 *
 * For a junior dev: dnd5e keeps a "spell-list registry" that maps each class to the spells on its
 * list. This class queries that (falling back to scanning packs if needed) and hands back small
 * spell "cards". As with SourceIndex, the private #maps memoise results so re-opening a step is
 * instant. Two distinct jobs: forClass() = the level-1 creation view; forClassAtLevel() = the wider
 * pool a mid-game level-up can pick from.
 */
export class SpellSource {

  // Every memo below stores the in-flight *promise*, not the resolved payload, so concurrent
  // callers (the ready warm-up, a level-up window's background warm, and the step that finally
  // renders) converge on a single load instead of racing duplicates. A failed load un-caches
  // itself so a later call can retry.

  /** classUuid -> spell-payload promise, memoised. */
  #byClass = new Map();

  /**
   * `${listType}:${classUuid}:${maxSpellLevel}` -> level-up spell-pool *promise*, memoised.
   * The promise (not the resolved payload) is stored so a background warm-up and the spell
   * step share a single in-flight load instead of racing two.
   */
  #byLevelUp = new Map();

  /** spell uuid -> enriched-description promise, memoised (loaded on focus). */
  #descriptions = new Map();   // uuid -> promise of { enriched, source }

  /** Promise of Map(uuid -> browser index entry) over every spell: one browse shared by all classes. */
  #spellFetch = null;

  /**
   * Spell options for a class, or a non-caster marker. Memoised per class UUID.
   * @param {string} classUuid
   * @returns {Promise<{isSpellcaster:boolean, cantrips?:object[], level1?:object[],
   *   maxCantrips?:number, maxSpells?:number, classId?:string, preparedFormula?:string,
   *   spellbook?:boolean, bookSize?:number}>}
   */
  async forClass(classUuid, { listOverride = "" } = {}) {
    if ( !classUuid ) return { isSpellcaster: false };
    // The override is part of the key, not a filter applied after: it changes which list is loaded,
    // so a memo made before the player answered must not be handed back afterwards.
    const key = `${classUuid}:${listOverride}`;
    if ( !this.#byClass.has(key) ) {
      const promise = this.#resolve(classUuid, listOverride)
        .catch(err => { this.#byClass.delete(key); throw err; });
      this.#byClass.set(key, promise);
    }
    return this.#byClass.get(key);
  }

  /**
   * One Compendium Browser pass over **every** spell, of every level, shared by every class and
   * every level cap: the warm-up resolves a dozen class lists against the same pool instead of each
   * paying its own browse. Resolves null when the browser API is unavailable or the browse fails
   * (un-caching itself first), leaving callers to their direct-lookup fallback.
   *
   * Unfiltered on purpose. This used to browse `system.level ≤ maxLevel`, which made every
   * higher-level spell on a class list absent from the pool — and {@link fetchSpellsByUuids} reads
   * an absent UUID as "not browsable", loading the whole document with `fromUuid` just to learn its
   * level and throw it away. Every class and subclass list did that for all its 2nd–9th level
   * spells: hundreds of server round trips, and most of a 24s `ready` warm. With every spell in the
   * pool, a level filter is a lookup, and only spells in packs the browser cannot see are loaded.
   * Callers filter by level themselves ({@link fetchSpellsByUuids}, {@link forAnySpell}).
   * @returns {Promise<Map<string, object>|null>}
   */
  #fetchSpellPool() {
    if ( !this.#spellFetch ) {
      this.#spellFetch = (async () => {
        const browser = dnd5e.applications?.CompendiumBrowser;
        if ( !browser?.fetch ) return null;
        const all = await browser.fetch(Item, {
          types: new Set(["spell"]),
          // A superset of SPELL_INDEX_FIELDS, shared with every other fetch — see ITEM_INDEX_FIELDS.
          indexFields: new Set(itemIndexFields())
        });
        const map = new Map();
        for ( const e of all ) if ( e.uuid ) map.set(e.uuid, e);
        return map;
      })().catch(err => {
        log("Compendium Browser spell fetch failed, using direct lookups", err);
        this.#spellFetch = null;
        return null;
      });
    }
    return this.#spellFetch;
  }

  /**
   * The level-up spell pool for a class: every spell it can learn from cantrips up to
   * `maxSpellLevel`, grouped by spell level. Unlike {@link forClass} (which is level-1 only for
   * creation), this loads the class's whole castable range so a mid-game caster can pick the new
   * spells a level-up unlocked. The *counts* the player may add are computed by the level-up spell
   * step from the actor's derived data ({@link cantripsKnownAtLevel} / `preparation.max`); this only
   * supplies the options. Memoised per `${classUuid}:${maxSpellLevel}`.
   * @param {string} classUuid
   * @param {number} maxSpellLevel   Highest spell level the actor has slots for.
   * @param {"class"|"subclass"} [listType="class"]  Registry list type — "subclass" for a
   *   subclass caster (Eldritch Knight / Arcane Trickster), whose list is registered under it.
   * @returns {Promise<{isSpellcaster:boolean, byLevel?:Record<number,object[]>, classId?:string, maxSpellLevel?:number}>}
   */
  async forClassAtLevel(classUuid, maxSpellLevel, listType = "class", { doc = null, listOverride = "" } = {}) {
    if ( !classUuid && !doc ) return { isSpellcaster: false };
    // Key on the casting item's identifier when we have the document, since that — not the UUID it
    // was copied from — is what the spell list is actually looked up by; every character casting as
    // a sorcerer then shares one load. A UUID-only call keeps its old key.
    const key = `${listType}:${doc?.system?.identifier || classUuid}:${maxSpellLevel}:${listOverride}`;
    // Memoise the in-flight promise so the level-up shell's background warm-up and the spell
    // step's own load converge on one fetch; a failed load un-caches itself so it can retry.
    if ( !this.#byLevelUp.has(key) ) {
      const promise = this.#resolveAtLevel(classUuid, maxSpellLevel, listType, doc, listOverride)
        .catch(err => { this.#byLevelUp.delete(key); throw err; });
      this.#byLevelUp.set(key, promise);
    }
    return this.#byLevelUp.get(key);
  }

  /** maxLevel -> promise of every spell up to that level, grouped by level (see {@link forAnySpell}). */
  #anySpell = new Map();

  /**
   * Every spell in the world up to `maxLevel`, one copy per spell, grouped by level. It backs a
   * spell choice that names **no** spell list, which dnd5e's own flow answers with a browser
   * filtered only by level: the 2014 Bard's *Magical Secrets* ("two spells from any classes") and
   * the 2014 Wizard's *Signature Spells* (any 3rd-level spell; the data does not say "in your
   * spellbook"). Drawn from the same shared browser fetch the class lists use, so it costs nothing
   * extra once a list of that depth has loaded.
   * @param {number} [maxLevel=1]
   * @returns {Promise<{byLevel: Record<number, object[]>}>}
   */
  async forAnySpell(maxLevel = 1) {
    if ( !this.#anySpell.has(maxLevel) ) {
      const promise = (async () => {
        const pool = await this.#fetchSpellPool();
        const entries = pool ? [...pool.values()].filter(e => withinLevel(e, maxLevel)) : await scanAllSpells(maxLevel);
        const all = await stampPrereqGates(deduplicateSpells(entries.map(e => (e?.uuid ? buildSpellFromEntry(e) : e)).filter(Boolean)));
        const byName = (a, b) => a.name.localeCompare(b.name, game.i18n.lang);
        const byLevel = {};
        for ( let l = 0; l <= maxLevel; l++ ) byLevel[l] = all.filter(s => s.level === l).sort(byName);
        return { byLevel };
      })().catch(err => { this.#anySpell.delete(maxLevel); throw err; });
      this.#anySpell.set(maxLevel, promise);
    }
    return this.#anySpell.get(maxLevel);
  }

  /** classId -> spell-list payload promise for a feat's spell choice (Magic Initiate), memoised. */
  #byList = new Map();

  /**
   * The cantrips and level-1 spells of a single class's spell **list**, addressed by class
   * identifier rather than a class item's UUID. Backs the feat-spells step (Magic Initiate and its
   * single-class variants): the feat's `restriction.list` names a class id, and the player draws all
   * of the feat's spells from that one list. Unlike {@link forClass} there is no "known count" — the
   * counts come from the feat's own advancements — so this returns only the pools. Memoised per
   * `${classId}:${maxLevel}`.
   * @param {string} classId
   * @param {number} [maxLevel=1]
   * @returns {Promise<{cantrips: object[], level1: object[], byLevel: Record<number, object[]>}>}
   *   `cantrips`/`level1` are the two buckets every caller wanted before spell choices above 1st
   *   level had to be served; `byLevel` is the same spells indexed by their own level, for a
   *   restriction that names one (see {@link module:levelup/steps/choices-step}).
   */
  async forSpellList(classId, maxLevel = 1) {
    if ( !classId ) return { cantrips: [], level1: [], byLevel: {} };
    const key = `${classId}:${maxLevel}`;
    if ( !this.#byList.has(key) ) {
      const promise = this.#resolveList(classId, maxLevel)
        .catch(err => { this.#byList.delete(key); throw err; });
      this.#byList.set(key, promise);
    }
    return this.#byList.get(key);
  }

  async #resolveList(classId, maxLevel) {
    const all = await stampPrereqGates(deduplicateSpells(
      await loadSpellsForClass(classId, maxLevel, "class", this.#fetchSpellPool())));
    const byName = (a, b) => a.name.localeCompare(b.name, game.i18n.lang);
    const byLevel = {};
    for ( let l = 0; l <= maxLevel; l++ ) byLevel[l] = all.filter(s => s.level === l).sort(byName);
    // The two named buckets are `byLevel`'s first two entries under their old names: every existing
    // caller asks for cantrips or 1st-level spells, and re-filtering for them would be the same
    // work twice.
    return { cantrips: byLevel[0] ?? [], level1: byLevel[1] ?? [], byLevel };
  }

  /**
   * @param {Item5e|null} [staged]  The casting item itself, when the caller already holds it. The
   *   level-up passes the actor's (or advancement clone's) own class/subclass item, which is the
   *   only way this resolves for a class that has no compendium entry to fetch — Ember stages its
   *   class onto the clone without a `compendiumSource`, so `fromUuid` yields nothing and the pool
   *   would come back empty.
   */
  async #resolveAtLevel(classUuid, maxSpellLevel, listType, staged = null, listOverride = "") {
    const doc = staged ?? await loadDocument(classUuid);
    const progression = doc?.system?.spellcasting?.progression;
    if ( !doc || !progression || progression === "none" ) return { isSpellcaster: false };

    const classId = doc.system?.identifier ?? doc.name?.toLowerCase() ?? "";
    const list = spellListFor(doc, classId, listType, listOverride);
    const all = await stampPrereqGates(deduplicateSpells(
      await loadSpellsForClass(list.id, maxSpellLevel, list.type, this.#fetchSpellPool())));
    const byName = (a, b) => a.name.localeCompare(b.name, game.i18n.lang);
    const byLevel = {};
    for ( let l = 0; l <= maxSpellLevel; l++ ) byLevel[l] = all.filter(s => s.level === l).sort(byName);

    log(`level-up spells for "${classId}"${listNote(list, classId)} ` +
      `(≤ lvl ${maxSpellLevel}): ${all.length} total`);
    return {
      isSpellcaster: true, byLevel, classId, maxSpellLevel,
      ...listProvenance(list, classId, all.length)
    };
  }

  /**
   * Pre-resolve the spell payload for each class up front, so reaching the Spells step
   * (and the class step's known-counts gate) is instant rather than loading the whole
   * spell list on the click that selects a class. Memoised per UUID via {@link forClass};
   * a single class's failure is swallowed so it can't abort the rest of the warm-up.
   * @param {string[]} classUuids
   * @param {() => void} [onTick]  Invoked once per class warmed, for progress reporting.
   */
  async warmClasses(classUuids, onTick) {
    await forEachLimit(classUuids, WARM_CONCURRENCY, async uuid => {
      try {
        await this.forClass(uuid);
      } catch ( err ) {
        log(`failed to warm spells for ${uuid}`, err);
      }
      onTick?.();
    });
  }

  /**
   * Pre-resolve the level-≤`maxLevel` spell **lists** the feat-spells step reads, so reaching the
   * Magic Initiate feat-spell picker is instant rather than loading each class list on the click
   * that opens it. This fills the `#byList` memo that {@link forSpellList} reads — a cache distinct
   * from the class payloads {@link warmClasses} fills — so the two must both be warmed. A single
   * list's failure is swallowed so it can't abort the rest of the warm-up.
   * @param {string[]} classIds
   * @param {number} [maxLevel=1]
   * @param {() => void} [onTick]  Invoked once per list warmed, for progress reporting.
   */
  async warmLists(classIds, maxLevel = 1, onTick) {
    await forEachLimit(classIds, WARM_CONCURRENCY, async id => {
      try {
        await this.forSpellList(id, maxLevel);
      } catch ( err ) {
        log(`failed to warm spell list for ${id}`, err);
      }
      onTick?.();
    });
  }

  async #resolve(classUuid, listOverride = "") {
    const doc = await loadDocument(classUuid);
    const progression = doc?.system?.spellcasting?.progression;
    if ( !doc || !progression || progression === "none" ) return { isSpellcaster: false };

    const classId = doc.system?.identifier ?? doc.name?.toLowerCase() ?? "";
    const maxCantrips = scaleCount(doc, classId, "cantrip", DEFAULT_CANTRIPS);
    const maxSpells = scaleCount(doc, classId, "spell", DEFAULT_LEVEL1_SPELLS);

    const list = spellListFor(doc, classId, "class", listOverride);
    const all = await stampPrereqGates(deduplicateSpells(
      await loadSpellsForClass(list.id, 1, list.type, this.#fetchSpellPool())));
    const byName = (a, b) => a.name.localeCompare(b.name, game.i18n.lang);
    const cantrips = all.filter(s => s.level === 0).sort(byName);
    const level1 = all.filter(s => s.level === 1).sort(byName);

    // A 2014 prepared caster (Cleric, Druid, Wizard) has no spells scale to read: its count is
    // `ability modifier + level`, which depends on scores the player may still be choosing, so the
    // formula travels with the payload and the Spells step evaluates it against the current build
    // ({@link levelOneSpellLimits}). `maxSpells` stays the flat table's figure for anything that
    // cannot evaluate it.
    const preparedFormula = abilityPreparationFormula(doc);
    // A book caster, in either edition, writes more spells than it prepares. `maxSpells` above is
    // then its *prepared* figure (the 2024 "Max Prepared Spells" scale) or the flat table's book
    // size (2014, which has no scale), and `bookSize` is what the book holds at 1st level.
    const book = spellbookRule(doc);
    const spellbook = !!book;
    const bookSize = book?.start ?? 0;

    log(`spells for "${classId}"${listNote(list, classId)}: ${cantrips.length} cantrips, ` +
      `${level1.length} lvl-1 (know ${maxCantrips}/${preparedFormula || maxSpells})`);
    return {
      isSpellcaster: true, cantrips, level1, maxCantrips, maxSpells, classId, preparedFormula, spellbook, bookSize,
      ...listProvenance(list, classId, all.length)
    };
  }

  /** Enriched description html for the focused spell, memoised. */
  async description(uuid) {
    return (await this.#detail(uuid)).enriched;
  }

  /**
   * The sourcebook a spell came from (e.g. "Player's Handbook 2024"), for the detail panel's
   * provenance badge — the same one the class, species, background and subclass panels carry.
   * Empty when the spell declares no source.
   *
   * Shares {@link #detail}'s memo with {@link description}, so a focused spell resolves its document
   * once and both readings come off that.
   * @param {string} uuid
   * @returns {Promise<string>}
   */
  async sourceBook(uuid) {
    return (await this.#detail(uuid)).source;
  }

  /** Enriched description + sourcebook for one spell, resolved once and memoised. */
  #detail(uuid) {
    if ( !uuid ) return Promise.resolve({ enriched: "", source: "" });
    if ( !this.#descriptions.has(uuid) ) {
      const promise = (async () => {
        const doc = await loadDocument(uuid);
        const raw = doc?.system?.description?.value ?? "";
        const enriched = raw
          ? await foundry.applications.ux.TextEditor.implementation.enrichHTML(raw, { relativeTo: doc, secrets: false })
          : "";
        // dnd5e prepares `system.source.value` to the book name, falling back to the package title.
        return { enriched, source: doc?.system?.source?.value ?? "" };
      })().catch(err => { this.#descriptions.delete(uuid); throw err; });
      this.#descriptions.set(uuid, promise);
    }
    return this.#descriptions.get(uuid);
  }
}

/* -------------------------------------------- */
/*  Spell-count resolution                      */
/* -------------------------------------------- */

/**
 * The value of a class's cantrips-known / spells-known ScaleValue advancement at a given class
 * `level` (default 1 for creation), falling back to the supplied table when the class carries no
 * such scale. `kind` is "cantrip" (matches titles containing "cantrip") or "spell" (a spells-known
 * scale that is neither a cantrip nor a slot scale).
 */
function scaleCount(doc, classId, kind, fallback, level = 1) {
  for ( const adv of advancementArray(doc) ) {
    if ( (adv.type ?? adv.constructor?.typeName) !== "ScaleValue" ) continue;
    const title = (advancementTitle(adv) || adv.configuration?.identifier || "").toLowerCase();
    const isCantrip = title.includes("cantrip");
    // Match the scale to the count we want: a "cantrip" scale for cantrips; for spells, a
    // "spells known" scale that is neither the cantrip scale nor a spell-*slot* scale.
    if ( kind === "cantrip" && !isCantrip ) continue;
    if ( kind === "spell" && (isCantrip || !title.includes("spell") || title.includes("slot")) ) continue;
    const val = valueAtLevel(adv.configuration?.scale ?? {}, level);
    if ( val !== undefined ) return Number(val.value ?? val) || 0;
  }
  return fallback[classId] ?? 0;
}

/**
 * The entry a sparse level table holds at `level`. A ScaleValue table only carries entries at the
 * levels it changes, so this takes the highest entry at or below the requested level: a mid-tier
 * level reads the last increase, not a gap.
 * @param {Record<number|string, any>} table
 * @param {number} level
 * @returns {any}  The entry, or undefined when the table has nothing at or below `level`.
 */
function valueAtLevel(table, level) {
  for ( let l = level; l >= 1; l-- ) {
    const entry = table[l] ?? table[String(l)];
    if ( entry !== undefined ) return entry;
  }
  return undefined;
}

/**
 * The number of cantrips a spellcasting class knows at a given class `level`, read from its
 * "Cantrips Known" ScaleValue advancement (the level-up spell step's cantrip capacity). Falls back
 * to the level-1 table only when the class carries no cantrip scale, which no real caster does.
 * @param {Item5e|object} classDoc   The class item or document.
 * @param {number} level             The class's current level.
 * @param {object} [options]
 * @param {boolean} [options.ownChoice]  The content asks its cantrips itself, through a cantrip
 *   `ItemChoice` (see `lvl-spells-step.mjs#hasOwnCantripChoice`). The fallback table is then
 *   skipped, since it only exists for content that gave no way to pick them.
 * @returns {number}
 */
export function cantripsKnownAtLevel(classDoc, level, { ownChoice = false } = {}) {
  const classId = classDoc?.system?.identifier ?? classDoc?.name?.toLowerCase() ?? "";
  if ( ownChoice ) return scaleCount(classDoc, classId, "cantrip", {}, level);
  // A caster with no cantrip scale of its own reads the table kept for it (the PHB Arcane
  // Trickster before PHB 3.0.0) before the flat level-1 defaults, which know nothing about later
  // levels.
  const table = FALLBACK_CANTRIP_SCALES[classId];
  const fallback = table ? { [classId]: Number(valueAtLevel(table, level) ?? 0) } : DEFAULT_CANTRIPS;
  return scaleCount(classDoc, classId, "cantrip", fallback, level);
}

/**
 * The number of leveled spells a *known* caster knows at a given class `level`, read from its
 * "Spells Known" ScaleValue. This is the count for the 2014 Bard, Sorcerer, Warlock and Ranger,
 * which declare no preparation formula at all, so dnd5e derives their `preparation.max` as 0 and
 * the level-up has to take the figure from the scale instead. 0 when the class carries no such
 * scale.
 * @param {Item5e|object} classDoc   The class item or document.
 * @param {number} level             The class's current level.
 * @returns {number}
 */
export function spellsKnownAtLevel(classDoc, level) {
  const classId = classDoc?.system?.identifier ?? classDoc?.name?.toLowerCase() ?? "";
  return scaleCount(classDoc, classId, "spell", {}, level);
}

/** Spellcasting progressions that cast from 1st level. The 2014 half-casters start at 2nd. */
const LEVEL_ONE_PROGRESSIONS = new Set(["full", "artificer"]);

/**
 * The ability-based preparation formula of a 2014 prepared caster that casts from 1st level: the
 * Cleric's `@abilities.wis.mod + @classes.cleric.levels`, say. Empty for everything else: a 2024
 * class, whose formula only points at its own scale (`@scale.cleric.max-prepared`) and is read
 * from there; a known caster, which declares none; and the 2014 Paladin, whose formula exists but
 * who learns nothing until 2nd level.
 * @param {Item5e|object} classDoc
 * @returns {string}
 */
export function abilityPreparationFormula(classDoc) {
  const sc = classDoc?.system?.spellcasting;
  const formula = String(sc?.preparation?.formula ?? "").trim();
  if ( !formula || formula.includes("@scale.") ) return "";
  return LEVEL_ONE_PROGRESSIONS.has(sc?.progression) ? formula : "";
}

/**
 * How many spells a 1st-level character picks on the creation Spells step, and how many of them
 * go onto the sheet prepared.
 *
 * Most classes read both straight off `info` (their scale, or the flat table). A 2014 prepared
 * caster evaluates its formula against the build's final scores instead, with the rules' floor of
 * one: a Cleric with Wisdom 16 prepares four, not a flat three. A spellbook class (the Wizard,
 * either edition) still picks its whole book, six spells, and only `maxPrepared` of them are
 * prepared: its formula's figure in 2014, its "Max Prepared Spells" scale in 2024.
 * @param {{maxCantrips?:number, maxSpells?:number, classId?:string, preparedFormula?:string,
 *   spellbook?:boolean, bookSize?:number}|null} info   The class's spell payload, or the slim
 *   `state.spellInfo`.
 * @param {Record<string, number>|null} scores  Final ability scores, origin increases included.
 * @returns {{maxCantrips:number, maxSpells:number, maxPrepared:number}}
 */
export function levelOneSpellLimits(info, scores) {
  const maxCantrips = info?.maxCantrips ?? 0;
  const tableSpells = info?.maxSpells ?? 0;
  const prepared = info?.preparedFormula
    ? evaluateLevelOneFormula(info.preparedFormula, info.classId, scores)
    : null;
  // The book's size, for a book caster: its own 1st-level figure where the payload carries one,
  // else the table's (the 2014 Wizard's six).
  const book = info?.spellbook ? (Number(info.bookSize) || tableSpells) : null;
  const preparedCount = prepared ?? tableSpells;
  const maxSpells = book ?? preparedCount;
  return { maxCantrips, maxSpells, maxPrepared: Math.min(preparedCount, maxSpells) };
}

/**
 * Evaluate a preparation formula for a 1st-level member of the class, with the given scores.
 * Null when there are no scores or the formula cannot be evaluated, so the caller keeps its table.
 * @param {string} formula
 * @param {string} classId
 * @param {Record<string, number>|null} scores
 * @returns {number|null}
 */
function evaluateLevelOneFormula(formula, classId, scores) {
  if ( !scores ) return null;
  const abilities = {};
  for ( const [key, value] of Object.entries(scores) ) {
    abilities[key] = { value, mod: Math.floor((Number(value) - 10) / 2) };
  }
  try {
    const data = { abilities, classes: { [classId]: { levels: 1 } } };
    const total = Number(Roll.safeEval(Roll.replaceFormulaData(formula, data, { missing: "0" })));
    return Number.isFinite(total) ? Math.max(1, Math.floor(total)) : null;
  } catch {
    return null;
  }
}

/* -------------------------------------------- */
/*  Spell-list loading                          */
/* -------------------------------------------- */

/**
 * Whether dnd5e's registry holds a non-empty spell list of this type and identifier.
 * @param {"class"|"subclass"} type
 * @param {string} identifier
 * @returns {boolean}
 */
function registeredList(type, identifier) {
  try {
    return !!dnd5e.registry?.spellLists?.forType?.(type, identifier)?.uuids?.size;
  } catch ( err ) {
    log("spell list registry lookup failed", err);
    return false;
  }
}

/**
 * The spell list a caster actually draws from.
 *
 * Resolution order, most certain first:
 *  1. **The player's own answer.** `override` is what they picked when we had to ask
 *     ({@link registeredClassLists}); nothing should second-guess it.
 *  2. A list registered under the caster's own identifier — the ordinary case for a class, and for
 *     the subclass casters that ship a `subclass:` list (the domains, the Circles, the Oaths).
 *  3. {@link SUBCLASS_SPELL_LISTS}, the two third-casters whose borrowed list lives only in prose.
 *  4. The parent class's own list — right for a homebrew subclass of a casting class.
 *
 * Falls back to the caster's own key when none of those is registered, so the pack-scan fallbacks in
 * {@link loadSpellsForClass} still get their turn before anyone concludes the pool is empty.
 * @param {Item5e} doc                   The casting class or subclass document.
 * @param {string} identifier            That document's own identifier.
 * @param {"class"|"subclass"} listType  Registry type of the caster itself.
 * @param {string} [override]            A class list identifier the player chose explicitly.
 * @returns {{ id: string, type: "class"|"subclass", chosen?: boolean }}
 */
export function spellListFor(doc, identifier, listType, override = "") {
  // An override is only meaningful while it still names a list this world has; content disabled
  // since the pick was made falls back to the ordinary resolution rather than to nothing.
  if ( override && registeredList("class", override) ) return { id: override, type: "class", chosen: true };
  if ( (listType !== "subclass") || registeredList("subclass", identifier) ) {
    return { id: identifier, type: listType };
  }
  const classIdentifier = doc.system?.classIdentifier ?? "";
  for ( const id of [SUBCLASS_SPELL_LISTS[`${classIdentifier}:${identifier}`], classIdentifier] ) {
    if ( id && registeredList("class", id) ) return { id, type: "class" };
  }
  return { id: identifier, type: listType };
}

/**
 * Cantrips and level-1 spells available to a class identifier. Prefers dnd5e's
 * SpellListRegistry, then a legacy spell-list pack scan, then a direct per-spell
 * class-tag scan — whichever first yields the class's spell UUIDs.
 *
 * Note we collect UUIDs from the registry rather than its synchronous `indexes`:
 * those are built via `fromUuidSync` and silently drop spells whose pack index
 * isn't resolvable yet, and they only carry `system.level` for packs that index
 * it — so the level filter would intermittently discard real spells depending on
 * which pack a spell happens to live in. {@link fetchSpellsByUuids} resolves the
 * level reliably instead.
 * @param {Promise<Map<string, object>|null>} [poolPromise]  The caller's shared browser fetch
 *   (see SpellSource##fetchSpellPool), so many classes resolve against one browse.
 */
async function loadSpellsForClass(classId, maxLevel = 1, listType = "class", poolPromise = null) {
  const uuids = new Set();

  try {
    const registry = dnd5e.registry?.spellLists;
    const list = registry?.forType?.(listType, classId);
    if ( list ) for ( const uuid of list.uuids ?? [] ) uuids.add(uuid);
  } catch ( err ) {
    log("spell list registry lookup failed", err);
  }

  if ( uuids.size ) return fetchSpellsByUuids(uuids, maxLevel, poolPromise);

  return scanSpellsByClassTag(classId, maxLevel);
}

/**
 * Whether a browser index entry is a spell of level ≤ `maxLevel`. An entry whose index carries no
 * numeric level answers `null` — unknown, not "no" — so the caller loads the document to find out.
 * @param {object} entry
 * @param {number} maxLevel
 * @returns {boolean|null}
 */
function withinLevel(entry, maxLevel) {
  const level = Number(entry?.system?.level);
  if ( (entry?.system?.level == null) || !Number.isFinite(level) ) return null;
  return level <= maxLevel;
}

/**
 * Resolve the class's spell UUIDs into level-≤`maxLevel` spell cards. The shared browser pool
 * (one bulk query over every spell, reused by every class and level cap) supplies reliable
 * `system.level` for every browsable pack, so a spell it holds is settled either way — kept, or
 * above the cap and dropped — without loading it. Only a UUID it doesn't cover (pack not browsable,
 * index not loaded, no browser API, no level in the index) is reconciled with a direct `fromUuid`,
 * so the list is complete rather than all-or-nothing.
 * @param {Set<string>} uuids
 * @param {number} [maxLevel=1]
 * @param {Promise<Map<string, object>|null>} [poolPromise]
 */
async function fetchSpellsByUuids(uuids, maxLevel = 1, poolPromise = null) {
  const found = new Map();
  const settled = new Set();
  const pool = poolPromise ? await poolPromise : null;
  if ( pool ) {
    for ( const uuid of uuids ) {
      const entry = pool.get(uuid);
      const within = entry ? withinLevel(entry, maxLevel) : null;
      if ( within === null ) continue;
      settled.add(uuid);
      if ( within ) found.set(uuid, buildSpellFromEntry(entry));
    }
  }
  // Reconcile the misses concurrently (capped) — sequential fromUuid awaits made this loop the
  // slowest part of a cold list load. Order doesn't matter: every caller sorts the result.
  // A miss is a spell in a pack the browser does not search (a legacy pack, a module's own spells),
  // or a list entry naming a spell that no longer exists. Its pack's index answers both — one
  // request per pack rather than one per spell, and nothing for a dangling reference, which
  // `fromUuid` would ask the server about again for every list that names it.
  const misses = [...uuids].filter(uuid => !settled.has(uuid));
  await forEachLimit(misses, WARM_CONCURRENCY, async uuid => {
    const entry = await indexEntryFor(uuid, { fields: [...SPELL_INDEX_FIELDS] });
    if ( entry === null ) return;
    const within = entry ? withinLevel(entry, maxLevel) : null;
    if ( within !== null ) {
      if ( within && (entry.type === "spell") ) found.set(uuid, buildSpellFromEntry(entry));
      return;
    }
    const doc = await loadDocument(uuid);
    if ( doc?.type === "spell" && (doc.system?.level ?? 99) <= maxLevel ) found.set(uuid, buildSpellFromEntry(doc));
  });
  return [...found.values()];
}

/**
 * Every spell index entry up to `maxLevel` across the usable packs — {@link SpellSource#forAnySpell}'s
 * fallback when the Compendium Browser's bulk fetch is unavailable.
 * @param {number} maxLevel
 * @returns {Promise<object[]>}
 */
async function scanAllSpells(maxLevel) {
  const enabled = getEnabledPacks();
  const out = [];
  for ( const pack of game.packs ) {
    if ( !isUsableItemPack(pack, enabled) ) continue;
    try {
      const index = await packIndex(pack, { fields: ["type", ...SPELL_INDEX_FIELDS] });
      for ( const entry of index ) {
        if ( (entry.type === "spell") && ((entry.system?.level ?? 99) <= maxLevel) ) out.push(entry);
      }
    } catch ( err ) {
      log(`spell scan failed for ${pack.collection}`, err);
    }
  }
  return out;
}

/** Last-resort scan: every level-≤1 spell tagged with the class identifier. */
async function scanSpellsByClassTag(classId, maxLevel = 1) {
  const enabled = getEnabledPacks();
  const out = [];
  const seen = new Set();
  for ( const pack of game.packs ) {
    if ( !isUsableItemPack(pack, enabled) ) continue;
    try {
      const index = await packIndex(pack, { fields: ["type", "system.level"] });
      for ( const entry of index ) {
        if ( entry.type !== "spell" || (entry.system?.level ?? 99) > maxLevel || seen.has(entry._id) ) continue;
        seen.add(entry._id);
        const doc = await pack.getDocument(entry._id);
        if ( !doc ) continue;
        const raw = doc.system?.source?.class ?? doc.system?.classes ?? [];
        const classes = raw instanceof Set ? [...raw] : Array.isArray(raw) ? raw
          : typeof raw === "string" ? [raw] : Object.keys(raw ?? {});
        if ( classes.some(c => (c?.identifier ?? c) === classId) ) out.push(buildSpellFromEntry(doc));
      }
    } catch ( err ) {
      log(`direct spell scan failed for ${pack.collection}`, err);
    }
  }
  return out;
}

/**
 * Mark each card a World of Warcraft prerequisite gates — `prereqKey` (`hero:mage`,
 * `lineage:nightborne-lineage`) and `prereqName` ("Mage", "Nightborne") — so every picker can tell
 * Frost Nova, on the Wizard list but the Mage's alone, from the rest of the list
 * ({@link module:data/warcraft.prerequisiteSpellGates}). The gate is a fact about the spell, not the
 * build, so it rides on the memoised cards; whether a row is hidden is each step's call. Without the
 * module nothing is stamped.
 * @param {object[]} spells   Fresh cards, mutated.
 * @returns {Promise<object[]>}
 */
async function stampPrereqGates(spells) {
  const gates = await prerequisiteSpellGates();
  if ( !gates.size ) return spells;
  for ( const spell of spells ) {
    const gate = gates.get(spell.uuid);
    if ( gate ) Object.assign(spell, { prereqKey: gate.key, prereqName: gate.name, prereqHero: gate.key.startsWith("hero:") });
  }
  return spells;
}

/**
 * Drop duplicate spells (the same spell appearing in several packs), preferring the 2024
 * Player's Handbook then the system 2024 pack so a world with both shows one entry.
 *
 * Keyed on the spell's name — its true cross-pack identity. Spells carry no
 * `system.identifier`, and spell-list index entries can omit or share `_id`, so the old
 * id-based key silently collapsed (or skipped) genuinely distinct spells, leaving a class
 * like Cleric showing only one. Two spells never legitimately share a name, so name-keying
 * removes real duplicates without dropping anything.
 */
function deduplicateSpells(spells) {
  const PRIORITY = ["Compendium.dnd-players-handbook.spells.", "Compendium.dnd5e.spells24."];
  const rank = uuid => {
    const idx = PRIORITY.findIndex(p => (uuid ?? "").startsWith(p));
    return idx >= 0 ? idx : PRIORITY.length;
  };
  const byKey = new Map();
  for ( const spell of spells ) {
    const key = (spell.name || spell.uuid || "").toLowerCase();
    if ( !key ) continue;
    const existing = byKey.get(key);
    if ( !existing || rank(spell.uuid) < rank(existing.uuid) ) byKey.set(key, spell);
  }
  return [...byKey.values()];
}

/**
 * Casting time as a player reads it — "Action", "1 Minute", "10 Minutes" — from an index entry's
 * `system.activation`, plus the raw type key the filter matches on.
 *
 * A deliberately small mirror of dnd5e's own `ActivationField.prepareData`: that runs on a prepared
 * *document*, and a list of two hundred spells only ever holds index entries. The system's
 * formatters do the work, so an entry reads the same here as on the sheet.
 * @param {object} entry
 * @returns {{key: string, label: string}}
 */
function castingTimeOf(entry) {
  const activation = entry.system?.activation ?? {};
  const key = activation.type ?? "";
  if ( !key ) return { key: "", label: "" };
  const config = CONFIG.DND5E?.activityActivationTypes?.[key];
  const value = activation.value ?? 1;
  // A scalar type ("minute", "hour") reads as a duration and carries a count; everything else
  // ("action", "bonus", "reaction") is a flat label the count would only clutter.
  const label = (key in (CONFIG.DND5E?.timeUnits ?? {}))
    ? (dnd5e.utils?.formatTime?.(value, key) ?? `${value} ${config?.label ?? key}`)
    : (config?.label ?? key);
  return { key, label };
}

/**
 * Range as a player reads it — "60 ft", "Touch", "Self" — from an index entry's `system.range`,
 * plus the raw units key the filter matches on. The companion to {@link castingTimeOf}, mirroring
 * `RangeField.prepareData` for index entries.
 * @param {object} entry
 * @returns {{key: string, label: string}}
 */
function rangeOf(entry) {
  const range = entry.system?.range ?? {};
  const key = range.units ?? "";
  // No units at all is dnd5e's own reading of "Self", which is what its RangeField falls back to.
  if ( !key ) return { key: "self", label: CONFIG.DND5E?.distanceUnits?.self ?? "" };
  const scalar = key in (CONFIG.DND5E?.movementUnits ?? {});
  if ( scalar && range.value ) {
    return { key, label: dnd5e.utils?.formatLength?.(range.value, key) ?? `${range.value} ${key}` };
  }
  return { key, label: scalar ? "" : (CONFIG.DND5E?.distanceUnits?.[key] ?? key) };
}

/** A lightweight spell card from an index entry or full document; description loads on focus. */
export function buildSpellFromEntry(entry) {
  const level = entry.system?.level ?? 0;
  const schoolKey = entry.system?.school ?? "";
  const props = entry.system?.properties;
  const hasProp = p => props instanceof Set ? props.has(p) : Array.isArray(props) ? props.includes(p) : false;
  const casting = castingTimeOf(entry);
  const range = rangeOf(entry);
  return {
    // `||` (not `??`) so an empty identifier falls through to a usable unique id.
    id: entry.system?.identifier || entry._id || entry.id || entry.uuid,
    // The identifier on its own, unfudged — `id` above falls back to a document id, which must never
    // be mistaken for one. This is what {@link module:data/spell-identity.spellKey} matches a pool
    // row against the character's own spells by, so the same spell from two packages reads as one.
    identifier: entry.system?.identifier ?? "",
    uuid: entry.uuid,
    name: entry.name,
    img: entry.img || "icons/svg/daze.svg",
    level,
    school: CONFIG.DND5E?.spellSchools?.[schoolKey]?.label ?? schoolKey,
    // The raw key too, for matching an advancement's `restriction.school` — the label is translated.
    schoolKey,
    components: [hasProp("vocal") && "V", hasProp("somatic") && "S", hasProp("material") && "M"]
      .filter(Boolean).join(", "),
    isConcentration: hasProp("concentration"),
    isRitual: hasProp("ritual"),
    // Every property the spell carries, space-joined, as the property filter's haystack. Kept raw
    // (`vocal`, `concentration`) rather than localised: it is matched against a filter value built
    // from the same CONFIG keys, and a translated string would break that on any non-English world.
    propertyKeys: [...(props instanceof Set ? props : Array.isArray(props) ? props : [])].join(" "),
    // Both of these come from index fields SPELL_INDEX_FIELDS has always requested. They back the
    // casting-time and range filters, and the meta line each row shows.
    castingTimeKey: casting.key,
    castingTime: casting.label,
    rangeKey: range.key,
    range: range.label
  };
}

/**
 * The filter dropdown options for a rendered spell list — level, school, property, casting time and
 * range — derived from the spells actually in the list, so a dropdown only ever offers values that
 * can match something.
 *
 * Built here rather than in either step because both steps want exactly the same five, and the
 * shapes they read (`school`, `castingTime`, `propertyKeys`) are this module's own card fields.
 *
 * The property list is the one set that isn't derived from the rows: it comes from
 * `CONFIG.DND5E.validProperties.spell`, so dnd5e supplies both the keys and their labels and a
 * sixth spell property would appear here for free. Each one yields two options — "only" and
 * "without" — which is how a single select covers both directions of a question a player actually
 * asks ("just the rituals", "nothing that needs concentration").
 *
 * @param {object[]} list                  The decorated rows about to be rendered.
 * @param {(key: string, data?: object) => string} translate  The module's `t()`, passed in so this
 *   stays free of the config import cycle and testable without i18n.
 * @returns {{levelOptions: object[], schoolOptions: object[], castingOptions: object[],
 *   rangeOptions: object[], propertyGroups: {label: string, options: object[]}[]}}
 */
export function spellFilterOptions(list, translate) {
  const lang = game.i18n?.lang;
  const byLabel = (a, b) => a.label.localeCompare(b.label, lang);

  // Only meaningful on a leveled tab — cantrips are all level 0 — but harmless to build either way:
  // the template decides whether to render the control.
  const levelOptions = [...new Set(list.filter(s => s.level > 0).map(s => s.level))]
    .sort((a, b) => a - b)
    .map(level => ({ value: level, label: translate("levelup.step.spells.levelTag", { level }) }));

  // The keys present in the list, labelled from CONFIG rather than from the first row that carried
  // them. The row labels are per-spell — "1 Minute" and "10 Minutes" share the key `minute`, "60 ft"
  // and "120 ft" share `ft` — so using one would put an arbitrary spell's wording on a filter that
  // matches all of them. The key's own name is what the option means.
  const distinct = (key, labels) => {
    const seen = new Set(list.map(s => s[key]).filter(Boolean));
    return [...seen]
      .map(value => ({ value, label: labels?.[value]?.label ?? labels?.[value] ?? value }))
      .sort(byLabel);
  };

  // Two <optgroup>s rather than a flat list: the same keys appear twice, once each way round, and
  // the headings are what stop that reading as a duplicated menu.
  const valid = CONFIG.DND5E?.validProperties?.spell ?? new Set();
  const present = new Set(list.flatMap(s => (s.propertyKeys ?? "").split(" ").filter(Boolean)));
  const propertyGroups = [
    { want: "yes", labelKey: "levelup.step.spells.filterPropOnly", groupKey: "levelup.step.spells.filterPropGroupOnly" },
    { want: "no", labelKey: "levelup.step.spells.filterPropWithout", groupKey: "levelup.step.spells.filterPropGroupWithout" }
  ].map(({ want, labelKey, groupKey }) => ({
    label: translate(groupKey),
    options: [...valid]
      // A property no spell in the list carries would filter to nothing ("only") or to everything
      // ("without"); neither is worth a row in the menu.
      .filter(key => present.has(key))
      .map(key => ({
        value: `${key}:${want}`,
        label: translate(labelKey, { property: CONFIG.DND5E?.itemProperties?.[key]?.label ?? key })
      }))
      .sort(byLabel)
  })).filter(group => group.options.length);

  // Schools are already localised labels on the card (there is no key to look up), so they are the
  // one axis whose values *are* their labels.
  const schools = [...new Set(list.map(s => s.school).filter(Boolean))]
    .map(school => ({ value: school, label: school })).sort(byLabel);

  return {
    levelOptions,
    schoolOptions: schools,
    propertyGroups,
    // Sorted by label, not by the underlying key, so the menu reads in the order a player scans it
    // rather than in CONFIG order.
    castingOptions: distinct("castingTimeKey", CONFIG.DND5E?.activityActivationTypes),
    rangeOptions: distinct("rangeKey", CONFIG.DND5E?.distanceUnits)
  };
}

/**
 * The view-model for {@link module:templates/parts/spell-list-notice}: which list this caster is
 * drawing from, and — when we could not work that out — the class lists the world does have, so
 * the player can say.
 *
 * Shared by both spell steps because the question and its answer are identical in each; only the
 * step that asks differs. Silent in the ordinary case: every field is false or empty, and the
 * partial renders nothing.
 * @param {{listBorrowed?: boolean, listChosen?: boolean, listLabel?: string, listMissing?: boolean}} data
 *   The resolved pool, carrying the provenance this module stamped on it.
 * @param {string} override    The list identifier the player has chosen, if any.
 * @param {string} className   The caster's name, for the "no list for X" wording.
 * @returns {object}
 */
export function spellListNotice(data, override, className) {
  const missing = !!data.listMissing;
  return {
    className,
    listMissing: missing,
    listBorrowed: !!data.listBorrowed,
    listChosen: !!data.listChosen,
    listLabel: data.listLabel ?? "",
    // Only built when it is about to be shown: reading the registry's options is cheap, but doing it
    // on every render of every ordinary caster's spell step would be work for nothing.
    listOptions: missing
      ? registeredClassLists().map(option => ({ ...option, selected: option.id === override }))
      : []
  };
}

/**
 * The spell casting `method` a class's spells should use, from its spellcasting progression:
 * "pact" for a Warlock (Pact Magic slots), "spell" for full/half/third-caster classes. Falls back
 * to "spell" for anything unrecognised. Shared by the creation spell grant and the level-up one, so
 * a Warlock's spells land in the pact section either way.
 * @param {Item5e|object|null} classDoc
 * @returns {string}
 */
export function spellMethodFor(classDoc) {
  const progression = classDoc?.system?.spellcasting?.progression;
  return CONFIG.DND5E?.spellProgression?.[progression]?.type || "spell";
}
