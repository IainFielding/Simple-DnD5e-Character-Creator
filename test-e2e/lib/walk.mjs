/**
 * The creator walk the release checks drive: the `ready` warm, opening the creator, the first class
 * click, Quick Build, every step twice, a build, and the level-up window.
 *
 * `perf-check.mjs` times it; `console-check.mjs` runs it for what the console says along the way.
 * Passed to `session.eval`, so it must stay self-contained: Playwright sends the function's source,
 * not its closure.
 */

/** Runs in the page: one full pass, returning `{ metric: ms }`. Leaves the world as it found it. */
export async function measureInWorld() {
  const M = "/modules/sogrom-dnd5e-character-creator";
  const out = {};
  const now = () => performance.now();
  const ms = t0 => Math.round(now() - t0);
  const pause = n => new Promise(r => setTimeout(r, n));
  const until = async (test, timeout = 120_000) => {
    const t0 = now();
    while ( !test() ) {
      if ( now() - t0 > timeout ) throw new Error("perf-check: timed out waiting for the UI");
      await new Promise(r => requestAnimationFrame(r));
    }
  };
  const stageReady = () => {
    const el = document.querySelector(".creator-stage");
    return !!el && !el.querySelector(".creator-loading");
  };

  // The ready warm: started by the module at `ready`, so its own trace is the honest clock.
  const { warmSources, warmStatus } = await import(`${M}/scripts/data/source-cache.mjs`);
  await warmSources();
  const status = warmStatus();
  out["warm.total"] = status.elapsedMs;
  for ( const p of status.phases ) out[`warm.${p.name}`] = p.ms;

  const actorsBefore = new Set(game.actors.map(a => a.id));
  const chatBefore = new Set(game.messages.map(m => m.id));
  const shots = await import(`${M}/test-e2e/in-world/shots.mjs?v=${Date.now()}`);
  try {
    // From constructing the window to the first frame with stage content; the windows already open
    // are closed before the clock starts (see shots.openCreatorTimed).
    out.open = await shots.openCreatorTimed();
    let t0;
    await shots.entryPath("custom");
    await shots.goto("class");
    await shots.picker(true);
    await pause(300);

    // The first class click, by a real click on the picker row.
    const row = document.querySelector('.creator-pickrow[data-name="Paladin"]');
    if ( !row ) throw new Error("perf-check: no Paladin row in the class picker");
    t0 = now();
    row.click();
    await until(() => [...document.querySelectorAll(".creator-detail-head h2")].some(h => h.textContent.includes("Paladin")));
    out["click.class"] = ms(t0);

    t0 = now();
    // Lands on Review, so the step pass below starts with a real change onto Abilities.
    await shots.quickBuild({ seed: 7, goTo: "review" });   // includes a settle of ~1s; subtracted
    out.quickBuild = Math.max(0, ms(t0) - 1000);

    // Every step, twice: the render a step change triggers, awaited directly.
    const shell = [...foundry.applications.instances.values()].find(a => a.constructor.name === "CreatorShell");
    const { STEPS } = await import(`${M}/scripts/steps/registry.mjs`);
    let last = null;
    const render = shell.render.bind(shell);
    shell.render = (...a) => (last = render(...a));
    for ( const pass of ["first", "revisit"] ) {
      for ( const step of STEPS ) {
        last = null;
        t0 = now();
        const reached = shell.gotoStep(step.id);
        if ( last ) await last;
        if ( reached !== false ) out[`step.${step.id}.${pass}`] = ms(t0);
      }
    }
    shell.render = render;

    // Level-up: build the character, then time the trigger to a stage with content.
    shell.gotoStep("review");
    await pause(300);
    await shots.buildActor();
    const actor = game.actors.find(a => !actorsBefore.has(a.id) && a.type === "character");
    const { triggerLevelUp } = await import(`${M}/scripts/levelup/intercept.mjs`);
    await shots.closeAll();
    t0 = now();
    await triggerLevelUp(actor);
    await until(stageReady);
    out["levelup.open"] = ms(t0);
  } finally {
    await shots.closeAll().catch(() => {});
    const actors = game.actors.filter(a => !actorsBefore.has(a.id)).map(a => a.id);
    // In a world with a primary party (Ember's), the built character joins it, and a group keeps a
    // deleted member's id: the next load warns "Actor … in group … does not exist". Leave first.
    for ( const group of game.actors.filter(a => a.type === "group") ) {
      const members = group._source.system?.members ?? [];
      const kept = members.filter(m => !actors.includes(m.actor));
      if ( kept.length !== members.length ) await group.update({ "system.members": kept });
    }
    if ( actors.length ) await Actor.deleteDocuments(actors);
    const chat = game.messages.filter(m => !chatBefore.has(m.id)).map(m => m.id);
    if ( chat.length ) await ChatMessage.deleteDocuments(chat);
  }
  return out;
}
