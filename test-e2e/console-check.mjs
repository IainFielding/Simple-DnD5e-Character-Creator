/**
 * Release check: does a fresh load of the world, and a walk through everything a player touches,
 * leave the console free of errors?
 *
 *   node console-check.mjs                     # the playwright world
 *   node console-check.mjs playwright-ember    # any provisioned world
 *
 * A fresh page load runs the module's `ready` warm, which reads every enabled compendium, so an
 * error any content package raises on load shows here. Then the walk `perf-check.mjs` times
 * (lib/walk.mjs): open the creator, click a class, Quick Build, every step twice, build the
 * character, open the level-up window. The character and its chat cards are deleted after.
 *
 * Fails on any console error not in lib/console-gate.mjs `KNOWN`, and always writes the world's
 * console to test-e2e/console.log. Every `run.mjs` suite and `perf-check.mjs` apply the same gate to
 * their own runs; this is the check whose only job it is.
 */
import { writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { WORLDS } from "./config.mjs";
import { startFoundry } from "./lib/server.mjs";
import { Session } from "./lib/session.mjs";
import { ensureWorld } from "./lib/worlds.mjs";
import { measureInWorld } from "./lib/walk.mjs";
import { reportConsole } from "./lib/console-gate.mjs";

const worldId = process.argv.slice(2).find(a => !a.startsWith("--")) ?? "playwright";
if ( !WORLDS[worldId] ) throw new Error(`Unknown world "${worldId}"`);

ensureWorld(worldId);
const server = await startFoundry(worldId);
let session;
let ok = false;
try {
  session = await Session.open();
  await session.eval(measureInWorld);
  // An error raised by an un-awaited render or delete lands after the walk's last await.
  await sleep(2000);
  console.log(`world "${worldId}": walked the creator and level-up`);
  ok = reportConsole(session.consoleLog, { mode: "console-check", world: worldId });
} catch ( err ) {
  console.log(`\nFAIL   the walk itself failed: ${err.message}`);
  if ( session ) console.log(`--- console tail ---\n${session.tail(40)}`);
} finally {
  if ( session ) {
    writeFileSync(new URL("./console.log", import.meta.url), session.consoleLog.join("\n"), "utf8");
    console.log(`world console written to test-e2e/console.log (${session.consoleLog.length} lines)`);
  }
  await session?.close?.();
  await server.stop();
}
process.exit(ok ? 0 : 1);
