/**
 * Probe: World of Warcraft hero-class spells (3.7.1). A plain Wizard's Spells step hides the Mage's
 * Frost Nova behind the hero filter (on by default) and Quick Build never picks it; "every hero
 * class" shows it; a Wizard played as a Mage sees it as its own, tagged, with no filter control.
 *
 *   node probe-hero-spells.mjs <outdir>
 */
import { startFoundry } from "./lib/server.mjs";
import { Session } from "./lib/session.mjs";
import { ensureWorld } from "./lib/worlds.mjs";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const out = process.argv[2] ?? ".";
mkdirSync(out, { recursive: true });
ensureWorld("playwright");
const server = await startFoundry("playwright");
let session;
const report = {};
const HERO_SPELLS = ["Frost Nova", "Flurry", "Combustion", "Mass Polymorph", "Arcane Pulse"];
try {
  session = await Session.open();
  await session.page.setViewportSize({ width: 1600, height: 1000 });
  const errors = [];
  session.page.on("console", m => { if ( ["error", "warning"].includes(m.type()) ) errors.push(m.text()); });
  const ev = (fn, arg) => session.eval(fn, arg);
  const shot = name => session.page.screenshot({ path: join(out, `${name}.png`) });
  const settle = () => new Promise(r => setTimeout(r, 1500));
  const rows = () => ev(names => names.map(n => {
    const el = document.querySelector(`.creator-pickrow[data-name="${n}"]`);
    return el ? { name: n, other: "prereqUnmet" in el.dataset, hidden: el.closest("li").classList.contains("is-hidden"),
      tag: [...el.querySelectorAll(".creator-spellrow-tag")].map(t => t.textContent.trim()).filter(t => /Mage|Nightborne/.test(t))[0] ?? null } : { name: n, absent: true };
  }), HERO_SPELLS);
  const control = () => ev(() => document.querySelector("[data-spell-filter-prereq]")?.value ?? null);

  // The gate data itself, straight from the spell source.
  report.gates = await ev(async () => {
    const { prerequisiteSpellGates } = await import("/modules/sogrom-dnd5e-character-creator/scripts/data/warcraft.mjs");
    const gates = await prerequisiteSpellGates();
    const byHero = {};
    for ( const { key } of gates.values() ) byHero[key] = (byHero[key] ?? 0) + 1;
    return byHero;
  });

  // A plain Wizard.
  await ev(async () => {
    globalThis.__shots = await import(`/modules/sogrom-dnd5e-character-creator/test-e2e/in-world/shots.mjs?v=${Date.now()}`);
    await globalThis.__shots.openCreator();
    await globalThis.__shots.entryPath("custom");
    await globalThis.__shots.choose({ class: "Wizard" });
    await globalThis.__shots.quickBuild({ seed: 7, goTo: "spells" });
  });
  report.plainPicks = await ev(() => {
    const shell = foundry.applications.instances ? [...foundry.applications.instances.values()].find(a => a.state?.selectedSpells) : null;
    return { heroClass: shell?.state.heroClass ?? null, spells: shell?.state.selectedSpells.map(s => s.name) ?? null };
  });
  await ev(async () => {
    const shell = [...foundry.applications.instances.values()].find(a => a.state?.selectedSpells);
    shell.state.spellTab = "level1";
    await shell.render();
  });
  await settle();
  report.plainControl = await control();
  report.plainRows = await rows();
  await shot("1-plain-wizard-filtered");

  await session.page.locator("[data-spell-filter-prereq]").selectOption("all");
  await settle();
  report.plainAllRows = await rows();
  await shot("2-plain-wizard-all");
  // The choice survives a re-render (picking a spell re-renders the stage).
  await ev(async () => { await [...foundry.applications.instances.values()].find(a => a.state?.selectedSpells).render(); });
  await settle();
  report.plainAllAfterRender = await control();

  // The same Wizard, played as a Mage.
  await ev(async () => {
    const shell = [...foundry.applications.instances.values()].find(a => a.state?.selectedSpells);
    shell.state.heroClass = "mage";
    await globalThis.__shots.quickBuild({ seed: 7, goTo: "spells" });
    shell.state.heroClass = "mage";
    shell.state.spellTab = "level1";
    await shell.render();
  });
  await settle();
  report.mageControl = await control();
  report.mageRows = await rows();
  await shot("3-mage");

  // A Nightborne Elf Wizard, chosen by clicking its species card: Arcane Pulse (a cantrip on the
  // Wizard list, "Prerequisite: Nightborne Elf") is its own; a plain Wizard's cantrips hide it.
  const cantrips = async () => {
    await ev(async () => {
      const shell = [...foundry.applications.instances.values()].find(a => a.state?.selectedSpells);
      shell.state.spellTab = "cantrips";
      await shell.render();
    });
    await settle();
    return { control: await control(), rows: (await rows()).filter(r => r.name === "Arcane Pulse") };
  };
  report.plainCantrips = await cantrips();
  await shot("5-plain-wizard-cantrips");
  await ev(async () => {
    const shell = [...foundry.applications.instances.values()].find(a => a.state?.selectedSpells);
    shell.state.heroClass = null;
    await globalThis.__shots.goto("species");
    await globalThis.__shots.picker(true);
  });
  await settle();
  report.nightborneCard = await ev(() => [...document.querySelectorAll(".creator-pickrow")].map(b => b.dataset.name).filter(n => /Nightborne|Void Elf/.test(n ?? "")));
  await session.page.locator('.creator-pickrow[data-name="Elf (Nightborne)"]').first().click();
  await settle();
  await ev(async () => { await globalThis.__shots.picker(false); await globalThis.__shots.goto("spells"); });
  await settle();
  report.nightborneKeys = await ev(async () => {
    const { prerequisiteKeysOfBuild } = await import("/modules/sogrom-dnd5e-character-creator/scripts/data/warcraft.mjs");
    const shell = [...foundry.applications.instances.values()].find(a => a.state?.selectedSpells);
    return [...prerequisiteKeysOfBuild(shell.state)];
  });
  report.nightborneCantrips = await cantrips();
  await shot("6-nightborne-wizard-cantrips");
  report.nightborneActorKeys = await ev(async () => {
    const shell = [...foundry.applications.instances.values()].find(a => a.state?.selectedSpells);
    const W = "/modules/sogrom-dnd5e-character-creator/scripts/data";
    const { prerequisiteKeysOf } = await import(`${W}/warcraft.mjs`);
    const { chosenLineage } = await import(`${W}/lineage-name.mjs`);
    const { applyQuickBuild } = await import(`${W}/quick-build.mjs`);
    const { getSources } = await import(`${W}/source-cache.mjs`);
    const lin = chosenLineage(shell.state);
    const before = new Set(game.actors.map(a => a.id));
    const { source, spells, equipment } = getSources();
    const qb = await applyQuickBuild({ state: shell.state, source, spells, equipment },
      { speciesUuid: shell.state.speciesUuid, lineage: { selKey: lin.selKey, key: lin.key } });
    const picked = [...shell.state.selectedCantrips, ...shell.state.selectedSpells].map(x => x.name);
    await shell._finish(null);
    await new Promise(r => setTimeout(r, 3000));
    const actor = game.actors.find(a => !before.has(a.id) && (a.type === "character"));
    if ( !actor ) return { qb, error: "no new actor" };
    return {
      qb, picked, species: actor.items.find(i => i.type === "race")?.name,
      keys: [...prerequisiteKeysOf(actor)],
      lineageItems: actor.items.filter(i => i.system?.type?.subtype === "lineage").map(i => i.name)
    };
  });

  // A plain Wizard climbed to 5th level: the Quick Build climb picks 2nd/3rd-level spells too, where
  // name order alone would reach Flurry and Frost Nova.
  report.climbedSpells = await ev(async names => {
    await globalThis.__shots.openCreator();
    await globalThis.__shots.entryPath("custom");
    await globalThis.__shots.choose({ class: "Wizard" });
    await globalThis.__shots.quickBuild({ seed: 7, goTo: "review" });
    const uuid = await globalThis.__shots.buildActor();
    const M = "/modules/sogrom-dnd5e-character-creator/scripts";
    const { getSources } = await import(`${M}/data/source-cache.mjs`);
    const { quickClimb } = await import(`${M}/data/quick-climb.mjs`);
    const sources = getSources();
    const actor = await fromUuid(uuid);
    await quickClimb(actor, 5, sources.source, sources.spells);
    const spells = actor.items.filter(i => i.type === "spell").map(i => i.name);
    return { level: actor.system.details.level, count: spells.length, hero: spells.filter(n => names.includes(n)) };
  }, HERO_SPELLS);

  // Its level-up Spells screen (5 → 6).
  report.levelUpStep = await ev(async () => {
    await globalThis.__shots.levelUp();
    return globalThis.__shots.walkTo({ until: "Spells" });
  });
  await settle();
  report.levelUpControl = await control();
  report.levelUpRows = await rows();
  await shot("4-levelup-plain-wizard");

  report.consoleProblems = errors;
  console.log(JSON.stringify(report, null, 1));
} finally {
  await session?.close?.();
  await server.stop();
}
