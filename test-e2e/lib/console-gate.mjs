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
 * `[unhandledrejection]` lines the session routes there) and uncaught exceptions (`[pageerror]`).
 * Warnings are counted and reported, never failed: dnd5e's deprecation warnings belong to whichever
 * package triggered them and are not ours to clear before a release.
 *
 * **An allowed error needs a reason.** {@link KNOWN} is the whole list, each entry scoped to the
 * runs it belongs to (`modes`, matched against the run's mode name; omitted means everywhere), and
 * saying why the error is not a defect of this module. Adding an entry is a decision, not a fix: if
 * the reason would be "it's always done that", fix the error instead.
 */

/**
 * Errors that are known and accepted.
 * @type {{pattern: RegExp, reason: string, modes?: string[]}[]}
 */
export const KNOWN = [
  {
    // See in-world/content-update.mjs `setLegacyFixtures`.
    pattern: /advancementList\.values is not a function/,
    modes: ["content-update"],
    reason: "Tasha's Cauldron 4.1.1 throws on a 2014 class saved in a world compendium; the "
      + "content-update suite's legacy fixtures are such packs, and are only switched on while it runs"
  }
];

/** A console entry that is an error, as {@link Session} records them. */
const ERROR_LINE = /^\[(error|pageerror)\]/;
const WARNING_LINE = /^\[warning\]/;

/**
 * Sort a run's console into what fails it, what was allowed and why, and the warning count.
 * @param {string[]} lines          `session.consoleLog`.
 * @param {object} [options]
 * @param {string} [options.mode]   The run's mode (`base`, `hooks`, `console-check`, …), for scoped entries.
 * @param {number} [options.from]   Index to start reading from, to gate part of a session.
 * @returns {{unexpected: string[], allowed: {line: string, reason: string}[], warnings: number}}
 */
export function classifyConsole(lines, { mode = null, from = 0 } = {}) {
  const unexpected = [];
  const allowed = [];
  let warnings = 0;
  for ( const line of lines.slice(from) ) {
    if ( WARNING_LINE.test(line) ) warnings++;
    if ( !ERROR_LINE.test(line) ) continue;
    const known = KNOWN.find(k => k.pattern.test(line) && (!k.modes || (mode && k.modes.includes(mode))));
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
    console.log(`PASS   console: no unexpected errors (${warnings} warning(s), not gated)`);
    return true;
  }
  console.log(`\nFAIL   console: ${unexpected.length} unexpected error(s)`);
  for ( const line of unexpected.slice(0, 20) ) console.log(`  ! ${short(line)}`);
  if ( unexpected.length > 20 ) console.log(`  … and ${unexpected.length - 20} more (see test-e2e/console.log)`);
  return false;
}
