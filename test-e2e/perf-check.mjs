/**
 * Release check: has this build got slower than the last one we accepted?
 *
 * The suites assert what a build contains, never how long anything takes, so a slowdown ships
 * unless something times it. This times the things a player waits on, in the `playwright` world:
 *
 *   warm.*          the `ready` warm, in total and per phase (from a fresh page load each run)
 *   open            opening the creator once the warm has settled
 *   click.class     the first class click (the 3.5.0 regression: 2.3s against ~0.1s warmed)
 *   quickBuild      the Quick Build fill
 *   step.<id>.first / .revisit   the render each step change triggers, first visit and return
 *   levelup.open    the level-up window, from the trigger to a stage with content
 *
 * Each metric is the median of `--runs` page loads (default 3), compared two ways:
 *
 *   budget      an absolute ceiling on what a player clicks and waits for (BUDGETS below). Holds on
 *               any machine; fails without a baseline.
 *   baseline    `perf-baseline.json`, written by `--update` from a run you accept. A metric fails
 *               when it is both TOLERANCE slower *and* NOISE_FLOOR_MS slower than it was, so a 20ms
 *               render that becomes 35ms is not a regression and a 4s warm that becomes 7s is.
 *
 * Timings belong to one machine, so the baseline is gitignored like BASELINES.md: write it on the
 * machine that runs the release checks, from the last release, and only re-`--update` on purpose.
 *
 *   node perf-check.mjs                    # compare against the baseline; exits 1 on a regression
 *   node perf-check.mjs --runs 5           # more runs, steadier medians
 *   node perf-check.mjs --update           # accept this run as the new baseline
 *   node perf-check.mjs --tolerance 0.3    # stricter than the default 50%
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { startFoundry } from "./lib/server.mjs";
import { Session } from "./lib/session.mjs";
import { ensureWorld } from "./lib/worlds.mjs";
import { sweepMeta } from "./lib/provenance.mjs";
import { measureInWorld } from "./lib/walk.mjs";
import { reportConsole } from "./lib/console-gate.mjs";

const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : fallback;
};
const RUNS = Math.max(1, Number(opt("runs", 3)));
const UPDATE = argv.includes("--update");
const TOLERANCE = Number(opt("tolerance", 0.5));
const NOISE_FLOOR_MS = Number(opt("floor", 100));
const BASELINE = new URL("./perf-baseline.json", import.meta.url);
const LAST = new URL("./perf-last.json", import.meta.url);

/** Absolute ceilings, matched by prefix: what a player clicks and then waits on. */
const BUDGETS = [
  ["click.class", 750],
  ["step.", 1000],
  ["open", 500],   // ~40–70ms once the warm has settled
  ["levelup.open", 3000]
];

ensureWorld("playwright");
const server = await startFoundry("playwright");
let session;
const samples = {};
let meta = null;
try {
  session = await Session.open();
  meta = (await sweepMeta(session, { runs: RUNS }))._meta;
  meta.kind = "perf";
  for ( let run = 1; run <= RUNS; run++ ) {
    // A fresh page each run, so the module's session caches start empty and the warm is the real one.
    if ( run > 1 ) await session.reload();
    let result;
    try { result = await session.eval(measureInWorld); } catch ( err ) {
      console.log(`run ${run} failed: ${err.message}
--- console tail ---
${session.tail(60)}`);
      throw err;
    }
    for ( const [k, v] of Object.entries(result) ) (samples[k] ??= []).push(v);
    console.log(`run ${run}/${RUNS}: warm ${result["warm.total"]}ms, class click ${result["click.class"]}ms,`
      + ` level-up ${result["levelup.open"]}ms`);
  }
} finally {
  // Every run walks the same paths a player does, so its console is gated as well as its clock.
  if ( session && !reportConsole(session.consoleLog, { mode: "perf-check", world: "playwright" }) ) {
    writeFileSync(new URL("./console.log", import.meta.url), session.consoleLog.join("\n"), "utf8");
    process.exitCode = 1;
  }
  await session?.close?.();
  await server.stop();
}

const median = xs => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
};
const metrics = Object.fromEntries(Object.entries(samples).map(([k, xs]) => [k, median(xs)]));
writeFileSync(LAST, JSON.stringify({ meta, metrics, samples }, null, 1));

const baseline = existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, "utf8")) : null;
const failures = [];
const rows = Object.entries(metrics).map(([metric, ms]) => {
  const budget = BUDGETS.find(([prefix]) => metric.startsWith(prefix))?.[1] ?? null;
  const was = baseline?.metrics?.[metric] ?? null;
  const delta = was == null ? null : ms - was;
  let verdict = "ok";
  if ( (budget != null) && (ms > budget) ) verdict = `OVER BUDGET ${budget}ms`;
  else if ( (was != null) && (ms > was * (1 + TOLERANCE)) && (delta > NOISE_FLOOR_MS) ) verdict = "REGRESSED";
  if ( verdict !== "ok" ) failures.push(`${metric}: ${ms}ms (${verdict}${was != null ? `, baseline ${was}ms` : ""})`);
  return { metric, ms, baseline: was ?? "", delta: delta == null ? "" : (delta > 0 ? `+${delta}` : delta),
    spread: `${Math.min(...samples[metric])}–${Math.max(...samples[metric])}`, verdict };
});
console.table(rows);
if ( baseline ) console.log(`baseline: ${baseline.meta?.git?.sha ?? "?"}${baseline.meta?.git?.dirty ? " (dirty)" : ""}`
  + ` on ${baseline.meta?.versions?.module ?? "?"}`
  + ` (${baseline.meta?.startedAt ?? "?"}); tolerance ${TOLERANCE * 100}% and ${NOISE_FLOOR_MS}ms`);

if ( UPDATE ) {
  writeFileSync(BASELINE, JSON.stringify({ meta, metrics }, null, 1));
  console.log(`baseline written to perf-baseline.json (${Object.keys(metrics).length} metrics)`);
}
if ( failures.length ) {
  console.log(`FAILED (${failures.length}):\n  ${failures.join("\n  ")}`);
  if ( !UPDATE ) process.exitCode = 1;
} else console.log(baseline || UPDATE ? "PASSED" : "PASSED budgets — no baseline yet; run with --update to write one");
