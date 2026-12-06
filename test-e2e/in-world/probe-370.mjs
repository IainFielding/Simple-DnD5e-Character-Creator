/**
 * Probe for three 3.7.0 additions, through the real windows:
 *
 *   1. **Give to a player.** A GM's Review page lists the players; choosing one through a real change
 *      event and pressing Create makes them the owner and assigns the character when they have none.
 *      The same list on the quick screen and on a Foundry ready-made character, neither of which
 *      reaches Review.
 *   2. **Skip levels with nothing to choose.** A Fighter going 1→2 (no decision at level 2) opens on
 *      the level-2 screen with the option off, and straight on Review with it on; the level stays in
 *      the rail, Back still reaches it, and the option is put back afterwards.
 *   3. **Suggested subclass.** A world copy of the PHB Fighter whose Subclass advancement suggests
 *      Champion opens its level-3 screen with Champion already chosen and starred; a different click
 *      switches it. Nothing is applied: the level-up is closed without finishing.
 *
 * Everything this makes (a player, a class, characters) is deleted again.
 */

const MODULE = "/modules/sogrom-dnd5e-character-creator/scripts";
const { CreatorShell } = await import(`${MODULE}/app/creator-shell.mjs`);
const { applyQuickBuild } = await import(`${MODULE}/data/quick-build.mjs`);
const { getSources } = await import(`${MODULE}/data/source-cache.mjs`);
const { MODULE_ID, launchWindowOptions } = await import(`${MODULE}/config.mjs`);
const { REQUIRED_STEPS } = await import(`${MODULE}/steps/registry.mjs`);
const { launchLevelUpTo, triggerLevelUp } = await import(`${MODULE}/levelup/intercept.mjs`);
const { specializationsOfClass } = await import(`${MODULE}/data/specializations.mjs`);

const PREFIX = "[e2e] ";
const pause = ms => new Promise(r => setTimeout(r, ms));

async function closeAll() {
  const core = new Set(Object.values(ui).filter(v => v && (typeof v === "object")));
  for ( const app of [...(foundry.applications.instances?.values() ?? [])] ) {
    if ( !app || core.has(app) || (typeof app.close !== "function") ) continue;
    await Promise.resolve(app.close({ force: true })).catch(() => {});
  }
  await pause(200);
}

async function until(test, timeout = 60_000) {
  const started = Date.now();
  while ( (Date.now() - started) < timeout ) {
    if ( await test() ) return true;
    await pause(150);
  }
  return false;
}

async function waitForStage(shell, timeout = 420_000) {
  const ok = await until(() => {
    const el = shell?.element?.querySelector(".creator-stage");
    return el && !el.querySelector(".creator-loading");
  }, timeout);
  if ( !ok ) throw new Error("stage never finished loading");
}

function phbClass(name) {
  const classes = getSources().source.classes();
  return classes.find(c => (c.name === name) && c.uuid.includes("dnd-players-handbook"))
    ?? classes.find(c => c.name === name);
}
const phbFighter = () => phbClass("Fighter");

/** Build a level-1 character through the real creator and Create, returning the new actor. */
async function buildCharacter(name, beforeFinish = null, classCard = phbFighter()) {
  await closeAll();
  await game.user?.unsetFlag(MODULE_ID, "creatorDraft").catch(() => {});
  const shell = new CreatorShell(null, launchWindowOptions());
  shell.state.classUuid = classCard.uuid;
  await shell.render(true);
  await waitForStage(shell);
  const { source, spells, equipment } = getSources();
  const result = await applyQuickBuild({ state: shell.state, source, spells, equipment }, { rng: () => 0.42 });
  if ( !result?.ok ) throw new Error("quick build did not fill");
  shell.state.details.name = name;
  shell.state.targetLevel = 1;
  for ( const id of ["details", "review"] ) shell.gotoStep(id);
  await waitForStage(shell);
  await pause(400);
  const incomplete = REQUIRED_STEPS.filter(s => !s.isComplete(shell.state)).map(s => s.id);
  if ( incomplete.length ) throw new Error(`incomplete: ${incomplete.join(", ")}`);
  if ( beforeFinish ) await beforeFinish(shell);
  const before = new Set(game.actors.map(a => a.id));
  await shell._finish(null);
  await until(() => game.actors.some(a => !before.has(a.id) && a.name === name), 30_000);
  await pause(1500);
  await closeAll();
  return game.actors.find(a => !before.has(a.id) && a.name === name) ?? null;
}

function levelUpShell() {
  return [...foundry.applications.instances.values()].find(a => a.constructor.name === "LevelUpShell") ?? null;
}

/* -------------------------------------------- */

async function giveTo(r, made) {
  const player = await foundry.documents.User.implementation.create({ name: `${PREFIX}Probe Player`, role: CONST.USER_ROLES.PLAYER });
  made.users.push(player.id);
  let seenSelect = false;
  const actor = await buildCharacter(`${PREFIX}Given`, async shell => {
    const select = shell.element.querySelector('select[data-give-to]');
    if ( !select ) return r.failures.push("no Give to list on the GM's Review page");
    seenSelect = true;
    const values = [...select.options].map(o => o.value);
    if ( values[0] !== "" ) r.failures.push("Keep it myself is not the first option");
    if ( !values.includes(player.id) ) r.failures.push("the new player is not in the list");
    if ( game.users.some(u => u.isGM && values.includes(u.id)) ) r.failures.push("a GM is listed");
    select.value = player.id;
    select.dispatchEvent(new Event("change"));
    if ( !(await until(() => shell.state.giveTo === player.id, 5000)) ) r.failures.push("choosing a player did not reach the state");
  });
  if ( !actor ) return r.failures.push("the build made no actor");
  made.actors.push(actor.id);
  if ( !seenSelect ) return;
  const owner = actor.ownership?.[player.id];
  if ( owner !== CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER ) r.failures.push(`player ownership is ${owner}, not OWNER`);
  if ( game.users.get(player.id)?.character?.id !== actor.id ) r.failures.push("the character was not assigned to the player");
  if ( !r.failures.length ) r.notes.push("player listed, chosen by a change event, made owner and assigned");

  // A player who already has a character keeps that assignment.
  const second = await buildCharacter(`${PREFIX}Given twice`, async shell => {
    const select = shell.element.querySelector('select[data-give-to]');
    select.value = player.id;
    select.dispatchEvent(new Event("change"));
    await until(() => shell.state.giveTo === player.id, 5000);
  });
  if ( second ) {
    made.actors.push(second.id);
    if ( second.ownership?.[player.id] !== CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER ) r.failures.push("second character: player not owner");
    if ( game.users.get(player.id)?.character?.id !== actor.id ) r.failures.push("second character replaced the player's assigned character");
    else r.notes.push("a second character is owned but leaves the existing assignment alone");
  }
}

/** Choose a player in whichever "Give to" list is on screen, through a real change event. */
async function chooseGiveTo(r, shell, userId, where) {
  const select = shell.element.querySelector("select[data-give-to]");
  if ( !select ) { r.failures.push(`no Give to list on the ${where}`); return false; }
  select.value = userId;
  select.dispatchEvent(new Event("change"));
  if ( !(await until(() => shell.state.giveTo === userId, 5000)) ) { r.failures.push(`${where}: choice did not reach the state`); return false; }
  return true;
}

/** A fresh creator window on one of the entry screens, with no draft behind it. */
async function openEntry(path) {
  await closeAll();
  await game.user?.unsetFlag(MODULE_ID, "creatorDraft").catch(() => {});
  const shell = new CreatorShell(null, launchWindowOptions());
  await shell.render(true);
  await waitForStage(shell);
  await shell._entryPath(path);
  await waitForStage(shell);
  await pause(800);
  return shell;
}

async function giveToEntryScreens(r, made) {
  const player = await foundry.documents.User.implementation.create({ name: `${PREFIX}Entry Player`, role: CONST.USER_ROLES.PLAYER });
  made.users.push(player.id);
  const OWNER = CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER;

  // Quick screen: Create goes straight to the build, never through Review.
  let shell = await openEntry("quick");
  if ( await chooseGiveTo(r, shell, player.id, "quick screen") ) {
    const name = `${PREFIX}Quick given`;
    shell.state.details.name = name;
    shell.state.targetLevel = 1;
    const before = new Set(game.actors.map(a => a.id));
    const create = shell.element.querySelector('[data-action="thresholdCreate"]');
    if ( !create ) r.failures.push("no Create on the quick screen");
    else create.click();
    await until(() => game.actors.some(a => !before.has(a.id)), 120_000);
    await pause(2000);
    const actor = game.actors.find(a => !before.has(a.id));
    if ( !actor ) r.failures.push("quick Create made no actor");
    else {
      made.actors.push(actor.id);
      if ( actor.ownership?.[player.id] !== OWNER ) r.failures.push("quick: player is not owner");
      else r.notes.push("quick screen: player made owner");
      if ( game.users.get(player.id)?.character?.id !== actor.id ) r.failures.push("quick: not assigned to the player");
    }
  }

  // A Foundry ready-made character: imported whole, never through Review.
  await game.users.get(player.id)?.update({ character: null });
  shell = await openEntry("premade");
  const { foundryPregens } = await import(`${MODULE}/data/premades.mjs`);
  const official = new Set((await foundryPregens()).flatMap(g => g.entries).map(e => e.id));
  const card = [...shell.element.querySelectorAll('[data-action="entryPremade"]')].find(c => official.has(c.dataset.id));
  if ( !card ) { r.notes.push("no Foundry ready-made characters in this world; that half skipped"); return; }
  card.click();
  await waitForStage(shell);
  await pause(800);
  if ( !(await chooseGiveTo(r, shell, player.id, "ready-made screen")) ) return;
  const before = new Set(game.actors.map(a => a.id));
  await shell._premadeConfirm(null);
  await until(() => game.actors.some(a => !before.has(a.id)), 60_000);
  await pause(1500);
  await closeAll();
  const actor = game.actors.find(a => !before.has(a.id));
  if ( !actor ) return r.failures.push("ready-made Create made no actor");
  made.actors.push(actor.id);
  if ( actor.ownership?.[player.id] !== OWNER ) r.failures.push("ready-made: player is not owner");
  else r.notes.push(`ready-made "${actor.name}": player made owner`);
  if ( game.users.get(player.id)?.character?.id !== actor.id ) r.failures.push("ready-made: not assigned to the player");
}

/**
 * A 1 → 5 Rogue jump. Each level screen is asked whether it is quiet (nothing to decide but the hit
 * points it starts on); with the option on, Next and Back pass over those, and off, they stop on
 * every level. Not a Fighter: the 2024 Fighter may swap its Fighting Style at every level, so none
 * of its levels is quiet. The jump's first level stays when the class has World of Warcraft
 * specializations, whose advice shows there.
 */
async function skipQuiet(r, made) {
  const card = phbClass("Rogue");
  if ( !card ) return r.failures.push("no Rogue class to level");
  const actor = await buildCharacter(`${PREFIX}Quiet levels`, null, card);
  if ( !actor ) return r.failures.push("no level-1 Rogue to level");
  made.actors.push(actor.id);
  const classItem = actor.items.find(i => i.type === "class");
  const hasSpecs = (await specializationsOfClass(classItem)).length > 0;
  const key = "levelUpSkipQuiet";
  const was = game.settings.get(MODULE_ID, key);
  try {
    for ( const on of [false, true] ) {
      const label = on ? "on" : "off";
      await game.settings.set(MODULE_ID, key, on);
      await closeAll();
      if ( !(await launchLevelUpTo(actor, 5)) ) { r.failures.push(`option ${label}: the jump did not launch`); continue; }
      if ( !(await until(() => levelUpShell()?.state?.driver, 120_000)) ) { r.failures.push(`option ${label}: no level-up window`); continue; }
      const shell = levelUpShell();
      await waitForStage(shell);
      await pause(500);
      const opened = shell._activeStep?.id;
      const at = shell._stepIndex;
      const steps = [];
      for ( let i = 0; i < shell._stepCount; i++ ) { shell._stepIndex = i; steps.push(shell._activeStep); }
      shell._stepIndex = at;
      const ids = steps.map(st => st?.id);
      const first = ids.find(id => id?.startsWith("level-"));
      const quiet = steps.filter(st => st?.isQuiet?.(shell.state) && !(hasSpecs && (st.id === first))).map(st => st.id);
      r.notes.push(`option ${label}: opened on "${opened}"; quiet: ${quiet.join(", ") || "none"} (specializations: ${hasSpecs})`);
      if ( !quiet.length ) { r.failures.push("no quiet level in a Rogue 1 → 5 jump to test with"); await closeAll(); continue; }
      const expectOpen = on ? ids.find(id => !quiet.includes(id)) : ids[0];
      if ( opened !== expectOpen ) r.failures.push(`option ${label}: opened on ${opened}, not ${expectOpen}`);
      for ( const q of quiet ) {
        const i = ids.indexOf(q);
        if ( i > 0 ) {
          shell._stepIndex = i - 1;
          const next = ids[shell._nextIndex()];
          if ( on ? (next === q) : (next !== q) ) r.failures.push(`option ${label}: Next from ${ids[i - 1]} went to ${next}`);
        }
        if ( i < ids.length - 1 ) {
          shell._stepIndex = i + 1;
          const back = ids[shell._prevIndex()];
          // Back never strands: with everything before it quiet it still goes one step back.
          const allQuietBefore = ids.slice(0, i + 1).every(id => quiet.includes(id));
          if ( on && !allQuietBefore && (back === q) ) r.failures.push(`option on: Back from ${ids[i + 1]} stopped on quiet ${q}`);
          if ( !on && (back !== q) ) r.failures.push(`option off: Back from ${ids[i + 1]} went to ${back}, not ${q}`);
        }
        if ( on && !shell.element.querySelector(`[data-index="${i}"]`) ) r.failures.push(`option on: ${q} left the rail`);
      }
      shell._stepIndex = at;
      await closeAll();
    }
    if ( !r.failures.length ) r.notes.push("Next and Back pass over every quiet level with the option on, and stop on them off");
  } finally {
    await game.settings.set(MODULE_ID, key, was);
  }
}

async function suggestedSubclass(r, made) {
  const fighter = await fromUuid(phbFighter().uuid);
  const { source } = getSources();
  const subs = await source.subclasses("fighter", { rules: fighter.system.source?.rules });
  const champion = subs.find(s => s.name === "Champion");
  const other = subs.find(s => s.name !== "Champion");
  if ( !champion || !other ) return r.failures.push("no Champion and second Fighter subclass to test with");

  const data = fighter.toObject();
  delete data._id;
  data.name = `${PREFIX}Suggesting Fighter`;
  const advs = Array.isArray(data.system.advancement) ? data.system.advancement : Object.values(data.system.advancement);
  const sub = advs.find(a => a.type === "Subclass");
  if ( !sub ) return r.failures.push("the PHB Fighter has no Subclass advancement");
  sub.configuration = { ...(sub.configuration ?? {}), suggested: { uuid: champion.uuid, fixed: false } };
  data.system.levels = 2;
  const actor = await Actor.create({ name: `${PREFIX}Suggested subclass`, type: "character" });
  made.actors.push(actor.id);
  await actor.createEmbeddedDocuments("Item", [data]);

  const mc = game.settings.get(MODULE_ID, "allowMulticlass");
  try {
    await game.settings.set(MODULE_ID, "allowMulticlass", "off");
    await closeAll();
    await triggerLevelUp(actor);
    if ( !(await until(() => levelUpShell()?.state?.driver, 120_000)) ) return r.failures.push("no level-up window");
    const shell = levelUpShell();
    await waitForStage(shell);
    await pause(500);
    const record = shell.state.subclassSteps[0];
    if ( !record ) return r.failures.push("no subclass decision at level 3");
    if ( record.advancement.value?.uuid !== champion.uuid ) r.failures.push(`subclass starts on ${record.advancement.value?.uuid ?? "nothing"}, not Champion`);
    const row = shell.element.querySelector(`[data-step-action="pick-subclass"][data-uuid="${champion.uuid}"]`);
    if ( !row?.classList.contains("is-selected") ) r.failures.push("Champion's row is not shown selected");
    if ( !row?.querySelector(".creator-pickrow-rec") ) r.failures.push("Champion's row has no star");
    else r.notes.push(`star tooltip: "${row.querySelector(".creator-pickrow-rec").dataset.tooltip}"`);
    if ( !shell._activeStep?.isComplete(shell.state) ) r.failures.push("the level-3 screen is not complete with the suggestion");
    shell.element.querySelector(`[data-step-action="pick-subclass"][data-uuid="${other.uuid}"]`)?.click();
    if ( !(await until(() => record.advancement.value?.uuid === other.uuid, 30_000)) ) r.failures.push("picking another subclass did not switch");
    else r.notes.push(`Champion preselected and starred; switching to ${other.name} works`);
  } finally {
    await closeAll();
    await game.settings.set(MODULE_ID, "allowMulticlass", mc);
  }
}

/* -------------------------------------------- */

export async function run() {
  const made = { actors: [], users: [] };
  const cases = [];
  for ( const [label, fn] of [["Give to a player", giveTo], ["Give to from the quick and ready-made screens", giveToEntryScreens], ["Skip quiet levels", skipQuiet], ["Suggested subclass", suggestedSubclass]] ) {
    const r = { label, failures: [], notes: [] };
    try { await fn(r, made); } catch ( err ) { r.failures.push(`threw: ${err.message}`); }
    r.ok = !r.failures.length;
    cases.push(r);
  }
  await closeAll();
  for ( const id of made.actors ) await game.actors.get(id)?.delete().catch(() => {});
  for ( const id of made.users ) await game.users.get(id)?.delete().catch(() => {});
  return cases;
}
