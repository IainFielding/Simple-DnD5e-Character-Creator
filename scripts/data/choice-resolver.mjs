import { ABILITIES, t, log } from "../config.mjs";
import {
  advancementArray, appliesToClass, advancementTitle, optionalGrantKind, grantItems, defaultGrantKeep,
  replacementGroups, withItemSegment
} from "./advancement-util.mjs";
import { matchesRules, packageTypeOf, readAsi } from "./source-index.mjs";
import { rankPackage } from "./dedupe.mjs";
import { packageOf } from "./ids.mjs";
import { getEnabledPacks, isUsableItemPack, loadDocument, packIndex } from "./compendium-util.mjs";
import { toolCategoryKey, toolChoices } from "./tool-source.mjs";
import { phbWeaponIcon } from "./weapon-source.mjs";
import { bg3TraitIcon } from "./bg3-icons.mjs";
import { withTraitTips, strongAbilities, abilityLegend } from "./trait-tips.mjs";
import { forEachLimit, WARM_CONCURRENCY } from "./concurrency.mjs";
import { readableDoc } from "./warcraft.mjs";

/**
 * Resolves the player-facing advancement *choices* a set of origin items presents at
 * level ≤ 1 — skill/tool/language/weapon proficiency picks (with cross-source dedupe),
 * Expertise, Size, ItemChoice (choose N features), spellcasting-ability picks — into
 * flat descriptors the Choices step renders and the assembler applies.
 *
 * Stateless by design: it reads the selected origins and the player's recorded picks
 * (`state.advChoices`) and returns fresh requirements every call, so the step and the
 * build path share one source of truth with no cache to fall stale. It prunes picks
 * that another source now grants outright, mutating `state.advChoices` in place.
 *
 * ── For a junior dev: how to read this file ──
 * A dnd5e item (a class, species, background, or a feature it grants) carries "advancements":
 * typed rules like ItemGrant (give this item), Trait (give/choose a proficiency), ItemChoice
 * (choose N features), Size, and AbilityScoreImprovement. Some are automatic; some ask the player
 * to choose. This module turns the choice-bearing ones into "requirements" — plain, UI-agnostic
 * descriptors ({ title, options, count, complete, selKey, ... }) that the Choices step renders and
 * the assembler later applies. The pipeline top to bottom:
 *   resolveChoices(state)        entry point — loops the three origins
 *     └ prepareRequirements(doc) gathers the origin + its granted features (levelOneOwners)
 *         └ parseAdvancementChoice(adv)  one advancement -> zero or more requirements (by adv.type)
 *             └ buildChoiceReq(...)      assembles one requirement + merges the player's current picks
 * "selKey" is the stable id under which a requirement's picks are stored in state.advChoices.
 * "cross-source dedupe" = if two origins offer the same skill, picking it in one greys it out in the other.
 */

const ORIGIN_FIELDS = {
  class: "classUuid", background: "backgroundUuid", species: "speciesUuid"
};

/** Trait categories we surface, mapped to their i18n title keys. */
const TRAIT_TITLE = {
  ci: "traitChoice.ci", di: "traitChoice.di", dr: "traitChoice.dr",
  languages: "traitChoice.languages", weapon: "traitChoice.weapon",
  armor: "traitChoice.armor", saves: "traitChoice.saves",
  skills: "traitChoice.skills", tool: "traitChoice.tool"
};

/**
 * Memo for compendium scans backing `allowDrops` restrictions, keyed by restriction signature.
 *
 * Derived from the *enabled* pack set ({@link findRestrictedItems} skips anything the world's source
 * configuration switches off), so it is only valid while that set holds — see
 * {@link resetRestrictedCache}.
 */
const restrictedCache = new Map();

/**
 * Drop the `allowDrops` scan memo. Called from `invalidateSources()` when the world's enabled-source
 * set changes: this cache is built by scanning the enabled packs, so a GM switching one off must not
 * keep being offered its content (a disabled 2014 SRD's invocations reaching a 2024 Warlock) for the
 * rest of the session.
 */
export function resetRestrictedCache() {
  restrictedCache.clear();
}

/* -------------------------------------------- */
/*  Entry points                                */
/* -------------------------------------------- */

/**
 * @param {import("../state/creator-state.mjs").CreatorState} state
 * @param {import("./source-index.mjs").SourceIndex} source
 * @returns {Promise<{sources: object[], hasAny: boolean}>}
 */
export async function resolveChoices(state, source) {
  const defs = [];
  for ( const [key, field] of Object.entries(ORIGIN_FIELDS) ) {
    const uuid = state[field];
    // Read through the World of Warcraft transforms: a hero class swaps class features and both it
    // and Renown add choices the built character will raise. Untouched without the module.
    const raw = uuid ? await loadDocument(uuid) : null;
    const doc = await readableDoc(raw, { heroClass: (key === "class") ? (state.heroClass ?? null) : null });
    defs.push({ key, uuid, doc });
  }

  // Walk each origin's level-≤1 owner tree ONCE and hang it off the def. Three consumers below need
  // it (the cross-source trait dedupe, the owned-identifier set, and the per-source requirement
  // build); the walk recursively resolves every granted/picked feature, so doing it per consumer
  // tripled the compendium reads behind every click. `sel` is the source's pick bucket, created
  // here because the requirement build writes pruned picks back into it.
  for ( const d of defs ) {
    if ( !d.doc ) continue;
    d.sel = state.advChoices[d.key] ?? (state.advChoices[d.key] = {});
    d.owners = await levelOneOwners(d.doc, d.sel);
  }

  // Acquired trait keys across every source, so each selector can grey out a proficiency
  // or language already granted/chosen elsewhere. Computed before the per-source loop.
  const crossTaken = collectTakenTraitKeys(defs);

  // Feat/feature identifiers the whole build grants. A feat or invocation whose selection is
  // gated behind an item prerequisite (a Warlock invocation needing Pact of the Blade, say) is
  // hidden when the build doesn't satisfy it, and promoted to a "recommended" panel when it does.
  const ownedIds = collectOwnedIdentifiers(defs);

  // Non-repeatable feats another origin already grants, which no feat choice may offer again.
  const grantedFeats = await collectGrantedFeatNames(defs);

  // The chosen class's spellcasting ability (and its display name). When a *granted* spell
  // from any origin (species/background) lets the player pick which ability casts it, the
  // class's ability is the recommended pick — so they can align innate casting with the
  // class. Computed once and shared across every source.
  const classDef = defs.find(d => d.key === "class");
  const classAbility = classDef?.doc?.system?.spellcasting?.ability || null;
  const spellAbilityHint = classAbility
    ? { ability: classAbility, className: source.card(classDef.uuid)?.name ?? classDef.doc.name }
    : null;

  // Everything computed across the whole build rather than per source. Expertise belongs here for
  // the same reason the two above do: the rules scope it to the character, not to the class that
  // offers it, so a skill from the species or background is a legitimate pick.
  const shared = {
    crossTaken, spellAbilityHint, ownedIds, grantedFeats,
    // The build's rules edition, set by the chosen class — the same scoping the origin grids use,
    // needed here for pools that are scanned from the packs rather than authored on an advancement.
    rules: classDef?.doc?.system?.source?.rules ?? null,
    expertiseSkillPool: proficientSkillKeys(defs),
    // The index itself, for the one requirement whose options are documents rather than keys: a
    // level-1 Subclass choice needs the subclass cards, and `SourceIndex.subclasses()` memoises
    // that scan for the whole session.
    index: source,
    // The character's best abilities, for the ability tag on skill/tool/save options. From the
    // scores as built (method plus origin increases); empty until they differ.
    strong: strongAbilities(typeof state.finalScores === "function" ? state.finalScores() : null)
  };

  const sources = [];
  for ( const d of defs ) {
    if ( !d.doc ) continue;
    let requirements = [];
    try {
      requirements = await prepareRequirements(d, shared);
    } catch ( err ) {
      log(`failed to resolve choices for ${d.key}`, err);
    }
    if ( requirements.length ) {
      const card = source.card(d.uuid);
      sources.push({
        key: d.key,
        name: card?.name ?? d.doc.name,
        img: card?.img ?? d.doc.img,
        requirements
      });
    }
  }
  return { sources, hasAny: sources.length > 0 };
}

/**
 * Pre-resolve the advancement choices for every origin in isolation, so the compendium
 * scans they trigger — tool-category expansion ({@link expandToolPool}) and `allowDrops`
 * restriction scans ({@link findRestrictedItems}) — happen once behind the loading spinner
 * rather than on the click that selects a class (which runs {@link resolveChoices} afresh
 * every time). Each origin is resolved against a throwaway state holding only that origin,
 * populating the module-level memo caches the live resolver then reuses. Failures on one
 * origin are swallowed so a bad document can't abort the warm-up.
 * @param {import("./source-index.mjs").SourceIndex} source
 * @param {() => void} [onTick]  Invoked once per origin warmed, for progress reporting.
 */
export async function warmChoices(source, onTick) {
  const origins = [
    ...source.classes().map(c => ["class", c.uuid]),
    ...source.species().map(c => ["species", c.uuid]),
    ...source.backgrounds().map(c => ["background", c.uuid])
  ];
  await forEachLimit(origins, WARM_CONCURRENCY, async ([key, uuid]) => {
    const field = ORIGIN_FIELDS[key];
    const state = { classUuid: null, speciesUuid: null, backgroundUuid: null, advChoices: {}, [field]: uuid };
    try {
      await resolveChoices(state, source);
    } catch ( err ) {
      log(`failed to warm choices for ${uuid}`, err);
    }
    onTick?.();
  });
}

/**
 * True once every requirement across all sources has enough picks. Spell-type choices
 * (`spellStep`) are excluded — they gate the dedicated feat-spells step, not this one.
 */
export function choicesComplete(resolved) {
  for ( const src of resolved?.sources ?? [] ) {
    for ( const req of src.requirements ) if ( !req.spellStep && !req.complete ) return false;
  }
  return true;
}

/* -------------------------------------------- */
/*  Requirement preparation                     */
/* -------------------------------------------- */

/**
 * The origin item plus the level-≤1 features that hang off it, as `{item, ownerUuid}` pairs
 * (ownerUuid null for the origin itself). A feature counts as a nested owner whether it's
 * handed out unconditionally (ItemGrant) or *picked* by the player from an ItemChoice — e.g.
 * the Human "choose a feat" option, where the chosen feat (Crafter) carries its own tool
 * choice. Recurses through both, so a chosen feat's choices surface and feed the same dedupe
 * and apply paths as granted ones. `seen` guards against cycles; depth caps runaway nesting.
 *
 * A feature carrying no advancements of its own is still recorded — it just isn't recursed into.
 * Those leaves matter to {@link collectOwnedIdentifiers}: every PHB fighting style lists the
 * advancement-less "Fighting Style" *feature* as its item prerequisite, so dropping leaves left
 * that identifier out of the owned set, gated out all four styles, and made the whole
 * fighting-style choice vanish from a level-1 Fighter.
 * @param {Item} item
 * @param {object} sel  The source's recorded picks (`advChoices[source]`), to read ItemChoices.
 */
async function levelOneOwners(item, sel = {}, seen = new Set(), ownerUuid = null, depth = 0) {
  const owners = [{ item, ownerUuid }];
  if ( depth > 3 ) return owners;
  for ( const adv of advancementArray(item) ) {
    if ( (adv.level ?? 0) > 1 ) continue;
    let refs = null;
    if ( isClassOptionalGrant(adv, item) ) {
      // Tasha's optional/replacement features: only what the character will actually hold. Walking
      // every item asked the declined side's questions — a Ranger who swapped Favored Enemy for
      // Favored Foe was still asked for Favored Enemy's language.
      refs = optionalGrantKeep(adv, sel);
    } else if ( adv.type === "ItemGrant" ) {
      refs = Array.from(adv.configuration?.items ?? []).map(r => typeof r === "string" ? r : r?.uuid);
    } else if ( adv.type === "ItemChoice" ) {
      refs = itemChoicePicks(adv, sel);
    } else if ( adv.type === "Subclass" ) {
      // A 2014-rules Cleric, Sorcerer or Warlock chooses its subclass at level 1, so the subclass is
      // part of the level-≤1 build and its own advancements (domain spells, heavy armour, an extra
      // cantrip) are creation decisions. Recursing here is what surfaces them: without it the
      // subclass item would be granted with none of what it brings. 2024 classes take theirs at
      // level 3, where the `level > 1` guard above skips this entirely.
      refs = Array.from(sel?.[adv._id] ?? []).map(p => typeof p === "string" ? p : p?.uuid).filter(Boolean);
    } else continue;
    for ( const uuid of refs ) {
      if ( !uuid || seen.has(uuid) ) continue;
      seen.add(uuid);
      // A granted lineage feat can carry a World of Warcraft Renown choice, added when the item is
      // created — read it the way it will be created, so the choice is asked here.
      const doc = await readableDoc(await loadDocument(uuid));
      if ( !doc ) continue;
      // Recurse into a feature that brings advancements of its own; record one that doesn't as a
      // leaf. A leaf contributes no requirements (there is nothing to walk) but does contribute
      // its identifier — see the note above.
      if ( advancementArray(doc).length ) owners.push(...await levelOneOwners(doc, sel, seen, uuid, depth + 1));
      else owners.push({ item: doc, ownerUuid: uuid });
    }
  }
  return owners;
}

/**
 * Whether an advancement is one of Tasha's optional or replacement grants on a class or subclass —
 * the "optional class features" the creation checklist offers. Scoped to classes because that is
 * where Tasha's injects them; a feat whose granted spell is marked optional (Cold Caster) is the
 * spell page's business, not this.
 */
function isClassOptionalGrant(adv, owner) {
  return ["class", "subclass"].includes(owner?.type) && !!optionalGrantKind(adv);
}

/**
 * The items the character keeps from an optional or replacement grant: the player's recorded answer
 * when there is one (stored under the advancement id, as the whole keep list), else the default
 * both dnd5e and the driver seed — see {@link defaultGrantKeep}. The creation provider hands the
 * recorded list to the driver, and nothing when there is none, so the two can't disagree.
 */
function optionalGrantKeep(adv, sel) {
  const stored = sel?.[adv._id];
  return Array.isArray(stored) ? stored.map(p => withItemSegment(typeof p === "string" ? p : p?.uuid)) : defaultGrantKeep(adv);
}

/** The UUIDs the player picked for an ItemChoice advancement (stored under its bare id). */
function itemChoicePicks(adv, sel) {
  return Array.from(sel?.[adv._id] ?? []).map(p => typeof p === "string" ? p : p?.uuid).filter(Boolean);
}

/**
 * Every feat/feature identifier the level-≤1 build grants across all origins — the origin items
 * themselves plus their granted/chosen features (the pre-walked `def.owners`). These are the slugs
 * a feat's `system.prerequisites.items` is matched against, so an option requiring a feature the
 * build hasn't taken (a Warlock invocation needing Pact of the Blade) can be gated out.
 *
 * Completeness matters more here than anywhere else the owner list is used: a *missing* identifier
 * doesn't merely hide one option, it can empty a whole pool and make the choice disappear (see the
 * fighting-style note on {@link levelOneOwners}).
 * @param {{owners?: {item: Item}[]}[]} defs  Origin defs carrying their walked owner list.
 */
function collectOwnedIdentifiers(defs) {
  const ids = new Set();
  for ( const d of defs ) {
    for ( const { item } of d.owners ?? [] ) {
      // `Item5e#identifier` falls back to a slug of the name, but a plain object read straight
      // from a pack index has no such getter — take the stored identifier in that case.
      const id = item?.identifier ?? item?.system?.identifier;
      if ( id ) ids.add(id);
    }
  }
  return ids;
}

/**
 * Lowercased names of every non-repeatable feat an origin *grants outright* at level 0–1.
 *
 * The 2024 rules let a feat be taken once unless its text says "Repeatable". A Criminal or an
 * Inquisitive background grants Alert, and a Human's Versatile picks any origin feat — so without
 * this the creator offered Alert again and built a character holding two copies. Native dnd5e lets
 * it through only by accident of order (the species' pick is made before the background's grant
 * lands); the creator resolves the whole build at once and can simply not offer it, as it already
 * does for a skill another origin grants ({@link collectTakenTraitKeys}).
 *
 * Only `ItemGrant` items count, and only the non-optional ones: a pick made in another `ItemChoice`
 * is a choice the player can still change, so hiding options on its account would make two choices
 * each lock the other. Matched by **name**, not uuid, because the same feat ships in several packs
 * and a restriction-scanned pool may list a different copy than the one granted.
 * @param {{owners?: {item: Item}[]}[]} defs
 * @param {(uuid: string) => Promise<Item|null>} [resolve]   Injected for tests.
 * @returns {Promise<Set<string>>}
 */
export async function collectGrantedFeatNames(defs, resolve = uuid => loadDocument(uuid)) {
  const names = new Set();
  for ( const d of defs ) {
    for ( const { item: owner } of d.owners ?? [] ) {
      for ( const adv of advancementArray(owner) ) {
        if ( (adv.type !== "ItemGrant") || ((adv.level ?? 0) > 1) || adv.configuration?.optional ) continue;
        for ( const ref of Array.from(adv.configuration?.items ?? []) ) {
          if ( (typeof ref === "object") && ref?.optional ) continue;
          const uuid = typeof ref === "string" ? ref : ref?.uuid;
          const doc = uuid ? await Promise.resolve(resolve(uuid)).catch(() => null) : null;
          if ( (doc?.type !== "feat") || doc.system?.prerequisites?.repeatable ) continue;
          if ( doc.name ) names.add(doc.name.trim().toLowerCase());
        }
      }
    }
  }
  return names;
}

/**
 * Gather every trait proficiency/language already acquired across all sources so a key
 * taken once can be greyed out elsewhere. Keys are namespaced `mode|key` so distinct
 * mechanics that reuse keys (weapon mastery vs proficiency) stay independent. Returns the
 * fixed grants and the player's picks keyed by `source:selKey`. Each grant maps to the name of the
 * origin (class, species or background) granting it, and `chosenFrom` names the origin behind each
 * pick, so a greyed-out card can say
 * where the character already got it.
 * @param {{key: string, sel?: object, owners?: {item: Item}[]}[]} defs
 * @returns {{grants: Map<string, string>, chosenBySelKey: Map<string, Set<string>>, chosenFrom: Map<string, string>}}
 */
function collectTakenTraitKeys(defs) {
  const grants = new Map();
  const chosenBySelKey = new Map();
  const chosenFrom = new Map();
  for ( const d of defs ) {
    if ( !d.owners ) continue;
    const bucket = d.sel;
    // Named for the origin (the row's source chip: "Rogue"), not the granting feature — a feature
    // is often named for what it grants, and "Already granted by Thieves' Cant" says nothing.
    const from = d.doc?.name ?? "";
    for ( const { item: owner } of d.owners ) {
      for ( const adv of advancementArray(owner) ) {
        if ( adv.type !== "Trait" || (adv.level ?? 0) > 1 ) continue;
        const mode = adv.configuration?.mode || "default";
        for ( const g of Array.from(adv.configuration?.grants ?? []) ) {
          const nk = `${mode}|${g}`;
          if ( !grants.has(nk) ) grants.set(nk, from);
        }
        const choices = Array.from(adv.configuration?.choices ?? []);
        for ( let ci = 0; ci < choices.length; ci++ ) {
          const picks = bucket[`${adv._id}#${ci}`];
          if ( !picks?.length ) continue;
          const gsk = `${d.key}:${adv._id}#${ci}`;
          chosenBySelKey.set(gsk, new Set(picks.map(k => `${mode}|${k}`)));
          chosenFrom.set(gsk, from);
        }
      }
    }
  }
  return { grants, chosenBySelKey, chosenFrom };
}

/**
 * Parse one origin item's advancements (and its granted features') into requirements. Takes the
 * origin def prepared by {@link resolveChoices}, which already carries the source's pick bucket and
 * its walked owner list, plus the values {@link resolveChoices} computes across the whole build.
 * @param {{key: string, sel: object, owners: {item: Item, ownerUuid: string|null}[]}} def
 * @param {{crossTaken: object, spellAbilityHint: object|null, ownedIds: Set<string>,
 *          expertiseSkillPool: object[]}} shared
 */
async function prepareRequirements(def, shared) {
  const { key: source, sel, owners } = def;
  const { crossTaken, spellAbilityHint, ownedIds, grantedFeats, expertiseSkillPool, index, rules, strong } = shared;
  const reqs = [];

  for ( const { item: owner, ownerUuid } of owners ) {
    for ( const adv of advancementArray(owner) ) {
      await parseAdvancementChoice(adv, {
        source, ownerUuid, sel, reqs, expertiseSkillPool, crossTaken, spellAbilityHint, owned: ownedIds,
        grantedFeats, index, ownerItem: owner, rules, strong
      });
    }
  }

  // Expertise depends on the skill picks, so present it after them (stable sort).
  reqs.sort((a, b) => (a.isExpertise ? 1 : 0) - (b.isExpertise ? 1 : 0));

  // Hints carry enricher markup (e.g. "@UUID[…]{Sharp Eye}"); render to real links/text.
  await Promise.all(reqs.map(async req => { if ( req.hint ) req.hint = await enrichHTML(req.hint); }));
  return reqs;
}

/**
 * Every skill the build makes the character proficient in — the eligible Expertise options.
 *
 * Expertise is scoped to the *character*, not to the source that offers it: the Rogue's advancement
 * pools `skills:*` in `mode: "expertise"`, and dnd5e intersects that with the skills the actor
 * actually holds. So a Rogue with a Sage background may take Expertise in Arcana, which the
 * background granted. Reading only the offering source's own advancements (as this did) silently
 * dropped every skill from the species and background, and the character came out with plain
 * proficiency where the rules — and a natively-built character — give expertise.
 *
 * Walks all sources for the same reason {@link collectTakenTraitKeys} and
 * {@link collectOwnedIdentifiers} do, and is computed once beside them.
 *
 * Expertise-mode advancements are skipped: their picks upgrade a proficiency rather than granting
 * one, so they are not themselves candidates.
 * @param {{sel?: object, owners?: {item: Item}[]}[]} defs
 */
function proficientSkillKeys(defs) {
  // Skills *and* tools. The 2014 Rogue's Expertise is `count: 2` over a pool of
  // `[tool:thief, skills:*]` — thieves' tools are a legitimate expertise pick by the rules — so a
  // skills-only set cannot satisfy it. What keeps a 2024 Rogue (whose pool is `skills:*` alone) from
  // being offered a tool is the pool intersection at the call site, not this filter.
  const isProficiency = k => typeof k === "string"
    && (k.startsWith("skills:") || k.startsWith("tool:")) && !k.endsWith(":*");
  const keys = new Set();
  for ( const d of defs ) {
    const sel = d.sel ?? {};
    for ( const { item: owner } of d.owners ?? [] ) {
      for ( const adv of advancementArray(owner) ) {
        if ( adv.type !== "Trait" || (adv.level ?? 0) > 1 ) continue;
        if ( !appliesToClass(adv, owner) || (adv.configuration?.mode === "expertise") ) continue;
        for ( const g of adv.configuration?.grants ?? [] ) if ( isProficiency(g) ) keys.add(g);
        const choices = Array.from(adv.configuration?.choices ?? []);
        for ( let ci = 0; ci < choices.length; ci++ ) {
          const pool = Array.from(choices[ci].pool ?? []);
          if ( !pool.some(k => typeof k === "string" && (k.startsWith("skills:") || k.startsWith("tool:"))) ) continue;
          for ( const k of sel[`${adv._id}#${ci}`] ?? [] ) if ( isProficiency(k) ) keys.add(k);
        }
      }
    }
  }
  return [...keys].map(k => ({ key: k, label: traitKeyLabel(k), img: traitKeyIcon(k) }));
}

/**
 * The icon for a trait key (skills, tools, languages, …), or null. Prefers the Baldur's Gate 3
 * module's proficiency art when that module is enabled, else the system's generic key icon.
 */
const traitKeyIcon = k => bg3TraitIcon(k) ?? dnd5e.documents.Trait?.keyIcon?.(k) ?? null;

/**
 * Stamp each trait option with the icon the level-up trait screen uses — PHB weapon art where a
 * weapon key resolves to a ship item, else the system's generic key icon — so character-creation
 * choice cards render the same iconned grid. Options already carrying an `img` (tool picks) keep it.
 * @param {{key:string, label:string, img?:string}[]} options
 * @returns {Promise<object[]>}
 */
async function decorateTraitIcons(options) {
  return Promise.all(options.map(async o => o.img
    ? o
    : { ...o, img: (await phbWeaponIcon(o.key)) ?? traitKeyIcon(o.key) }));
}

/**
 * The parsers for each kind of advancement creation surfaces as a choice, tried in order; the first
 * whose test matches handles the advancement. Order matters in one place: an optional or
 * replacement grant is recognised by its configuration, not its type, so it is tested before the
 * plain ItemGrant parser can claim it.
 * @type {Array<[(adv: object, ctx: object) => boolean, (adv: object, ctx: object, level: number) => Promise<void>]>}
 */
const CHOICE_PARSERS = [
  [adv => adv.type === "Subclass", parseSubclassChoice],
  [adv => adv.type === "Size", parseSizeChoice],
  [adv => adv.type === "Trait", parseTraitChoice],
  [(adv, ctx) => isClassOptionalGrant(adv, ctx.ownerItem), parseOptionalGrantChoice],
  [adv => adv.type === "ItemGrant", parseSpellAbilityChoice],
  [adv => adv.type === "ItemChoice", parseItemChoice]
];

/** Parse a single advancement into zero or more requirements, appended to `ctx.reqs`. */
async function parseAdvancementChoice(adv, ctx) {
  const level = adv.level ?? 0;
  if ( level > 1 || !appliesToClass(adv, ctx.ownerItem) ) return;
  const parse = CHOICE_PARSERS.find(([test]) => test(adv, ctx))?.[1];
  await parse?.(adv, ctx, level);
}

/**
 * Subclass: only reachable for a class that unlocks one at level ≤1 — the 2014-rules Cleric,
 * Sorcerer and Warlock. Under the 2024 rules every class takes its subclass at level 3, so this
 * never fires and creation had no reason to handle it; in a world holding 2014 classes it does,
 * and without this the character was built with no subclass at all.
 */
async function parseSubclassChoice(adv, ctx, level) {
  const { source, ownerUuid, sel, reqs, crossTaken } = ctx;
  // From the owning item rather than `adv.item`: `advancementArray` also yields raw advancement
  // *data* (no back-reference) when a document arrives un-prepared.
  const identifier = ctx.ownerItem?.system?.identifier ?? ctx.ownerItem?.identifier;
  // Scoped to the class's own edition — a 2014 Cleric must not be offered the 2024 domains, which
  // grant their features on the 2024 progression. See `SourceIndex#subclasses`.
  const rules = ctx.ownerItem?.system?.source?.rules ?? null;
  let cards = identifier ? await ctx.index?.subclasses(identifier, { rules }) ?? [] : [];
  // The class's own suggestion, as dnd5e's manager starts the step on it. A fixed one is the only
  // subclass the advancement accepts, so it is the only one offered.
  const suggested = adv.configuration?.suggested;
  const suggestedUuid = cards.some(c => c.uuid === suggested?.uuid) ? suggested.uuid : null;
  if ( suggestedUuid && suggested.fixed ) cards = cards.filter(c => c.uuid === suggestedUuid);
  if ( !cards.length ) return;
  // Seeded once, the first time the choice is seen: a player who clears it is left with an empty
  // list, not undefined, so it is not seeded again behind their back.
  if ( suggestedUuid && (sel[adv._id] === undefined) ) sel[adv._id] = [suggestedUuid];
  const className = ctx.ownerItem?.name ?? "";
  reqs.push(buildChoiceReq({
    advId: adv._id, source, ownerUuid, type: "Subclass", level,
    title: advancementTitle(adv) || t("advancement.subclass"), hint: adv.hint, count: 1,
    options: cards.map(c => ({
      key: c.uuid, label: c.name, img: c.img,
      ...((c.uuid === suggestedUuid)
        ? { recommended: true, recommendTip: t("levelup.step.subclass.suggested", { class: className }) }
        : {})
    })),
    sel, crossTaken
  }));
}

/**
 * Size: a species offering a choice of token size (e.g. Small or Medium). A single
 * fixed size is not a decision, so only pools of more than one size become a requirement.
 */
async function parseSizeChoice(adv, ctx, level) {
  const { source, ownerUuid, sel, reqs, crossTaken } = ctx;
  const sizes = Array.from(adv.configuration?.sizes ?? []);
  if ( sizes.length > 1 ) {
    const options = sizes.map(s => ({ key: s, label: CONFIG.DND5E.actorSizes?.[s]?.label ?? s }));
    reqs.push(buildChoiceReq({
      advId: adv._id, source, ownerUuid, type: "Size", level,
      title: advancementTitle(adv) || t("advancement.size"), hint: adv.hint, count: 1, options, sel, crossTaken
    }));
  }
}

/**
 * Trait: proficiency / language / expertise picks. One advancement can hold several
 * independent "choose N from this pool" groups, so each `choices` entry becomes its own row.
 */
async function parseTraitChoice(adv, ctx, level) {
  const { source, ownerUuid, sel, reqs, crossTaken, expertiseSkillPool, strong } = ctx;
  const mode = adv.configuration?.mode || "default";
  // dnd5e's rules page or item behind each option on hover, and its governing ability as a tag.
  const tipped = req => {
    withTraitTips(req.options, strong);
    req.abilityLegend = abilityLegend(req.options, strong ?? new Set(), t);
    // Always row-shaped cards (small icon, name, tag), never the tall feature card.
    req.rowCards = true;
    return req;
  };
  const isExpertise = mode === "expertise";
  const choices = Array.from(adv.configuration?.choices ?? []);
  const grants = new Set(adv.configuration?.grants ?? []);
  for ( let ci = 0; ci < choices.length; ci++ ) {
    const c = choices[ci];
    const pool = Array.from(c.pool ?? []);
    const count = c.count ?? 1;
    if ( !count ) continue;
    const selKey = `${adv._id}#${ci}`;

    if ( isExpertise ) {
      // dnd5e intersects an expertise pool with what the *character* is already proficient in, so
      // `expertiseSkillPool` is the character side — but the advancement's own pool still decides
      // what kind of proficiency is eligible. A 2024 Rogue pools `skills:*` and may take expertise
      // in skills alone; the 2014 Rogue pools `[tool:thief, skills:*]` and may take it in thieves'
      // tools too. Offering the character's whole proficiency set to both would hand a 2024 Rogue
      // a tool the rules do not allow; offering only skills to both left the 2014 Rogue's second
      // pick unfillable, and the resolver's fixed-point loop never settled.
      // The module's own expansion, so a tool key is shaped the same way it is everywhere else
      // (`expandToolPool` keeps the category prefix — see the tool-proficiency note in the e2e
      // README, where flattening it broke `unfulfilledChoices`).
      const expanded = new Set((await expandTraitPool(pool)).map(o => o.key));
      const options = expertiseSkillPool.filter(o => expanded.has(o.key));
      const valid = new Set(options.map(o => o.key));
      if ( sel[selKey] ) sel[selKey] = sel[selKey].filter(k => valid.has(k));
      const req = buildChoiceReq({
        advId: adv._id, choiceIndex: ci, source, ownerUuid, type: "Trait", level,
        title: advancementTitle(adv) || t("advancement.expertise"), hint: adv.hint, count, options, sel, crossTaken,
        mode
      });
      req.isExpertise = true;
      if ( !options.length ) req.emptyNote = t("choice.emptyNoteSkills");
      reqs.push(tipped(req));
      continue;
    }

    let options = await expandTraitPool(pool);
    options = options.filter(o => !grants.has(o.key));
    // A pool too small for its count, once what the character already holds is set aside: with
    // `allowReplacements`, dnd5e offers every trait of the same type for the rest
    // (`TraitAdvancement#availableChoices`), so do the same. An imported Thieves' Cant asks for two
    // languages from a pool holding only Thieves' Cant; the rules mean "Thieves' Cant and one other".
    if ( adv.configuration?.allowReplacements ) options = await widenForReplacements(options, pool, count, grants, mode, crossTaken);
    if ( !options.length ) continue;
    // Drop a pick another source now grants for free, reopening the slot.
    const allGrants = crossTaken?.grants;
    if ( allGrants?.size && sel[selKey]?.some(k => allGrants.has(`${mode}|${k}`)) ) {
      sel[selKey] = sel[selKey].filter(k => !allGrants.has(`${mode}|${k}`));
    }
    reqs.push(tipped(buildChoiceReq({
      advId: adv._id, choiceIndex: ci, source, ownerUuid, type: "Trait", level,
      title: advancementTitle(adv) || traitChoiceTitle(pool), hint: adv.hint,
      count, options, sel, crossDedupe: true, dedupeGroup: mode, crossTaken,
      mode, poolType: (pool[0] ?? "").split(":")[0]
    })));
  }
}

/**
 * Add every trait of the pool's one type to a Trait choice that cannot otherwise be filled, as
 * dnd5e does for an advancement that allows replacements. Left as it was when the pool still has
 * room for every pick, or when it mixes trait types (dnd5e widens only a single type too).
 * dnd5e's "All Languages" pseudo-entry is not a language anyone can learn, so it is left out.
 * @param {{key: string}[]} options   The pool's options, grants already removed.
 * @param {string[]} pool             The choice's configured pool.
 * @param {number} count              How many the choice asks for.
 * @param {Set<string>} grants        The advancement's own grants.
 * @param {string} mode               The Trait mode, which keys `crossTaken.grants`.
 * @param {object} [crossTaken]       What other sources already give the build.
 * @returns {Promise<{key: string}[]>}
 */
async function widenForReplacements(options, pool, count, grants, mode, crossTaken) {
  const held = k => !!crossTaken?.grants?.has(`${mode}|${k}`);
  if ( options.filter(o => !held(o.key)).length >= count ) return options;
  const types = new Set(pool.map(k => String(k).split(":")[0]));
  if ( types.size !== 1 ) return options;
  const [type] = types;
  const have = new Set(options.map(o => o.key));
  const wider = (await expandTraitPool([`${type}:*`]))
    .filter(o => !grants.has(o.key) && !have.has(o.key) && !o.key.endsWith(":ALL"));
  return [...options, ...wider];
}

/**
 * Optional class features (Tasha's): a grant the player may decline part of. Applied by default —
 * both dnd5e and the driver seed it — so the row is complete on sight and never gates Next; it is
 * here so a 2014 Ranger can take Favored Foe at creation rather than only at a later level-up.
 */
async function parseOptionalGrantChoice(adv, ctx, level) {
  const { source, ownerUuid, sel, reqs } = ctx;
  const req = await optionalGrantReq(adv, { source, ownerUuid, sel, level });
  if ( req ) reqs.push(req);
}

/**
 * ItemGrant: items handed out automatically (no pick to make) — except when a granted spell
 * lets the player choose which ability casts it, which is the only decision we surface here.
 */
async function parseSpellAbilityChoice(adv, ctx, level) {
  const { source, ownerUuid, sel, reqs, crossTaken, spellAbilityHint } = ctx;
  const abilities = Array.from(adv.configuration?.spell?.ability ?? []);
  if ( abilities.length > 1 ) {
    const options = abilities.map(a => {
      const opt = { key: a, label: CONFIG.DND5E.abilities?.[a]?.label ?? a };
      // Mark the class's configured spellcasting ability as the recommended pick.
      if ( spellAbilityHint && a === spellAbilityHint.ability ) {
        opt.recommended = true;
        opt.recommendTip = t("choice.recommendedAbility", { class: spellAbilityHint.className });
      }
      return opt;
    });
    // The advancement's own title is usually the trait name ("Otherworldly Presence"),
    // which doesn't read as an ability choice. Name it for the granted spell instead, so
    // it's plainly a spellcasting-ability pick and several from one source stay distinct.
    const spellNames = [];
    for ( const ref of Array.from(adv.configuration?.items ?? []) ) {
      const uuid = typeof ref === "string" ? ref : ref?.uuid;
      const spell = uuid ? await loadDocument(uuid) : null;
      if ( spell ) spellNames.push(spell.name);
    }
    const title = spellNames.length
      ? t("advancement.spellAbilityFor", { spell: spellNames.join(", ") })
      : t("advancement.spellAbility");
    reqs.push(buildChoiceReq({
      advId: adv._id, source, ownerUuid, type: "SpellAbility", level,
      title, hint: adv.hint, count: 1, options, sel, crossTaken
    }));
  }
}

/**
 * ItemChoice: choose N items/features from a pool (e.g. a feat, or a fighting style).
 */
async function parseItemChoice(adv, ctx) {
  const { source, ownerUuid, sel, reqs, crossTaken } = ctx;
  const cfg = adv.configuration ?? {};
  // ItemChoice levels live in `choices` keyed by character level; take the lowest ≤ 1.
  const choiceLevel = Object.keys(cfg.choices ?? {})
    .map(Number).filter(l => Number.isFinite(l) && l <= 1).sort((a, b) => a - b)[0];
  if ( choiceLevel === undefined ) return;

  // Spell-type ItemChoice — the Magic Initiate shape (choose N cantrips/spells from a class
  // list). Surfaced as a lightweight `SpellChoice` requirement rather than an item pool: the
  // dedicated feat-spells step renders it (`spellStep`), and its `ownerUuid` makes the granting
  // feature a takeover target so the AdvancementManager never prompts for it (§7 of the plan).
  if ( cfg.type === "spell" ) {
    const count = Number(cfg.choices[choiceLevel]?.count ?? cfg.choices[choiceLevel] ?? 0);
    if ( !count ) return;
    const chosen = sel[adv._id] ?? [];
    reqs.push({
      advId: adv._id, selKey: adv._id, source, ownerUuid, type: "SpellChoice", spellStep: true,
      level: choiceLevel,
      spellLevel: Number(cfg.restriction?.level ?? 0),
      count,
      classList: Array.from(cfg.restriction?.list ?? []).map(k => String(k).replace(/^class:/, "")),
      abilityKeys: Array.from(cfg.spell?.ability ?? []),
      title: advancementTitle(adv) || t("advancement.chooseItems"),
      chosenCount: chosen.length,
      complete: chosen.length >= count
    });
    return;
  }
  const levelChoices = cfg.choices[choiceLevel];
  const count = Number(levelChoices?.count ?? levelChoices ?? 0);
  if ( !count ) return;

  // Prerequisite gate: an option the character can't legitimately pick is dropped, whether the
  // bar is a `system.prerequisites.level` above the character's level (a Warlock's level-5
  // Eldritch Invocation offered at creation) or a `system.prerequisites.items` feature the build
  // hasn't taken (Improved Pact Weapon needing Pact of the Blade). Creation always builds a
  // level-1 character (a class-linked ItemChoice may key at level 0, so floor at 1). An option
  // whose *item* prerequisite the build satisfies is flagged `recommended` — the build unlocked
  // it, so it earns the "recommended" panel. The native ItemChoice flow skips all of this for its
  // static pool, which is why ineligible options otherwise leak in.
  const maxPrereqLevel = choiceLevel || 1;
  const owned = ctx.owned ?? new Set();
  // Returns null when the option is gated out; otherwise `{ recommended }` — true when the build
  // satisfies an item prerequisite the option carries.
  const gate = (prereq = {}) => {
    if ( Number(prereq.level ?? 0) > maxPrereqLevel ) return null;
    const { hasReq, met } = evalItemPrereq(prereq.items, owned);
    if ( hasReq && !met ) return null;
    return { recommended: hasReq && met };
  };

  const options = [];
  const seen = new Set();
  // Also track option names: `allowDrops` scans every enabled pack, so an item the pool
  // already lists (e.g. a PHB-module fighting style) can reappear as a same-named SRD copy
  // with a different UUID. Dedupe by name too so those don't double up.
  const seenNames = new Set();
  const nameKey = n => (n ?? "").trim().toLowerCase();
  // A non-repeatable feat another origin grants is not a legal pick — see
  // {@link collectGrantedFeatNames}. A pick of one, made before the granting origin was chosen, is
  // dropped below so the slot reopens, as a trait pick another source now grants already is.
  const granted = ctx.grantedFeats ?? new Set();
  const dropped = new Set();
  const poolKeys = new Set();
  let fellBackFrom = null;
  for ( const p of Array.from(cfg.pool ?? []) ) {
    const uuid = typeof p === "string" ? p : p?.uuid;
    if ( !uuid || seen.has(uuid) ) continue;
    const doc = await loadDocument(uuid);
    if ( !doc ) continue;
    if ( granted.has(nameKey(doc.name)) ) { dropped.add(uuid); dropped.add(doc.uuid); continue; }
    const g = gate(doc.system?.prerequisites);
    if ( !g ) continue;
    seen.add(uuid);
    seenNames.add(nameKey(doc.name));
    poolKeys.add(uuid);
    // The identifier rides along so a lineage is still recognised in a world that translates names
    // (the name generator styles a World of Warcraft lineage by it).
    options.push({ key: uuid, uuid, label: doc.name, identifier: doc.system?.identifier ?? "", img: doc.img, recommended: g.recommended });
  }
  if ( cfg.allowDrops && cfg.restriction?.subtype ) {
    // Scoped to the edition of the item that asks, and to the class's only when that item declares
    // none. They differ only when the origin grids fell back to the other edition
    // (`SourceIndex#species`): a 2024 species on a 2014 class must still be offered its 2024 feats.
    const poolRules = ctx.ownerItem?.system?.source?.rules || ctx.rules;
    const scanned = await findRestrictedItems(cfg, maxPrereqLevel, poolRules);
    fellBackFrom = scanned.editionFallback;
    for ( const opt of scanned ) {
      if ( seen.has(opt.key) || seenNames.has(nameKey(opt.label)) ) continue;
      if ( granted.has(nameKey(opt.label)) ) { dropped.add(opt.key); dropped.add(opt.uuid); continue; }
      // A lineage from the scan must name its species. Every lineage scan sees every species'
      // lineages (the restriction is "species feature, lineage", nothing narrower), and the species
      // prerequisite (`race:elf`) is what sorts them — so one that names none would otherwise be
      // offered to every species with a lineage choice. Content modules ship lineages by the dozen;
      // one item missing its prerequisite must not turn up under every species.
      if ( (cfg.restriction?.type === "race") && !evalItemPrereq(opt.prereqItems, owned).hasReq ) continue;
      const g = gate({ items: opt.prereqItems });   // level already filtered by the scan
      if ( !g ) continue;
      seen.add(opt.key);
      seenNames.add(nameKey(opt.label));
      options.push({ key: opt.key, uuid: opt.uuid, label: opt.label, identifier: opt.identifier, img: opt.img, recommended: g.recommended });
    }
  }
  const pickKey = k => (typeof k === "string" ? k : k?.uuid);
  if ( dropped.size && sel[adv._id]?.some(k => dropped.has(pickKey(k))) ) {
    sel[adv._id] = sel[adv._id].filter(k => !dropped.has(pickKey(k)));
  }
  if ( !options.length ) return;
  recommendAuthoredPool(cfg, options, o => poolKeys.has(o.key));
  options.sort((a, b) => a.label.localeCompare(b.label, game.i18n.lang));
  const req = buildChoiceReq({
    advId: adv._id, source, ownerUuid, type: "ItemChoice", level: choiceLevel,
    title: advancementTitle(adv) || t("advancement.chooseItems"), hint: adv.hint, count, options, sel, crossTaken
  });
  // Split into a "Recommended" + "Other" panel when the build unlocked any option (an item
  // prerequisite it satisfies); otherwise leaves the single ungrouped grid untouched.
  req.groups = groupRecommended(req.options) ?? req.groups;
  req.editionNote = editionFallbackNote(fellBackFrom, req.title);
  // A choice among species features — a lineage (Elf, Gnome), an ancestry (Dragonborn, Goliath),
  // a legacy (Tiefling). The species step asks it beside the species page; see `lineageContext`.
  req.lineage = cfg.restriction?.type === "race";
  reqs.push(req);
}

/**
 * The checklist row for an optional or replacement grant. A plain optional grant's items are
 * independent toggles; a replacement grant's are "this or that" groups, one per 2014 feature, built by
 * the same {@link replacementGroups} the level-up screen uses. Items outside every pair (the 2014
 * Ranger's *Ranger Archetype*) are not offered: they land regardless.
 *
 * Every option carries the grant's whole keep list's membership (`isSelected`) and routes to the
 * `optional-grant` action, which writes the new keep list back under the advancement id.
 * @returns {Promise<object|null>}
 */
async function optionalGrantReq(adv, { source, ownerUuid, sel, level }) {
  const kind = optionalGrantKind(adv);
  const items = grantItems(adv);
  const keep = new Set(optionalGrantKeep(adv, sel));
  const selKey = adv._id;
  const docs = new Map(await Promise.all(items.map(async i => [i.uuid, await loadDocument(i.uuid)])));
  const option = (uuid, group = null) => {
    const doc = docs.get(uuid);
    return {
      key: uuid, uuid, label: doc?.name ?? uuid, img: doc?.img ?? null,
      isSelected: keep.has(uuid), source, selKey, stepAction: "optional-grant", group
    };
  };

  let options, groups = null, dependents = {};
  if ( kind === "replacement" ) {
    const grouped = replacementGroups(adv.configuration.replacements, items);
    dependents = grouped.dependents;
    groups = grouped.groups
      .map(({ base, members }) => ({
        label: t("choice.optionalGrant.insteadOf", { feature: docs.get(base)?.name ?? base }),
        options: members.map(uuid => option(uuid, members.join("|")))
      }))
      .filter(g => g.options.length > 1);
    options = groups.flatMap(g => g.options);
  } else {
    options = items.map(i => option(i.uuid));
  }
  if ( !options.length ) return null;

  const chosenCount = options.filter(o => o.isSelected).length;
  return {
    advId: adv._id, choiceIndex: null, selKey, source, ownerUuid, type: "OptionalGrant", level,
    title: advancementTitle(adv) || t("choice.optionalGrant.title"),
    hint: adv.hint || t(kind === "replacement" ? "choice.optionalGrant.promptReplace" : "choice.optionalGrant.prompt"),
    count: options.length,
    countLabel: "",
    showProgress: false,
    chosenCount,
    // Always satisfied: declining everything is as valid an answer as keeping the default.
    complete: true,
    optional: true,
    keep: [...keep],
    options,
    groups,
    // Items granted with a choice rather than as one, for the handler to settle after a pick.
    dependents
  };
}

/**
 * A plain-language explainer for a block: what the choice is and how many to pick. Used as the
 * block's guidance when the advancement carries no `hint` of its own, so every decision reads
 * with a sentence telling the player what it is and what's expected (e.g. weapon mastery).
 * Exported so the level-up trait/choices screens fall back to the same sentence.
 * @param {{type:string, mode?:string, poolType?:string, count:number}} descriptor
 */
/**
 * The note shown above a choice whose compendium scan fell back to every edition: why the other
 * edition's options are there, and where a GM turns the asked edition's on. Null when it didn't.
 * @param {string|undefined} edition   The edition the scan fell back from (`editionFallback`).
 * @param {string} choice              The choice's title, as the screen shows it.
 * @returns {string|null}
 */
export function editionFallbackNote(edition, choice) {
  return edition ? t("choice.editionFallback", { edition, choice }) : null;
}

export function choiceBlurb({ type, mode = "default", poolType = null, count = 1 }) {
  // Blocks that are inherently a single pick read as complete sentences on their own.
  if ( type === "Size" ) return t("choice.blurb.size");
  if ( type === "SpellAbility" ) return t("choice.blurb.spellAbility");
  if ( type === "Subclass" ) return t("choice.blurb.subclass");

  let desc;
  if ( type === "ItemChoice" ) desc = t("choice.blurb.itemChoice");
  else if ( mode === "expertise" ) desc = t("choice.blurb.expertise");
  else if ( mode === "mastery" ) desc = t("choice.blurb.mastery");
  else {
    const key = { weapon: "weapon", skills: "skills", tool: "tool", languages: "languages",
      armor: "armor", saves: "saves", ci: "resist", di: "resist", dr: "resist" }[poolType] ?? "trait";
    desc = t(`choice.blurb.${key}`);
  }
  // Nothing left to pick (every option already held): describe the choice, ask for nothing.
  if ( count < 1 ) return desc;
  const choose = count > 1 ? t("choice.chooseCount", { count }) : t("choice.chooseOne");
  return `${desc} ${choose}.`;
}

/** Assemble one requirement descriptor and merge in the player's current picks. */
function buildChoiceReq({
  advId, choiceIndex = null, source, ownerUuid = null, type, level = 0, title, hint,
  count, options, sel, crossDedupe = false, dedupeGroup = "default", crossTaken,
  mode = "default", poolType = null
}) {
  const selKey = choiceIndex == null ? advId : `${advId}#${choiceIndex}`;
  const chosen = sel[selKey] ?? [];
  // Stamp the routing attributes onto every option so the template can wire its button
  // without reaching back up through nested `{{#each}}` scopes (flat vs grouped).
  const opts = options.map(o => ({ ...o, isSelected: chosen.includes(o.key), source, selKey, count }));

  // Grey out options granted/chosen elsewhere (never the option's own current selection), badged
  // "Known" as the level-up trait screen does, with the tooltip naming where it came from.
  let allHeld = false;
  if ( crossDedupe && crossTaken ) {
    const { grants, chosenBySelKey, chosenFrom } = crossTaken;
    const ownSelKey = `${source}:${selKey}`;
    for ( const o of opts ) {
      if ( o.isSelected ) continue;
      const nk = `${dedupeGroup}|${o.key}`;
      let reason = null;
      if ( grants.has(nk) ) reason = grants.get(nk) ? t("choice.grantedBy", { source: grants.get(nk) }) : "";
      else {
        for ( const [gsk, set] of chosenBySelKey ) {
          if ( (gsk === ownSelKey) || !set.has(nk) ) continue;
          reason = chosenFrom?.get(gsk) ? t("choice.chosenFor", { source: chosenFrom.get(gsk) }) : "";
          break;
        }
      }
      if ( reason === null ) continue;
      o.disabled = true;
      o.known = true;
      o.disabledReason = reason || t("choice.alreadyGained");
    }
    // Ask only for what can still be picked, as dnd5e does: its Trait advancement drops traits the
    // character already holds from the pool and stops asking once none remain
    // (`TraitAdvancement#availableChoices`). Without this, a choice whose pool another source already
    // grants — a homebrew Artificer pooling the armour its class grants — asked "Choose 3" over
    // three greyed-out cards and blocked Next for good.
    // When nothing at all is left, the row stays — ticked, with a note saying why — rather than
    // vanishing: a checklist row that disappears reads as lost, not answered.
    const free = opts.filter(o => !o.disabled).length;
    allHeld = (count > 0) && (free === 0);
    count = Math.min(count, free);
    for ( const o of opts ) o.count = count;
  }

  return {
    advId, choiceIndex, selKey, source, ownerUuid, type, level,
    title, hint: hint || choiceBlurb({ type, mode, poolType, count }), count,
    countLabel: count > 1 ? t("choice.chooseCount", { count }) : t("choice.chooseOne"),
    showProgress: count > 1,
    chosenCount: chosen.length,
    complete: chosen.length >= count,
    allHeld,
    heldNote: allHeld ? t("choice.allHeld") : null,
    options: opts,
    groups: groupOptions(opts)
  };
}

/* -------------------------------------------- */
/*  Option helpers                              */
/* -------------------------------------------- */

/**
 * Evaluate a feat/invocation's item prerequisites against the identifiers a build already owns.
 * dnd5e stores `system.prerequisites.items` as a set of identifiers, each optionally `type:identifier`;
 * the feature qualifies when the character holds at least one of them — mirroring the item check in
 * Item5e#validatePrerequisites. Shared by the creation resolver and the level-up choices step.
 * @param {{items?: Iterable<string>}} prereqItems  Source of the required identifiers (a doc's
 *   `system.prerequisites.items`, or a bare list passed through by the compendium scan).
 * @param {Set<string>} owned  Identifier slugs the build grants.
 * @returns {{hasReq: boolean, met: boolean}}  `hasReq` — an item prerequisite exists at all;
 *   `met` — the build satisfies it (always true when there's no item prerequisite).
 */
export function evalItemPrereq(prereqItems, owned) {
  const reqs = prereqItems ? Array.from(prereqItems) : [];
  if ( !reqs.length ) return { hasReq: false, met: true };
  // A prerequisite entry may be namespaced `type:identifier`; the actor map keys (and our owned
  // set) hold bare identifier slugs, so match on the portion after any single ":".
  const bare = id => { const s = String(id); const i = s.indexOf(":"); return i < 0 ? s : s.slice(i + 1); };
  return { hasReq: true, met: reqs.some(id => owned?.has(bare(id))) };
}

/**
 * Feat prerequisites that content enforces somewhere other than `system.prerequisites`, keyed by the
 * feat's identifier. Each test takes the same owned-identifier set {@link evalItemPrereq} does.
 *
 * **Potent Dragonmark** (Forge of the Artificer) is a *general* feat whose only structured
 * prerequisite is level 4; "Any Dragonmark Feat" lives in the free-text `system.requirements`. The
 * module enforces it in its `PotentDragonmark` advancement flow, which throws on submit unless the
 * actor holds a dragonmark feat whose identifier starts `mark-` — so natively the level-up refuses to
 * advance, while we offered the feat to everyone and granted a feat that did nothing. The `mark-`
 * prefix is the flow's own test, and is also why an *Aberrant* Dragonmark does not qualify.
 * @type {Record<string, (owned: Set<string>) => boolean>}
 */
export const CONTENT_FEAT_PREREQS = {
  "potent-dragonmark": owned => [...(owned ?? [])].some(id => String(id).startsWith("mark-"))
};

/**
 * Evaluate a feat's content-enforced prerequisite ({@link CONTENT_FEAT_PREREQS}), in the same shape as
 * {@link evalItemPrereq} so the two combine.
 * @param {string} identifier   The feat's `system.identifier`.
 * @param {Set<string>} owned   Identifier slugs the build grants.
 * @returns {{hasReq: boolean, met: boolean}}
 */
export function evalContentPrereq(identifier, owned) {
  const test = identifier ? CONTENT_FEAT_PREREQS[identifier] : null;
  if ( !test ) return { hasReq: false, met: true };
  return { hasReq: true, met: !!test(owned) };
}

/**
 * Recommend the feats an advancement lists itself, when the player may also pick from the wider
 * compendium. A choice with `allowDrops` and a feat restriction offers both: the authored pool
 * (dnd5e 6.1's Human Versatile lists Skilled alone) and every other feat the restriction allows,
 * which the creator scans for because there is nothing to drag from. The authored pick is what the
 * content intends, so it leads; the scanned ones stay available under "Other". Nothing changes when
 * the scan added nothing, and invocations, maneuvers and the like (other restriction types) keep
 * their existing panel. Marks `opts` in place; {@link groupRecommended} then splits them.
 * @param {object} cfg                  The ItemChoice configuration.
 * @param {object[]} opts               The options, as each screen builds them.
 * @param {(o: object) => boolean} inPool  Whether an option came from the authored pool.
 */
export function recommendAuthoredPool(cfg, opts, inPool) {
  if ( !cfg?.allowDrops || (cfg.restriction?.type !== "feat") ) return;
  const fresh = opts.filter(o => !o.owned);
  if ( !fresh.some(o => !inPool(o)) ) return;
  for ( const o of fresh ) if ( inPool(o) ) o.recommended = true;
}

/**
 * Split feat/invocation options into a leading "Recommended" panel (those the build specifically
 * unlocks — an item prerequisite it satisfies) and an "Other" panel for the rest. Returns null when
 * nothing is recommended, so the choice renders as a single ungrouped grid as before.
 *
 * "Recommended" is a *comparative* signal: it means this build unlocked an option that another build
 * wouldn't have. A prerequisite every pickable option shares carries no such signal, so this first
 * clears the flag in that case — otherwise the whole pool lands in the panel and nothing lands in
 * "Other", which reads as a recommendation of everything. Every PHB fighting style, for instance,
 * lists the Fighting Style *feature* as its prerequisite — the very feature granting the choice — so
 * a Paladin's level-2 pick satisfies it for all twelve options by construction. Earlier picks
 * (`owned`) sit outside the comparison: they're shown locked, not offered.
 */
export function groupRecommended(opts) {
  const pickable = opts.filter(o => !o.owned);
  if ( pickable.length && pickable.every(o => o.recommended) ) {
    for ( const o of pickable ) o.recommended = false;
  }
  if ( !opts.some(o => o.recommended) ) return null;
  const groups = [{ label: t("choice.recommended"), options: opts.filter(o => o.recommended) }];
  const rest = opts.filter(o => !o.recommended);
  if ( rest.length ) groups.push({ label: t("choice.other"), options: rest });
  return groups;
}

/** Split weapon-choice options into Simple vs Martial sections; null when not weapons. */
function groupOptions(opts) {
  if ( !opts.length || !opts.every(o => typeof o.key === "string" && o.key.startsWith("weapon:")) ) return null;
  const LABELS = { sim: t("choice.simpleWeapons"), mar: t("choice.martialWeapons") };
  const buckets = new Map();
  for ( const o of opts ) {
    const cat = o.key.split(":")[1] || "other";
    if ( !buckets.has(cat) ) buckets.set(cat, []);
    buckets.get(cat).push(o);
  }
  if ( buckets.size < 2 ) return null;
  const groups = [];
  for ( const cat of ["sim", "mar"] ) {
    if ( buckets.has(cat) ) { groups.push({ label: LABELS[cat], options: buckets.get(cat) }); buckets.delete(cat); }
  }
  for ( const [cat, list] of buckets ) groups.push({ label: LABELS[cat] ?? t("choice.other"), options: list });
  return groups;
}

/** Human title for a trait choice with no advancement title, from its pool type. */
export function traitChoiceTitle(pool = []) {
  const type = (pool[0] ?? "").split(":")[0];
  return TRAIT_TITLE[type] ? t(TRAIT_TITLE[type]) : t("choice.fallback");
}

/**
 * Expand a Trait pool into concrete options, each iconned to match the level-up trait screen.
 * Tool pools already resolve with their own art; every other option is decorated here.
 */
async function expandTraitPool(pool = []) {
  const toolOpts = await expandToolPool(Array.from(pool ?? []));
  if ( toolOpts ) return toolOpts;               // tool picks ship their own compendium art
  return decorateTraitIcons(await expandTraitKeys(pool));
}

/** Expand a Trait pool (including `*` wildcards) into concrete `{key,label}` options. */
async function expandTraitKeys(pool = []) {
  const Trait = dnd5e.documents.Trait;
  pool = Array.from(pool ?? []);

  if ( !pool.some(k => k.includes("*")) ) return pool.map(k => ({ key: k, label: traitKeyLabel(k) }));

  const flatten = (sc, out = []) => {
    for ( const [key, entry] of Object.entries(sc ?? {}) ) {
      if ( entry?.children && Object.keys(entry.children).length ) flatten(entry.children, out);
      else out.push({ key, label: entry?.label ?? traitKeyLabel(key) });
    }
    return out;
  };

  try {
    if ( typeof Trait?.mixedChoices === "function" ) {
      const out = flatten(await Trait.mixedChoices(new Set(pool)));
      if ( out.length ) return out;
    }
  } catch ( err ) {
    log("Trait.mixedChoices failed; per-type expansion", err);
  }
  try {
    const out = [];
    for ( const entry of pool ) {
      if ( !entry.includes("*") ) { out.push({ key: entry, label: traitKeyLabel(entry) }); continue; }
      const type = entry.split(":")[0];
      const prefix = entry.replace(/\*+$/, "").replace(/:$/, "");
      const leaves = flatten(await Trait.choices(type, { prefixed: true }));
      for ( const leaf of leaves ) if ( leaf.key.startsWith(prefix) && leaf.key !== prefix ) out.push(leaf);
    }
    if ( out.length ) return out;
  } catch ( err ) {
    log("Trait per-type expansion failed; literal keys", err);
  }
  return pool.filter(k => !k.includes("*")).map(k => ({ key: k, label: traitKeyLabel(k) }));
}

/**
 * Expand a tool-only Trait pool into concrete pick options from the compendium, handling both
 * whole-category wildcards (e.g. "tool:art:*" -> every Artisan's Tool) and pools of specific
 * named tools (e.g. the Crafter feat's eight "tool:art:carpenter"… keys -> just those eight).
 * Returns null when the pool isn't a tool pool, so the generic expander handles it.
 *
 * Keys keep their category — `tool:art:alchemist`, not `tool:alchemist`. The bare id also *applies*
 * correctly (dnd5e's Trait apply pops the last `:` segment to reach `system.tools.<id>`), which is
 * why this used to flatten them, but applying is not the only thing the system does with a recorded
 * key. `Trait.actorValues` reports the character's existing tools in the prefixed form, and
 * `unfulfilledChoices` matches `value.chosen` against pools expanded by `Trait.mixedChoices`, which
 * is prefixed too — so a flattened key matches nothing, the fulfilled choice never gets spliced off
 * `available`, and the pick shows as neither owned nor made. A tool chosen at creation then
 * reappeared as pickable on a later level-up's tool screen.
 * @param {string[]} pool
 * @returns {Promise<{key:string,label:string,img?:string,uuid?:string}[]|null>}
 */
async function expandToolPool(pool) {
  if ( !pool.length || !pool.every(k => typeof k === "string" && k.startsWith("tool:")) ) return null;

  const out = [];
  const seen = new Set();
  const push = opt => { if ( !seen.has(opt.key) ) { seen.add(opt.key); out.push(opt); } };
  for ( const entry of pool ) {
    const parts = entry.split(":");
    const wildcard = parts[parts.length - 1] === "*";
    const category = toolPoolCategory(entry);
    if ( category && (wildcard || parts.length <= 2) ) {
      // Whole-category pick ("tool:art:*" or bare "tool:art") — every tool in the category.
      for ( const tool of await toolChoices(category) ) {
        if ( tool.baseItem ) {
          push({ key: `tool:${category}:${tool.baseItem}`, label: tool.name, img: tool.img, uuid: tool.uuid });
        }
      }
    } else if ( category ) {
      // A specific tool named within its category ("tool:art:carpenter") — just that one, keyed
      // exactly as the pool named it so it matches the category expansion above.
      const id = parts[parts.length - 1];
      const match = (await toolChoices(category)).find(to => to.baseItem === id);
      if ( match ) push({ key: entry, label: match.name, img: match.img, uuid: match.uuid });
      else push({ key: entry, label: traitKeyLabel(entry) });
    } else if ( wildcard ) {
      return null;                          // uncategorisable wildcard — defer to the generic expander
    } else {
      push({ key: entry, label: traitKeyLabel(entry) });
    }
  }
  return out.length ? out : null;
}

/** The pickable tool category in a pool entry ("tool:art:*" -> "art"), or null if specific. */
function toolPoolCategory(entry) {
  const parts = entry.split(":");
  parts.shift();                            // drop the "tool" prefix
  if ( parts[parts.length - 1] === "*" ) parts.pop();
  return parts.length ? toolCategoryKey(parts[0]) : null;
}

/**
 * Decide which copy of a same-named feature survives, when several packages publish it.
 *
 * Both compendium scans below collapse results that share a name, because a feat carried by the
 * Player's Handbook module, by the system's own packs and by a book that reprints it is one feat to
 * the player. **Which** copy survives is not cosmetic: the copies disagree about
 * `system.prerequisites`. In a typical install a third of the feats present in more than one pack
 * differ on their declared level or required items — one copy gates Chef at level 4, another gates
 * it not at all — so keeping whichever pack Foundry happened to index first decided *at random*
 * whether a feat was gated, and whether a build that qualifies for it saw it recommended.
 *
 * The tie-break is {@link module:data/dedupe.rankPackage}, the policy the origin grids already use:
 * a real book's copy beats the system's generic SRD copy, and the book's copy is the one that
 * carries the prerequisite data. Ranks are compared strictly, so an equal-ranked duplicate leaves
 * the copy already found in place.
 * @param {Map<string, {uuid: string}>} byName   Accumulator keyed by lowercased name.
 * @param {string} key                           The lowercased name.
 * @param {string} uuid                          The candidate copy's uuid.
 * @returns {boolean}  Whether the candidate should replace what is stored.
 */
function preferredCopy(byName, key, uuid) {
  const seen = byName.get(key);
  if ( !seen ) return true;
  return rankPackage(packageOf(uuid), packageTypeOf) < rankPackage(packageOf(seen.uuid), packageTypeOf);
}

/**
 * Scan enabled compendiums for items matching an `allowDrops` restriction, memoised.
 * When `maxLevel` is given, items are filtered to those the character qualifies for by
 * `system.prerequisites.level` (matching the native ItemChoice flow's feature-level gate — used at
 * level-up so, e.g., a level-2 Artificer's "Replicate Magic Item" only lists level-2 infusions).
 * Only packs the player's Compendium Browser source configuration leaves enabled (and that are
 * visible to them) are scanned — matching dnd5e's own browser/ItemChoice flow — so content from a
 * switched-off pack (the 2014 SRD's level-0 "Devil's Sight" reaching a 2024 warlock, say) never
 * leaks in. Results are de-duplicated by name, collapsing the same feature carried across several
 * edition packs into one option. Each result also carries its `prereqItems` (the item prerequisites)
 * so a caller can gate on or recommend them against a specific build — a check too build-dependent to
 * bake into this memo.
 *
 * `rules` scopes the scan to one edition. When that edition has nothing of this kind at all — a 2014
 * feature asking in a 2024 world whose 2014 packs dnd5e hides — the scan offers every edition
 * instead, as the origin grids do (`SourceIndex#originFallback`): an empty pool is never shown, so
 * the pick would be silently lost, at creation and at level-up alike. Only an edition with *no*
 * matching item falls back; one whose items all sit above `maxLevel` stays empty, so a low-level
 * character is never handed the other edition's options for want of its own.
 * @param {object} cfg              The ItemChoice advancement configuration.
 * @param {number|null} [maxLevel]  Highest prerequisite level to include; null disables the gate.
 * @param {string|null} [rules]     Edition to scope to ("2014"/"2024"); null scans every edition.
 */
export async function findRestrictedItems(cfg, maxLevel = null, rules = null) {
  const docType = cfg.type;
  const r = cfg.restriction ?? {};
  const sig = `${docType}|${r.type || ""}|${r.subtype || ""}|${maxLevel ?? ""}|${rules ?? ""}`;
  if ( restrictedCache.has(sig) ) return restrictedCache.get(sig);

  const enabled = getEnabledPacks();
  const byName = new Map();
  let editionHasAny = false;
  const nameKey = n => (n ?? "").trim().toLowerCase();
  for ( const pack of game.packs ) {
    // `visible` is this scan's own extra bar: an `allowDrops` pool must never offer the player
    // something out of a pack their permissions hide from them.
    if ( !pack.visible || !isUsableItemPack(pack, enabled) ) continue;
    try {
      const index = await packIndex(pack, {
        fields: ["type", "system.identifier", "system.type.value", "system.type.subtype", "system.source",
          "system.prerequisites.level", "system.prerequisites.items"]
      });
      for ( const e of index ) {
        if ( docType && e.type !== docType ) continue;
        const ty = e.system?.type ?? {};
        if ( r.type && ty.value !== r.type ) continue;
        if ( r.subtype && ty.subtype !== r.subtype ) continue;
        // Scoped to the build's rules edition. Without this a 2014 Ranger's fighting-style choice
        // offered every fighting style in the world, 2024 ones included — the pool is scanned from
        // the packs rather than authored on the advancement, so nothing else narrows it.
        if ( !matchesRules(e.system?.source?.rules, rules) ) continue;
        editionHasAny = true;
        if ( (maxLevel != null) && (Number(e.system?.prerequisites?.level ?? 0) > maxLevel) ) continue;
        // Same feature shared across edition packs — keep the copy whose prerequisites can be
        // trusted, not simply the first one found. See {@link preferredCopy}.
        const nk = nameKey(e.name);
        if ( !preferredCopy(byName, nk, e.uuid) ) continue;
        // Carried through (not filtered here) so the caller can gate on / recommend by item
        // prerequisites against the specific build — that check is build-dependent, unlike this
        // memoised scan.
        const prereqItems = Array.from(e.system?.prerequisites?.items ?? []);
        byName.set(nk, { key: e.uuid, uuid: e.uuid, label: e.name, identifier: e.system?.identifier ?? "", img: e.img, prereqItems });
      }
    } catch ( err ) {
      log(`restricted-item scan failed for ${pack.collection}`, err);
    }
  }
  // The asked edition has nothing of this kind at all (a 2014 class in a 2024 world, where dnd5e
  // hides the 2014 packs): every edition rather than an empty choice. The copy carries the edition
  // it fell back from, so the screen can tell the player why and the GM how to fix it; the
  // every-edition list itself stays cached unmarked for the choices that asked for it.
  const results = (rules && !editionHasAny)
    ? Object.assign([...await findRestrictedItems(cfg, maxLevel, null)], { editionFallback: rules })
    : [...byName.values()];
  restrictedCache.set(sig, results);
  return results;
}

/** The level from which the 2024 rules make an ability-score improvement an Epic Boon instead. */
const ASI_EPIC_BOON_LEVEL = 19;

/**
 * Which abilities a feat can raise — the half-feats' "+1 to Strength or Constitution".
 *
 * Read from the feat's own AbilityScoreImprovement advancement by {@link module:data/source-index.readAsi},
 * the same reader the origin panel uses, so a half-feat and a background are never understood two
 * different ways. Both shapes count: an ability with a non-zero `fixed` entry, and — when there is a
 * point budget to spend — every ability the advancement does not lock. The 2024 packs almost always
 * use the second (`points: 1` with five of the six locked), so reading `fixed` alone would report
 * nothing for most half-feats.
 *
 * Deliberately resolved from the documents rather than the compendium index. `system.advancement`
 * is an array, so indexing it would pull every advancement of every item in every scanned pack —
 * measured at ~500KB across four content modules to obtain the ~48KB that belongs to feats, held
 * for the session. This pass loads only the feats that survived the scan, bounded and in parallel,
 * and its results are memoised with them.
 * @param {{uuid: string}[]} entries   Scanned feats, enriched in place with `abilities`.
 */
async function addFeatAbilities(entries) {
  await forEachLimit(entries, WARM_CONCURRENCY, async entry => {
    entry.abilities = [];
    try {
      const asi = readAsi(await loadDocument(entry.uuid));
      if ( !asi ) return;
      const open = asi.points > 0 ? ABILITIES.filter(k => !asi.locked.includes(k)) : [];
      entry.abilities = ABILITIES.filter(k => (Number(asi.fixed?.[k] ?? 0) > 0) || open.includes(k));
    } catch ( err ) {
      // A feat we cannot read is simply one with no ability increase to filter on — never a reason
      // to lose the feat itself, which the scan has already established is pickable.
      log(`could not read the ability increase for ${entry.uuid}`, err);
    }
  });
}

/**
 * Scan enabled compendiums for every general feat an ASI-or-feat decision may offer, memoised.
 *
 * Unlike {@link findRestrictedItems} this never drops a feat for being above the character's level —
 * every match is returned with its own prerequisite level/items intact, so the caller (the ASI feat
 * picker) can show it locked instead of hiding it outright. What IS excluded here, unconditionally, is
 * the *kind* of feat an ASI may never offer regardless of level: **origin** feats (a background's gift)
 * and **fighting-style** feats (a class feature's) both carry no level prerequisite of their own, so a
 * level filter alone would let them through. Epic boons are excluded only below level 19 — that's what
 * a level-19 improvement is for, and some ship with no level prerequisite either.
 *
 * Feats declaring no subtype at all (2014 content, most homebrew) are never excluded here: the subtype
 * split is a 2024-rules concept, and an allow-list of "general" would empty the pool for a 2014 table —
 * the same principle {@link matchesRules} states for editions.
 *
 * The **category** is a different matter, and is required. `feat` is the document type of every
 * *feature* in dnd5e — class features, species traits, background features, monster features,
 * eldritch invocations, artificer infusions, maneuvers, metamagic, runes — and only
 * `system.type.value === "feat"` marks the ones that are actually feats. Matching on the document
 * type alone offered all of them: a single content module contributed 300-odd class features to the
 * pool, "Additional Wizard Spells" and "Ability Score Improvement" among them. This is the same
 * test dnd5e's own ASI flow applies to a dropped item, and the same one {@link findRestrictedItems}
 * already applies via an advancement's `restriction.type`.
 * @param {number} level   The character's level, used only to decide whether epic boons are excluded.
 * @returns {Promise<{uuid: string, name: string, img: string, identifier: string, prereqLevel: number,
 *   prereqItems: string[]}[]>}
 */
export async function findAsiFeats(level) {
  const excluded = new Set(["origin", "fightingStyle"]);
  if ( level < ASI_EPIC_BOON_LEVEL ) excluded.add("epicBoon");
  const sig = `asiFeats|${[...excluded].sort().join(",")}`;
  if ( restrictedCache.has(sig) ) return restrictedCache.get(sig);

  const enabled = getEnabledPacks();
  const byName = new Map();
  const nameKey = n => (n ?? "").trim().toLowerCase();
  for ( const pack of game.packs ) {
    if ( !pack.visible || !isUsableItemPack(pack, enabled) ) continue;
    try {
      const index = await packIndex(pack, {
        fields: ["type", "system.type.value", "system.type.subtype", "system.identifier",
          "system.prerequisites.level", "system.prerequisites.items"]
      });
      for ( const e of index ) {
        if ( e.type !== "feat" ) continue;
        const type = e.system?.type ?? {};
        // The category, not just the document type — see the note above. A blank category is a
        // feature that never declared one, not a permissive "any": the lineage options in the 2024
        // origins pack are the ones that would slip through.
        if ( type.value !== "feat" ) continue;
        const subtype = type.subtype ?? "";
        if ( subtype && excluded.has(subtype) ) continue;
        // Same feat shared across edition packs — keep the copy whose prerequisites can be
        // trusted. Picking the first one found let a copy that declares none silently un-gate a
        // feat, and cost a qualifying build its "Recommended" flag. See {@link preferredCopy}.
        const nk = nameKey(e.name);
        if ( !preferredCopy(byName, nk, e.uuid) ) continue;
        byName.set(nk, {
          uuid: e.uuid, name: e.name, img: e.img,
          identifier: e.system?.identifier ?? "",
          prereqLevel: Number(e.system?.prerequisites?.level ?? 0),
          prereqItems: Array.from(e.system?.prerequisites?.items ?? [])
        });
      }
    } catch ( err ) {
      log(`ASI feat scan failed for ${pack.collection}`, err);
    }
  }
  const results = [...byName.values()];
  await addFeatAbilities(results);
  restrictedCache.set(sig, results);
  return results;
}

/**
 * Classify a scanned feat pool ({@link findAsiFeats}) against one build: split into pickable options —
 * grouped into a "Recommended"/"Other" panel via {@link groupRecommended} when the build unlocked any of
 * them — and a locked "coming later" list, each carrying the reason it's locked. Pure (no compendium
 * access), so it is unit-testable on its own.
 * @param {{uuid: string, name: string, img: string, identifier?: string, prereqLevel: number,
 *   prereqItems: string[], abilities: string[]}[]} entries
 * @param {number} level              The character's current level.
 * @param {Set<string>} owned         Identifier slugs the build already grants (see {@link evalItemPrereq}).
 * @param {Set<string>} [takenNames]  Lowercased names of non-repeatable feats the build already holds —
 *   dropped entirely rather than offered or recommended, since a second copy is never a legal pick
 *   (mirrors `Item5e#validatePrerequisites`, which would reject it) and re-showing your own pick back to
 *   you as "recommended" is exactly the confusing case this exists to avoid.
 * @param {((entry: object) => boolean)|null} [suggested]  Whether the class's specialization suggests
 *   a feat (World of Warcraft — see {@link module:data/specializations}); an eligible one is
 *   recommended too.
 * @returns {{groups: object[]|null, options: object[], lockedOptions: object[]}}
 */
export function classifyAsiFeats(entries, level, owned, takenNames = new Set(), suggested = null) {
  const options = [];
  const lockedOptions = [];
  for ( const e of entries ) {
    if ( takenNames.has(e.name.trim().toLowerCase()) ) continue;
    const levelLocked = e.prereqLevel > level;
    const item = evalItemPrereq(e.prereqItems, owned);
    // A content-enforced prerequisite gates and recommends exactly like an item prerequisite — see
    // {@link CONTENT_FEAT_PREREQS}.
    const content = evalContentPrereq(e.identifier, owned);
    const hasReq = item.hasReq || content.hasReq;
    const met = item.met && content.met;
    // `abilities` rides along on both lists so the picker's "increases" filter can act on a card
    // without re-reading anything — see {@link addFeatAbilities}.
    if ( !levelLocked && (!hasReq || met) ) {
      options.push({
        uuid: e.uuid, name: e.name, img: e.img,
        // Recommended when the build unlocked it, or when the class's specialization names it.
        abilities: e.abilities ?? [], recommended: (hasReq && met) || !!suggested?.(e)
      });
    } else {
      lockedOptions.push({
        uuid: e.uuid, name: e.name, img: e.img,
        abilities: e.abilities ?? [],
        lockReason: levelLocked
          ? t("levelup.step.asi.lockedLevel", { level: e.prereqLevel })
          : t("levelup.step.asi.lockedPrereq")
      });
    }
  }
  const collator = (a, b) => a.name.localeCompare(b.name, game.i18n.lang);
  options.sort(collator);
  lockedOptions.sort(collator);
  return { groups: groupRecommended(options), options, lockedOptions };
}

/* -------------------------------------------- */
/*  Small utilities                             */
/* -------------------------------------------- */

export const traitKeyLabel = k => dnd5e.documents.Trait?.keyLabel?.(k) ?? k;

function enrichHTML(html) {
  return foundry.applications.ux.TextEditor.implementation.enrichHTML(html, { secrets: false });
}
