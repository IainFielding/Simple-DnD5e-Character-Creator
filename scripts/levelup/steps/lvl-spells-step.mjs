import { t } from "../../config.mjs";
import { cantripsKnownAtLevel, buildSpellFromEntry, spellFilterOptions, spellListNotice, spellMethodFor,
  spellAlternatives, spellsKnownAtLevel } from "../../data/spell-source.mjs";
import { ownedSpellKeys, spellKey } from "../../data/spell-identity.mjs";
import { recommends, specializationOf } from "../../data/specializations.mjs";
import { planSpellReconciliation } from "../../build/spell-reconcile.mjs";
import { swapAllowance } from "../../data/spell-swap.mjs";
import { pinContext } from "../../app/compare.mjs";
import { prerequisiteKeysOf, markUnmetPrereqSpells } from "../../data/warcraft.mjs";
import { advancementArray } from "../../data/advancement-util.mjs";
import { bookFreeUpdate, bookPicksOwed, bookSpells, bookTarget, spellbookRule } from "../../data/spellbook.mjs";
import { canAddLevel, capSummary, ladderCaps, trimToCaps } from "../../data/spell-level-caps.mjs";

/**
 * @typedef {object} SpellPlan
 * @property {boolean} isSpellcaster   Whether the leveled class (or its subclass) casts spells.
 * @property {boolean} hasDelta        Whether this level-up opened new cantrip/spell capacity.
 * @property {string}  [listId]        Identifier of the spell list to draw from (e.g. "wizard", or a
 *                                     subclass id for a subclass caster like the Eldritch Knight).
 * @property {string}  [listType]      Registry type of that list — "class" or "subclass".
 * @property {string}  [sourceTag]     The `sourceItem` tag to stamp on added spells so they count
 *                                     toward this caster (`class:<id>` or `subclass:<id>`).
 * @property {string}  [method]        Casting method for added spells — "pact" for a Warlock (Pact
 *                                     Magic slots), "spell" otherwise.
 * @property {string}  [castUuid]      Compendium source UUID of the casting item, for the spell pool.
 * @property {Item5e}  [castItem]      The casting item itself (on the clone, or the actor once
 *                                     committed) — handed to the spell pool so a class with no
 *                                     compendium entry to fetch still resolves its list.
 * @property {number}  [classLevel]    The class's current level (subclass scales key off it too).
 * @property {number}  [cantripTarget] Total cantrips known at this level.
 * @property {number}  [cantripHave]   Cantrips already known for this caster.
 * @property {number}  [spellTarget]   Total prepared spells allowed (preparation.max, or the
 *                                     "Spells Known" scale for a caster with no formula).
 * @property {number}  [spellHave]     Prepared leveled spells already known (preparation.value).
 * @property {number}  [maxSpellLevel] Highest spell level this class can learn: the actor's slots,
 *                                     capped at what the class alone would give.
 * @property {number}  [releasedSpells]   Prepared selections a pending granted-spell merge frees.
 * @property {number}  [releasedCantrips] Cantrip selections a pending granted-spell merge frees.
 * @property {number}  addCantrips     Cantrips the player may add this level-up (≥ 0).
 * @property {number}  addSpells       Leveled spells the player may add this level-up (≥ 0). For a
 *                                     book caster, the *prepared* budget instead.
 * @property {{start:number, perLevel:number}|null} [bookRule]  The class's spellbook, if it keeps
 *                                     one ({@link module:data/spellbook}).
 * @property {number}  [addBook]       Free spells a book caster writes into its book this level-up.
 * @property {number}  [bookCatchUp]   Of those, how many are ones its book was missing from earlier
 *                                     levels (a character built before the book was modelled).
 * @property {number}  [overPrepared]  How far a book caster is over its prepared limit already.
 * @property {"one"|"any"} [spellSwaps] How many leveled spells may be marked for replacement.
 * @property {number}  [swapLimit]     For "one": how many marks, one per class level gained.
 * @property {number}  [gainedLevels]  Class levels this level-up gains (0 when unknown, or a repair).
 * @property {number[]|null} [spellCaps] Per-pick spell-level caps for `addSpells`, highest first, for
 *                                     a class whose list changes only on gaining a level; null when
 *                                     the final level's `maxSpellLevel` is the only bound
 *                                     ({@link module:data/spell-level-caps}).
 * @property {number[]|null} [bookCaps] The same for a book caster's `addBook`.
 * @property {number[]}  [swapCaps]    The cap a replacement takes for each mark, highest first.
 * @property {boolean} [preparedWording] Whether owned spells read "Prepared" rather than "Known".
 */

/**
 * The item that actually casts for a leveled class: the class itself when it has a spellcasting
 * progression, otherwise a spellcasting subclass of it (the Eldritch Knight / Arcane Trickster case,
 * where the magic lives on the subclass, not the base class). Returns the item and its registry
 * type so the pool and the `sourceItem` tag can be scoped correctly.
 * @param {Actor5e} actorLike
 * @param {Item5e|null} classItem
 * @returns {{ item: Item5e, type: "class"|"subclass" }|null}
 */
function spellcastingItem(actorLike, classItem) {
  const casts = it => { const p = it?.system?.spellcasting?.progression; return !!p && p !== "none"; };
  if ( casts(classItem) ) return { item: classItem, type: "class" };
  const classId = classItem?.system?.identifier;
  for ( const it of actorLike.items ) {
    if ( it.type === "subclass" && it.system?.classIdentifier === classId && casts(it) ) {
      return { item: it, type: "subclass" };
    }
  }
  return null;
}

/**
 * Whether the casting item asks for its cantrips itself: a spell `ItemChoice` restricted to
 * cantrips, on the casting item or on any feature it granted, however deep.
 *
 * PHB 3.0.0's Arcane Trickster is why: its Spellcasting feature carries "Choose Cantrips" (2 Wizard
 * cantrips at 3rd, 1 more at 10th), where the earlier data had no way to pick them and we kept a
 * fallback table instead. dnd5e tags those picks with the *feature's* identifier
 * (`SpellConfigurationData#applySpellChanges`), not the subclass's, so the tally below never sees
 * them and the fallback would offer the same cantrips a second time.
 * @param {Actor5e} actorLike
 * @param {Item5e} castItem
 * @returns {boolean}
 */
function hasOwnCantripChoice(actorLike, castItem) {
  const asksCantrips = it => Object.values(it?.advancement?.byId ?? {}).some(a => (a.type === "ItemChoice")
    && (a.configuration?.type === "spell") && (String(a.configuration?.restriction?.level ?? "") === "0"));
  if ( asksCantrips(castItem) ) return true;
  // Everything the casting item granted, followed down the `advancementOrigin` chain
  // ("<grantingItemId>.<advancementId>"): the Spellcasting feature is granted by the subclass.
  const owners = new Set([castItem.id]);
  let grew = true;
  while ( grew ) {
    grew = false;
    for ( const it of actorLike.items ) {
      if ( owners.has(it.id) ) continue;
      const origin = String(it.flags?.dnd5e?.advancementOrigin ?? "").split(".")[0];
      if ( !owners.has(origin) ) continue;
      if ( asksCantrips(it) ) return true;
      owners.add(it.id);
      grew = true;
    }
  }
  return false;
}

/**
 * Compute the spell capacity a level-up opens up, from an actor-like's derived data (the driver's
 * clone before commit, or the real actor after). "Add-only" this phase: the player fills up to the
 * new totals, never swaps out an existing pick.
 *
 * There is no spellcasting advancement in dnd5e (§2.4 of the level-up plan), so these numbers are
 * read straight off the system's own derived spellcasting fields rather than a manager step:
 * `preparation.max`/`.value` for leveled spells and the "Cantrips Known" scale for cantrips. The
 * casting source may be the class *or* a spellcasting subclass ({@link spellcastingItem}); either
 * way the class level drives the scales and `actor.system.spells` bounds the spell level.
 * @param {Actor5e} actorLike     Clone or real actor whose derived data reflects the new level.
 * @param {Item5e|null} classItem The leveled class item on that actor-like.
 * @param {object} [options]
 * @param {number} [options.fromClassLevel]  The class's level before this level-up (0 for a class
 *   being taken). With it, a jump of several levels caps each pick at the spell level of the level
 *   it belongs to; without it (the one-level Quick Build climb), only the final level bounds them.
 * @returns {SpellPlan}
 */
export function computeSpellPlan(actorLike, classItem, { fromClassLevel } = {}) {
  const casting = spellcastingItem(actorLike, classItem);
  if ( !casting ) return { isSpellcaster: false, hasDelta: false, addCantrips: 0, addSpells: 0 };

  const { item: castItem, type: listType } = casting;
  const sc = castItem.system.spellcasting;
  const listId = castItem.system?.identifier ?? castItem.name?.toLowerCase() ?? "";
  const sourceTag = `${listType}:${listId}`;
  // Casting method → which slot pool the added spells use: a pact caster (Warlock) casts from
  // Pact Magic slots ("pact"), everyone else from ordinary spell slots ("spell"). The shared helper
  // is the same one the creation spell grant uses, so the two paths can't drift.
  const method = spellMethodFor(castItem);
  const castUuid = castItem._stats?.compendiumSource ?? castItem.uuid;
  // Subclass scales are keyed by the *class* level, so always measure from the base class item.
  const classLevel = classItem.system?.levels ?? actorLike.system?.details?.level ?? 1;

  // Capacity targets from the caster's derived data.
  const cantripTarget = cantripsKnownAtLevel(castItem, classLevel,
    { ownChoice: hasOwnCantripChoice(actorLike, castItem) });
  // A known caster (the 2014 Bard, Sorcerer, Warlock, Ranger) declares no preparation formula, so
  // dnd5e derives its `preparation.max` as 0. Its count lives on its "Spells Known" scale instead,
  // and reading only the derived field left these classes gaining no spells on any level-up.
  const spellTarget = (sc.preparation?.max ?? 0) || spellsKnownAtLevel(castItem, classLevel);

  // What the actor already knows. `preparation.value` is the system's own count of prepared leveled
  // spells for this caster (cantrips and always-prepared spells excluded — see SpellData#countsPrepared),
  // so it lines up exactly with `preparation.max`; cantrips have no such counter, so tally them.
  const spellHave = sc.preparation?.value ?? 0;
  let cantripHave = 0;
  for ( const item of actorLike.items ) {
    if ( item.type === "spell" && (item.system?.level ?? 0) === 0
      && (item.system?.sourceItem ?? "") === sourceTag ) cantripHave++;
  }

  // Highest spell level the actor has slots for (leveled or pact), bounding what may be prepared.
  const spells = actorLike.system?.spells ?? {};
  let maxSpellLevel = 0;
  for ( let l = 1; l <= 9; l++ ) if ( (spells[`spell${l}`]?.max ?? 0) > 0 ) maxSpellLevel = l;
  if ( (spells.pact?.max ?? 0) > 0 ) maxSpellLevel = Math.max(maxSpellLevel, spells.pact?.level ?? 0);
  // The actor's slots are pooled across every class, but each class learns spells as if it were the
  // only one: a Cleric 5 taking Wizard 1 has 3rd-level slots and may still only learn 1st-level
  // wizard spells. Pact slots leak the same way into a Sorcerer levelled beside a Warlock.
  const ownLevel = singleClassSpellLevel(classItem);
  if ( ownLevel !== null ) maxSpellLevel = Math.min(maxSpellLevel, ownLevel);

  // Selections a pending merge will hand back. A spell chosen at an earlier level that a feature now
  // grants always-prepared is about to be collapsed into the granted copy ({@link module:build/spell-reconcile}),
  // and the copy being removed is the one still counted above — as a prepared spell in
  // `preparation.value`, or as a cantrip under this caster's tag. Adding the released count restores
  // the capacity the merge is about to free, so the player spends it now rather than discovering an
  // unexplained extra pick at the next level. Planning only reads, which is what makes it safe to run
  // against the driver's clone.
  const { releasedSpells, releasedCantrips } = planSpellReconciliation(actorLike);

  const addCantrips = Math.max(0, cantripTarget - cantripHave) + releasedCantrips;
  const addSpells = maxSpellLevel > 0 ? Math.max(0, spellTarget - spellHave) + releasedSpells : 0;

  // A book caster (the Wizard) writes spells into its book separately from how many it prepares:
  // two free spells a level, however its prepared allowance moves. Counted as the book's target size
  // less what it already holds, so a wizard built before the book was modelled catches up here.
  // `addSpells` stays its prepared budget. See {@link module:data/spellbook}.
  const bookRule = (listType === "class") ? spellbookRule(castItem) : null;
  const addBook = (bookRule && (maxSpellLevel > 0)) ? bookPicksOwed(actorLike, castItem, classLevel) : 0;
  const bookCatchUp = bookRule ? Math.max(0, addBook - bookRule.perLevel) : 0;
  // Already over the limit: a 2014 Wizard built before its prepared count followed Intelligence
  // could open its first level-up with more prepared than it may have. The Prepare tab says so.
  const overPrepared = bookRule ? Math.max(0, (spellHave - releasedSpells) - spellTarget) : 0;

  // What the edition lets this caster replace. Read from the casting item rather than the actor
  // because a multiclassed character can hold a 2014 class beside a 2024 one, and only the class
  // gaining the level has a say in what it may trade. A book caster trades nothing: changing what
  // it prepares is its Prepare tab, and nothing in its book is ever deleted.
  const swap = swapAllowance(castItem);

  // A jump of several levels asks for every level's spells on one screen, but they are learned one
  // level at a time: each pick is capped at what the class could cast at the level it comes from.
  // Only for a list that changes on gaining a level, and a book's free spells; a class that
  // re-prepares on a long rest could have reshaped its list between those levels anyway.
  const from = Number.isFinite(fromClassLevel) ? Math.max(0, fromClassLevel) : classLevel;
  const gainedLevels = Math.max(0, classLevel - from);
  const capAt = level => (level < 1) ? 0 : Math.min(maxSpellLevel, singleClassSpellLevel(classItem, level) ?? maxSpellLevel);
  const laddered = gainedLevels > 0 && (maxSpellLevel > 0) && (singleClassSpellLevel(classItem, classLevel) !== null);
  // The ladder counts off the class's own scale, so it is only trusted where that scale *is* the
  // target: a bonus to preparation.max from elsewhere would leave picks the scale cannot place.
  const scaleIsTarget = spellsKnownAtLevel(castItem, classLevel) === spellTarget;
  const spellCaps = (laddered && swap.levelGated && !bookRule && scaleIsTarget)
    ? ladderCaps({ from, to: classLevel, total: addSpells, countAt: l => spellsKnownAtLevel(castItem, l), capAt })
    : null;
  const bookCaps = (laddered && bookRule)
    ? ladderCaps({ from, to: classLevel, total: addBook, countAt: l => ((l < 1) ? 0 : bookTarget(bookRule, l)), capAt })
    : null;
  // One replacement per level gained, but only from a level the class could cast at: a Fighter
  // taking Eldritch Knight in a 1 → 7 jump has nothing to replace at 1st or 2nd level.
  const swapCaps = spellCaps
    ? Array.from({ length: gainedLevels }, (_, i) => capAt(from + 1 + i)).filter(c => c > 0).sort((a, b) => b - a)
    : [];

  return {
    isSpellcaster: true, listId, listType, sourceTag, castUuid, castItem, classLevel, method,
    cantripTarget, cantripHave, spellTarget, spellHave, maxSpellLevel,
    releasedSpells, releasedCantrips,
    canSwapCantrip: swap.cantrip, canSwapSpell: swap.spell && !bookRule, swapLabelKey: swap.labelKey,
    spellSwaps: swap.spells ?? "one", preparedWording: !!swap.prepared,
    swapLimit: Math.max(1, spellCaps ? swapCaps.length : gainedLevels), gainedLevels, spellCaps, bookCaps, swapCaps,
    bookRule, addBook, bookCatchUp, overPrepared,
    addCantrips, addSpells,
    hasDelta: (addCantrips > 0) || (addSpells > 0) || (addBook > 0) || (overPrepared > 0)
  };
}

/**
 * The highest spell level a class would have slots for if it were the character's only class, as
 * dnd5e itself works it out: the class's progression run through `computeClassProgression` with a
 * count of one (so a lone half-caster rounds the way it would single-classed), then that caster
 * level through the method's slot table. The class item's `spellcasting` getter already prefers a
 * casting subclass, so the Eldritch Knight measures as a third-caster.
 *
 * Null when the system pieces aren't there to ask (outside Foundry, or a progression the system
 * doesn't know), leaving the caller with the actor's pooled slots.
 *
 * With `level`, the answer for the class at that level instead of its current one: dnd5e reads the
 * class level off the spellcasting description (`spellcasting.levels`), so a copy with a different
 * figure asks the same question of an earlier level.
 * @param {Item5e} classItem
 * @param {number} [level]
 * @returns {number|null}
 */
function singleClassSpellLevel(classItem, level) {
  const sc = classItem?.spellcasting;
  const model = globalThis.CONFIG?.DND5E?.spellcasting?.[sc?.type];
  const Actor = globalThis.CONFIG?.Actor?.documentClass;
  if ( !model?.slots || (typeof model.calculateSlots !== "function")
    || (typeof Actor?.computeClassProgression !== "function") ) return null;
  try {
    const progression = { [model.key]: 0 };
    const spellcasting = Number.isFinite(level) ? { ...sc, levels: level } : undefined;
    Actor.computeClassProgression(progression, classItem, { actor: classItem.actor, count: 1, spellcasting });
    let highest = 0;
    for ( const [l, n] of Object.entries(model.calculateSlots(progression[model.key] ?? 0)) ) {
      if ( n > 0 ) highest = Math.max(highest, Number(l));
    }
    return highest;
  } catch {
    return null;
  }
}

/* -------------------------------------------- */

/**
 * The tabs this level-up shows, in order. An ordinary caster gets Cantrips and Spells where it has
 * something to add; a book caster gets Cantrips, Spellbook (new spells for the book) and Prepare
 * (its whole book, to choose what is prepared), which it always has. Cantrips lead whenever they
 * are on offer, as on the creation step, and the step opens on the first tab.
 * @param {SpellPlan} plan
 * @returns {string[]}
 */
function spellTabs(plan) {
  const tabs = [];
  if ( plan.bookRule ) {
    if ( plan.addCantrips > 0 ) tabs.push("cantrips");
    if ( plan.addBook > 0 ) tabs.push("book");
    tabs.push("prepare");
    return tabs;
  }
  if ( plan.addCantrips > 0 ) tabs.push("cantrips");
  if ( plan.addSpells > 0 ) tabs.push("spells");
  return tabs.length ? tabs : ["spells"];
}

/** The active tab: the one the player chose where it still exists, else the first there is. */
function bucketFor(state, plan) {
  const tabs = spellTabs(plan);
  return tabs.includes(state.spellTab) ? state.spellTab : tabs[0];
}

/** Whether a staged leveled pick is prepared. Only a book caster's picks carry `prepared: false`. */
const isPreparedPick = pick => !!pick && (pick.prepared !== false);

/** The leveled spells marked for replacement this level-up (several, for a Cleric or Druid). */
function spellMarks(state) {
  return state.swapSpells ?? [];
}

/**
 * The spell-level caps a leveled pick must fit this level-up, or null when only `maxSpellLevel`
 * bounds it. A book caster's are its book picks'; anyone else's are its new spells' plus one per
 * marked swap, since a replacement is learned at a level too.
 * @param {SpellPlan} plan
 * @param {number} marks  Swaps marked.
 * @returns {number[]|null}
 */
function levelCapsFor(plan, marks) {
  if ( plan.bookRule ) return plan.bookCaps ?? null;
  if ( !plan.spellCaps ) return null;
  return [...plan.spellCaps, ...(plan.swapCaps ?? []).slice(0, marks)].sort((a, b) => b - a);
}

/** The spell levels of the leveled picks staged so far. */
const pickedLevels = state => state.selectedSpells.map(s => Number(s.level) || 0);

/**
 * A book caster's prepared count as it will stand after Apply, and its limit. Starts from dnd5e's
 * own count (`preparation.value`, less any a pending merge will remove), then applies the Prepare
 * tab's changes to owned spells and adds the new picks that are prepared.
 * @param {object} state
 * @param {SpellPlan} plan
 * @returns {{count:number, cap:number, all:object[]}}  `all` is the book's owned spells.
 */
export function bookPrepared(state, plan) {
  const { all } = bookSpells(state.spellSource, plan.castItem);
  let count = Math.max(0, (plan.spellHave ?? 0) - (plan.releasedSpells ?? 0));
  const changes = state.preparedChanges ?? {};
  for ( const item of all ) {
    const next = changes[item.id];
    const was = Number(item.system?.prepared ?? 0);
    if ( (next === undefined) || (was === 2) ) continue;
    count += (next === 1 ? 1 : 0) - (was === 1 ? 1 : 0);
  }
  count += state.selectedSpells.filter(isPreparedPick).length;
  return { count, cap: plan.spellTarget ?? 0, all };
}

/**
 * The **Spells** step. Unlike the per-level section providers this is a standalone rail step,
 * sitting between the level screens and the Review: it reads the new slot/prepared capacity off
 * the driver's clone (whose derived data already reflects the gained level) and lets the player
 * pick the cantrips and spells the level unlocked. Picks are staged on `state.selected*`, shown
 * on the Review screen, and written to the actor by the shell's single Apply right after the
 * level commit — mirroring the creation flow's staged `addSpells`.
 *
 * Completion is advisory (`isComplete` → true) so the player is never trapped — an empty or
 * unappealing pool never blocks Apply, and any unfilled capacity can be finished on the sheet
 * later.
 */
export const lvlSpellsStep = {
  id: "spells",
  icon: "fa-solid fa-wand-magic-sparkles",
  labelKey: "levelup.step.spells.label",
  template: "levelup/spells",

  // Always satisfiable — spell picks are optional, so this never blocks Review or Apply.
  isComplete() { return true; },

  summary(state) {
    const n = state.selectedCantrips.length + state.selectedSpells.length;
    return n ? t("levelup.step.spells.picked", { count: n }) : "";
  },

  async handle(action, el, ctx) {
    const { state } = ctx;
    if ( action === "spell-tab" ) {
      state.spellTab = el.dataset.tab;
      state.focusedSpellUuid = null;
      return;
    }
    if ( action === "focus-spell" ) {
      state.focusedSpellUuid = el.dataset.uuid;
      return;
    }
    if ( action === "pick-spell" ) return pickSpell(el, ctx);
    if ( action === "swap-spell" ) return toggleSwap(el, ctx);
    if ( action === "toggle-prepared" ) return togglePrepared(el, ctx);
    // Substituting a feat-granted spell the character already knows. The empty value is "keep the
    // spell the feat names", so clearing the control undoes the substitution rather than leaving
    // the grant with nothing.
    if ( action === "feat-spell-swap" ) {
      const key = el.dataset.key;
      if ( !key ) return;
      if ( el.value ) state.featSpellSwaps[key] = el.value;
      else delete state.featSpellSwaps[key];
      return;
    }
    // The player naming the list this caster draws from, when nothing could work it out for them,
    // and taking it back again. Either way the pool changes, so picks staged against the old one go.
    if ( (action === "choose-spell-list") || (action === "clear-spell-list") ) {
      state.spellListOverride = (action === "choose-spell-list") ? (el.value ?? "") : "";
      state.focusedSpellUuid = null;
      state.selectedCantrips = [];
      state.selectedSpells = [];
      state.swapCantrip = null;
      state.swapSpells = [];
      state.preparedChanges = {};
    }
  },

  async context({ state, spells, app }) {
    // Feat grants render on this page whether or not the character can cast anything of their own —
    // Cold Caster exists so a Fighter can learn a cantrip, and that Fighter has no other spell
    // capacity to bring them here. Resolved before the caster check for exactly that reason.
    const featGrants = await featGrantContext(state);
    const plan = state.spellPlan();
    if ( !plan.isSpellcaster ) {
      return {
        isSpellcaster: false, featGrants,
        // Only "nothing to learn" when the feats brought nothing either.
        hint: featGrants.length ? null : t("levelup.step.spells.noneNeeded")
      };
    }

    const pool = await spells.forClassAtLevel(plan.castUuid, plan.maxSpellLevel, plan.listType,
      { doc: plan.castItem, listOverride: state.spellListOverride });
    const tab = bucketFor(state, plan);
    const isCantrips = tab === "cantrips";
    const isBook = !!plan.bookRule;
    const isBookTab = tab === "book";
    const isPrepareTab = tab === "prepare";

    // Effective add budgets: each marked swap frees one extra slot in its bucket (Phase 4b). The
    // allowance is re-checked here as well as at the rows, so a mark left behind by an earlier
    // render (the leveled class can change mid-session) can never widen a budget the edition
    // has since closed.
    const marks = plan.canSwapSpell ? spellMarks(state) : [];
    const effCantrips = plan.addCantrips + ((plan.canSwapCantrip && state.swapCantrip) ? 1 : 0);
    const effSpells = plan.addSpells + marks.length;
    // A book caster's prepared count against its limit, for the Prepare tab and the auto-fill.
    const prep = isBook ? bookPrepared(state, plan) : null;
    const prepFull = !!prep && (prep.count >= prep.cap);

    const picked = new Set([...state.selectedCantrips, ...state.selectedSpells].map(s => s.uuid));
    const ownedItems = ownedSpells(state.actor, plan.sourceTag, isCantrips);
    // Two different questions, and answering both from one set was the bug. *Swappable* is narrow —
    // a regularly-prepared spell under this caster's own tag. *Already owned* is everything the
    // character has, whatever granted it and whatever its preparation state, read from the clone so
    // a grant applied by this very level-up counts. Filtering the pool by the narrow set let a
    // feature-granted spell (always prepared, often tagged to a subclass) be offered a second time —
    // and the duplicate then ate a prepared slot forever.
    const ownedKeys = ownedSpellKeys(state.spellSource);

    // The pool for the active tab: cantrips (level 0) or every leveled spell up to the slot cap.
    // Already-owned spells are dropped from the *addable* pool — they instead appear as swap-out
    // candidates below, so the player can replace one when this bucket has capacity.
    const raw = isCantrips
      ? (pool.byLevel?.[0] ?? [])
      : Object.entries(pool.byLevel ?? {}).filter(([l]) => Number(l) > 0)
          .flatMap(([, arr]) => arr).sort(byLevelThenName);
    const budget = isCantrips ? effCantrips : (isBookTab ? plan.addBook : effSpells);
    const chosen = isCantrips ? state.selectedCantrips : state.selectedSpells;
    const swapMarkedIds = new Set(isCantrips
      ? (state.swapCantrip ? [state.swapCantrip.id] : [])
      : marks.map(m => m.id));
    const swapNames = isCantrips ? (state.swapCantrip ? [state.swapCantrip.name] : []) : marks.map(m => m.name);
    const released = (isCantrips ? plan.releasedCantrips : plan.releasedSpells) ?? 0;
    const atLimit = isPrepareTab ? prepFull : (chosen.length >= budget);
    // Several levels gained at once: each leveled pick is capped at the level it comes from.
    const caps = (isCantrips || isPrepareTab) ? null : levelCapsFor(plan, marks.length);
    const levels = pickedLevels(state);
    const capped = s => !!caps && !canAddLevel(levels, s.level, caps);
    // The spells the class's World of Warcraft specialization suggests, badged on their rows.
    const spec = await specializationOf(state.classItem);
    const suggestedLabel = spec ? t("step.class.spec.recommended", { spec: spec.name }) : null;
    const decorate = s => ({
      ...s, levelLabel: s.level === 0 ? "" : t("levelup.step.spells.levelTag", { level: s.level }),
      ...(recommends(spec, "spell", s) ? { suggested: suggestedLabel } : {})
    });

    // Owned spells the player may swap out — offered only when this bucket has add capacity (you
    // replace a spell in the same breath as learning one) *and* the edition grants that class the
    // replacement at all. Under the 2014 rules no class trades a cantrip on level-up, so those rows
    // simply don't appear; see {@link module:data/spell-swap}. Shown selected until marked, then struck.
    const canSwap = isCantrips ? plan.canSwapCantrip : plan.canSwapSpell;
    // The words an owned row wears: the flag under the compare pin, the tooltip behind it, and the
    // note the detail pane opens with. All three fork on the same edition test that words the hint
    // above the list ({@link module:data/spell-swap}) — a 2014 Wizard changes what it has prepared,
    // it does not forget a spell it knows.
    const prepared = plan.preparedWording ?? (plan.swapLabelKey === "levelup.step.spells.swapHintPrepared");
    const wording = (known, prepKey) => `levelup.step.spells.${prepared ? prepKey : known}`;
    const ownedLabels = {
      ownedTag: t(wording("ownedTag", "ownedTagPrepared")),
      ownedTip: t(wording("ownedTip", "ownedTipPrepared")),
      swapTag: t("levelup.step.spells.swapTag"),
      swapTip: t("levelup.step.spells.swapTip")
    };
    const ownedRows = (canSwap && !isPrepareTab && (plan[isCantrips ? "addCantrips" : "addSpells"] > 0))
      ? ownedItems.map(o => ({
          ...decorate(o), ...ownedLabels, owned: true, swapMarked: swapMarkedIds.has(o.id),
          focused: state.focusedSpellUuid === o.uuid
        }))
      : [];

    // A new book pick wears the same flag as an owned spell: whether auto-fill prepared it.
    const pickByUuid = new Map(state.selectedSpells.map(s => [s.uuid, s]));
    const bookFlag = pick => {
      if ( !isBook || !pick ) return {};
      const on = isPreparedPick(pick);
      return {
        ownedTag: t(on ? "levelup.step.spells.flagPrepared" : "levelup.step.spells.flagBook"),
        ownedTip: t(on ? "levelup.step.spells.flagPreparedTip" : "levelup.step.spells.flagBookTip")
      };
    };

    const poolRows = isPrepareTab ? [] : raw.filter(s => !ownedKeys.has(spellKey(s))).map(s => ({
      ...decorate(s), owned: false,
      active: picked.has(s.uuid),
      ...(isBookTab ? bookFlag(pickByUuid.get(s.uuid)) : {}),
      focused: state.focusedSpellUuid === s.uuid,
      capped: !atLimit && !picked.has(s.uuid) && capped(s),
      disabled: !picked.has(s.uuid) && (atLimit || capped(s))
    }));
    const prepareRows = isPrepareTab ? prepareTabRows(state, prep, raw, decorate) : [];
    // Spells the character already has from a feature, a feat, another class: shown locked on the
    // tab they belong to, so the player sees them while choosing. On the Prepare tab they sit among
    // the book by level; on the others they lead the list, after any swap-out rows.
    const grantedRows = grantedSpellRows(state, plan, prep, isCantrips, decorate);
    const list = isPrepareTab
      ? [...prepareRows, ...grantedRows].sort(byLevelThenName)
      : [...ownedRows, ...grantedRows, ...poolRows];

    let focused = null;
    const focus = list.find(s => s.uuid === state.focusedSpellUuid);
    if ( focus ) {
      focused = {
        ...focus,
        // What this row *is*, said in full where there is room to say it: the flag in the list is
        // one word, and one word cannot explain that a known spell is kept out of the pool on
        // purpose, or that trading one away buys a pick this level.
        note: focus.owned
          ? (focus.swapMarked ? t("levelup.step.spells.swapNote") : t(wording("ownedNote", "ownedNotePrepared")))
          : focus.granted
            ? (focus.grantedBy
              ? t("levelup.step.spells.grantedNote", { source: focus.grantedBy })
              : t("levelup.step.spells.grantedNoteNoSource"))
            : focus.locked ? t("levelup.step.spells.alwaysNote")
              : (focus.capped ? t("levelup.step.spells.capNote", { level: focus.level }) : ""),
        // On the Prepare tab the detail pane's button prepares and unprepares instead.
        prepareMode: isPrepareTab && !focus.granted,
        prepared: !!focus.active,
        prepareDisabled: prepFull && !focus.active,
        description: await spells.description(focus.uuid),
        source: await spells.sourceBook(focus.uuid)
      };
    }

    const toChip = s => ({ uuid: s.uuid, name: s.name, img: s.img });
    const byName = (a, b) => a.name.localeCompare(b.name, game.i18n.lang);

    // Filter options drawn from the spells actually in the list, so the dropdowns only ever offer
    // values that can match. Level filtering is meaningful only on the leveled tab (cantrips are all
    // level 0); the rest apply to both. The <select> values mirror the row data-attributes the
    // client-side filter compares against ({@link CreatorShellBase#_applySpellFilters}).
    const filters = spellFilterOptions(list, t);
    // World of Warcraft: spells whose prerequisite (a hero class, a lineage) the character does not
    // meet are flagged for the prerequisite filter (on by default). The incoming class counts too — a
    // multiclass into Wizard played as a Mage is offered the Mage's.
    filters.prereqFilter = markUnmetPrereqSpells(list, prerequisiteKeysOf(state.actor, state.classItem));
    // Pin/compare, as the creation spell step and the origin pickers do. Owned swap-out rows are
    // pinnable too: "is the spell I already know still better than this one" is the same question.
    const pinned = pinContext(app?.pins, "spell", list);

    const className = state.classItem?.name ?? "";
    return {
      isSpellcaster: true,
      ...spellListNotice(pool, state.spellListOverride, className),
      intro: t("levelup.step.spells.intro", { class: className }),
      // The wording follows the class: a 2014 prepared caster is changing what it has prepared,
      // not trading a spell it knows forever.
      swapHint: !ownedRows.length ? ""
        : (!isCantrips && (plan.spellSwaps === "one") && (plan.swapLimit > 1))
          ? t("levelup.step.spells.swapHintLevels", { count: plan.swapLimit })
          : t(plan.swapLabelKey ?? "levelup.step.spells.swapHint"),
      // A marked swap raises this tab's budget by one, which is otherwise an unexplained extra pick:
      // name the spell being replaced so the count and the struck-through row are one story.
      swapActiveHint: (canSwap && swapNames.length && !isPrepareTab)
        ? t("levelup.step.spells.swapActive", { name: swapNames.join(", ") }) : "",
      // Why there is an extra pick this level: a spell chosen earlier is about to become always
      // prepared, so the selection it was occupying comes back.
      releasedHint: released > 0 ? t("levelup.step.spells.releasedHint", { count: released }) : "",
      // A book caster's two extra lines: spells its book was missing, and being over its limit.
      bookCatchUpHint: (isBookTab && plan.bookCatchUp > 0)
        ? t("levelup.step.spells.bookCatchUp", { count: plan.bookCatchUp }) : "",
      overPreparedHint: (isPrepareTab && prep && (prep.count > prep.cap))
        ? t("levelup.step.spells.overPrepared", { count: prep.count - prep.cap }) : "",
      prepareIntro: isPrepareTab ? t("levelup.step.spells.prepareIntro", { prepared: prep?.cap ?? 0 }) : "",
      isBook,
      hasBook: isBook && (plan.addBook > 0),
      addBook: plan.addBook ?? 0,
      bookFull: isBook && (state.selectedSpells.length >= (plan.addBook ?? 0)),
      isBookTab,
      isPrepareTab,
      preparedCount: prep?.count ?? 0,
      preparedCap: prep?.cap ?? 0,
      preparedFull: prepFull,
      hasCantrips: plan.addCantrips > 0,
      hasSpells: !isBook && (plan.addSpells > 0),
      isCantripsTab: isCantrips,
      isSpellsTab: !isCantrips && !isBookTab && !isPrepareTab,
      // The level filter makes sense on every tab that lists more than cantrips.
      showLevelFilter: !isCantrips,
      addCantrips: effCantrips,
      addSpells: effSpells,
      cantripCount: state.selectedCantrips.length,
      spellCount: state.selectedSpells.length,
      cantripsFull: effCantrips > 0 && state.selectedCantrips.length >= effCantrips,
      spellsFull: effSpells > 0 && state.selectedSpells.length >= effSpells,
      needLabel: isPrepareTab
        ? t("levelup.step.spells.preparedOf", { count: prep?.count ?? 0, cap: prep?.cap ?? 0 })
        : t("levelup.step.spells.need", { count: Math.max(0, budget - chosen.length) }),
      atLimit,
      // One chip per cap: how many picks may reach each spell level, and how many do.
      levelCaps: caps ? capSummary(levels, caps).map(c => ({
        ...c, label: t("levelup.step.spells.levelTag", { level: c.level })
      })) : [],
      list: pinned.cards,
      compareCategory: pinned.compareCategory,
      compare: pinned.compare,
      ...filters,
      count: list.length,
      focused,
      selectedCantrips: [...state.selectedCantrips].sort(byName).map(toChip),
      selectedSpells: [...state.selectedSpells].sort(byLevelThenName).map(toChip),
      hasSelected: state.selectedCantrips.length + state.selectedSpells.length > 0,
      knownGroups: knownSpellGroups(state.spellSource)
    };
  }
};

/**
 * Every spell the character already has, grouped by level for the sidebar's reference panel — so a
 * player choosing a new spell can see what it would sit beside (a second damage cantrip, a
 * concentration clash, a duplicate of something a feature already grants).
 *
 * Read from the spell source rather than the actor, so a spell granted by this very level-up is
 * listed too. Unfiltered by caster or preparation for the same reason {@link ownedSpellKeys} is:
 * the question is "what do I have", not "what may I swap". Deduplicated on spell identity, since a
 * multiclass character can hold the same spell twice.
 * @param {Actor5e} source
 * @returns {{label:string, spells:{uuid:string, name:string, img:string}[]}[]}
 */
function knownSpellGroups(source) {
  const byLevel = new Map();
  const seen = new Set();
  for ( const item of source?.items ?? [] ) {
    if ( item.type !== "spell" ) continue;
    const key = spellKey(item);
    if ( key && seen.has(key) ) continue;
    if ( key ) seen.add(key);
    const level = Number(item.system?.level ?? 0);
    if ( !byLevel.has(level) ) byLevel.set(level, []);
    // The compendium source where there is one: a clone item's own uuid does not resolve for the
    // chip's tooltip or click-to-open. A leveled spell that is not prepared (a wizard's book-only
    // spell) is marked so the chip can show it faded; otherwise the whole book reads as prepared.
    byLevel.get(level).push({
      uuid: item._stats?.compendiumSource ?? item.uuid, name: item.name, img: item.img,
      unprepared: (level > 0) && (Number(item.system?.prepared ?? 1) === 0)
    });
  }
  const byName = (a, b) => a.name.localeCompare(b.name, game.i18n.lang);
  return [...byLevel.keys()].sort((a, b) => a - b).map(level => ({
    label: level === 0 ? t("levelup.step.spells.cantrips") : t("levelup.step.spells.levelTag", { level }),
    spells: byLevel.get(level).sort(byName)
  }));
}

/**
 * The Prepare tab's rows: a book caster's whole book, owned spells and this session's new picks,
 * each flagged with its state (Prepared, In book, Always, New) the way the owned-spell badge is.
 * @param {object} state
 * @param {{count:number, cap:number, all:object[]}} prep  From {@link bookPrepared}.
 * @param {object[]} pool       The leveled pool, for the new picks' full card data.
 * @param {(s:object) => object} decorate
 * @returns {object[]}
 */
function prepareTabRows(state, prep, pool, decorate) {
  const full = prep.count >= prep.cap;
  const changes = state.preparedChanges ?? {};
  const flag = key => ({ ownedTag: t(`levelup.step.spells.${key}`), ownedTip: t(`levelup.step.spells.${key}Tip`) });
  const rows = prep.all.map(item => {
    const was = Number(item.system?.prepared ?? 0);
    const now = (was === 2) ? 2 : (changes[item.id] ?? was);
    const card = { ...buildSpellFromEntry(item), id: item.id, uuid: item._stats?.compendiumSource ?? item.uuid };
    return {
      ...decorate(card),
      ...flag(now === 2 ? "flagAlways" : (now === 1 ? "flagPrepared" : "flagBook")),
      active: now > 0,
      locked: now === 2,
      focused: state.focusedSpellUuid === card.uuid,
      disabled: full && (now === 0)
    };
  });
  for ( const pick of state.selectedSpells ) {
    const card = pool.find(s => s.uuid === pick.uuid) ?? pick;
    const on = isPreparedPick(pick);
    rows.push({
      ...decorate(card),
      ...flag("flagNew"),
      ownedFlagClass: "is-new",
      isNewPick: true,
      active: on,
      focused: state.focusedSpellUuid === card.uuid,
      disabled: full && !on
    });
  }
  return rows.sort(byLevelThenName);
}

/**
 * The spells the character already has that aren't this caster's own picks: always-prepared grants
 * (a Cleric's domain spells, a Wizard's Spell Mastery), feat and species spells, another class's
 * spells. Each is shown locked, flagged "Always" or "Granted", with a tooltip naming what gave it.
 * A book caster's own book is left to the Prepare tab's rows, and this caster's ordinary picks to
 * the swap rows. Cantrips on the Cantrips tab, leveled spells everywhere else; deduplicated by
 * spell identity, since a feature can hand over two copies of one spell.
 * @param {object} state
 * @param {SpellPlan} plan
 * @param {{all:object[]}|null} prep   A book caster's book, from {@link bookPrepared}.
 * @param {boolean} cantrips           Whether the active tab is Cantrips.
 * @param {(s:object) => object} decorate
 * @returns {object[]}
 */
function grantedSpellRows(state, plan, prep, cantrips, decorate) {
  const items = [...(state.spellSource?.items ?? [])];
  const inBook = new Set((prep?.all ?? []).map(i => i.id));
  const seen = new Set();
  const rows = [];
  for ( const item of items ) {
    if ( item.type !== "spell" ) continue;
    const level = Number(item.system?.level ?? 0);
    if ( cantrips ? (level !== 0) : (level === 0) ) continue;
    if ( inBook.has(item.id) ) continue;
    const prepared = Number(item.system?.prepared ?? 0);
    const ownPick = ((item.system?.sourceItem ?? "") === plan.sourceTag)
      && (prepared !== 2) && !item.flags?.dnd5e?.advancementOrigin;
    if ( ownPick ) continue;
    const key = spellKey(item);
    if ( key && seen.has(key) ) continue;
    if ( key ) seen.add(key);

    const source = grantSource(item, items);
    const always = prepared === 2;
    let tip;
    if ( always ) tip = source ? t("levelup.step.spells.grantedTipAlways", { source }) : t("levelup.step.spells.flagAlwaysTip");
    else tip = source ? t("levelup.step.spells.grantedTip", { source }) : t("levelup.step.spells.grantedTipNoSource");
    const card = { ...buildSpellFromEntry(item), id: item.id, uuid: item._stats?.compendiumSource ?? item.uuid };
    rows.push({
      ...decorate(card),
      granted: true,
      locked: true,
      active: always,
      grantedBy: source,
      ownedTag: t(always ? "levelup.step.spells.flagAlways" : "levelup.step.spells.flagGranted"),
      ownedTip: tip,
      focused: state.focusedSpellUuid === card.uuid
    });
  }
  return rows.sort(byLevelThenName);
}

/**
 * What gave a character a spell, by name: the item its advancement record points to, else the item
 * its `sourceItem` tag names (`feat:fey-touched`, `class:cleric`). Empty when neither resolves.
 * @param {object} item
 * @param {object[]} items   The actor's items.
 * @returns {string}
 */
function grantSource(item, items) {
  const origin = String(item.flags?.dnd5e?.advancementOrigin ?? "");
  if ( origin ) {
    const granter = items.find(i => i.id === origin.split(".")[0]);
    if ( granter?.name ) return granter.name;
  }
  const identifier = String(item.system?.sourceItem ?? "").split(":")[1];
  if ( identifier ) {
    const named = items.find(i => (i.type !== "spell") && (i.system?.identifier === identifier));
    if ( named?.name ) return named.name;
  }
  return "";
}

/** Toggle a spell into/out of the staged selection, capped at the effective add budget (incl. swap). */
async function pickSpell(el, { state }) {
  const plan = state.spellPlan();
  const uuid = el.dataset.uuid;
  const isCantrip = Number(el.dataset.level) === 0;
  const bucket = isCantrip ? state.selectedCantrips : state.selectedSpells;

  const idx = bucket.findIndex(s => s.uuid === uuid);
  if ( idx >= 0 ) { bucket.splice(idx, 1); return; }

  // A book caster's leveled pick goes into its book: capped by the free book picks, and prepared
  // while its prepared limit has room (auto-fill), otherwise written in unprepared.
  const caps = isCantrip ? null : levelCapsFor(plan, plan.canSwapSpell ? spellMarks(state).length : 0);
  if ( caps && !canAddLevel(pickedLevels(state), Number(el.dataset.level) || 0, caps) ) return;
  if ( !isCantrip && plan.bookRule ) {
    if ( bucket.length >= (plan.addBook ?? 0) ) return;
    const doc = await fromUuid(uuid).catch(() => null);
    if ( !doc ) return;
    const { count, cap } = bookPrepared(state, plan);
    bucket.push({ uuid, id: doc.id, name: doc.name, img: doc.img, level: doc.system?.level ?? 0, prepared: count < cap });
    return;
  }

  const extra = isCantrip
    ? ((plan.canSwapCantrip && state.swapCantrip) ? 1 : 0)
    : (plan.canSwapSpell ? spellMarks(state).length : 0);
  const max = (isCantrip ? plan.addCantrips : plan.addSpells) + extra;
  if ( bucket.length >= max ) return;   // ignore the click once the budget is spent
  const doc = await fromUuid(uuid).catch(() => null);
  if ( doc ) bucket.push({ uuid, id: doc.id, name: doc.name, img: doc.img, level: doc.system?.level ?? 0 });
}

/**
 * The Prepare tab: prepare or unprepare one book spell. An owned spell's change is staged in
 * `state.preparedChanges` (item id → 0 or 1, and dropped again when it returns to what the sheet
 * has); a new pick's is its own `prepared` flag. Refused past the limit, and never for an
 * always-prepared spell.
 */
async function togglePrepared(el, { state }) {
  const plan = state.spellPlan();
  if ( !plan.bookRule ) return;
  const { count, cap, all } = bookPrepared(state, plan);
  const id = el.dataset.id;
  if ( id ) {
    const item = all.find(i => i.id === id);
    if ( !item ) return;
    const was = Number(item.system?.prepared ?? 0);
    if ( was === 2 ) return;
    state.preparedChanges ??= {};
    const next = ((state.preparedChanges[id] ?? was) === 1) ? 0 : 1;
    if ( (next === 1) && (count >= cap) ) return;
    if ( next === was ) delete state.preparedChanges[id];
    else state.preparedChanges[id] = next;
    return;
  }
  const pick = state.selectedSpells.find(s => s.uuid === el.dataset.uuid);
  if ( !pick ) return;
  if ( isPreparedPick(pick) ) { pick.prepared = false; return; }
  if ( count >= cap ) return;
  pick.prepared = true;
}

/**
 * Mark (or unmark) an owned spell for replacement this level-up (Phase 4b). Marking frees one extra
 * slot in that bucket; unmarking drops the replacement pick that filled it so the budget stays
 * honest. A class that replaces one spell per level may mark one per level gained, and marking
 * past that moves the oldest mark without changing the freed count; a Cleric or Druid
 * (`spellSwaps: "any"`) may mark as many as it likes.
 */
async function toggleSwap(el, { state }) {
  const plan = state.spellPlan();
  const isCantrip = Number(el.dataset.level) === 0;
  // The rows this fires from are only rendered when the edition allows the replacement, so this is
  // belt-and-braces against a stale click landing after the leveled class changed.
  if ( !(isCantrip ? plan.canSwapCantrip : plan.canSwapSpell) ) return;
  const bucket = isCantrip ? state.selectedCantrips : state.selectedSpells;
  const addBudget = isCantrip ? plan.addCantrips : plan.addSpells;
  const id = el.dataset.id;
  const mark = { id, name: el.dataset.name ?? "" };

  if ( isCantrip ) {
    if ( state.swapCantrip?.id === id ) {
      state.swapCantrip = null;
      while ( bucket.length > addBudget ) bucket.pop();   // give back the freed slot's pick
    } else {
      state.swapCantrip = mark;
    }
    return;
  }

  const marks = (state.swapSpells ??= []);
  const at = marks.findIndex(m => m.id === id);
  if ( at >= 0 ) {
    marks.splice(at, 1);
    while ( bucket.length > (addBudget + marks.length) ) bucket.pop();
    // The mark took its cap with it: a replacement that needed it goes too.
    const caps = levelCapsFor(plan, marks.length);
    if ( caps ) trimToCaps(bucket, caps);
  }
  // One mark per level gained for a class that replaces one; at the limit, the oldest mark moves.
  else if ( (plan.spellSwaps === "any") || (marks.length < (plan.swapLimit ?? 1)) ) marks.push(mark);
  else marks.splice(0, marks.length, ...marks.slice(1), mark);
}

/**
 * The actor's own spells for a caster in one bucket (cantrips or leveled), as swap-out candidates.
 * Leveled spells are limited to regularly-prepared picks (`countsPrepared`: `prepared === 1`) so an
 * always-prepared or granted spell can't be swapped away; cantrips are matched by level 0.
 * @returns {{id:string, uuid:string, name:string, img:string, level:number}[]}
 */
function ownedSpells(actor, sourceTag, isCantrips) {
  const out = [];
  for ( const item of actor.items ) {
    if ( item.type !== "spell" || (item.system?.sourceItem ?? "") !== sourceTag ) continue;
    const level = item.system?.level ?? 0;
    if ( isCantrips ? level !== 0 : !(level > 0 && item.system?.prepared === 1) ) continue;
    // Reuse the shared spell-card shape (school/components/flags) so the focused detail reads the
    // same as a pool spell, but keep the *owned* item id (for deletion) and its source uuid.
    out.push({ ...buildSpellFromEntry(item), id: item.id, uuid: item._stats?.compendiumSource ?? item.uuid });
  }
  return out.sort(byLevelThenName);
}

/**
 * The feat-granted spells as the spell page shows them: always ticked, and — for a grant whose feat
 * allows it, to a character who already knows the spell — offering the substitute the rules give.
 *
 * Ticked rather than tickable because the feat is already taken; the decision the player made was
 * "take Cold Caster", and asking them to confirm the cantrip it says they learn is a second question
 * the rules never pose. The one real decision is the substitution, and it appears only where the
 * feat's text puts it.
 * @param {import("../levelup-state.mjs").LevelUpState} state
 * @returns {Promise<object[]>}
 */
async function featGrantContext(state) {
  const grants = state.featSpells ?? [];
  return Promise.all(grants.map(async g => {
    const swappable = g.replaceable && g.alreadyKnown;
    const chosenUuid = state.featSpellSwaps?.[g.key] ?? "";
    const alternatives = swappable ? await spellAlternatives(g.uuid, g.level) : [];
    const chosen = alternatives.find(a => a.uuid === chosenUuid) ?? null;
    return {
      key: g.key,
      featName: g.featName,
      featImg: g.featImg,
      // What the character ends up with: the granted spell, or the substitute they chose instead.
      name: chosen?.name ?? g.name,
      img: chosen?.img ?? g.img,
      uuid: chosen?.uuid ?? g.uuid,
      levelLabel: g.level === 0 ? t("levelup.step.spells.cantripTag") : t("levelup.step.spells.levelTag", { level: g.level }),
      swappable,
      // Named so the player can see what they are replacing, not just that they replaced something.
      replacedName: chosen ? g.name : "",
      alternatives: alternatives.map(a => ({ ...a, selected: a.uuid === chosenUuid })),
      alreadyKnown: g.alreadyKnown
    };
  }));
}

/**
 * The spells a feat taken this level-up hands out — Cold Caster's Ray of Frost, Enclave Magic's
 * Thorn Whip — read off the feat's own `ItemGrant` advancements.
 *
 * **Why these need the spell page at all.** dnd5e treats them as items granted by an advancement,
 * so nothing showed the player a spell they had just gained, and for the ones the pack marks
 * `optional` nothing granted them either: the system's rule is that an optional item is *not*
 * applied by default (see `#ingestFlow`'s ItemGrant branch), so Cold Caster arrived as an unticked
 * box in a features list. Both feats and spells, and the player's own spell list, live here.
 *
 * **`optional` is the replacement flag, and it is exact.** Cold Caster reads "You learn the Ray of
 * Frost cantrip. *If you already know it, you learn a different Wizard cantrip of your choice*" —
 * and its granted item is the only one of the five spell-granting feats in the reference content
 * marked `optional`; the four without the clause are all unmarked. So the pack's flag says
 * precisely what the prose says, and no description has to be parsed to know it.
 *
 * Pure apart from the uuid lookups, so the shape can be tested without a manager.
 * @param {import("../levelup-state.mjs").LevelUpState} state
 * @returns {Promise<{key: string, featId: string, featName: string, featImg: string, advId: string,
 *   uuid: string, name: string, img: string, level: number, replaceable: boolean,
 *   alreadyKnown: boolean, spell: object}[]>}
 */
export async function featSpellGrants(state) {
  const driver = state.driver;
  if ( !driver?.clone ) return [];
  // Every spell the character already holds, minus the ones these grants themselves put there —
  // a grant must not report its own spell as one the character "already knew".
  const grantedIds = new Set();
  const raw = [];

  for ( const record of state.asiSteps ?? [] ) {
    const st = driver.asiState(record);
    if ( (st?.type !== "feat") || !st.feat ) continue;
    const featItem = driver.clone.items.get(st.feat.id);
    if ( !featItem ) continue;

    for ( const adv of advancementArray(featItem) ) {
      if ( (adv.type !== "ItemGrant") || !adv.configuration?.spell ) continue;
      for ( const id of Object.keys(adv.value?.added ?? {}) ) grantedIds.add(id);
      for ( const entry of Array.from(adv.configuration.items ?? []) ) {
        const uuid = (typeof entry === "string") ? entry : entry?.uuid;
        if ( !uuid ) continue;
        raw.push({
          key: `${st.feat.id}:${uuid}`,
          featId: st.feat.id, featName: st.feat.name, featImg: st.feat.img,
          // Tags the substitute back to its feat, exactly as the creation flow tags a Magic
          // Initiate pick — `feat:<identifier>`.
          featIdentifier: featItem.system?.identifier ?? "",
          advId: adv._id ?? adv.id,
          uuid,
          // The pack's own per-item flag — see the note above. `configuration.optional` is a
          // different thing (the whole advancement may be skipped) and is not it.
          replaceable: (typeof entry === "object") && !!entry.optional,
          spell: adv.configuration.spell
        });
      }
    }
  }
  if ( !raw.length ) return [];

  const owned = ownedSpellKeys({ items: [...driver.clone.items].filter(i => !grantedIds.has(i.id)) });
  const docs = await Promise.all(raw.map(g => fromUuid(g.uuid).catch(() => null)));
  return raw.map((g, i) => {
    const doc = docs[i];
    const level = Number(doc?.system?.level ?? 0);
    return {
      ...g,
      name: doc?.name ?? g.uuid,
      img: doc?.img ?? "icons/svg/book.svg",
      level,
      // The rules make the substitution conditional — "*If you already know it*" — so the control
      // only exists for a character who does. A feat that grants a spell they don't have is not
      // offering a choice, and rendering one would invent a rule.
      alreadyKnown: !!doc && owned.has(spellKey(doc))
    };
  });
}

/**
 * Resolve the staged spell step into concrete actor changes: the spells to create, the ids of
 * swapped-out spells to delete, and a book caster's prepared-state updates. A swap only deletes
 * when its freed slot was actually used (the bucket holds more picks than the base add budget), so
 * marking without picking a replacement is a harmless no-op; with several marks, as many are
 * deleted as extra picks were made, in the order they were marked.
 * @param {import("../levelup-state.mjs").LevelUpState} state
 * A book caster also gets `bookLedger`: the class-item update recording the free book picks made
 * ({@link module:data/spellbook.bookFreeUpdate}). Call this *before* creating the spells, since a
 * class with no ledger yet estimates from the book as it stands.
 * @returns {{sourceTag:string, method:string, create:{uuid:string, prepared?:boolean}[],
 *   deleteIds:string[], prepareUpdates:{_id:string, "system.prepared":number}[], bookLedger:object|null}}
 */
export function spellChanges(state) {
  const plan = state.spellPlan();
  const create = [...state.selectedCantrips, ...state.selectedSpells];
  const deleteIds = [];
  if ( state.swapCantrip && state.selectedCantrips.length > plan.addCantrips ) deleteIds.push(state.swapCantrip.id);
  const used = Math.max(0, state.selectedSpells.length - (plan.addSpells ?? 0));
  if ( plan.canSwapSpell && used ) deleteIds.push(...spellMarks(state).slice(0, used).map(m => m.id));
  const prepareUpdates = plan.bookRule
    ? Object.entries(state.preparedChanges ?? {}).map(([_id, value]) => ({ _id, "system.prepared": value }))
    : [];
  const bookLedger = plan.bookRule
    ? bookFreeUpdate(state.spellSource, plan.castItem, state.selectedSpells.length)
    : null;
  return { sourceTag: plan.sourceTag, method: plan.method ?? "spell", create, deleteIds, prepareUpdates, bookLedger };
}

/**
 * What the Prepare tab changed, by name, for the Review screen and the chat card: owned spells now
 * prepared or no longer prepared, and the new picks going into the book unprepared.
 * @param {import("../levelup-state.mjs").LevelUpState} state
 * @returns {{nowPrepared:string[], noLongerPrepared:string[], bookOnly:string[]}}
 */
export function preparedChangeNames(state) {
  const out = { nowPrepared: [], noLongerPrepared: [], bookOnly: [] };
  const plan = state.spellPlan?.();
  if ( !plan?.bookRule ) return out;
  const items = state.spellSource?.items;
  for ( const [id, value] of Object.entries(state.preparedChanges ?? {}) ) {
    const item = items?.get?.(id) ?? [...(items ?? [])].find(i => i.id === id);
    if ( item ) (value === 1 ? out.nowPrepared : out.noLongerPrepared).push(item.name);
  }
  out.bookOnly = state.selectedSpells.filter(s => !isPreparedPick(s)).map(s => s.name);
  const byName = (a, b) => a.localeCompare(b, game.i18n.lang);
  for ( const list of Object.values(out) ) list.sort(byName);
  return out;
}

/**
 * Item data for the substitutes chosen in place of feat-granted spells.
 *
 * Separate from {@link spellChanges} rather than folded into its `create` list, for two reasons that
 * both matter. These spells belong to the **feat**, not to the levelling class, so they carry a
 * `feat:<identifier>` source tag and the grant's own casting configuration — the same tagging the
 * creation flow applies to a Magic Initiate pick. And the caster path is gated on the class having a
 * `sourceTag` at all: a Fighter who took Cold Caster has none, and routing these through that gate
 * would silently drop the very case this feature exists for.
 *
 * The originals are not created here. Those are granted on the clone by the advancement itself
 * ({@link module:levelup/manager-driver.LevelUpDriver#syncFeatSpellGrants}), which is what carries
 * them through Apply; creating them again would be the duplicate `spell-reconcile` exists to undo.
 * @param {import("../levelup-state.mjs").LevelUpState} state
 * @returns {Promise<object[]>}
 */
export async function featSubstituteData(state) {
  const swaps = state.featSpellSwaps ?? {};
  const grants = (state.featSpells ?? []).filter(g => swaps[g.key]);
  const data = [];
  for ( const grant of grants ) {
    const doc = await fromUuid(swaps[grant.key]).catch(() => null);
    if ( !doc ) continue;
    const obj = doc.toObject();
    if ( obj._stats ) obj._stats.compendiumSource = swaps[grant.key];
    const cfg = grant.spell ?? {};
    // Mirror what the ItemGrant would have applied to the spell it replaces: the same preparation
    // mode (2 = always prepared, which is what these feats grant), the same casting method, and the
    // same ability. The ability list can offer several — Cold Caster's Intelligence, Wisdom or
    // Charisma — and the player picks one on the feat's own screen, which the grant records as
    // `value.ability`. Only without that does the first allowed apply, the native grant's default.
    foundry.utils.setProperty(obj, "system.prepared", Number(cfg.prepared ?? 1));
    foundry.utils.setProperty(obj, "system.method", cfg.method || "spell");
    const chosen = state.driver?.clone?.items?.get(grant.featId)?.advancement?.byId?.[grant.advId]?.value?.ability;
    const ability = chosen ?? Array.from(cfg.ability ?? [])[0];
    if ( ability ) foundry.utils.setProperty(obj, "system.ability", ability);
    foundry.utils.setProperty(obj, "system.sourceItem", `feat:${grant.featIdentifier || grant.featId}`);
    data.push(obj);
  }
  return data;
}

/** Sort spells by level then name — the leveled tab and tally read top-down through the levels. */
function byLevelThenName(a, b) {
  return (a.level - b.level) || a.name.localeCompare(b.name, game.i18n.lang);
}

/**
 * Write the staged spell picks onto the real actor as prepared spells — the level-up counterpart of
 * the creation flow's `addSpells` ([actor-assembler.mjs]): each compendium spell is cloned with
 * `prepared:1`, the caster's `method` (so a Warlock's spells use Pact Magic slots), and a
 * `sourceItem` link back to the caster so it counts toward that class's (or subclass's)
 * preparation and uses its casting ability.
 * @param {Actor5e} actor
 * @param {string} sourceTag  The caster's `sourceItem` tag (`class:<id>` or `subclass:<id>`).
 * @param {{uuid:string}[]} picks
 * @param {string} [method="spell"]  Casting method — "pact" for a Warlock, "spell" otherwise.
 */
export async function applyLevelUpSpells(actor, sourceTag, picks, method = "spell") {
  const data = await buildSpellItemData(sourceTag, picks, method);
  if ( data.length ) await actor.createEmbeddedDocuments("Item", data, { render: false });
}

/**
 * The item data for a set of staged spell picks, ready to create on an actor (or to stage onto an
 * advancement clone — the Ember hand-off writes through the clone so Ember's own single write
 * carries the spells too).
 * @param {string} sourceTag  The caster's `sourceItem` tag (`class:<id>` or `subclass:<id>`).
 * @param {{uuid:string}[]} picks
 * @param {string} [method="spell"]  Casting method — "pact" for a Warlock, "spell" otherwise.
 * @returns {Promise<object[]>}
 */
export async function buildSpellItemData(sourceTag, picks, method = "spell") {
  if ( !picks.length ) return [];
  // Load the picked spells' source documents in parallel — sequential fromUuid awaits made
  // Finish scale with the number of picks when any doc wasn't already in the pack cache.
  const docs = await Promise.all(picks.map(pick => fromUuid(pick.uuid).catch(() => null)));
  const data = [];
  docs.forEach((doc, i) => {
    if ( !doc ) return;
    const obj = doc.toObject();
    if ( obj._stats ) obj._stats.compendiumSource = picks[i].uuid;
    // A book caster's leveled pick can go into the book unprepared; everything else is prepared.
    const unprepared = ((doc.system?.level ?? 0) > 0) && (picks[i].prepared === false);
    foundry.utils.setProperty(obj, "system.prepared", unprepared ? 0 : 1);
    foundry.utils.setProperty(obj, "system.method", method);
    if ( sourceTag ) foundry.utils.setProperty(obj, "system.sourceItem", sourceTag);
    data.push(obj);
  });
  return data;
}
