/**
 * Probe (issue report, 3.6.0): "can't create an Artificer — blocked on the tab before Equipment" and
 * "Druid won't load Xanathar's/Tasha's subclasses". Picks each Artificer in the real creator, lets
 * Quick Build fill the rest, and reports every step's completion and hint, under two source setups:
 * a fresh 2024 world's defaults (legacy packs hidden) and legacy switched on.
 *
 *   node probe-artificer.mjs [world]
 *   E2E_BASE_URL=http://localhost:30067 node probe-artificer.mjs --attach /e2e-probe/shots.mjs
 *     (attach to an already-running instance whose world is launched; the second argument is where
 *     that instance serves a copy of in-world/shots.mjs, since a released module has no test-e2e/)
 */
import { startFoundry } from "./lib/server.mjs";
import { Session } from "./lib/session.mjs";
import { ensureWorld } from "./lib/worlds.mjs";

const attach = process.argv[2] === "--attach";
const shotsUrl = attach ? process.argv[3] : "/modules/sogrom-dnd5e-character-creator/test-e2e/in-world/shots.mjs";
const worldId = attach ? null : (process.argv[2] ?? "playwright");
if ( worldId?.startsWith("playwright") ) ensureWorld(worldId);
const server = attach ? { stop: async () => {} } : await startFoundry(worldId);
let session;
try {
  session = await Session.open();
  session.page.on("console", m => { if ( m.text().startsWith("[probe]") ) console.log(m.text()); });
  const out = await session.eval(async shotsUrl => {
    const MOD = "/modules/sogrom-dnd5e-character-creator/scripts";
    const shots = await import(`${shotsUrl}?v=${Date.now()}`);
    const { invalidateSources, getSources } = await import(`${MOD}/data/source-cache.mjs`);
    const { STEPS } = await import(`${MOD}/steps/registry.mjs`);
    const { applyQuickBuild } = await import(`${MOD}/data/quick-build.mjs`);
    const report = { rulesVersion: game.settings.get("dnd5e", "rulesVersion"), core: game.release.version,
      system: game.system.version, runs: [] };
    const before = game.settings.get("dnd5e", "packSourceConfiguration") ?? {};
    const fixturesOff = Object.fromEntries(game.packs.filter(p => p.collection.startsWith("world.legacy-"))
      .map(p => [p.collection, false]));
    const legacy = game.packs.filter(p => { const rv = p.metadata.flags?.dnd5e?.rulesVersion; return rv && rv !== "modern"; });
    const setups = {
      fresh2024: { ...fixturesOff, ...Object.fromEntries(legacy.map(p => [p.collection, false])) },
      legacyOn: { ...fixturesOff, ...Object.fromEntries(legacy.map(p => [p.collection, true])) },
      fresh2024NoAdvancements: { ...fixturesOff, ...Object.fromEntries(legacy.map(p => [p.collection, false])) }
    };
    const advBefore = game.settings.get("dnd5e", "disableAdvancements");
    const shellOf = () => [...foundry.applications.instances.values()].find(a => a.constructor.name === "CreatorShell");
    try {
      for ( const [setup, config] of Object.entries(setups) ) {
        console.log(`[probe] setup ${setup}`);
        await game.settings.set("dnd5e", "packSourceConfiguration", config);
        await game.settings.set("dnd5e", "disableAdvancements", setup === "fresh2024NoAdvancements");
        invalidateSources();
        await shots.openCreator();
        await shots.entryPath("custom");
        const { source } = getSources();
        const druids = source.classes().filter(c => c.identifier === "druid");
        const druidSubs = [];
        for ( const d of druids ) {
          const subs = await source.subclasses("druid", { rules: d.rules });
          const all = await source.subclasses("druid");
          let withRule = null;
          try {
            await game.settings.set("sogrom-dnd5e-character-creator", "allowLegacySubclasses", true);
            withRule = (await source.subclasses("druid", { rules: d.rules })).map(s => `${s.name} [${s.rules}]`);
          } catch ( e ) { withRule = `n/a: ${e.message}`; }
          finally { await game.settings.set("sogrom-dnd5e-character-creator", "allowLegacySubclasses", false).catch(() => {}); }
          druidSubs.push({ druid: d.uuid, rules: d.rules, withRule, offered: subs.map(s => `${s.name} [${s.rules}]`),
            hiddenByEdition: all.filter(s => !subs.includes(s)).map(s => `${s.name} [${s.rules}]`) });
        }
        const arts = source.classes().filter(c => c.identifier === "artificer");
        for ( const art of arts ) {
          await shots.openCreator();
          await shots.entryPath("custom");
          const sh = shellOf();
          sh.state.classUuid = art.uuid;
          console.log(`[probe]   artificer ${art.uuid} — quick build`);
          const rules = source.rulesOf(art.uuid);
          const counts = { backgrounds: source.backgrounds({ rules }).length, species: source.species({ rules }).length,
            fallback: { background: source.originFallback?.("background", rules) ?? "n/a",
              species: source.originFallback?.("species", rules) ?? "n/a" } };
          let qbError = null;
          try {
            const { spells, equipment } = getSources();
            await applyQuickBuild({ state: sh.state, source, spells, equipment }, { rng: Math.random });
          } catch ( err ) { qbError = String(err?.stack ?? err).slice(0, 600); }
          sh.render();
          await new Promise(r => setTimeout(r, 2000));
          const steps = STEPS.map(s => {
            let complete, hint, applicable;
            try { complete = s.isComplete(sh.state); } catch ( e ) { complete = `THROW ${e.message}`; }
            try { hint = s.incompleteHint?.(sh.state) ?? null; } catch ( e ) { hint = `THROW ${e.message}`; }
            try { applicable = s.applicable ? s.applicable(sh.state) : true; } catch ( e ) { applicable = `THROW ${e.message}`; }
            return { id: s.id, complete, applicable, hint };
          });
          const open = [];
          for ( const src of sh.state.choiceCache?.sources ?? [] ) {
            for ( const r of src.requirements ) if ( !r.spellStep && !r.complete ) {
              open.push({ source: src.label ?? src.key ?? src.name, title: r.title ?? r.label, type: r.type,
                count: r.count, options: r.options?.length ?? r.choices?.length ?? null,
                keys: Object.keys(r).join(",") });
            }
          }
          // Build it for real in the fresh world — the case the report was about — then remove it.
          let built = null;
          if ( setup === "fresh2024" ) {
            try {
              const uuid = await shots.buildActor();
              const actor = await fromUuid(uuid);
              built = { name: actor.name, level: actor.system.details.level,
                items: actor.items.filter(i => ["class", "background", "race", "subclass"].includes(i.type))
                  .map(i => `${i.type}: ${i.name}`), itemCount: actor.items.size };
              await actor.delete();
            } catch ( err ) { built = `BUILD FAILED: ${String(err?.stack ?? err).slice(0, 600)}`; }
          }
          report.runs.push({ setup, artificer: `${art.name} ${art.uuid} [${art.rules}]`, counts, qbError, built,
            picked: { bg: sh.state.backgroundUuid, species: sh.state.speciesUuid },
            spellInfo: sh.state.spellInfo && { isSpellcaster: sh.state.spellInfo.isSpellcaster,
              listMissing: sh.state.spellInfo.listMissing, cantrips: sh.state.selectedCantrips.length,
              spells: sh.state.selectedSpells.length },
            steps, openChoices: open });
        }
        report.runs.push({ setup, druidSubs });
      }
    } finally {
      await game.settings.set("dnd5e", "packSourceConfiguration", before);
      await game.settings.set("dnd5e", "disableAdvancements", advBefore);
      invalidateSources();
      await shots.closeAll();
    }
    return report;
  }, shotsUrl);
  console.log(JSON.stringify(out, null, 1));
  const errs = session.consoleLog.filter(l => /error|warn/i.test(l)).slice(0, 40);
  console.log("--- console errors/warnings ---\n" + errs.join("\n"));
} finally {
  await session?.close?.();
  await server.stop();
}
