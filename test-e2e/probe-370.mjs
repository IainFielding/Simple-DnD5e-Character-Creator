/**
 * Probe for the 3.7.0 additions: give a GM-built character to a player, skip level-up screens with
 * nothing to choose, and the class's suggested subclass. See in-world/probe-370.mjs.
 *
 *   node probe-370.mjs [world]
 */
import { startFoundry } from "./lib/server.mjs";
import { Session } from "./lib/session.mjs";
import { ensureWorld } from "./lib/worlds.mjs";

const worldId = process.argv[2] ?? "playwright";
if ( worldId.startsWith("playwright") ) ensureWorld(worldId);
const server = await startFoundry(worldId);
let session;
let code = 0;
try {
  session = await Session.open();
  const errors = [];
  session.page.on("console", m => { if ( ["error", "warning"].includes(m.type()) ) errors.push(`${m.type()}: ${m.text()}`); });
  const cases = await session.eval(async () => {
    const m = await import(`/modules/sogrom-dnd5e-character-creator/test-e2e/in-world/probe-370.mjs?v=${Date.now()}`);
    return m.run();
  });
  for ( const c of cases ) {
    console.log(`\n${c.ok ? "PASS  " : "FAIL  "} ${c.label}`);
    for ( const n of c.notes ) console.log(`  ${n}`);
    for ( const f of c.failures ) console.log(`  ! ${f}`);
    if ( !c.ok ) code = 1;
  }
  console.log(`\nconsole errors/warnings during the probe: ${errors.length}`);
  for ( const e of errors.slice(0, 20) ) console.log(`  ${e}`);
} catch ( err ) {
  console.error(err);
  code = 1;
} finally {
  await session?.close?.().catch(() => {});
  await server.stop();
}
process.exit(code);
