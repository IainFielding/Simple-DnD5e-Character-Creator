/**
 * The console gate: a run fails when the world's console shows an error nobody has accepted.
 *
 * The suites assert what a build contains, and none of them read the console, so an error that
 * leaves the build intact passes every one of them and ships. Two reached a release candidate that
 * way (2026-12-04): Tasha's Cauldron throwing on every load of a world whose `world.legacy-*`
 * fixture packs had been left switched on, and the art resolver asking for `modules/world/...` and
 * logging two 404s per class. Each was in plain sight in the console of every run.
 *
 * What counts as an error: `console.error` output (`[error]`, which includes Foundry's
 * "Error thrown in hooked function", `ui.notifications.error`, failed resource loads, and the
 * `[unhandledrejection]` lines the session routes there), uncaught exceptions (`[pageerror]`) and
 * warnings (`[warning]`). The target is a console with nothing in it: a warning is how a problem
 * that will be an error next version announces itself (dnd5e deprecations), or how stale data says
 * so (a group listing a deleted actor), and either is worth seeing before a release, not after.
 *
 * **An allowed error needs a reason.** {@link KNOWN} is the whole list, each entry scoped to the
 * runs it belongs to (`modes`, the run's mode name, and `worlds`, the world it ran in; omitted means
 * any), and saying why it is not a defect of this module. A third-party entry's pattern names the
 * package in the stack or message, so the same text raised by this module still fails. Adding an entry is a decision, not a fix: if
 * the reason would be "it's always done that", fix the error instead.
 */

/**
 * Errors and warnings that are known and accepted.
 * @type {{pattern: RegExp, reason: string, modes?: string[], worlds?: string[]}[]}
 */
export const KNOWN = [
  {
    pattern: /^\[warning\] WebGL: CONTEXT_LOST_WEBGL: loseContext: context lost/,
    reason: "Foundry's join page creates a throwaway WebGL context to test the GPU and discards it on "
      + "purpose (loseContext), before the world or any module loads"
  },
  {
    pattern: /^\[error\] Character creation failed\. See the console for details\./,
    modes: ["blank-build"],
    reason: "the blank-build suite fails a build part-way on purpose, to prove the sheet is put back "
      + "as it was; this is the one notification that test expects"
  },
  {
    pattern: /CONFIG\.DND5E\.senses has been changed to an object[\s\S]*modules\/ember\//,
    worlds: ["playwright-ember"],
    reason: "Ember's own creation sheet (#categorizeAdvancements) reads the dnd5e 6.0 senses config "
      + "the old way; dnd5e removes the shim in 6.2, which Ember has to fix"
  },
  {
    pattern: /^\[warning\] Ember \| (Event page "[^"]+" targets non-existent|Discarding non-numeric event coefficient)/,
    worlds: ["playwright-ember"],
    reason: "Ember's adventure content: event pages naming hexes and locations its map lacks"
  },
  {
    pattern: /KTX2Parser could not find a supported compressed texture target|Failed to load \S*modules\/ember\/assets\/tokens\/maker\//,
    worlds: ["playwright-ember"],
    reason: "Ember's token maker loads KTX2 compressed textures, which headless Chromium's software "
      + "WebGL cannot decode; a real browser can"
  },
  {
    pattern: /Cannot read properties of null \(reading 'pages'\)[\s\S]*modules\/dnd-heroes-borderlands\//,
    worlds: ["playwright-ember"],
    reason: "Heroes of the Borderlands opens its changelog journal on ready without checking it "
      + "exists; the Ember world never imported it"
  },
  {
    // See in-world/content-update.mjs `setLegacyFixtures`.
    pattern: /advancementList\.values is not a function/,
    modes: ["content-update"],
    reason: "Tasha's Cauldron 4.1.1 throws on a 2014 class saved in a world compendium; the "
      + "content-update suite's legacy fixtures are such packs, and are only switched on while it runs"
  }
];

/** A console entry that fails a run unless it is known: an error, an exception or a warning. */
const PROBLEM_LINE = /^\[(error|pageerror|warning)\]/;

/**
 * Sort a run's console into what fails it, what was allowed and why, and the warning count.
 * @param {string[]} lines          `session.consoleLog`.
 * @param {object} [options]
 * @param {string} [options.mode]   The run's mode (`base`, `hooks`, `console-check`, …), for scoped entries.
 * @param {string} [options.world]  The world the run was in, for scoped entries.
 * @param {number} [options.from]   Index to start reading from, to gate part of a session.
 * @returns {{unexpected: string[], allowed: {line: string, reason: string}[], warnings: number}}
 */
export function classifyConsole(lines, { mode = null, world = null, from = 0 } = {}) {
  const unexpected = [];
  const allowed = [];
  let warnings = 0;
  for ( const line of lines.slice(from) ) {
    if ( !PROBLEM_LINE.test(line) ) continue;
    if ( line.startsWith("[warning]") ) warnings++;
    const known = KNOWN.find(k => k.pattern.test(line)
      && (!k.modes || (mode && k.modes.includes(mode)))
      && (!k.worlds || (world && k.worlds.includes(world))));
    if ( known ) allowed.push({ line, reason: known.reason });
    else unexpected.push(line);
  }
  return { unexpected, allowed, warnings };
}

/**
 * Print the gate's verdict for a run and say whether it passed.
 * @param {string[]} lines
 * @param {object} [options]   As {@link classifyConsole}.
 * @returns {boolean}  True when the console held no unexpected error.
 */
export function reportConsole(lines, options = {}) {
  const { unexpected, allowed, warnings } = classifyConsole(lines, options);
  const short = line => line.split("\n").slice(0, 8).join("\n      ");
  if ( allowed.length ) {
    const reasons = new Map();
    for ( const a of allowed ) reasons.set(a.reason, (reasons.get(a.reason) ?? 0) + 1);
    for ( const [reason, n] of reasons ) console.log(`  console: ${n} allowed error(s): ${reason}`);
  }
  if ( !unexpected.length ) {
    console.log(`PASS   console: no unexpected errors or warnings${allowed.length ? ` (${allowed.length} allowed)` : ""}`);
    return true;
  }
  console.log(`\nFAIL   console: ${unexpected.length} unexpected error(s) or warning(s) (${warnings} warning(s) in all)`);
  for ( const line of unexpected.slice(0, 20) ) console.log(`  ! ${short(line)}`);
  if ( unexpected.length > 20 ) console.log(`  … and ${unexpected.length - 20} more (see test-e2e/console.log)`);
  return false;
}
