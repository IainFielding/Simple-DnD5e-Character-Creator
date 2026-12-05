import {
  abilitiesContext, abilitiesHandle, abilitiesComplete, abilitiesHint,
  ABILITY_ACTIONS, POINT_BUY_LIVE_ACTIONS, patchPointBuy, patchManual, applySuggestion
} from "./abilities-step.mjs";
import { spellInfoFor } from "./spells-step.mjs";
import { resolveChoices } from "../data/choice-resolver.mjs";
import { hasSourcePage } from "../data/journal-source.mjs";
import { hasRulesPage } from "../data/rules-source.mjs";
import { applyQuickBuild, abilityPriorities } from "../data/quick-build.mjs";
import { QUICK_BUILD } from "../data/quick-build-data.mjs";
import { classGuide } from "../data/class-guide.mjs";
import { t, log, levelUpEnabled, systemRulesEdition, MODULE_ID, SETTINGS } from "../config.mjs";
import { pinContext } from "../app/compare.mjs";
import { matchesRules } from "../data/source-index.mjs";
import { resolveArtFor } from "../data/art-cache.mjs";
import { heroClassesFor, heroDescription, warcraftSourceBook, readableDoc, chosenHeroClass as heroOf } from "../data/warcraft.mjs";
import { specializationsFor } from "../data/specializations.mjs";

/**
 * The Class step. Class selection and ability scores share one step: the chosen class's page and
 * the ability allocator stack down one work surface, with the class list available as a drawer
 * over it, so a player sets their scores against the class that frames them.
 *
 * The allocator used to sit in a 348px aside beside a 340px picker, which left the description
 * they were both meant to be read against about 400px on a 1400px window — see templates/steps/
 * class.hbs for the full reasoning.
 *
 * It is built by composition, not inheritance — it owns the class-list context and
 * routes ability clicks to the standalone ability panel (abilities-step.mjs). The
 * two halves stay independent; this module only stitches their context, handling,
 * and completion together.
 */
export const classStep = {
  id: "class",
  icon: "fa-solid fa-chess-rook",
  labelKey: "step.class.label",
  // One line under the heading saying what this step decides. The pick steps used to open on a
  // centred "select an option to see details" placeholder filling the widest surface in the
  // window; this says something useful in a fraction of the space, and never goes away.
  instructionKey: "step.class.instruction",
  template: "steps/class",

  isComplete(state) {
    return !!state.classUuid && abilitiesComplete(state);
  },

  /** Why Next is blocked: no class, or ability scores still to finish. */
  incompleteHint(state) {
    if ( !state.classUuid ) return t("step.class.hint");
    return abilitiesHint(state);
  },

  /**
   * The dossier line's value: the class name, and nothing else.
   *
   * It used to append the resolved score line — `Fighter · 15 / 14 / 13 / 12 / 10 / 8`,
   * thirty-six characters into a value column about twenty-three wide, with no tooltip
   * behind the ellipsis. So the one line the dossier was designed around was the one
   * line it could not show.
   *
   * Dropping the scores rather than widening the column, because the six plates sit a
   * hundred pixels above this line in the same dossier and already carry them. Read
   * once: the plates are where scores live, this line is where the class lives.
   */
  summary(state, source) {
    return heroOf(state, source)?.name ?? source.card(state.classUuid)?.name ?? "";
  },

  async handle(action, el, { state, source, spells, equipment, app }) {
    if ( action === "quick-build" ) {
      if ( !state.classUuid ) return;
      // Filling replaces existing picks, so confirm first when the player has already made some.
      if ( hasMeaningfulPicks(state) ) {
        const ok = await foundry.applications.api.DialogV2.confirm({
          window: { title: t("quickBuild.confirmTitle"), icon: "fa-solid fa-bolt" },
          content: `<p>${t("quickBuild.confirmBody")}</p>`,
          modal: true,
          rejectClose: false
        });
        if ( !ok ) return false;
      }
      // The fill awaits several compendium reads; latch the button so a double-click can't
      // start a second fill over the first (same hardening as the Create button).
      el.disabled = true;
      el.classList.add("is-busy");
      try {
        const result = await applyQuickBuild({ state, source, spells, equipment });
        if ( !result.ok ) ui.notifications?.warn(t("quickBuild.partial"));
      } catch ( err ) {
        log("quick build failed", err);
        ui.notifications?.error(t("quickBuild.failed"));
        el.disabled = false;
        el.classList.remove("is-busy");
        return;                                   // re-render shows whatever state remains
      }
      // Lands on Review when every gate passed; otherwise on the first incomplete step.
      app.gotoStep("review");
      return false;                               // gotoStep rendered; skip the dispatch render
    }
    if ( action === "ability-suggest" ) {
      // The same priorities Quick Build lays the standard array out by, so the two never disagree.
      // Only the scores change: unlike Quick Build this touches nothing else the player has picked.
      if ( !state.classUuid ) return false;
      const priorities = await abilityPriorities(state.classUuid, source);
      if ( !applySuggestion(state, priorities) ) return false;
      return;
    }
    if ( ABILITY_ACTIONS.has(action) ) {
      await abilitiesHandle(action, el, state);
      // Two ability interactions patch the panel in place rather than re-rendering the stage:
      // point-buy steppers (which fire in rapid succession, and a re-render rebuilds the drawer's
      // class icons and flickers them on every press) and a typed manual score (where the
      // re-render would destroy the very box the player is tabbing towards). Both then refresh the
      // Next gate and the image-free parts by hand, and skip the default re-render.
      const livePointBuy = POINT_BUY_LIVE_ACTIONS.has(action) && (state.abilityMethod === "point-buy");
      const liveManual = (action === "ability-set") && (state.abilityMethod === "manual");
      if ( livePointBuy || liveManual ) {
        const stage = el.closest(".creator-stage");
        if ( livePointBuy ) patchPointBuy(stage, state);
        else patchManual(stage, state);
        const next = stage?.querySelector('.creator-stage-foot [data-action="navNext"]');
        if ( next ) next.disabled = !(state.classUuid && abilitiesComplete(state));
        // Refresh only the two image-free parts: the dossier's score plates and completion tick,
        // and the progress meter. Re-rendering the stage would rebuild the drawer's class icons.
        app.render({ parts: ["topbar", "dossier"] });
        return false;
      }
      return;
    }
    if ( action === "target-level" ) {
      state.targetLevel = clampLevel(el.dataset.level);
      return;
    }
    if ( action === "target-level-custom" ) {
      state.targetLevel = clampLevel(el.value);
      return;
    }
    if ( action === "pick-specialization" ) {
      // From the class bar's dropdown, where "None" clears it. A specialization only advises, so
      // nothing else resets.
      state.specialization = el.value || null;
      return;
    }
    if ( action === "pick-hero-class" ) {
      // "Play as" in the class bar. The hero swaps class features, so the class's own answers go.
      const hero = el.dataset.hero || null;
      if ( !state.classUuid || (hero === (state.heroClass ?? null)) ) return false;
      state.heroClass = hero;
      // A hero class has specializations of its own (a Death Knight's Blood, Frost, Unholy).
      state.specialization = null;
      state.advChoices.class = {};
      state.choiceCache = await resolveChoices(state, source);
      return;
    }
    if ( action === "pick-class" ) {
      const uuid = el.dataset.uuid;
      // A hero-class card (when the GM shows them as cards) picks the class *and* the hero.
      const hero = el.dataset.heroClass || null;
      // Re-clicking the active card clears it, so a player can back out of a choice.
      const same = (state.classUuid === uuid) && ((state.heroClass ?? null) === hero);
      state.classUuid = same ? null : uuid;
      state.heroClass = same ? null : hero;
      state.specialization = null;
      // Spells, class advancement picks, and class equipment are all class-specific.
      state.resetClassDependent();
      // Changing to a class of a different edition invalidates origins the new class would never
      // have offered — the grids are scoped, but a pick made before the switch would survive it and
      // build the mixed-edition character the scoping exists to prevent. Only genuinely
      // incompatible picks are dropped, so switching *within* an edition costs the player nothing.
      dropOffEditionOrigins(state, source);
      // Origins pinned for comparison were pinned against the *previous* class's edition-scoped
      // grid, so after a switch some of them may no longer be on offer at all. Dropping them keeps
      // the comparison honest: it can only ever hold options the player could actually choose.
      app?.pins?.clear("species");
      app?.pins?.clear("background");
      // Pinned spells go the same way, and for a stronger reason: the whole pool is about to be
      // replaced by a different class's list, so a Wizard's pinned cantrips would sit in a Cleric's
      // comparison counting toward a button whose rows no longer include them.
      app?.pins?.clear("spell");
      // Refresh the cached choice requirements so the Choices step's completion gate
      // reflects the new class even before it is visited.
      state.choiceCache = await resolveChoices(state, source);
      // And the spell summary, so the Spells step's gate knows the new class's known counts.
      state.spellInfo = await spellInfoFor(spells, state.classUuid);
    }
  },

  async context({ state, source, app }) {
    const selected = state.classUuid;
    const hero = heroOf(state, source);
    let detail = selected ? await source.detail(selected) : null;
    // A hero class is played *as*, on top of the class: the page keeps the class's name and badge
    // (the switcher names the class, "Play as" names the hero), but reads the hero's own
    // description from the book and lists the features the hero swaps in.
    let groups = null;
    if ( selected && hero ) {
      const text = await heroDescription(hero);
      // The title row's book badge follows: a Death Knight is the World of Warcraft book's.
      if ( detail && text ) detail = { ...detail, enriched: text, source: warcraftSourceBook() ?? detail.source };
      const doc = await readableDoc(await fromUuid(selected).catch(() => null), { heroClass: hero.identifier });
      groups = doc ? await source.advancementGroupsOf(doc) : null;
    } else if ( selected ) groups = await source.advancementGroups(selected);
    // The book's own painting of the class (the Player's Handbook's journal-art/paladin.webp), at the
    // head of the description so it floats beside the text as a hero's art does. A hero's page
    // brings its own; a class whose book has none keeps the text alone.
    if ( detail && !hero ) detail = await withClassArt(detail, source.card(selected));
    const asCards = heroClassDisplay() === "cards";
    // `guide` is the complexity rating and one-line role under each class's name; null for a class
    // the table doesn't know, which leaves the card as it always was.
    const cards = source.classes().flatMap(c => {
      const guide = classGuide(c.identifier);
      // In cards mode a hero is a card of its own, so the class's card is selected only without one.
      const own = { ...c, selected: (c.uuid === selected) && (!asCards || !state.heroClass), guide };
      if ( !asCards ) return [own];
      // Hero classes as cards of their own, after the class they are built on.
      return [own, ...heroClassesFor(c.identifier).map(h => ({
        ...c, name: h.name, img: h.img, heroClass: h.identifier, guide,
        selected: (c.uuid === selected) && (state.heroClass === h.identifier)
      }))];
    });
    const selectedCard = selected ? source.card(selected) : null;
    const specPick = await specPickContext(state, selectedCard);
    // The page's title names what is being played — "Unholy Death Knight", "Holy Paladin" — while
    // the switcher keeps naming the class it is built on.
    if ( detail && (hero || specPick?.chosen) ) {
      const name = hero?.name ?? detail.name;
      detail = {
        ...detail,
        title: specPick?.chosen ? t("step.class.titleSpec", { spec: specPick.chosen, class: name }) : name,
        titleImg: hero?.img ?? null
      };
    }
    // Marks the off-edition cards hidden in place, so the first paint is already filtered.
    const rulesFilter = editionFilterContext(state, cards);
    return {
      // Opts the grid into side-by-side comparison: pin-decorated cards, plus the toolbar's
      // compare control. Inert without a shell, so the step still renders in tests.
      ...pinContext(app?.pins, "class", cards),
      count: cards.filter(c => !c.hidden).length,
      // The drawer's edition dropdown; null in a world holding only one edition of classes.
      rulesFilter,
      hasSelection: !!selected,
      // Which step action a drawer card fires, so parts/work-picker.hbs stays step-agnostic.
      pickAction: "pick-class",
      // Puts the Quick Build button in the shared detail header; only this step has one.
      quickBuild: true,
      detail,
      groups,
      // Offer "Full Details" only when the active content package actually ships a book page for
      // this class. Without the check the button would open our own description a second time.
      sourceUuid: (selected && await hasSourcePage(selected)) ? selected : null,
      // The class step is where the edition gets decided, so its own rules link uses whatever is
      // picked so far and otherwise falls through to the resolver's 2024 default.
      // Null unless the world actually has a book covering this step, so the control is hidden
      // rather than offered as a button that opens nothing.
      rulesTopic: (await hasRulesPage("class", source.rulesOf(selected))) ? "class" : null,
      rulesEdition: source.rulesOf(selected) ?? null,
      abilities: abilitiesContext(state, {
        suggest: selectedCard
          ? { className: selectedCard.name, order: QUICK_BUILD[selectedCard.identifier]?.abilities ?? null }
          : null
      }),
      targetLevel: targetLevelContext(state),
      heroPick: asCards ? null : heroPickContext(state, selectedCard),
      specPick
    };
  }
};

/* -------------------------------------------- */
/*  Hero classes                                */
/* -------------------------------------------- */

/**
 * The Specialization block: World of Warcraft's specializations for the chosen class (or the hero
 * class it is played as), with the chosen one's introduction. Null when its book describes none.
 * @param {import("../state/creator-state.mjs").CreatorState} state
 * @param {object|null} card   The chosen class's card.
 */
async function specPickContext(state, card) {
  if ( !card ) return null;
  const specs = await specializationsFor(card.identifier, state.heroClass ?? null);
  if ( !specs.length ) return null;
  const chosen = specs.find(s => s.id === state.specialization) ?? null;
  // Enriched relative to the book's page, so a relative link in the advice (`@UUID[.Item…]`)
  // resolves as it does in the journal.
  const page = chosen?.intro && chosen.pageUuid ? await fromUuid(chosen.pageUuid).catch(() => null) : null;
  const intro = chosen?.intro
    ? await foundry.applications.ux.TextEditor.implementation.enrichHTML(chosen.intro, { relativeTo: page ?? undefined, secrets: false })
    : null;
  return {
    options: specs.map(s => ({ id: s.id, name: s.name, selected: s.id === state.specialization })),
    chosen: chosen?.name ?? null,
    intro
  };
}

/**
 * A class page's detail with the class's book art leading its description, when the book has some.
 * @param {object} detail   The class's detail (from SourceIndex#detail).
 * @param {object|null} card
 * @returns {Promise<object>}
 */
async function withClassArt(detail, card) {
  if ( !card ) return detail;
  const art = (await resolveArtFor([{ card, category: "class" }]).catch(() => null))?.get(card.uuid);
  if ( !art?.path ) return detail;
  const src = foundry.utils.escapeHTML?.(art.path) ?? art.path;
  return { ...detail, enriched: `<figure class="creator-detail-art"><img src="${src}" alt=""></figure>${detail.enriched ?? ""}` };
}

/** How hero classes are offered: "detail" ("Play as" on the class page) or "cards". */
function heroClassDisplay() {
  try { return game.settings.get(MODULE_ID, SETTINGS.heroClassDisplay); } catch { return "detail"; }
}

/**
 * The "Play as" block: the class itself, then each hero class built on it. Null when the class has
 * none (or World of Warcraft isn't active), so nothing renders.
 * @param {import("../state/creator-state.mjs").CreatorState} state
 * @param {object|null} card   The chosen class's card.
 */
function heroPickContext(state, card) {
  const heroes = card ? heroClassesFor(card.identifier) : [];
  if ( !heroes.length ) return null;
  const options = [
    { identifier: "", name: card.name, img: card.img, selected: !state.heroClass },
    ...heroes.map(h => ({ identifier: h.identifier, name: h.name, img: h.img, selected: state.heroClass === h.identifier }))
  ];
  return { options, current: options.find(o => o.selected) ?? options[0] };
}

/* -------------------------------------------- */
/*  Edition filter                              */
/* -------------------------------------------- */

/** The editions the drawer can filter to, newest first — the order they are offered in. */
const EDITIONS = ["2024", "2014"];

/**
 * The class drawer's edition dropdown, and the pass that hides the cards it excludes.
 *
 * A world with both books enabled lists every class twice — thirteen apparently-duplicate pairs
 * told apart only by the small edition badge on the card. The class step is where the edition gets
 * decided for the whole build (the origin grids are scoped to whatever is picked here), so this is
 * the right place to say "show me one book at a time".
 *
 * Offered only where it would do something: a world holding classes from a single edition gets no
 * control rather than a dropdown whose every option shows the same list.
 *
 * The default is the world's own answer — dnd5e's `rulesVersion` setting — so a legacy table opens
 * on the 2014 classes without touching anything. Once a class is chosen its edition wins instead,
 * so re-opening the drawer never hides the card that is currently selected. An explicit pick by
 * the player outranks both, `""` (both editions) included.
 *
 * Filtering marks the cards rather than dropping them: the shell re-filters this same DOM as the
 * dropdown changes (no re-render, so the search field keeps focus), and it can only re-show a card
 * that was rendered in the first place.
 * @param {import("../state/creator-state.mjs").CreatorState} state
 * @param {object[]} cards   The class cards, marked in place with `hidden` and `filterRules`.
 * @returns {{value: string, options: {value: string, label: string, selected: boolean}[]}|null}
 */
function editionFilterContext(state, cards) {
  const present = EDITIONS.filter(edition => cards.some(c => String(c.rules) === edition));
  if ( present.length < 2 ) return null;
  const value = String(state.classRulesFilter ?? defaultEdition(state, cards, present));
  for ( const card of cards ) {
    // Only an edition the dropdown actually offers is filterable. A card declaring something else
    // — no edition at all, or some third edition a pack invented — is treated as undeclared and
    // stays on offer, because no option here would ever bring it back. `filterRules` is what the
    // row carries into the DOM, so the shell's live pass filters on exactly the same terms.
    card.filterRules = present.includes(String(card.rules)) ? String(card.rules) : null;
    card.hidden = !matchesRules(card.filterRules, value || null);
  }
  return {
    value,
    options: [
      { value: "", label: t("step.class.filterAllEditions"), selected: value === "" },
      ...present.map(edition => ({
        value: edition,
        label: t("step.class.filterEdition", { year: edition }),
        selected: value === edition
      }))
    ]
  };
}

/**
 * The edition to open the drawer on when the player has not chosen one: the edition of the class
 * they already picked, else the one the world plays by — and "both" where that edition isn't among
 * the classes on offer, so the default can never empty the list it is filtering.
 * @param {import("../state/creator-state.mjs").CreatorState} state
 * @param {object[]} cards
 * @param {string[]} present   The editions actually represented in the cards.
 * @returns {string}
 */
function defaultEdition(state, cards, present) {
  const chosen = state.classUuid ? cards.find(c => c.uuid === state.classUuid)?.rules : null;
  if ( chosen && present.includes(String(chosen)) ) return String(chosen);
  const world = systemRulesEdition();
  return present.includes(world) ? world : "";
}

/* -------------------------------------------- */
/*  Target level                                */
/* -------------------------------------------- */

/** The levels offered as one-click presets, alongside the custom entry. */
const LEVEL_PRESETS = [1, 3, 5];

/** Coerce any user-supplied level to a whole number within 1…the system's cap. */
function clampLevel(value) {
  const max = CONFIG.DND5E?.maxLevel ?? 20;
  const level = Math.floor(Number(value));
  if ( !Number.isFinite(level) ) return 1;
  return Math.min(Math.max(level, 1), max);
}

/**
 * View-model for the target-level picker: the preset chips plus a custom field that only shows a
 * value when the pick isn't one of the presets (so the field reads as "or something else" rather
 * than duplicating the active chip).
 * @param {import("../state/creator-state.mjs").CreatorState} state
 */
function targetLevelContext(state) {
  // Everything above level 1 is delivered by the level-up wizard, so the picker only exists where
  // that wizard does: a world that left the module on creation-only has no way to reach level 5
  // from here, and shouldn't be offered it.
  if ( !levelUpEnabled() ) return null;
  const value = clampLevel(state.targetLevel);
  const isPreset = LEVEL_PRESETS.includes(value);
  return {
    value,
    max: CONFIG.DND5E?.maxLevel ?? 20,
    presets: LEVEL_PRESETS.map(level => ({ level, active: level === value })),
    custom: !isPreset,
    customValue: isPreset ? "" : value,
    // The picker's "you'll finish in the level-up wizard" note only applies above level 1.
    aboveOne: value > 1
  };
}

/**
 * Whether the player has made picks beyond this step that Quick Build would overwrite —
 * origins, a name, spells, or any advancement choice. Class + ability tinkering alone
 * doesn't count: quick build re-derives those, and prompting there would nag the exact
 * player the button is for.
 */
function hasMeaningfulPicks(state) {
  return !!(
    state.backgroundUuid
    || state.speciesUuid
    || state.details.name?.trim()
    || state.selectedCantrips.length
    || state.selectedSpells.length
    || Object.values(state.advChoices).some(bucket => Object.keys(bucket).length)
  );
}

/**
 * Drop a chosen species or background the newly-chosen class's edition would never have offered.
 *
 * The grids are scoped to the class's edition, but the class is the *first* step: a player who goes
 * back and switches a 2024 class for a 2014 one would otherwise keep origins the 2014 grids never
 * show, which is exactly the mixed-edition character the scoping exists to prevent.
 *
 * Deliberately narrow — only a genuine mismatch is cleared, so switching class within an edition, or
 * to/from content that declares no edition, costs the player nothing. Their advancement picks for the
 * dropped origin go with it, since those were made against an item the character no longer has.
 * @param {import("../state/creator-state.mjs").CreatorState} state
 * @param {import("../data/source-index.mjs").SourceIndex} source
 */
function dropOffEditionOrigins(state, source) {
  const want = source.rulesOf(state.classUuid);
  if ( !want ) return;                     // no class, or one that declares no edition
  for ( const [field, key, offered] of [
    ["speciesUuid", "species", () => source.species({ rules: want })],
    ["backgroundUuid", "background", () => source.backgrounds({ rules: want })]
  ] ) {
    const uuid = state[field];
    // Judged against what the grid would actually offer, not the edition alone: when the class's
    // edition has no origins enabled the grid falls back to every edition, and an origin the
    // player picked from it must not be dropped (`SourceIndex#species`).
    if ( !uuid || offered().some(c => c.uuid === uuid) ) continue;
    log(`dropping ${key} ${uuid}: not ${want} content`);
    state[field] = null;
    state.resetSourceChoices(key);
  }
}
