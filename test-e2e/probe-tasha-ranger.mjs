/**
 * Probe (read-only): does Tasha's Cauldron insert its 2014 Ranger replacements in a world, and
 * where does its "advancementList.values is not a function" error come from?
 *
 *   node probe-tasha-ranger.mjs tashatest
 *   node probe-tasha-ranger.mjs playwright
 *
 * Deliberately skips ensureWorld: it must not provision or alter a hand-made world.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { startFoundry } from "./lib/server.mjs";
import { Session } from "./lib/session.mjs";

const worldId = process.argv[2] ?? "tashatest";
const server = await startFoundry(worldId);
let session;
try {
  session = await Session.open();
  await sleep(15_000); // let any ready-time warm finish
  const atStartup = session.consoleLog.filter(l => l.includes("values is not a function")).length;
  console.log(`Tasha error lines after the ready warm, before this probe loads anything: ${atStartup}`);
  const out = await session.eval(async () => {
    const RANGER = "VkRQ7glQvTWWiOCS";
    const describe = doc => doc ? [...doc.system.advancement].filter(a => [1, 3, 6, 10].includes(a.level)).map(a => ({
      level: a.level, type: a.type, cls: a.constructor.name,
      items: (a.configuration.items ?? []).map(i => fromUuidSync(i.uuid ?? i)?.name ?? (i.uuid ?? i)),
      replacements: Object.fromEntries(Object.entries(a.configuration.replacements ?? {})
        .map(([k, v]) => [fromUuidSync(k)?.name ?? k, fromUuidSync(v)?.name ?? v]))
    })) : null;

    const errors = [];
    const hookErr = (location, err) => {
      if ( String(err?.message ?? err).includes("values is not a function") ) errors.push(location);
    };
    Hooks.on("error", hookErr);

    const res = {
      activeModules: game.modules.filter(m => m.active).map(m => m.id).sort(),
      insertOptionals: game.settings.get("dnd-tashas-cauldron", "insertOptionals"),
      packs: {}
    };
    for ( const pack of game.packs.filter(p => p.documentName === "Item") ) {
      const idx = await pack.getIndex({ fields: ["system.identifier", "system.source"] }).catch(() => null);
      const entry = idx?.find(e => e.type === "class" && e.system?.identifier === "ranger"
        && e.system?.source?.rules === "2014");
      if ( !entry ) continue;
      const before = errors.length;
      // Straight from the server, so the hook runs on raw source whatever is cached.
      const [fresh] = await pack.getDocuments({ _id: entry._id });
      res.packs[pack.collection] = {
        id: entry._id, sameIdAsSystem: entry._id === RANGER,
        threwOnRawLoad: errors.length > before,
        cachedAlready: !!pack.get(entry._id) && (pack.get(entry._id) !== fresh),
        fresh: describe(fresh),
        cached: pack.get(entry._id) !== fresh ? describe(pack.get(entry._id)) : "same as fresh"
      };
    }
    Hooks.off("error", hookErr);
    return res;
  });
  console.log(JSON.stringify(out, null, 1));
  const tasha = session.consoleLog.filter(l => l.includes("values is not a function"));
  console.log(`\nconsole lines mentioning the Tasha error since join: ${tasha.length}`);
} finally {
  await session?.close?.();
  await server.stop();
}
