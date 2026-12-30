/**
 * Probe: every World of Warcraft hero class's spells against every way of playing its base class.
 * For each class with hero classes, loads the full (9th-level) class list from the real SpellSource
 * and reports, per hero choice (none + each hero), which hero spells stay offered and which are hidden.
 *
 *   node probe-hero-spells-all.mjs
 */
import { startFoundry } from "./lib/server.mjs";
import { Session } from "./lib/session.mjs";
import { ensureWorld } from "./lib/worlds.mjs";

ensureWorld("playwright");
const server = await startFoundry("playwright");
let session;
try {
  session = await Session.open();
  const errors = [];
  session.page.on("console", m => { if ( ["error", "warning"].includes(m.type()) ) errors.push(m.text()); });
  const report = await session.eval(async () => {
    const M = "/modules/sogrom-dnd5e-character-creator/scripts";
    const { getSources } = await import(`${M}/data/source-cache.mjs`);
    const { heroClassesFor, markUnmetPrereqSpells } = await import(`${M}/data/warcraft.mjs`);
    const { source, spells } = getSources();
    for ( let i = 0; (i < 120) && !source.classes().length; i++ ) await new Promise(r => setTimeout(r, 1000));
    const out = {};
    const lineages = ["nightborne-lineage", "void-elf-lineage"];
    for ( const id of ["paladin", "ranger", "sorcerer", "wizard", "cleric", "warlock", "barbarian", "fighter"] ) {
      const heroes = heroClassesFor(id);
      const card = source.classes().find(c => (c.identifier === id) && c.uuid.includes("dnd-players-handbook"))
        ?? source.classes().find(c => c.identifier === id);
      if ( !card ) { out[id] = "no class"; continue; }
      const pool = await spells.forClassAtLevel(card.uuid, 9, "class");
      const all = Object.values(pool.byLevel ?? {}).flat();
      const gated = all.filter(s => s.prereqKey);
      const rows = {};
      const ways = [[], ...heroes.map(h => [`hero:${h.identifier}`]), ...lineages.map(l => [`lineage:${l}`])];
      for ( const have of ways ) {
        const list = all.map(s => ({ ...s }));
        markUnmetPrereqSpells(list, new Set(have));
        const count = rs => [...new Set(rs.map(s => s.prereqKey))].map(k => `${k} ×${rs.filter(s => s.prereqKey === k).length}`);
        rows[have[0] ?? "(plain)"] = {
          offered: count(list.filter(s => s.prereqKey && !s.prereqUnmet)),
          hidden: count(list.filter(s => s.prereqUnmet))
        };
      }
      out[id] = { heroes: heroes.map(h => h.name), heroSpellsOnList: gated.length, rows };
    }
    return out;
  });
  report.consoleProblems = errors;
  console.log(JSON.stringify(report, null, 1));
} finally {
  await session?.close?.();
  await server.stop();
}
