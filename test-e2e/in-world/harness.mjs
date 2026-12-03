/**
 * In-world entry point. Everything below runs inside Foundry's page context, where `game`, the
 * live documents and the system's applications are all in reach; the Node side (`run.mjs`) only
 * imports this module and calls into it.
 *
 * Loaded over HTTP from the module's own directory — the working tree is junction-linked into
 * Foundry's `Data/modules`, so `test-e2e/in-world/*.mjs` is served alongside the module and can
 * use ordinary ES imports, both between these files and into the module under test.
 */

// The runner imports this file with a `?v=<timestamp>` cache-buster so edits take effect without
// restarting Foundry. Browsers cache each module URL independently, so that buster has to be
// carried onto every sibling import or only this file would ever reload.
const BUST = new URL(import.meta.url).search;

const { buildNative } = await import(`./native.mjs${BUST}`);
const { buildCreator, resetSourceIndex } = await import(`./creator.mjs${BUST}`);
const { snapshot, diff } = await import(`./normalize.mjs${BUST}`);
const { SCENARIOS } = await import(`./scenarios.mjs${BUST}`);
const { AnswerBook } = await import(`./answers.mjs${BUST}`);
const { sweepScenarios } = await import(`./sweep.mjs${BUST}`);
const { checkHooks } = await import(`./hooks.mjs${BUST}`);
const deleteErrors = await import(`./delete-errors.mjs${BUST}`);
const { checkRepair } = await import(`./repair.mjs${BUST}`);
const { checkContentUpdate } = await import(`./content-update.mjs${BUST}`);
const { checkQuickBuild } = await import(`./quick-build.mjs${BUST}`);
const { checkPregens } = await import(`./pregens.mjs${BUST}`);
const { checkBlankBuild } = await import(`./blank-build.mjs${BUST}`);
const { checkFeatures, stageReloadCards, checkReloadedCards } = await import(`./features.mjs${BUST}`);
const { checkSpellbook } = await import(`./spellbook.mjs${BUST}`);

// The module under test, imported *without* a buster — the same instance the world already loaded.
const { SourceIndex } = await import("/modules/sogrom-dnd5e-character-creator/scripts/data/source-index.mjs");
const { SpellSource } = await import("/modules/sogrom-dnd5e-character-creator/scripts/data/spell-source.mjs");

/**
 * Every actor this harness creates is named with this prefix, and cleanup only ever deletes
 * actors that carry it — so a stray run can never touch real world content. A name prefix rather
 * than a document flag because Foundry only accepts flag scopes belonging to an active package,
 * and the normaliser drops `name` from the comparison anyway.
 */
const PREFIX = "[e2e] ";

/* -------------------------------------------- */

/**
 * Fail loudly when a scenario answer was read by neither adapter.
 *
 * Silence is the dangerous case: an answer nobody asked for is simply ignored, and the run builds
 * a *different, valid-looking* character — which then reads as a divergence in the diff rather
 * than the scenario/adapter mismatch it really is.
 *
 * It has to span both sides, because an answer can legitimately be read by only one. The clearest
 * example is a half-feat's forced ability increase: the creator's driver applies a one-open-ability
 * allocation outright without ever consulting the provider, while the native flow renders a live
 * "+" button that has to be clicked. Only the native adapter reads that answer, and that is fine —
 * what would not be fine is neither reading it.
 *
 * Two answer kinds are legitimately unread by *both* and are exempt: hit points on a level-1 build
 * (the original class's first level takes maximum automatically, so no decision is ever raised),
 * and an origin's ability increase — the 2024 background's or the 2014 species' — which the creator
 * routes through `state.originAbilities` rather than through a decision record (`buildCreator`
 * marks it consumed itself).
 * @param {object} answers                  The scenario's answer table.
 * @param {Set<string>} consumed            Ids either adapter read an answer for.
 * @param {Map<string, string>} advTypes    advId -> advancement type, from the origin documents.
 * @param {object} [diagnostics]            The creator's resolver dump, for the error message.
 */
function assertAnswersConsumed(answers, consumed, advTypes, diagnostics) {
  const orphaned = Object.keys(answers)
    .filter(id => !consumed.has(id) && (advTypes.get(id) !== "HitPoints"));
  if ( !orphaned.length ) return;

  const detail = orphaned.map(id => {
    const type = advTypes.get(id);
    return `    ${id} — ${type ? `${type} on an origin item` : "not found on any origin item"}`;
  }).join("\n");
  const offered = (diagnostics?.requirements ?? [])
    .map(r => `    ${r.advId} ${r.type} "${r.title}" (${r.source})`)
    .join("\n");

  throw new Error(
    `${orphaned.length} scenario answer(s) were read by neither the native nor the creator build, `
    + `so they were silently dropped:\n${detail}\n`
    + `  the creator's resolver offered:\n${offered || "    (nothing)"}\n`
    + `  Either the advancement id is wrong (check \`run.mjs --ids <uuid>\`), or the choice is `
    + `never raised — which is itself the bug worth reporting.`
  );
}

/**
 * Fail loudly when the book was asked something it should have been able to answer and could not.
 *
 * This is the counterpart to {@link assertAnswersConsumed}: that one catches an answer nobody wanted,
 * this one catches a question nobody could answer. Both matter for the same reason — the run still
 * produces a *valid-looking* character, and the difference surfaces somewhere unrelated. In a sweep
 * it surfaces in every scenario touching the same content, which is a lot of noise for one cause.
 * @param {AnswerBook} book
 */
function assertBookComplete(book) {
  const missing = book.missing;
  if ( !missing.length ) return;
  const detail = missing
    .map(e => `    ${e.advId} ${e.type} "${e.title ?? ""}" (${e.item ?? "?"}, level ${e.level}) — ${e.missing}`)
    .join("\n");
  throw new Error(
    `${missing.length} decision(s) the answer book could not answer:\n${detail}\n`
    + `  Either the content has a shape the generator does not handle — worth teaching it — or the `
    + `scenario has to state the answer itself.`
  );
}

/**
 * A lineage scenario's creator build must read as the card the player picked: its species item
 * carries the creator's lineage enchantment, and the prepared name is "Species (Lineage)" — the
 * Goliath's "Cloud's Jaunt (Cloud Giant)" as "Goliath (Cloud Giant)". The comparison sets the
 * enchantment aside (normalize.mjs), so this is where it is checked. Restates the naming rule
 * rather than importing it, so a creator that stops naming the species is caught.
 * @param {object} scenario
 * @param {Actor} creator
 */
function assertLineageName(scenario, creator) {
  const lineage = scenario.expectItems?.[0];
  if ( !lineage || !scenario.speciesUuid ) return;
  const species = creator.items.find(i => i.type === "race");
  if ( !species ) return;
  const flag = species.flags?.["sogrom-dnd5e-character-creator"]?.lineageName;
  const short = /\(([^()]+)\)\s*$/.exec(lineage.name)?.[1]?.trim() ?? lineage.name;
  const want = `${flag?.name ?? "?"} (${short})`;
  if ( !flag?.name || (species.name !== want) ) {
    throw new Error(`the creator's species should be renamed "${want}" for its lineage; `
      + `it reads "${species.name}"${flag ? "" : " and carries no lineage flag"}`);
  }
}

/**
 * Snapshot the native build as the creator is *meant* to leave it at the start of play.
 *
 * The 2024 Human's Resourceful trait gives Heroic Inspiration after every Long Rest, and a new
 * character is rested — but dnd5e applies nothing for it, so a native build has the sheet toggle
 * off. Since 2abb787 (2026-11-16) the creator switches it on for a new character holding a non-2014
 * `resourceful` feat. That is a deliberate improvement on the native result, so the oracle carries
 * it: only the native side is adjusted, and the rule is restated here rather than imported, so a
 * creator that stops setting it still shows up as a difference.
 * @param {Actor} actor
 */
function nativeSnapshot(actor) {
  const snap = snapshot(actor);
  const resourceful = actor.items.some(i => (i.type === "feat") && (i.system?.identifier === "resourceful")
    && (String(i.system?.source?.rules ?? "") !== "2014"));
  const attributes = snap.source?.actor?.system?.attributes;
  if ( resourceful && attributes ) attributes.inspiration = true;
  return snap;
}

/**
 * Decisions only one adapter ever raised, as difference records.
 *
 * The character diff shows the *consequences* of a divergence; this shows the divergence. A choice
 * the native wizard offers and our driver never surfaces reads as a missing item at best and as
 * nothing at all at worst, and it is the single most useful thing to know when the two builds
 * disagree.
 *
 * Only decisions that were actually *answered* count. The native wizard renders a step for every
 * advancement, automatic ones included — a ScaleValue, a plain ItemGrant, a Trait that is pure
 * grants — and asks the book about each; the driver applies those without surfacing anything, which
 * is correct and would otherwise flood this with one-sided entries. An advancement nobody had an
 * answer for produced the same result on both paths by definition, so a one-sided raise there says
 * nothing. Hit points are excluded outright: a level-1 original class takes maximum automatically
 * and raises no native decision at all.
 *
 * A forced ability increase is excluded too, even when a scenario states its answer. The native flow
 * renders it as a step with an un-clicked "+" and so asks; the driver applies it at ingest and never
 * surfaces it. `generateAsi` answers these with `null` for exactly that reason, but a hand-written
 * scenario has to state one (see `human-wizard-sage-l4-halffeat`), which used to put the same
 * structural asymmetry on every run. The character diff still checks that both sides landed it.
 * @param {AnswerBook} book
 */
function decisionDifferences(book) {
  return book.asymmetric().filter(e => (e.type !== "HitPoints") && !e.forced
    && (e.answer !== undefined) && (e.answer !== null)).map(e => ({
    path: `decision.raised.${e.type}.${e.advId}@${e.level}`,
    native: e.askedBy.includes("native") ? `"${e.title ?? e.advId}" on ${e.item ?? "?"}` : "<never raised>",
    creator: e.askedBy.includes("creator") ? `"${e.title ?? e.advId}" on ${e.item ?? "?"}` : "<never raised>"
  }));
}

/**
 * Line up the per-level snapshots and say where the two builds first parted company.
 *
 * A difference at level 3 is still there at level 20, so the final comparison alone says only "this
 * subclass differs" and leaves the interesting question — *when* — to a manual bisect. This answers
 * it directly: the count per level, and the first level with a non-zero one.
 *
 * The differences themselves are kept only for that first level. Every later level repeats them plus
 * whatever else has accumulated, which is a great deal of output saying one thing.
 * @param {{native: Map<number, object>, creator: Map<number, object>}} perLevel
 */
function compareLevels(perLevel) {
  const levels = [...perLevel.native.keys()].filter(l => perLevel.creator.has(l)).sort((a, b) => a - b);
  const out = { profile: [], firstDivergence: null };

  for ( const level of levels ) {
    const a = perLevel.native.get(level);
    const b = perLevel.creator.get(level);
    const differences = [...diff(a.source, b.source, "source"), ...diff(a.derived, b.derived, "derived")];
    out.profile.push({ level, count: differences.length });
    if ( differences.length && !out.firstDivergence ) out.firstDivergence = { level, differences };
  }

  // A level one side reached and the other did not is its own finding — the two builds disagree
  // about how far the character got, which no amount of field-by-field diffing would explain.
  const only = side => [...perLevel[side].keys()].filter(l => !perLevel[side === "native" ? "creator" : "native"].has(l));
  const missing = { native: only("creator"), creator: only("native") };
  if ( missing.native.length || missing.creator.length ) out.missing = missing;
  return out;
}

/** The scenario's origin uuids, for the answer book's cross-origin trait rule. */
function scenarioOrigins(scenario) {
  return [scenario.speciesUuid, scenario.backgroundUuid, scenario.classUuid].filter(Boolean);
}

/** advId -> advancement type across the scenario's origin documents. */
/**
 * Fail when a build does not hold an item the scenario exists to test — the species axis's chosen
 * lineage. Two builds that both silently skipped the choice come out identical, so the diff alone
 * cannot catch it. Matched by compendium source, the link a granted copy keeps to its original.
 * @param {{uuid: string, name: string}[]|undefined} expected
 * @param {Object<string, Actor>} actors
 */
function assertExpectedItems(expected, actors) {
  if ( !expected?.length ) return;
  const missing = [];
  for ( const [side, actor] of Object.entries(actors) ) {
    for ( const want of expected ) {
      const held = actor.items.some(i => (i._stats?.compendiumSource === want.uuid)
        || (i.flags?.core?.sourceId === want.uuid));
      if ( !held ) missing.push(`    ${side}: ${want.name} (${want.uuid})`);
    }
  }
  if ( missing.length ) throw new Error(`the build does not hold what the scenario picked:\n${missing.join("\n")}`);
}

function advancementTypes(docs) {
  const map = new Map();
  for ( const doc of docs ) {
    for ( const adv of Object.values(doc?.advancement?.byId ?? {}) ) map.set(adv.id, adv.type);
  }
  return map;
}

/* -------------------------------------------- */

/**
 * Assert the public hook and API surface against the real wizards — see `in-world/hooks.mjs`.
 * Re-exported here so the Node runner reaches it the same way it reaches every other command.
 */
export { checkHooks };

/** "Repair this level" end to end — see `in-world/repair.mjs`. */
export { checkRepair };
export { checkContentUpdate };

/** Quick Build across every class in the world — see `in-world/quick-build.mjs`. */
export { checkQuickBuild };

/** The Ready-made path: pregens are imported whole — see `in-world/pregens.mjs`. */
export { checkPregens };

/** Building into a blank character the GM prepared — see `in-world/blank-build.mjs`. */
export { checkBlankBuild };

/** The 3.3.0 creation features: party, Suggest, class guide, typed quick name — see `in-world/features.mjs`. */
export { checkFeatures };

/** Card buttons on cards already in chat at load, around a page reload — see `in-world/features.mjs`. */
export { stageReloadCards, checkReloadedCards };

/** The Wizard's spellbook, granted cards and Cleric swaps, through the real windows — see `in-world/spellbook.mjs`. */
export { checkSpellbook };

/* -------------------------------------------- */

/** Delete every actor a previous run left behind. */
export async function cleanup() {
  const ids = game.actors.filter(a => a.name.startsWith(PREFIX)).map(a => a.id);
  if ( ids.length ) await Actor.implementation.deleteDocuments(ids, { render: false });
  return ids.length;
}

/* -------------------------------------------- */

/**
 * Run one scenario: build it both ways, compare, and return a report.
 * @param {object} scenario
 * @param {object} [options]
 * @param {boolean} [options.keep]   Leave the built actors in the world for inspection.
 */
/**
 * dnd5e 6.1 hides every pack whose `rulesVersion` differs from the world's unless the GM switches it
 * on, so in a 2024 world the 2014 SRD packs (`dnd5e.classes`, `dnd5e.subclasses`, …) are invisible to
 * the Compendium Browser — to the native subclass browser and to the creator alike. A scenario built
 * on one of those packs is a GM who turned them on: switch on every legacy pack for the run, and hand
 * back a function that puts the setting back. Returns null when the scenario needs nothing.
 */
async function enableScenarioSources(scenario) {
  const uuids = [
    ...Object.entries(scenario).filter(([k, v]) => k.endsWith("Uuid") && (typeof v === "string")).map(([, v]) => v),
    ...Object.values(scenario.answers ?? {}).filter(v => typeof v === "string")
  ];
  const packs = uuids.map(u => /^Compendium.([^.]+.[^.]+)./.exec(u)?.[1]).filter(Boolean).map(c => game.packs.get(c));
  const rules = game.settings.get("dnd5e", "rulesVersion");
  if ( !packs.some(p => { const rv = p?.metadata.flags?.dnd5e?.rulesVersion; return rv && (rv !== rules); }) ) return null;
  const before = game.settings.get("dnd5e", "packSourceConfiguration") ?? {};
  const legacyOn = Object.fromEntries(game.packs
    .filter(p => { const rv = p.metadata.flags?.dnd5e?.rulesVersion; return rv && (rv !== rules); })
    .map(p => [p.collection, true]));
  // `world.legacy-*` are the `--content-update` fixtures: world-compendium copies of old dnd5e and PHB
  // packs (see legacy-fixture.mjs). They carry no rulesVersion flag, so dnd5e treats them as enabled in
  // any rules, and once the system's own 2014 packs are switched on beside them the creator offered
  // the fixture's same-id copy of a 2014 SRD subclass instead of the system's (Draconic Bloodline,
  // Life Domain, The Fiend — 2026-11-17). Switched off for the scenario; restored with the rest.
  const fixturesOff = Object.fromEntries(game.packs
    .filter(p => p.collection.startsWith("world.legacy-"))
    .map(p => [p.collection, false]));
  const { invalidateSources } = await import("/modules/sogrom-dnd5e-character-creator/scripts/data/source-cache.mjs");
  await game.settings.set("dnd5e", "packSourceConfiguration", { ...before, ...legacyOn, ...fixturesOff });
  invalidateSources();
  resetSourceIndex();
  return async () => {
    await game.settings.set("dnd5e", "packSourceConfiguration", before);
    invalidateSources();
    resetSourceIndex();
  };
}

export async function runScenario(scenario, { keep = false, render = false } = {}) {
  const started = performance.now();
  const report = {
    id: scenario.id, name: scenario.name, ok: false, differences: [], error: null,
    // The creator's view of what it was asked: every choice the resolver raised and how the
    // scenario answered it. Always collected — it is the first thing you want when a scenario
    // fails, and it is cheap.
    diagnostics: {}
  };
  let native = null;
  let creator = null;
  let restoreSources = null;

  // dnd5e's Renown variant rule, for a scenario that asks for it (the sweep's `renown` axis): with it
  // on, World of Warcraft adds Renown choices to classes, species and lineage feats. Restored below.
  const renownBefore = dnd5e.settings?.renownScore;
  try {
    if ( scenario.renown && !renownBefore ) await game.settings.set("dnd5e", "renownScore", true);
    restoreSources = await enableScenarioSources(scenario);
    // One book, both adapters. It answers each decision once and hands the identical answer to
    // whoever asks second, which is what makes a generated scenario comparable at all: the two
    // builds walk in different orders off different clones and still cannot disagree about what was
    // chosen. A scenario without `generate` answers only from its own table, exactly as before.
    const book = new AnswerBook({ overrides: scenario.answers ?? {}, generate: !!scenario.generate, asiFeats: !!scenario.asiFeats, origins: scenarioOrigins(scenario), prefer: scenario.prefer ?? null });

    // Both adapters record which answers they actually read, so an answer nobody wanted can be
    // caught below rather than quietly changing the character.
    const consumed = new Set();
    // Picks the creator's resolver could not offer. Only collected for a generating scenario, where
    // the answer came from what the *other* side was showing and a mismatch is therefore a finding
    // about the two pools rather than a stale hand-written table. See `creator.mjs#distribute`.
    const unofferable = scenario.generate ? [] : null;

    // An incremental scenario is snapshotted as it climbs, so a divergence can be attributed to the
    // level it first appears at rather than to "level 20". Each side records independently and the
    // two are lined up afterwards; there is no need to interleave the builds.
    const perLevel = scenario.incremental ? { native: new Map(), creator: new Map() } : null;
    // Every level boundary is marked whether or not snapshots are being kept: the delete errors
    // collected below are bucketed on these marks, and they are worth attributing in either mode.
    const record = side => (level, actor) => {
      deleteErrors.mark(side, level);
      if ( perLevel ) perLevel[side].set(level, (side === "native") ? nativeSnapshot(actor) : snapshot(actor));
    };

    deleteErrors.install();
    deleteErrors.begin();

    deleteErrors.mark("native", 0);
    native = await buildNative(
      { ...scenario, name: `${PREFIX}${scenario.name} [native]` },
      { book, consumed, onLevel: record("native") }
    );
    // Let the native build's trailing rejections land before the boundary moves: `#complete` keeps
    // writing after its manager has closed, and anything arriving after this mark would otherwise be
    // charged to the creator's level 1.
    await new Promise(resolve => setTimeout(resolve, 400));
    deleteErrors.mark("creator", 0);
    creator = await buildCreator(
      { ...scenario, name: `${PREFIX}${scenario.name} [creator]` },
      { book, diagnostics: report.diagnostics, consumed, unofferable, onLevel: record("creator") }
    );

    const originDocs = await Promise.all(["speciesUuid", "backgroundUuid", "classUuid"]
      .map(key => (scenario[key] ? fromUuid(scenario[key]) : null)));
    assertAnswersConsumed(scenario.answers ?? {}, consumed, advancementTypes(originDocs), report.diagnostics);
    assertBookComplete(book);
    assertExpectedItems(scenario.expectItems, { native, creator });
    assertLineageName(scenario, creator);
    report.decisions = book.entries.map(({ askedBy, ...rest }) => ({ ...rest, askedBy: [...askedBy] }));

    // `render` opens each sheet in turn, for problems that only exist once something prepares an
    // item for display — the actors are byte-identical and neither says a word until asked. The
    // creator's is rendered second so its output is the tail of the console.
    if ( render ) {
      for ( const actor of [native, creator] ) {
        await actor.sheet.render(true);
        await new Promise(resolve => setTimeout(resolve, 1500));
        await actor.sheet.close();
      }
    }

    const a = nativeSnapshot(native);
    const b = snapshot(creator);
    report.differences = [
      ...decisionDifferences(book),
      ...(unofferable ?? []).map(u => ({
        path: `decision.offered.${u.type}.${u.advId}`,
        native: `"${u.title}" offered ${u.picks.join(", ")}`,
        creator: `offers ${u.offers.slice(0, 8).join(", ")}`
          + `${u.offers.length > 8 ? ` … +${u.offers.length - 8} more` : ""}`
      })),
      ...diff(a.source, b.source, "source"),
      ...diff(a.derived, b.derived, "derived")
    ];
    report.ok = report.differences.length === 0;
    if ( perLevel ) report.levels = compareLevels(perLevel);
    report.summary = {
      native: { items: native.items.size, hp: native.system.attributes?.hp?.max },
      creator: { items: creator.items.size, hp: creator.system.attributes?.hp?.max }
    };
  } catch ( err ) {
    report.error = `${err.message}\n${err.stack ?? ""}`;
  } finally {
    // Collected before the teardown deletes: a rejection raised by the last level can still be in
    // flight, and deleting the actors would add deletions of its own to the same listener.
    await new Promise(resolve => setTimeout(resolve, 250));
    report.deleteErrors = deleteErrors.collect();

    if ( !keep ) {
      const ids = [native?.id, creator?.id].filter(Boolean);
      if ( ids.length ) await Actor.implementation.deleteDocuments(ids, { render: false }).catch(() => {});
    }
    await restoreSources?.().catch(() => {});
    if ( scenario.renown && !renownBefore ) await game.settings.set("dnd5e", "renownScore", false).catch(() => {});
    report.ms = Math.round(performance.now() - started);
  }
  return report;
}

/**
 * Run the whole suite (or the subset named by `only`).
 * @param {object} [options]
 * @param {string[]} [options.only]   Scenario ids to run; omit for all.
 * @param {boolean} [options.keep]    Leave built actors in the world.
 */
export async function run({ only = null, keep = false } = {}) {
  await cleanup();
  // A scenario may pin itself to one world — the Ember hand-off ones resolve nothing without Ember.
  // Naming a scenario explicitly still runs it, so `--only ember-sorcerer` in the wrong world fails
  // loudly rather than silently doing nothing.
  const here = s => !s.world || (s.world === game.world.id);
  const scenarios = only?.length
    ? SCENARIOS.filter(s => only.includes(s.id))
    : SCENARIOS.filter(here);
  if ( !scenarios.length ) throw new Error(`no scenarios matched ${JSON.stringify(only)}`);
  const foreign = scenarios.filter(s => !here(s));
  if ( foreign.length ) {
    throw new Error(`${foreign.map(s => `"${s.id}"`).join(", ")} need world `
      + `"${foreign[0].world}" but this is "${game.world.id}"`);
  }

  const reports = [];
  for ( const scenario of scenarios ) reports.push(await runScenario(scenario, { keep }));
  return { reports, passed: reports.filter(r => r.ok).length, total: reports.length };
}

/** The scenario table, for listing from the command line. */
export function list() {
  return SCENARIOS.map(s => ({ id: s.id, name: s.name, world: s.world ?? "any" }));
}

/* -------------------------------------------- */
/*  The subclass sweep                           */
/* -------------------------------------------- */

/**
 * The sweep's scenarios, memoised for the session so `sweepList` and each `sweepOne` agree on what
 * the run consists of and on what each id means.
 */
let sweep = null;
async function getSweep(level, incremental = false, axis = "subclass") {
  if ( !sweep || (sweep.level !== level) || (sweep.incremental !== incremental) || (sweep.axis !== axis) ) {
    sweep = { level, incremental, axis, ...(await sweepScenarios({ level, incremental, axis })) };
  }
  return sweep;
}

/**
 * The sweep's plan: what it will run, and what it could not.
 * @param {object} [options]
 * @param {number} [options.level]
 * @param {boolean} [options.incremental]
 * @param {string} [options.axis]   Which axis to sweep: "subclass" (default) or "species".
 */
export async function sweepList({ level = 20, incremental = false, axis = "subclass" } = {}) {
  const { scenarios, skipped, uncovered = [] } = await getSweep(level, incremental, axis);
  return { level, incremental, axis, skipped, uncovered, scenarios: scenarios.map(s => ({ id: s.id, name: s.name })) };
}

/**
 * Run **one** sweep scenario.
 *
 * Node drives the loop rather than the world, so each result crosses back as it is produced. A
 * ninety-scenario level-20 run is hours; a crash two hours in must not take the first two hours'
 * results with it, and `run.mjs --resume` must be able to pick up where it stopped.
 * @param {object} options
 * @param {string} options.id
 * @param {number} [options.level]
 * @param {boolean} [options.keep]
 */
export async function sweepOne({ id, level = 20, incremental = false, keep = false, render = false, axis = "subclass" }) {
  const { scenarios } = await getSweep(level, incremental, axis);
  const scenario = scenarios.find(s => s.id === id);
  if ( !scenario ) throw new Error(`unknown sweep scenario "${id}"`);
  await cleanup();
  return runScenario(scenario, { keep, render });
}

/* -------------------------------------------- */
/*  Granted always-prepared spells               */
/* -------------------------------------------- */

/**
 * A feature-granted always-prepared spell must not also exist as a second, separately-chosen copy.
 *
 * **Why this is an assertion and not a comparison.** Everything else here diffs two builds, and this
 * cannot: dnd5e has eight advancement types and none of them is class-spell selection, so there is
 * no native behaviour to compare against — the creator invents that step. Teaching `native.mjs` to
 * "pick class spells" would mean the harness writing its own reference and then checking we match
 * it, which tests the expectation rather than the system. The bug is a property of *one* character
 * anyway, so that is what gets checked.
 *
 * **The bug.** A class or subclass `ItemGrant` declaring `configuration.spell.prepared = 2` hands
 * out an always-prepared spell — Divine Smite at Paladin 2, a Life Domain's domain spells. Many are
 * also on the class's own list, so the player could pick the same spell again and end up with two
 * Items. Only the plain copy counts toward `preparation.value` (`SpellData#countsPrepared` requires
 * `prepared === 1`), so the duplicate permanently consumed a prepared slot for a spell the character
 * already always has, and being a plain copy it burned a real spell slot when clicked.
 *
 * **The refusal matters more than the merges.** A missed merge is a duplicate the player can delete;
 * a wrong merge silently destroys an entitlement. Magic Initiate grants a spell *and* a Cleric may
 * prepare the same spell normally — two different things the character can do — so the last case
 * asserts those stay separate. It is the assertion most likely to catch a later "simplify the merge".
 *
 * Cases are content-driven: the overlapping spell is discovered by walking the class and subclass
 * documents for always-prepared grants and intersecting with the class's own spell list, rather than
 * being written down. A hard-coded uuid goes stale the moment a module updates, and a case that can
 * no longer find an overlap reports that rather than passing on an empty test.
 * @returns {Promise<object>}
 */
export async function checkGrantedSpells() {
  const failures = [];
  const cases = [];

  for ( const spec of GRANTED_SPELL_CASES ) {
    let report;
    try {
      report = await runGrantedSpellCase(spec);
    } catch ( err ) {
      report = { id: spec.id, label: spec.label, ok: false, error: err.message };
    }
    cases.push(report);
    for ( const f of report.failures ?? [] ) failures.push(`${spec.id}: ${f}`);
    if ( report.error ) failures.push(`${spec.id}: ${report.error}`);
  }

  return { ok: !failures.length, failures, cases };
}

/**
 * The builds this check runs. Each names a class by identifier rather than uuid, with the packs it
 * may come from in preference order — the 2014 Cleric specifically, because a 2014 class chooses its
 * subclass at level 1 and so brings its domain spells into *creation*, which is the path where the
 * duplicate was first seen.
 */
const GRANTED_SPELL_CASES = [
  {
    id: "paladin-2",
    label: "Paladin 2 — Divine Smite granted always-prepared",
    classIdentifier: "paladin",
    packs: ["dnd-players-handbook.classes", "dnd5e.classes24"],
    level: 2
  },
  {
    // 2024 rather than 2014 deliberately. The 2014 Life Domain grants *features* and leaves its
    // `spell.preparation` empty, so it has no always-prepared spell grant to duplicate — the 2024
    // one declares `preparation: always`, which migrates to `prepared: 2` on the live model. This is
    // also the more valuable shape: the spell is picked at creation and granted three levels later,
    // which is the one case prevention cannot reach and only reconciliation fixes.
    id: "cleric-life-3",
    label: "Cleric of Life 3 — a spell picked at 1 that the subclass later grants always-prepared",
    classIdentifier: "cleric",
    packs: ["dnd-players-handbook.classes", "dnd5e.classes24"],
    subclassIdentifier: "life",
    level: 3
  },
  {
    id: "magic-initiate-overlap",
    label: "Wizard 1 — a Magic Initiate spell also picked as a class spell stays separate",
    classIdentifier: "wizard",
    packs: ["dnd5e.classes24", "dnd-players-handbook.classes"],
    level: 1,
    // Sage grants Magic Initiate; both sides pick the same spell deliberately.
    backgroundUuid: "Compendium.dnd5e.origins24.Item.phbbgSage0000000",
    featOverlap: {
      featUuid: "Compendium.dnd5e.feats24.Item.phbftMagicInitia",
      spellUuid: "Compendium.dnd5e.spells24.Item.phbsplMagicMissi"
    },
    expectSeparate: true
  }
];

/** Build one case and assert the invariants on the finished actor. */
async function runGrantedSpellCase(spec) {
  const classDoc = await resolveByIdentifier("class", spec.classIdentifier, spec.packs);
  if ( !classDoc ) throw new Error(`no "${spec.classIdentifier}" class in ${spec.packs.join(", ")}`);

  const scenario = {
    name: `${PREFIX}granted-spells ${spec.id}`,
    classUuid: classDoc.uuid,
    speciesUuid: "Compendium.dnd5e.origins24.Item.phbspHuman000000",
    backgroundUuid: spec.backgroundUuid ?? "Compendium.dnd5e.origins24.Item.phbbgSage0000000",
    abilities: { str: 15, dex: 13, con: 14, int: 12, wis: 15, cha: 15 },
    targetLevel: spec.level > 1 ? spec.level : undefined,
    generate: true,
    answers: {}
  };

  // Which spell to pick twice. For the feat case it is stated (the whole point is the collision);
  // otherwise it is discovered from the content.
  let overlap = spec.featOverlap?.spellUuid ?? null;
  let subclassDoc = null;

  if ( spec.subclassIdentifier ) {
    subclassDoc = await resolveByIdentifier("subclass", spec.subclassIdentifier, null,
      d => d.system?.classIdentifier === spec.classIdentifier);
    if ( !subclassDoc ) throw new Error(`no "${spec.subclassIdentifier}" subclass for ${spec.classIdentifier}`);
    const advId = Object.values(classDoc.advancement?.byId ?? {}).find(a => a.type === "Subclass")?.id;
    if ( !advId ) throw new Error(`"${classDoc.name}" has no Subclass advancement`);
    scenario.answers[advId] = subclassDoc.uuid;
  }

  if ( spec.featOverlap ) {
    scenario.featSpells = { [spec.featOverlap.featUuid]: { spells: [overlap], cantrips: [] } };
  } else {
    const found = await findAlwaysPreparedOverlap(classDoc, subclassDoc, spec.level);
    overlap = found.uuid;
    if ( !overlap ) {
      // Not a pass: the precondition this case exists to exercise is absent from the world. Say
      // which half is missing — "no grants" and "grants nothing the class also offers" are different
      // problems, and one of them means the case is pointed at the wrong content.
      throw new Error("no always-prepared grant overlaps this class's own spell list "
        + `(${classDoc.name}${subclassDoc ? ` / ${subclassDoc.name}` : ""}: `
        + `${found.granted.length} always-prepared spell grant(s) at level <= ${spec.level}, `
        + `class list offered ${found.offered} spell(s)) — the case proves nothing against this content`);
    }
  }

  scenario.spells = { level1: [overlap] };
  const overlapDoc = await fromUuid(overlap);
  if ( !overlapDoc ) throw new Error(`the spell under test could not be resolved: ${overlap}`);

  const book = new AnswerBook({ overrides: scenario.answers, generate: true });
  // The same tolerance `runScenario` grants a generating scenario: the resolver's first pass
  // legitimately offers a narrower pool than the settled one, and without somewhere to put those the
  // build throws on a pick that is perfectly valid by the time it matters.
  const actor = await buildCreator(scenario, { book, unofferable: [] });
  try {
    return assertGrantedSpells(actor, { spec, overlap, overlapName: overlapDoc.name });
  } finally {
    await actor.delete().catch(() => {});
  }
}

/**
 * The invariants. Read off the finished actor, so they hold whatever route produced it.
 * @param {Actor5e} actor
 */
function assertGrantedSpells(actor, { spec, overlap, overlapName }) {
  const failures = [];
  const spells = actor.items.filter(i => i.type === "spell");
  // Counted by **name**, deliberately. Identity by compendium source cannot see a cross-package
  // merge — the surviving Bless is the pack the *grant* named, not the one the player picked — and
  // identity by identifier would be asking the module to mark its own homework, since a broken
  // `spellKey` is precisely one of the things this is here to catch. A character holding two spells
  // of the same name is wrong whatever the module thinks, which is what makes it a usable oracle.
  const copies = spells.filter(i => i.name === overlapName);

  if ( spec.expectSeparate ) {
    // A feat's spell and a class's are different entitlements — the character can do both, and
    // collapsing them takes one away.
    if ( copies.length !== 2 ) {
      failures.push(`"${overlapName}" should remain 2 separate items (feat + class), found ${copies.length}`);
    }
  } else {
    if ( copies.length !== 1 ) {
      failures.push(`"${overlapName}" appears ${copies.length} time(s); a granted spell also chosen `
        + `must collapse to exactly 1`);
    }
    const survivor = copies[0];
    if ( survivor && Number(survivor.system?.prepared ?? 0) !== 2 ) {
      failures.push(`"${overlapName}" survived with prepared=${survivor.system?.prepared} — `
        + `the granted copy (always prepared) should be the one kept`);
    }
  }

  // No spell may appear twice at all — the duplicate's signature, checked across the whole character
  // rather than only the spell under test, so a build that collapses the tested pair while leaving
  // another still fails.
  const byName = new Map();
  for ( const spell of spells ) byName.set(spell.name, (byName.get(spell.name) ?? 0) + 1);
  for ( const [name, count] of byName ) {
    if ( count < 2 ) continue;
    if ( spec.expectSeparate && (name === overlapName) ) continue;   // the deliberate pair
    failures.push(`${count} copies of "${name}" on one character`);
  }

  // `preparation.value` counts only `prepared === 1`. A duplicate inflates it, which is how the bug
  // stole a prepared slot; assert the system's own count matches what is actually on the sheet.
  const casting = actor.items.find(i => (i.type === "class") && i.system?.spellcasting?.preparation);
  const prepared = spells.filter(i => Number(i.system?.prepared ?? 0) === 1
    && Number(i.system?.level ?? 0) > 0).length;
  const reported = casting?.system?.spellcasting?.preparation?.value ?? null;
  if ( (reported !== null) && (reported !== prepared) ) {
    failures.push(`preparation.value is ${reported} but ${prepared} leveled spell(s) are prepared`);
  }

  return {
    id: spec.id, label: spec.label, ok: !failures.length, failures,
    overlap: `${overlapName} (${overlap})`,
    copies: copies.length,
    prepared, reportedPrepared: reported,
    spells: spells.map(i => `${i.name} prepared=${i.system?.prepared} source=${i.system?.sourceItem ?? "-"}`).sort()
  };
}

/** The first item of a type whose identifier matches, honouring a pack preference order. */
async function resolveByIdentifier(type, identifier, packs = null, extra = null) {
  const search = packs
    ? packs.map(c => game.packs.get(c)).filter(Boolean)
    : game.packs.filter(p => p.documentName === "Item");
  for ( const pack of search ) {
    const index = await pack.getIndex({ fields: ["system.identifier", "system.classIdentifier"] });
    for ( const entry of index ) {
      if ( (entry.type !== type) || (entry.system?.identifier !== identifier) ) continue;
      const doc = await fromUuid(entry.uuid);
      if ( doc && (!extra || extra(doc)) ) return doc;
    }
  }
  return null;
}

/**
 * A spell that is both granted always-prepared at or below `level` and offered by the class's own
 * spell list — the precondition the whole bug depends on.
 *
 * Discovered rather than written down: an advancement id and a spell uuid both belong to the content
 * version that shipped them, and this way the case keeps working when a book updates and covers
 * content it has never seen.
 * @returns {Promise<{uuid: string|null, granted: string[], offered: number}>}
 */
async function findAlwaysPreparedOverlap(classDoc, subclassDoc, level) {
  const granted = [];
  // Grants are followed into the features they grant, as dnd5e applies them: PHB 3.0.0 moved Divine
  // Smite off the Paladin class onto its granted "Paladin's Smite" feature, which carries the spell's
  // own always-prepared ItemGrant. Reading only the class's top-level advancement found nothing.
  const walk = async (doc, depth) => {
    for ( const adv of Object.values(doc.advancement?.byId ?? {}) ) {
      if ( adv.type !== "ItemGrant" ) continue;
      if ( Number(adv.level ?? 0) > level ) continue;
      const prepared = Number(adv.configuration?.spell?.prepared ?? 0) === 2;
      for ( const ref of Array.from(adv.configuration?.items ?? []) ) {
        const uuid = typeof ref === "string" ? ref : ref?.uuid;
        const item = uuid ? await fromUuid(uuid).catch(() => null) : null;
        if ( (item?.type === "spell") && prepared ) granted.push(uuid);
        else if ( item && (item.type !== "spell") && (depth < 3) ) await walk(item, depth + 1);
      }
    }
  };
  for ( const doc of [classDoc, subclassDoc].filter(Boolean) ) await walk(doc, 0);
  if ( !granted.length ) return { uuid: null, granted, offered: 0 };

  // Intersect with what the class itself offers, so the pick is one a player could really have made.
  //
  // By **identifier**, not uuid, and that distinction is the whole reason this case was worth
  // building. A world with the Player's Handbook module holds two copies of every spell: the grant
  // names `dnd5e.spells24`'s Cure Wounds while the class list offers the module's, so a uuid
  // intersection finds nothing even though the spell is plainly the same. That is exactly the
  // mismatch the module's own identity test had, and matching the other way here would have hidden it.
  //
  // The *pool's* uuid is returned rather than the grant's, because that is the copy a player picks —
  // which makes this case a cross-package duplicate, the shape that actually occurs.
  const spells = new SpellSource();
  const pool = await spells.forClassAtLevel(classDoc.uuid, 1, "class", { doc: classDoc })
    .catch(() => null);
  const rows = Object.values(pool?.byLevel ?? {}).flat();

  const grantedIdentifiers = new Set();
  for ( const uuid of granted ) {
    const doc = await fromUuid(uuid).catch(() => null);
    const identifier = doc?.system?.identifier;
    if ( identifier ) grantedIdentifiers.add(identifier);
  }
  const match = rows.find(row => grantedIdentifiers.has(row.identifier));
  return { uuid: match?.uuid ?? null, granted, offered: rows.length };
}

/* -------------------------------------------- */
/*  Sidekicks                                    */
/* -------------------------------------------- */

/**
 * Tasha's five sidekick classes must **not** be offered as player classes.
 *
 * They are the one part of `dnd-tashas-cauldron` the sweep deliberately cannot reach: a sidekick has
 * no subclasses, so a subclass-driven sweep has nothing to build, and there is nothing to build
 * anyway — the module's answer to a sidekick is to leave it out of the class grid entirely
 * (`source-index.mjs`'s `SIDEKICK_IDENTIFIERS`). So the whole test is a presence check on the index
 * the grid renders from, and it needs three parts to mean anything:
 *
 *  - the sidekicks are **installed**, or an empty class grid would pass;
 *  - none of them is offered;
 *  - the Artificer, which ships in the *same pack* and is a genuine player class, still is — the
 *    filter has to be exactly as wide as the five identifiers and no wider.
 *
 * This runs the real `SourceIndex.load()`, so it covers whichever route that takes in this world:
 * the dnd5e Compendium Browser's own fetch, or the direct pack scan it falls back to.
 * @returns {Promise<object>}
 */
export async function checkSidekicks() {
  const SIDEKICKS = ["expert", "warrior", "healer", "mage", "prodigy"];

  // What the world actually holds, read straight from the packs rather than through the index under
  // test — otherwise the filter would be marking its own homework.
  const installed = new Map();
  for ( const pack of game.packs.filter(p => p.documentName === "Item") ) {
    const index = await pack.getIndex({ fields: ["system.identifier"] });
    for ( const entry of index ) {
      if ( entry.type !== "class" ) continue;
      const id = entry.system?.identifier;
      if ( id && !installed.has(id) ) installed.set(id, { name: entry.name, uuid: entry.uuid });
    }
  }

  const index = new SourceIndex();
  await index.load();
  const offered = index.classes();
  const offeredIds = new Set(offered.map(c => c.identifier));

  const failures = [];
  const checks = [];

  for ( const id of SIDEKICKS ) {
    const inWorld = installed.get(id);
    const shown = offeredIds.has(id);
    checks.push({ identifier: id, installed: !!inWorld, offered: shown, name: inWorld?.name ?? null });
    if ( !inWorld ) failures.push(`sidekick "${id}" is not installed — this check proves nothing`);
    else if ( shown ) failures.push(`sidekick "${id}" (${inWorld.name}) is offered in the class grid`);
  }

  // The control: same pack, same publisher, genuinely playable.
  const artificer = offered.find(c => c.identifier === "artificer");
  checks.push({ identifier: "artificer", installed: installed.has("artificer"), offered: !!artificer,
    name: artificer?.name ?? null });
  if ( installed.has("artificer") && !artificer ) {
    failures.push(`"artificer" is installed but not offered — the sidekick filter is too wide`);
  }

  return {
    ok: !failures.length, failures, checks,
    classesOffered: offered.length,
    offered: offered.map(c => `${c.identifier} — ${c.name}`).sort()
  };
}

/* -------------------------------------------- */

/**
 * Isolate which `SourceIndex` warm call writes derived data back into a cached compendium
 * document's `_source` (see the `system.source.book` note in the README).
 *
 * Each call is tested against a *different* document in one page session, because the pollution is
 * sticky: once a document has been touched, a later call cannot be shown to be innocent. The
 * granted feature is checked too, since `advancementGroups` resolves the metadata of everything a
 * card grants and could pollute those rather than the card itself.
 */
export async function probeWarmCalls() {
  const { SourceIndex } = await import("/modules/sogrom-dnd5e-character-creator/scripts/data/source-index.mjs");
  const index = new SourceIndex();
  await index.load();

  const book = async uuid => (await fromUuid(uuid))?.toObject()?.system?.source?.book ?? null;
  const cases = [
    { call: "detail", uuid: "Compendium.dnd5e.classes24.Item.phbftrFighter000" },
    { call: "advancementGroups", uuid: "Compendium.dnd5e.classes24.Item.phbwzdWizard0000",
      granted: "Compendium.dnd5e.classes24.Item.phbwzdRitualAdep" },
    { call: "abilityScoreIncrease", uuid: "Compendium.dnd5e.origins24.Item.phbbgSage0000000" }
  ];

  const out = [];
  for ( const { call, uuid, granted } of cases ) {
    const before = await book(uuid);
    const grantedBefore = granted ? await book(granted) : null;
    await index[call](uuid, await fromUuid(uuid));
    const after = await book(uuid);
    const grantedAfter = granted ? await book(granted) : null;
    out.push({
      call, uuid, before, after, changed: before !== after,
      ...(granted ? { granted, grantedBefore, grantedAfter, grantedChanged: grantedBefore !== grantedAfter } : {})
    });
  }

  // All three on one untouched document, in the order `warmAll` uses them — in case the write
  // needs the memoised results of an earlier call.
  const combo = "Compendium.dnd5e.origins24.Item.phbspHuman000000";
  const comboBefore = await book(combo);
  const comboDoc = await fromUuid(combo);
  await index.detail(combo, comboDoc);
  await index.advancementGroups(combo, comboDoc);
  await index.abilityScoreIncrease(combo, comboDoc);
  out.push({ call: "all three, one doc", uuid: combo, before: comboBefore,
    after: await book(combo), changed: comboBefore !== await book(combo) });

  // The real thing, checked against a granted feature that nothing above has touched — the item
  // the original symptom was reported on.
  const target = "Compendium.dnd5e.classes24.Item.phbftrSecondWind";
  const warmBefore = await book(target);
  await index.warmAll();
  const warmAfter = await book(target);
  out.push({ call: "warmAll()", uuid: target, before: warmBefore, after: warmAfter,
    changed: warmBefore !== warmAfter });

  return out;
}

/**
 * Build a scenario both ways and return one item's raw source from each, side by side.
 *
 * `run` reports *normalised* differences, which is right for spotting them but useless for
 * chasing one down: the interesting question is usually "what does each side actually store for
 * this item, before any normalisation". This answers exactly that.
 * @param {string} scenarioId
 * @param {string} itemName     Case-insensitive substring of the item's name.
 */
export async function compareItem({ scenarioId, itemName, level = 20, incremental = false }) {
  // Sweep ids resolve too (`sweep:artificer/battle-smith`), because a sweep finding is exactly when
  // you want this: the report shows the normalised path, and the question is always what each side
  // actually stored underneath it. `incremental` has to be honoured for the same reason — a finding
  // that only exists in that mode cannot be explained by a build that does not reproduce it.
  const scenario = SCENARIOS.find(s => s.id === scenarioId)
    ?? (await getSweep(level, incremental)).scenarios.find(s => s.id === scenarioId);
  if ( !scenario ) throw new Error(`unknown scenario "${scenarioId}"`);
  await cleanup();

  // *Every* match, not the first: a duplicated item is exactly the kind of thing this is pointed at,
  // and returning one copy of two would hide the finding it was opened to explain.
  const pick = actor => actor.items
    .filter(i => i.name.toLowerCase().includes(itemName.toLowerCase()))
    .map(i => i.toObject());

  let native = null;
  let creator = null;
  try {
    const book = new AnswerBook({ overrides: scenario.answers ?? {}, generate: !!scenario.generate, asiFeats: !!scenario.asiFeats, origins: scenarioOrigins(scenario), prefer: scenario.prefer ?? null });
    // The same tolerance `runScenario` grants a generating scenario. Without it the resolver's first
    // pass — which legitimately offers a narrower pool than the settled one — throws, and this tool
    // cannot be pointed at the sweep findings it exists to explain.
    const unofferable = scenario.generate ? [] : null;
    native = await buildNative({ ...scenario, name: `${PREFIX}${scenario.name} [native]` }, { book });
    creator = await buildCreator(
      { ...scenario, name: `${PREFIX}${scenario.name} [creator]` }, { book, unofferable }
    );
    return { scenario: scenarioId, item: itemName, native: pick(native), creator: pick(creator) };
  } finally {
    const ids = [native?.id, creator?.id].filter(Boolean);
    if ( ids.length ) await Actor.implementation.deleteDocuments(ids, { render: false }).catch(() => {});
  }
}

/**
 * Build **only** the native reference and return every copy of one item, per level.
 *
 * The clean-room half of {@link compareItem}. Several findings come down to timing around writes the
 * system makes from un-awaited hooks — a Cast activity's cached spell being the current one — and the
 * question that decides whose they are is whether dnd5e still does it with this module absent. Run
 * this against the `playwright-clean` world, where it is not enabled, and nothing of ours is in the
 * room to perturb the answer.
 *
 * Reports at every level rather than only the last, because the interesting moment is the transition:
 * an item held at one level and gone at the next.
 * @param {object} options
 * @param {string} options.scenarioId
 * @param {string} options.itemName
 * @param {number} [options.level]
 * @param {boolean} [options.incremental]
 * @param {boolean} [options.render]   Open the finished character's sheet before tearing it down.
 *   The harness otherwise never renders anything — it builds with `render: false` and only reads
 *   data — so a problem that only surfaces when something *prepares an item for display* leaves no
 *   trace at all. A consumption target that cannot resolve is exactly that shape: the actor's stored
 *   data is identical either way, and the complaint only arrives when the sheet asks for it.
 */
/**
 * What `foundry.applications.instances` actually holds, and which of those `hooks.mjs`'s `closeAll`
 * would try to close.
 *
 * `closeAll` awaits `close({force: true})` on every registered ApplicationV2. That was written when
 * the registry held module windows; if Foundry v14 also registers the core UI singletons — sidebar,
 * chat, hotbar, scene navigation — then `closeAll` is closing the interface out from under itself,
 * and one of those closes not resolving is enough to hang the whole hooks suite with no server
 * traffic, which is the symptom. Reports the registry rather than assuming either way.
 */
/**
 * Which half of `SourceIndex.#resolveDetail` writes the derived book back into a cached document.
 *
 * `--probe-warm` narrows the writer to `detail()`, which does exactly two things to the document it
 * is handed: enriches its description with `relativeTo: doc`, and reads `system.source.value`. Those
 * need different fixes — an enrich that mutates is Foundry's, a read that mutates is dnd5e's
 * `SourceField` back-filling a placeholder on access — so they are run against separate untouched
 * documents here. The clone case tests the fix the README proposes.
 */
/**
 * Which *stage* of the real creator path pollutes, rather than which call does in isolation.
 *
 * `--probe-detail` proves `enrichHTML(relativeTo: cachedDoc)` can write the derived book, and the
 * clone stops it. But the base suite still reports the rows after that fix, and the polluted items
 * include granted features that `detail()` never touches — so isolation testing has found *a*
 * writer, not the one that matters. This walks the real sequence and reads the same three documents
 * after each stage: whichever stage flips them is the one to fix.
 */
/**
 * Where the `source.book` a built character stores actually comes from.
 *
 * `--probe-pollution` shows the compendium documents are *clean* by the time a build starts —
 * `warmAll`'s document load replaces the entries `SourceIndex.load()` polluted — yet the creator's
 * items still store "SRD 5.2" while native's store "". So the value is not being read from the
 * documents at build time. This reports, for the same scenario built both ways: the documents'
 * books at each stage, and every stored `_source.system.source.book` on each finished actor. If the
 * documents are clean and the creator's items are not, the creator is copying from something cached
 * while the documents *were* polluted, and the cache is the thing to fix.
 */
/**
 * What `native.mjs`'s `fillReplacementGrant` actually sees for the 2014 Ranger.
 *
 * It is reached (`probe-replacement` shows `dispatchesToDefault: true`, `hasReplacements: true`) and
 * computes the right `wanted`, yet native ends the build with none of the base features. That leaves
 * the DOM: either the flow renders no controls this selector matches, or it renders controls whose
 * `value`/`name` does not normalise to a uuid in `wanted`. Builds natively to `level` with the
 * recorder armed and returns one record per replacement flow driven.
 * @param {object} [options]
 * @param {string} [options.scenarioId]  Defaults to the 2014 Ranger sweep scenario.
 * @param {number} [options.level]
 */
export async function probeReplacementFlow({ scenarioId = "sweep:ranger/hunter", level = 3 } = {}) {
  const scenario = SCENARIOS.find(s => s.id === scenarioId)
    ?? (await getSweep(level, true)).scenarios.find(s => s.id === scenarioId);
  if ( !scenario ) throw new Error(`unknown scenario "${scenarioId}"`);
  await cleanup();

  globalThis.__replacementDiag = [];
  try {
    const book = new AnswerBook({ overrides: scenario.answers ?? {}, generate: !!scenario.generate });
    const actor = await buildNative({ ...scenario, name: `${PREFIX}replprobe [native]`, level }, { book });
    const granted = actor.items.map(i => i.name).sort();
    return { scenario: scenarioId, level, flows: globalThis.__replacementDiag, grantedItems: granted };
  } finally {
    delete globalThis.__replacementDiag;
    await cleanup();
  }
}

/**
 * Who writes `system.source.book` into a cached compendium document's `_source`, with a stack.
 *
 * Three rounds of narrowing by elimination each found *a* writer and none of them the one that
 * matters, so this stops inferring and traps the write itself: the target documents'
 * `_source.system.source.book` is replaced with an accessor that records a stack trace on every
 * write, and then the creator builds. Whatever appears in those traces is the call site, with no
 * reasoning in between.
 */
/**
 * Run the creator's full warm-up on its own, and time each phase.
 *
 * `--hooks` is the only suite that reaches `warmSources`, and it is the only suite that crashes the
 * renderer. Everything else — the sweep, the base suite, every probe — drives `LevelUpDriver`
 * directly and never pays for it. That makes `warmSources` the prime suspect, but it is also exactly
 * what a real player's creator does on open, so if it is pathological on 6.0.0 that matters well
 * beyond the harness. Isolated here so the answer is not entangled with the hooks suite's own work.
 */
/**
 * The smallest reproduction of the `source.book` write, in the shape a bug report can paste.
 *
 * Deliberately uses nothing from this module: one `fromUuid` read, one `CompendiumBrowser.fetch`,
 * one more read. If the second read differs from the first, dnd5e has written a derived value into
 * a cached document's `_source`.
 */
/**
 * Does the `source.book` write depend on whether the document was already cached?
 *
 * The UI reproduction failed where the console one succeeded, and the difference was load order.
 * `CompendiumBrowser.fetch` prepares the *index entry*; a document only shares that object if it was
 * already in the client cache. Loading it fresh afterwards builds `_source` from server data and
 * never sees the derivation. Tested here as two orderings against two different documents in one
 * page, so neither can contaminate the other.
 */
/**
 * Does the **intercept** path apply Tasha's replacement grants on a real level-up?
 *
 * The sweep proves the *creation* path does, and it proves the native flow does not (upstream
 * premium-content#1738). Neither covers the third case a player actually hits: levelling an existing
 * 2014 class, where `intercept.mjs` claims the native manager via `preAdvancementManagerRender` and
 * hands it to `LevelUpDriver`. That claim runs through `canDrive` → `isStepSupported` → `baseType`,
 * so it *should* hold — but that is inference, and the README's own rule is to measure.
 *
 * Builds a 2014 Ranger at level 1, then levels it to 3 through `triggerLevelUp`, and reports the
 * features that landed. Tasha's must be **enabled** for this to mean anything: with it disabled the
 * class carries plain `ItemGrant`s and the test passes trivially.
 * @param {object} [options]
 * @param {number} [options.to]   Target level.
 */
export async function probeInterceptLevelUp({ to = 3 } = {}) {
  const { triggerLevelUp } = await import(
    "/modules/sogrom-dnd5e-character-creator/scripts/levelup/intercept.mjs");
  const { ScenarioChoiceProvider } = await import(`./provider.mjs${BUST}`);

  const scenario = (await getSweep(to, true)).scenarios
    .find(s => s.id === "sweep:ranger/hunter-dnd5e-subclasses");
  if ( !scenario ) throw new Error("2014 Ranger sweep scenario not found");
  await cleanup();

  const tashas = game.modules.get("dnd-tashas-cauldron")?.active ?? false;
  let actor = null;
  try {
    // Level 1 only, built by the creator — the starting point a player would have.
    const book = new AnswerBook({ overrides: scenario.answers ?? {}, generate: true });
    // `targetLevel`, not `level` — the sweep scenario carries the former, and passing the latter is
    // silently ignored, building straight to the sweep's level and making the loop below a no-op
    // that reads as a pass. Twice now. The tell is `trace[0].levelBefore` being the target level.
    actor = await buildCreator({ ...scenario, name: `${PREFIX}intercept [creator]`, targetLevel: 1 },
      { book, unofferable: [] });
    const atOne = actor.items.map(i => i.name).sort();

    // Now the path under test: the real intercept, as the sheet's level-up would reach it.
    // Each iteration is traced — a silent no-op here previously read as a pass.
    const trace = [];
    for ( let lvl = 2; lvl <= to; lvl++ ) {
      const step = { want: lvl, levelBefore: actor.system?.details?.level ?? null };
      try {
        // The creator saves a draft as it builds; `launchCreator` is not involved here, but clearing
        // it costs nothing and keeps the state comparable with the hooks suite.
        await game.user?.unsetFlag("sogrom-dnd5e-character-creator", "creatorDraft").catch(() => {});
        await triggerLevelUp(actor);
        await new Promise(r => setTimeout(r, 2000));
        const shell = [...(foundry.applications.instances?.values() ?? [])]
          .find(a => a.constructor?.name === "LevelUpShell");
        step.shellFound = !!shell;
        if ( shell ) {
          step.driverPresent = !!shell.state?.driver;
          step.canDrive = shell.state?.driver?.constructor?.name ?? null;
          await shell.state.driver.autoResolve(new ScenarioChoiceProvider(new AnswerBook({ generate: true })));
          step.afterResolve = actor.system?.details?.level ?? null;
          await shell._finish();
          await new Promise(r => setTimeout(r, 1500));
        }
      } catch ( err ) {
        step.error = `${err.name}: ${err.message}`;
      }
      step.levelAfter = actor.system?.details?.level ?? null;
      trace.push(step);
    }
    globalThis.__interceptTrace = trace;

    const after = actor.items.map(i => i.name).sort();
    const wanted = ["Favored Enemy", "Natural Explorer", "Ranger Archetype", "Primeval Awareness"];
    return {
      tashasEnabled: tashas,
      level: actor.system?.details?.level ?? null,
      atLevelOne: atOne,
      afterLevelUp: after,
      trace: globalThis.__interceptTrace ?? [],
      replacementFeatures: Object.fromEntries(wanted.map(n => [n, after.includes(n)]))
    };
  } finally {
    await cleanup();
  }
}

/**
 * A spell `ItemChoice` restricted to "available" slot levels, rendered by the real level-up choices
 * step — the Arcana Unleashed Savant features.
 *
 * The sweep cannot see these. `AnswerBook#isDeferred` treats every spell-type choice as the creator's
 * feat-spells step's business, so both builds apply nothing and agree — which is how the Savant pick
 * being silently skipped (its option list came back empty and the block counted as complete) went
 * unnoticed. This builds a Savant Wizard to level 1 through the creator, levels it with the real
 * `LevelUpShell`, and reports what the choices step actually offers at each level, then takes the
 * first `count` options and checks the spells landed.
 * @param {object} [options]
 * @param {string} [options.match]   Substring of the sweep scenario id to use.
 * @param {number} [options.to]      Level to climb to.
 */
export async function probeSpellChoice({ match = "conjur", to = 5, jump = false } = {}) {
  const { LevelUpDriver } = await import(
    "/modules/sogrom-dnd5e-character-creator/scripts/levelup/manager-driver.mjs");
  const { choicesStep } = await import(
    "/modules/sogrom-dnd5e-character-creator/scripts/levelup/steps/choices-step.mjs");
  const { ScenarioChoiceProvider } = await import(`./provider.mjs${BUST}`);

  const scenario = (await getSweep(to, true)).scenarios.find(s => s.id.startsWith("sweep:wizard/") && s.id.includes(match));
  if ( !scenario ) throw new Error(`no wizard sweep scenario matches "${match}"`);
  await cleanup();

  let actor = null;
  try {
    const book = new AnswerBook({ overrides: scenario.answers ?? {}, generate: true, origins: scenarioOrigins(scenario) });
    actor = await buildCreator({ ...scenario, name: `${PREFIX}spell-choice [creator]`, targetLevel: 1 },
      { book, unofferable: [] });

    // Driven the way the creator adapter levels a character (`creator.mjs#resolveWith`), not through
    // `LevelUpShell#_finish`: that returns silently unless every step is complete, and a Wizard's own
    // spell-learning step is not one this probe fills. The choices step is still the real one.
    const spells = new SpellSource();
    const trace = [];
    // `jump` takes 1→`to` in one manager, as the builder does: the driver's clone is then already at
    // the target level when the level-3 pick is rendered, which is what the slot-level cap is for.
    const stride = jump ? (to - 1) : 1;
    for ( let lvl = 1 + stride; lvl <= to; lvl += stride ) {
      const step = { want: lvl, levelBefore: actor.system?.details?.level ?? null, spellChoices: [] };
      try {
        const classItem = actor.items.find(i => i.type === "class");
        const manager = dnd5e.applications.advancement.AdvancementManager.forLevelChange(actor, classItem.id, stride);
        manager._sogromLevelUp = true;
        const driver = new LevelUpDriver(manager);
        await driver.prepare();
        // Everything but the spell choices, from the book (the subclass pick included).
        const records = [...driver.hpSteps, ...driver.subclassSteps, ...driver.asiSteps, ...driver.traitSteps,
          ...driver.choiceSteps, ...driver.grantSteps];
        for ( const rec of records ) await book.answer(rec.advancement, rec.level, { asker: "creator" });
        await driver.autoResolve(new ScenarioChoiceProvider(book));
        for ( const rec of driver.choiceSteps ) await book.answer(rec.advancement, rec.level, { asker: "creator" });

        const ctx = { state: { choiceSteps: driver.choiceSteps, driver }, driver, spells };
        for ( const record of ctx.state.choiceSteps.filter(r => r.advancement?.configuration?.type === "spell") ) {
          const screen = record.screenLevel ?? record.level;
          const blocks = await choicesStep.sectionsAt(ctx, screen) ?? [];
          const section = blocks.flatMap(b => b.sections).find(s => s.index === ctx.state.choiceSteps.indexOf(record));
          const st = ctx.driver.choiceState(record);
          const entry = {
            title: record.advancement.name, level: record.level, restriction: record.advancement.configuration.restriction?.level,
            max: st.max, offered: section?.options?.length ?? 0, exhausted: !!record.exhausted,
            spellLevels: [...new Set(await Promise.all((section?.options ?? []).map(async o => (await fromUuid(o.uuid))?.system?.level)))].sort(),
            // What the data restricts to, and what was actually offered — equal once #1748 is fixed.
            restrictedSchools: [...(record.advancement.configuration.restriction?.school ?? [])],
            offeredSchools: [...new Set(await Promise.all((section?.options ?? []).map(async o => (await fromUuid(o.uuid))?.system?.school)))].sort()
          };
          for ( const o of (section?.options ?? []).filter(o => !o.owned && !o.disabled).slice(0, st.max - st.current) ) {
            await ctx.driver.toggleChoice(record, o.uuid);
          }
          entry.pickedAfter = ctx.driver.choiceState(record).current;
          step.spellChoices.push(entry);
        }
        await driver.commit();
        await new Promise(r => setTimeout(r, 500));
      } catch ( err ) {
        step.error = `${err.name}: ${err.message}`;
      }
      step.levelAfter = actor.system?.details?.level ?? null;
      trace.push(step);
    }
    return {
      scenario: scenario.id,
      level: actor.system?.details?.level ?? null,
      wizardSpells: actor.itemTypes.spell.map(s => `${s.name} (${s.system.level})`).sort(),
      trace
    };
  } finally {
    await cleanup();
  }
}

/**
 * Render the Magic Items step the way the level-up wizard does, and report what it produced — or the
 * error that stopped it.
 *
 * The step moved from the creation rail to the end of a creation climb, and the wizard reports a
 * failure to render as "the level-up could not be prepared", which says nothing about the cause. This
 * calls the step directly against a stand-in for the state a climb carries, so an exception surfaces
 * with its stack instead.
 * @param {object} [options]
 * @param {number} [options.level]   The level the character was created at.
 */
/**
 * Import an actor export into a fresh actor exactly as "Import Data" does (`importFromJSON`), and
 * report what fails: the import's own error, then each embedded item and effect validated alone so
 * the culprit is named. The actor is deleted afterwards.
 * @param {{json: string}} options
 */
export async function probeImportActor({ json }) {
  const data = JSON.parse(json);
  const out = { name: data.name, import: null, items: [], effects: [], warnings: [] };
  const origWarn = ui.notifications.warn.bind(ui.notifications);
  const origErr = ui.notifications.error.bind(ui.notifications);
  ui.notifications.warn = (m, o) => { out.warnings.push(`warn: ${m}`); return origWarn(m, o); };
  ui.notifications.error = (m, o) => { out.warnings.push(`error: ${m}`); return origErr(m, o); };
  let actor = null;
  try {
    actor = await Actor.implementation.create({ name: `${PREFIX}import probe`, type: data.type ?? "character" });
    try {
      await actor.importFromJSON(json);
      out.import = { ok: true, name: actor.name, items: actor.items.size,
        classes: Object.values(actor.classes ?? {}).map(c => `${c.name} ${c.system.levels}`) };
    } catch ( err ) {
      out.import = { ok: false, error: String(err?.message ?? err).slice(0, 3000) };
    }
    // Each embedded document on its own, so a failure names the item.
    for ( const item of data.items ?? [] ) {
      try { new Item.implementation(item, { strict: true }); } catch ( err ) {
        out.items.push({ name: item.name, type: item.type, _id: item._id, error: String(err?.message ?? err).slice(0, 1500) });
      }
      for ( const eff of item.effects ?? [] ) {
        try { new CONFIG.ActiveEffect.documentClass(eff, { strict: true }); } catch ( err ) {
          out.effects.push({ on: item.name, name: eff.name, _id: eff._id, error: String(err?.message ?? err).slice(0, 800) });
        }
      }
    }
    for ( const eff of data.effects ?? [] ) {
      try { new CONFIG.ActiveEffect.documentClass(eff, { strict: true }); } catch ( err ) {
        out.effects.push({ on: "(actor)", name: eff.name, _id: eff._id, error: String(err?.message ?? err).slice(0, 800) });
      }
    }
  } finally {
    ui.notifications.warn = origWarn;
    ui.notifications.error = origErr;
    await actor?.delete().catch(() => {});
  }
  return out;
}

/**
 * The level-up Spells step's cantrip plan for every kept actor whose name matches — read-only.
 * Written for PHB 3.0.0's Arcane Trickster, whose cantrips moved onto a "Choose Cantrips" choice
 * on its Spellcasting feature: `addCantrips` should be 0 once that choice is honoured, where the
 * fallback table alone would offer the same cantrips again. Build the actor first with
 * `--sweep --only arcane-trickster --keep`.
 */
export async function probeCantripPlan({ match = "Arcane Trickster" } = {}) {
  const MODULE = "/modules/sogrom-dnd5e-character-creator/scripts";
  const { computeSpellPlan } = await import(`${MODULE}/levelup/steps/lvl-spells-step.mjs${BUST}`);
  const out = [];
  for ( const actor of game.actors.filter(a => a.name.includes(match)) ) {
    for ( const cls of actor.items.filter(i => i.type === "class") ) {
      const plan = computeSpellPlan(actor, cls);
      out.push({
        actor: actor.name, class: cls.name, level: cls.system.levels,
        sourceTag: plan.sourceTag, addCantrips: plan.addCantrips, cantripTarget: plan.cantripTarget,
        cantrips: actor.items.filter(i => (i.type === "spell") && !i.system.level)
          .map(i => `${i.name} [${i.system.sourceItem || "untagged"}]`)
      });
    }
  }
  return out;
}

export async function probeMagicShopStep({ level = 5 } = {}) {
  const MODULE = "/modules/sogrom-dnd5e-character-creator/scripts";
  const { lvlMagicShopStep } = await import(`${MODULE}/levelup/steps/lvl-magic-shop-step.mjs`);
  const { magicShopConfig, magicShopTier, magicShopSource } = await import(`${MODULE}/data/magic-shop-source.mjs`);
  const { buildSteps } = await import(`${MODULE}/levelup/registry.mjs`);

  const config = magicShopConfig();
  const creationState = { targetLevel: level, magicShop: { d10: null, picks: {} } };
  const out = {
    inventory: config.inventory.length,
    tier: !!magicShopTier(creationState, config),
    applicable: null, railIds: null, context: null, error: null
  };

  // A stand-in for the climb's state: enough for the step and for `buildSteps` to place it.
  const actor = game.actors.find(a => a.type === "character") ?? null;
  const state = {
    creationState,
    driver: { clone: actor },
    needsClassChoice: false,
    gainedLevels: () => [level],
    hasSpellStep: () => false,
    isMulticlassed: false,
    emberCreation: false,
    classItem: null
  };

  try {
    out.applicable = lvlMagicShopStep.applicable(state);
    out.railIds = buildSteps(state).map(s => s.id);
    // Two passes: the first kicks off the lazy stock load, the second renders the shelf itself.
    await lvlMagicShopStep.context({ state, app: null });
    if ( !magicShopSource.peek(config.inventory.filter(e => !e.hidden)) ) {
      await magicShopSource.load(config.inventory.filter(e => !e.hidden));
    }
    const ctx = await lvlMagicShopStep.context({ state, app: null });
    out.context = {
      keys: Object.keys(ctx).sort(),
      unavailable: !!ctx.unavailable,
      loading: !!ctx.loading,
      noItems: !!ctx.noItems,
      stockEmpty: !!ctx.stockEmpty,
      count: ctx.count ?? null,
      groups: ctx.groups?.length ?? 0,
      warned: (ctx.groups ?? []).flatMap(g => g.cards).filter(c => c.warningLabel).length,
      sample: (ctx.groups ?? []).flatMap(g => g.cards).slice(0, 5)
        .map(c => `${c.name} [${c.rarityLabel}]${c.warningLabel ? ` ⚠ ${c.warningLabel}` : ""}`)
    };
  } catch ( err ) {
    out.error = `${err.name}: ${err.message}\n${err.stack ?? ""}`.slice(0, 2000);
  }
  return out;
}

/**
 * Drive the real creation climb to its Magic Items step and watch what the window does.
 *
 * `probeMagicShopStep` calls the step on its own; this goes through `launchLevelUpTo` and the real
 * `LevelUpShell`, answers the level screens from the book, navigates to the shop and waits for the
 * lazy stock load — recording, at each point, whether the window is still open, which step it is on,
 * how many shelf rows the DOM holds, and any error or rejection raised meanwhile.
 * @param {object} [options]
 * @param {string} [options.match]  Substring of the sweep scenario id for the class to build.
 * @param {number} [options.to]     Starting level to climb to.
 */
export async function probeMagicShopClimb({ match = "fighter/champion", to = 5 } = {}) {
  const MODULE = "/modules/sogrom-dnd5e-character-creator/scripts";
  const { launchLevelUpTo } = await import(`${MODULE}/levelup/intercept.mjs`);
  const { CreatorState } = await import(`${MODULE}/state/creator-state.mjs`);
  const { ScenarioChoiceProvider } = await import(`./provider.mjs${BUST}`);

  const scenario = (await getSweep(to, true)).scenarios.find(s => s.id.includes(match));
  if ( !scenario ) throw new Error(`no sweep scenario matches "${match}"`);
  await cleanup();

  const errors = [];
  const onError = ev => errors.push(`error: ${ev.message ?? ev.error?.message}`);
  const onRejection = ev => errors.push(`rejection: ${ev.reason?.message ?? ev.reason}`);
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onRejection);
  const origLog = console.error;
  console.error = (...args) => { errors.push(`console.error: ${args.map(a => a?.message ?? String(a)).join(" ").slice(0, 300)}`); origLog(...args); };
  // Who closes the window, and whether building its context throws — the two ways it can vanish
  // without the console saying anything.
  const { LevelUpShell } = await import(`${MODULE}/levelup/levelup-shell.mjs`);
  const origClose = LevelUpShell.prototype.close;
  const origPrepare = LevelUpShell.prototype._prepareContext;
  const origRenderHTML = LevelUpShell.prototype._renderHTML;
  const stackOf = e => String(e?.stack ?? "").split("\n").slice(0, 8).map(s => s.trim()).join(" | ");
  LevelUpShell.prototype.close = function(options) {
    errors.push(`close(${JSON.stringify(options ?? {})}) from: ${stackOf(new Error())}`);
    return origClose.call(this, options);
  };
  LevelUpShell.prototype._prepareContext = async function(...args) {
    try { return await origPrepare.apply(this, args); } catch ( err ) {
      errors.push(`_prepareContext threw ${err?.name}: ${err?.message} :: ${stackOf(err)}`);
      throw err;
    }
  };
  LevelUpShell.prototype._renderHTML = async function(...args) {
    try { return await origRenderHTML.apply(this, args); } catch ( err ) {
      errors.push(`_renderHTML threw ${err?.name}: ${err?.message} :: ${stackOf(err)}`);
      throw err;
    }
  };

  const trace = [];
  const findShell = () => [...(foundry.applications.instances?.values() ?? [])]
    .find(a => a.constructor?.name === "LevelUpShell") ?? null;
  const snap = (label, shell) => trace.push({
    label,
    open: !!shell?.rendered,
    step: shell?._activeStep?.id ?? null,
    stepIndex: shell?._stepIndex ?? null,
    stepCount: shell?._stepCount ?? null,
    rows: shell?.element?.querySelectorAll(".creator-store-row").length ?? 0,
    loadingText: shell?.element?.querySelector("[data-magic-progress]")?.textContent ?? null,
    errors: errors.length,
    // Everything open, in case the window is there under another name.
    apps: [...(foundry.applications.instances?.values() ?? [])].map(a => `${a.constructor?.name}#${a.id}:${a.rendered ? "open" : "closed"}`),
    levelupDom: !!document.querySelector('[id^="sogrom-levelup"]'),
    notifications: (ui.notifications?.queue ?? []).map(n => n.message ?? String(n)).slice(-3)
  });

  let actor = null;
  try {
    const book = new AnswerBook({ overrides: scenario.answers ?? {}, generate: true, origins: scenarioOrigins(scenario) });
    actor = await buildCreator({ ...scenario, name: `${PREFIX}magic-climb [creator]`, targetLevel: 1 },
      { book, unofferable: [] });

    const creationState = new CreatorState();
    creationState.targetLevel = to;
    const launched = await launchLevelUpTo(actor, to, { creationState });
    await new Promise(r => setTimeout(r, 2500));
    let shell = findShell();
    snap(`launched=${launched}`, shell);
    if ( !shell ) return { scenario: scenario.id, trace, errors };

    await shell.state.driver.autoResolve(new ScenarioChoiceProvider(book));
    await shell.render();
    await new Promise(r => setTimeout(r, 800));
    snap("after autoResolve", shell);

    // Walk forward with the real Next, step by step, until the shop or the end.
    for ( let i = 0; i < 12; i++ ) {
      shell = findShell();
      if ( !shell?.rendered || (shell._activeStep?.id === "magicShop") ) break;
      shell._navNext();
      await new Promise(r => setTimeout(r, 1200));
      snap(`after next #${i + 1}`, findShell());
    }

    // Let the lazy stock load land and the step re-render itself.
    for ( let i = 0; i < 10; i++ ) {
      await new Promise(r => setTimeout(r, 1500));
      shell = findShell();
      snap(`waiting #${i + 1}`, shell);
      if ( !shell?.rendered || shell.element?.querySelector(".creator-store-row") ) break;
    }

    // One add, the first real interaction.
    shell = findShell();
    const add = shell?.element?.querySelector("[data-step-action='magic-add']:not([disabled])");
    if ( add ) {
      add.click();
      await new Promise(r => setTimeout(r, 1500));
      snap("after one add", findShell());
    }
    return { scenario: scenario.id, trace, errors };
  } finally {
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onRejection);
    console.error = origLog;
    LevelUpShell.prototype.close = origClose;
    LevelUpShell.prototype._prepareContext = origPrepare;
    LevelUpShell.prototype._renderHTML = origRenderHTML;
    try { await findShell()?.close({ force: true }); } catch { /* already gone */ }
    await cleanup();
  }
}

export async function probeBookOrdering() {
  const pack = game.packs.get("dnd5e.classes");
  if ( !pack ) throw new Error("dnd5e.classes pack not found");
  const index = await pack.getIndex();
  const ids = [...index].filter(e => e.type === "class").slice(0, 2).map(e => e._id);
  if ( ids.length < 2 ) throw new Error("need two class entries");
  const [idA, idB] = ids;
  const uuidA = `Compendium.dnd5e.classes.Item.${idA}`;
  const uuidB = `Compendium.dnd5e.classes.Item.${idB}`;
  const read = async uuid => (await fromUuid(uuid))?.toObject()?.system?.source?.book ?? null;
  const fetchClasses = () => dnd5e.applications.CompendiumBrowser.fetch(Item, {
    types: new Set(["class"]), indexFields: new Set(["system.source"])
  });

  // Order B — fetch first, then load the document for the very first time.
  await fetchClasses();
  const bAfterFetchFirst = await read(uuidB);

  // Order A — load (and therefore cache) the document, then fetch.
  const aBefore = await read(uuidA);
  await fetchClasses();
  const aAfter = await read(uuidA);

  return {
    orderB_fetchThenLoad: { uuid: uuidB, book: bAfterFetchFirst, polluted: !!bAfterFetchFirst },
    orderA_loadThenFetch: { uuid: uuidA, before: aBefore, after: aAfter, polluted: aBefore !== aAfter }
  };
}

export async function probeMinimalBookRepro() {
  const uuid = "Compendium.dnd5e.classes24.Item.phbftrFighter000";
  const read = async () => (await fromUuid(uuid))?.toObject()?.system?.source?.book ?? null;

  const before = await read();
  await dnd5e.applications.CompendiumBrowser.fetch(Item, {
    types: new Set(["class"]),
    indexFields: new Set(["system.source"])
  });
  const after = await read();
  return { uuid, before, after, changed: before !== after };
}

export async function probeWarm() {
  const t0 = performance.now();
  const marks = [];
  const mark = label => marks.push({ label, ms: Math.round(performance.now() - t0),
    heapMB: performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null });

  mark("start");
  const { warmSources, invalidateSources } = await import(
    "/modules/sogrom-dnd5e-character-creator/scripts/data/source-cache.mjs");
  mark("imported source-cache");
  try {
    invalidateSources?.();
    mark("invalidated");
  } catch { /* not exported on this build */ }

  await warmSources();
  mark("warmSources resolved");

  return { totalMs: Math.round(performance.now() - t0), marks };
}

export async function probeBookWriter() {
  const targets = {
    Fighter: "Compendium.dnd5e.classes24.Item.phbftrFighter000",
    SecondWind: "Compendium.dnd5e.classes24.Item.phbftrSecondWind",
    Resourceful: "Compendium.dnd5e.origins24.Item.phbsptResourcefu"
  };
  const writes = [];
  const armed = [];

  for ( const [label, uuid] of Object.entries(targets) ) {
    const doc = await fromUuid(uuid);
    const src = doc?._source?.system?.source;
    if ( !src ) { writes.push({ label, error: "no _source.system.source" }); continue; }
    let held = src.book;
    try {
      Object.defineProperty(src, "book", {
        configurable: true, enumerable: true,
        get: () => held,
        set(v) {
          if ( v !== held ) {
            writes.push({ label, from: held, to: v, stack: (new Error().stack ?? "").split("\n").slice(1, 9).join("\n") });
          }
          held = v;
        }
      });
      armed.push(label);
    } catch ( err ) {
      writes.push({ label, error: `could not arm: ${err.message}` });
    }
  }

  const scenario = SCENARIOS.find(s => s.id === "human-fighter-sage");
  await cleanup();
  try {
    const book = new AnswerBook({ overrides: scenario.answers ?? {} });
    await buildCreator({ ...scenario, name: `${PREFIX}bookwriter [creator]` }, { book, unofferable: [] });
  } finally {
    await cleanup();
  }
  return { armed, writeCount: writes.length, writes: writes.slice(0, 12) };
}

export async function probeBuildBooks() {
  const targets = {
    Human: "Compendium.dnd5e.origins24.Item.phbspHuman000000",
    Fighter: "Compendium.dnd5e.classes24.Item.phbftrFighter000",
    SecondWind: "Compendium.dnd5e.classes24.Item.phbftrSecondWind"
  };
  const read = async () => {
    const out = {};
    for ( const [k, uuid] of Object.entries(targets) ) {
      out[k] = (await fromUuid(uuid))?.toObject()?.system?.source?.book ?? null;
    }
    return out;
  };
  const books = actor => actor.items
    .map(i => ({ name: i.name, book: i._source?.system?.source?.book ?? null }))
    .filter(i => i.book);

  const scenario = SCENARIOS.find(s => s.id === "human-fighter-sage");
  if ( !scenario ) throw new Error("human-fighter-sage scenario missing");
  await cleanup();

  const stages = [{ step: "before any build", docs: await read() }];
  try {
    const nBook = new AnswerBook({ overrides: scenario.answers ?? {} });
    const native = await buildNative({ ...scenario, name: `${PREFIX}bookprobe [native]` }, { book: nBook });
    stages.push({ step: "after native build", docs: await read(), itemsWithBook: books(native) });

    const cBook = new AnswerBook({ overrides: scenario.answers ?? {} });
    const creator = await buildCreator({ ...scenario, name: `${PREFIX}bookprobe [creator]` },
      { book: cBook, unofferable: [] });
    stages.push({ step: "after creator build", docs: await read(), itemsWithBook: books(creator) });
  } finally {
    await cleanup();
  }
  return stages;
}

export async function probeBuildPollution() {
  const targets = {
    "Human (card)": "Compendium.dnd5e.origins24.Item.phbspHuman000000",
    "Fighter (card)": "Compendium.dnd5e.classes24.Item.phbftrFighter000",
    "Second Wind (granted)": "Compendium.dnd5e.classes24.Item.phbftrSecondWind",
    "Resourceful (granted)": "Compendium.dnd5e.origins24.Item.phbsptResourcefu"
  };
  const read = async () => {
    const out = {};
    for ( const [label, uuid] of Object.entries(targets) ) {
      out[label] = (await fromUuid(uuid))?.toObject()?.system?.source?.book ?? null;
    }
    return out;
  };

  const steps = [{ step: "start (nothing touched)", books: await read() }];
  const index = new SourceIndex();
  await index.load();
  steps.push({ step: "after SourceIndex.load()", books: await read() });
  await index.warmAll();
  steps.push({ step: "after warmAll()", books: await read() });
  return steps;
}

export async function probeDetailWriter() {
  const book = async uuid => (await fromUuid(uuid))?.toObject()?.system?.source?.book ?? null;
  const out = [];

  const run = async (label, uuid, fn) => {
    const before = await book(uuid);
    try { await fn(await fromUuid(uuid)); } catch ( err ) { out.push({ label, uuid, error: String(err) }); return; }
    const after = await book(uuid);
    out.push({ label, uuid, before, after, changed: before !== after });
  };

  await run("enrichHTML(relativeTo: doc)", "Compendium.dnd5e.classes24.Item.phbbrbBarbarian0", async doc => {
    await foundry.applications.ux.TextEditor.implementation.enrichHTML(
      doc.system?.description?.value ?? "", { relativeTo: doc, secrets: false });
  });

  await run("read system.source.value", "Compendium.dnd5e.classes24.Item.phbbrdBard000000", async doc => {
    void doc.system?.source?.value;
  });

  // The proposed fix: enrich against a clone so the cached instance is never the thing prepared.
  // Reports the clone's own uuid too — `relativeTo` resolves relative links against it, so a clone
  // that has lost its identity would fix the pollution by breaking the enrichment.
  const cloneUuid = "Compendium.dnd5e.classes24.Item.phbrgrRanger0000";
  {
    const before = await book(cloneUuid);
    const doc = await fromUuid(cloneUuid);
    let clonedUuid = null;
    if ( doc ) {
      const copy = doc.clone({}, { keepId: true });
      clonedUuid = copy?.uuid ?? null;
      await foundry.applications.ux.TextEditor.implementation.enrichHTML(
        copy.system?.description?.value ?? "", { relativeTo: copy, secrets: false });
    }
    out.push({ label: "enrich against a clone", uuid: cloneUuid, before, after: await book(cloneUuid),
      changed: before !== await book(cloneUuid), clonedUuid, originalUuid: doc?.uuid ?? null });
  }

  await run("toObject() only (control)", "Compendium.dnd5e.classes24.Item.phbdrdDruid00000", async doc => {
    void doc.toObject();
  });

  return out;
}

export async function probeOpenApps() {
  const instances = [...(foundry.applications.instances?.entries() ?? [])].map(([id, app]) => ({
    id,
    ctor: app?.constructor?.name ?? null,
    rendered: app?.rendered ?? null,
    hasClose: typeof app?.close === "function",
    // The core singletons hang off `ui`; anything found there is interface, not a module window.
    isCoreUi: Object.entries(ui).some(([, v]) => v === app)
  }));
  const uiKeys = Object.entries(ui)
    .filter(([, v]) => v && (typeof v === "object"))
    .map(([k, v]) => ({ key: k, ctor: v?.constructor?.name ?? null,
      inInstances: [...(foundry.applications.instances?.values() ?? [])].includes(v) }));

  return {
    instanceCount: instances.length,
    coreUiInInstances: instances.filter(i => i.isCoreUi).length,
    instances,
    ui: uiKeys
  };
}

export async function probeReplacement(uuid) {
  const item = await fromUuid(uuid);
  if ( !item ) throw new Error(`no item at ${uuid}`);

  const named = ["HitPoints", "Size", "Trait", "ItemChoice", "ItemGrant",
    "AbilityScoreImprovement", "Subclass"];
  const out = [];
  for ( const adv of item.system.advancement ?? [] ) {
    const replacements = adv.configuration?.replacements;
    const hasReplacements = replacements && !foundry.utils.isEmpty(replacements);
    if ( (adv.type !== "ItemGrant") && !hasReplacements ) continue;
    out.push({
      id: adv.id,
      type: adv.type,
      ctor: adv.constructor?.name ?? null,
      // Whether `native.mjs`'s `switch (adv.type)` sends this to a named case rather than to
      // `default`, which is the only branch that drives a replacement grant.
      dispatchesToDefault: !named.includes(adv.type),
      level: adv.level ?? adv.levels ?? null,
      hasReplacements: !!hasReplacements,
      replacements: hasReplacements ? replacements : null,
      items: Array.from(adv.configuration?.items ?? [])
        .map(i => (typeof i === "string") ? { uuid: i } : { uuid: i.uuid, optional: i.optional })
    });
  }
  return { uuid, name: item.name, advancements: out };
}

export async function probeNative({
  scenarioId, itemName, level = 20, incremental = true, render = false
}) {
  const scenario = SCENARIOS.find(s => s.id === scenarioId)
    ?? (await getSweep(level, incremental)).scenarios.find(s => s.id === scenarioId);
  if ( !scenario ) throw new Error(`unknown scenario "${scenarioId}"`);
  await cleanup();

  const wanted = itemName.toLowerCase();
  const byLevel = [];
  let actor = null;
  try {
    const book = new AnswerBook({ overrides: scenario.answers ?? {}, generate: !!scenario.generate, asiFeats: !!scenario.asiFeats, origins: scenarioOrigins(scenario), prefer: scenario.prefer ?? null });
    actor = await buildNative({ ...scenario, name: `${PREFIX}${scenario.name} [native]` }, {
      book,
      onLevel: (lvl, a) => {
        const copies = a.items.filter(i => i.name.toLowerCase().includes(wanted)).map(i => ({
          prepared: i.system?.prepared ?? null,
          cachedFor: i.flags?.dnd5e?.cachedFor ?? null,
          advancementOrigin: i.flags?.dnd5e?.advancementOrigin ?? null
        }));
        byLevel.push({ level: lvl, count: copies.length, copies });
      }
    });
    if ( render && actor ) {
      await actor.sheet.render(true);
      await new Promise(resolve => setTimeout(resolve, 1500));
      await actor.sheet.close();
    }
    return { scenario: scenarioId, item: itemName, world: game.world.id, incremental, rendered: render, byLevel };
  } finally {
    if ( actor?.id ) await Actor.implementation.deleteDocuments([actor.id], { render: false }).catch(() => {});
  }
}

/**
 * Probe where a derived field first appears in an item's data, for chasing prepared values that
 * end up persisted as source. Reports the same two fields (`system.source.book`, the enchantment
 * `riders` flag) at each hop a build takes them through:
 *
 *   `_source`            what the pack actually stores
 *   `toObject()`         what the creator stages an origin item from
 *   `createItemData()`   what an ItemGrant advancement grants a feature from
 *   clone round-trip     what survives `clone.updateSource(...)` → `clone.toObject()`
 *
 * The first hop where the value turns up is the one that introduced it.
 * @param {string} uuid
 */
export async function probeSource(arg) {
  const uuid = (typeof arg === "string") ? arg : arg.uuid;
  const warm = (typeof arg === "object") && arg.warm;

  const read = data => ({
    book: data?.system?.source?.book ?? null,
    riders: data?.flags?.dnd5e?.riders ?? null
  });

  // Optionally run the creator's own index warm first. It resolves every origin document and the
  // metadata of everything they grant, which is the most likely way a *prepared* value could end
  // up in the cached compendium document that later builds stage from — and it would explain why
  // the difference comes and goes with run order.
  let beforeWarm = null;
  if ( warm ) {
    beforeWarm = read((await fromUuid(uuid))?.toObject());
    const { SourceIndex } = await import("/modules/sogrom-dnd5e-character-creator/scripts/data/source-index.mjs");
    const index = new SourceIndex();
    await index.load();
    await index.warmAll();
  }

  const doc = await fromUuid(uuid);
  if ( !doc ) throw new Error(`not found: ${uuid}`);

  const out = {
    uuid,
    name: doc.name,
    ...(warm ? { toObjectBeforeWarm: beforeWarm } : {}),
    prepared: { book: doc.system?.source?.book ?? null, riders: doc.flags?.dnd5e?.riders ?? null },
    _source: read(doc._source),
    toObject: read(doc.toObject()),
    fromCompendium: read(game.items.fromCompendium(doc))
  };

  // What the advancement machinery itself produces for a granted item.
  const actor = await Actor.implementation.create(
    { name: "[e2e] probe", type: "character" }, { render: false }
  );
  try {
    const clone = actor.clone({}, { keepId: true });
    clone.updateSource({ items: [doc.toObject()] });
    const roundTripped = clone.toObject().items?.[0];
    out.cloneRoundTrip = read(roundTripped);

    // …and what actually persists once the document is written to an actor, which is where a
    // schema default or a migration would quietly drop a field that source really did carry.
    const [created] = await actor.createEmbeddedDocuments("Item", [doc.toObject()], { render: false });
    out.afterCreate = read(created.toObject());
  } finally {
    await actor.delete();
  }
  return out;
}

/**
 * Find items by name across every active pack — the general companion to
 * {@link describeAdvancements}, for when you know what a scenario should pick but not its uuid.
 * @param {string} query   Case-insensitive name substring, optionally prefixed `type:` to filter
 *                         (e.g. `"feat:Actor"`).
 */
export async function findItems(query) {
  const terms = String(query).split(",").map(q => {
    const [maybeType, ...rest] = q.trim().split(":");
    return {
      type: rest.length ? maybeType : null,
      name: (rest.length ? rest.join(":") : maybeType).toLowerCase()
    };
  });

  const out = [];
  for ( const pack of game.packs.filter(p => p.documentName === "Item") ) {
    for ( const entry of await pack.getIndex() ) {
      const hit = terms.some(t => (!t.type || (entry.type === t.type))
        && entry.name.toLowerCase().includes(t.name));
      if ( hit ) out.push({ name: entry.name, type: entry.type, uuid: entry.uuid });
    }
  }
  return out.sort((a, b) => a.uuid.localeCompare(b.uuid));
}

/**
 * Every subclass available for a class identifier, across all active packs — the companion to
 * {@link describeAdvancements} for writing a level-3 scenario, where the answer to the Subclass
 * advancement is a subclass uuid that has to come from somewhere.
 * @param {string} identifier   A class identifier, e.g. "wizard".
 */
export async function listSubclasses(identifier) {
  const out = [];
  for ( const pack of game.packs.filter(p => p.documentName === "Item") ) {
    const index = await pack.getIndex({ fields: ["system.classIdentifier"] });
    for ( const entry of index ) {
      if ( (entry.type !== "subclass") || (entry.system?.classIdentifier !== identifier) ) continue;
      out.push({ name: entry.name, uuid: entry.uuid, pack: pack.collection });
    }
  }
  return out.sort((a, b) => a.uuid.localeCompare(b.uuid));
}

/**
 * Dump an item's advancements — id, type, title, and what each one offers — which is how the
 * answer tables in `scenarios.mjs` are written and kept current when content updates reshape an
 * advancement. Exposed because guessing these ids from the pack YAML is error-prone.
 * @param {string} uuid   A class/species/background/feat compendium uuid.
 */
export async function describeAdvancements(uuid) {
  const doc = await fromUuid(uuid);
  if ( !doc ) throw new Error(`not found: ${uuid}`);

  const out = [];
  for ( const adv of Object.values(doc.advancement?.byId ?? {}) ) {
    const cfg = adv.configuration ?? {};
    const entry = { id: adv.id, type: adv.type, title: adv.name, level: adv.level ?? 0 };

    if ( adv.type === "Trait" ) {
      // The mode matters when writing an answer: an "expertise" Trait only offers skills the
      // build is already proficient in, so a valid-looking key can still be unofferable.
      entry.mode = cfg.mode;
      entry.grants = [...(cfg.grants ?? [])];
      entry.choices = (cfg.choices ?? []).map(c => ({ count: c.count, pool: [...(c.pool ?? [])] }));
    } else if ( adv.type === "ItemChoice" ) {
      entry.counts = cfg.choices;
      entry.pool = [...(cfg.pool ?? [])].map(p => p.uuid ?? p);
      entry.restriction = cfg.restriction;
    } else if ( adv.type === "ItemGrant" ) {
      entry.items = [...(cfg.items ?? [])].map(i => i.uuid ?? i);
      entry.spellAbility = [...(cfg.spell?.ability ?? [])];
    } else if ( adv.type === "Size" ) {
      entry.sizes = [...(cfg.sizes ?? [])];
    } else if ( adv.type === "AbilityScoreImprovement" ) {
      entry.points = cfg.points;
      entry.cap = cfg.cap;
      entry.fixed = cfg.fixed;
      entry.locked = [...(cfg.locked ?? [])];
    }
    out.push(entry);
  }
  return { uuid, name: doc.name, type: doc.type, advancements: out };
}
