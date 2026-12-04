/**
 * Run the equivalence suite against one of the test worlds.
 *
 *   node run.mjs                          # base world, every scenario
 *   node run.mjs playwright-ember         # the Ember world
 *   node run.mjs --only human-fighter-sage
 *   node run.mjs --keep                   # leave the built actors in the world to inspect
 *   node run.mjs --debug                  # also dump every choice the creator's resolver raised
 *   node run.mjs --list                   # list scenarios and exit
 *   node run.mjs --ids <uuid>             # dump an item's advancement ids (for writing scenarios)
 *   node run.mjs --keep-riders            # don't strip empty rider flags (see normalize.mjs)
 *   node run.mjs --sidekicks              # assert Tasha's sidekick classes are not offered
 *   node run.mjs --granted-spells         # assert an always-prepared grant is never duplicated
 *   node run.mjs --hooks                  # assert the public hook/API surface, through the real wizards
 *   node run.mjs --repair                 # skipped-choice builds repaired, plus Check Character
 *   node run.mjs --content-update         # Update to New Content: no-op rebuilds + refresh in place
 *   node run.mjs --content-update --srd   # the 3.5.0 gate: every SRD subclass, 6.0.0 fixture → installed
 *   node run.mjs --quick-build            # Quick Build every class; assert the finished character
 *   node run.mjs --quick-build --level 5  # ...and again at each higher starting rung (3, 5)
 *   node run.mjs --pregens                # every ready-made character is imported whole, not rebuilt
 *   node run.mjs --blank-build            # Build Character on a GM-prepared blank sheet, end to end
 *   node run.mjs --features               # party switch + card, milestone grants, welcome card, Suggest, class guide
 *   node run.mjs --spellbook              # Wizard spellbook, Prepare tab, granted cards, Cleric swaps
 *   node run.mjs playwright-clean --probe-native "<scenario>/<item>" --level 5
 *                                         # native only, per level, in a world without this module
 *   HEADED=1 node run.mjs                 # watch the native wizard being driven
 *
 * And the subclass sweep — every subclass in the world, built both ways at level 20:
 *
 *   node run.mjs --sweep                  # the whole thing, one level at a time (hours)
 *   node run.mjs --sweep --level 6        # shallower
 *   node run.mjs --sweep --jump           # the whole span in one manager, compared once at the end
 *   node run.mjs --sweep --axis species     # vary the species instead of the subclass
 *   node run.mjs --sweep --axis background  # vary the background, taking a feat at every ASI
 *   node run.mjs --sweep --axis specialization  # every World of Warcraft specialization, answered as its book advises
 *   node run.mjs --sweep --shard 1/20     # one twentieth of it, for a smoke test
 *   node run.mjs --sweep --resume         # skip scenarios already in sweep-results.jsonl
 *   node run.mjs --sweep --fresh          # start a new results file over an unarchived one
 *   node run.mjs --sweep --plan           # list what it would run, and what it skips
 *
 * Node's only jobs are booting Foundry, joining as GM, and printing results. The comparison
 * itself runs inside the world (see `in-world/harness.mjs`).
 */

import { WORLDS } from "./config.mjs";
import { startFoundry } from "./lib/server.mjs";
import { Session } from "./lib/session.mjs";
import { ensureWorld } from "./lib/worlds.mjs";
import { describeDrift, describeMeta, readMeta, sweepMeta } from "./lib/provenance.mjs";
import { reportConsole } from "./lib/console-gate.mjs";

const argv = process.argv.slice(2);
const flag = name => argv.includes(`--${name}`);
const value = name => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : null;
};

const worldId = argv.find(a => !a.startsWith("--") && WORLDS[a]) ?? "playwright";
const only = value("only")?.split(",").map(s => s.trim()).filter(Boolean) ?? null;
const keep = flag("keep");
/** The assertion suites, by flag; each is gated on the console under its own name (lib/console-gate.mjs). */
const SUITE_MODES = ["hooks", "granted-spells", "sidekicks", "repair", "content-update", "quick-build",
  "pregens", "blank-build", "features", "spellbook"];
const SWEEP_RESULTS = new URL("./sweep-results.jsonl", import.meta.url);

ensureWorld(worldId);
const server = await startFoundry(worldId, { verbose: flag("verbose") });
let session;
let exitCode = 0;

try {
  session = await Session.open();
  const harness = await load(session);

  if ( flag("list") ) {
    for ( const s of await harness("list") ) {
      console.log(`${s.id.padEnd(28)} ${String(s.world).padEnd(18)} ${s.name}`);
    }
  } else if ( flag("ids") ) {
    const uuid = value("ids");
    console.log(JSON.stringify(await harness("describeAdvancements", uuid), null, 2));
  } else if ( flag("compare-item") ) {
    // Split on the *last* slash: a sweep id has one of its own (`sweep:artificer/battle-smith`).
    const arg = value("compare-item");
    const cut = arg.lastIndexOf("/");
    const r = await harness("compareItem", {
      scenarioId: arg.slice(0, cut), itemName: arg.slice(cut + 1),
      level: Number(value("level") ?? 20), incremental: flag("incremental")
    });
    console.log(JSON.stringify(r, null, 2));
  } else if ( flag("probe-native") ) {
    // Native only, per level — point it at `playwright-clean` to answer "does dnd5e still do this
    // with our module switched off".
    const arg = value("probe-native");
    const cut = arg.lastIndexOf("/");
    const r = await harness("probeNative", {
      scenarioId: arg.slice(0, cut), itemName: arg.slice(cut + 1),
      level: Number(value("level") ?? 20), incremental: !flag("jump"), render: flag("render")
    });
    console.log(`world: ${r.world}   ${r.incremental ? "incremental" : "single jump"}`);
    for ( const l of r.byLevel ) {
      console.log(`  L${String(l.level).padStart(2)}  ${l.count} copy(ies)`
        + l.copies.map(c => `\n        prepared=${c.prepared} cachedFor=${c.cachedFor ?? "-"}`
          + ` advOrigin=${c.advancementOrigin ?? "-"}`).join(""));
    }
  } else if ( flag("probe-replflow") ) {
    console.log(JSON.stringify(await harness("probeReplacementFlow", {
      scenarioId: value("probe-replflow") || undefined, level: Number(value("level") ?? 3)
    }), null, 2));
  } else if ( flag("probe-intercept") ) {
    console.log(JSON.stringify(await harness("probeInterceptLevelUp", { to: Number(value("level") ?? 3) }), null, 2));
  } else if ( flag("probe-spell-choice") ) {
    console.log(JSON.stringify(await harness("probeSpellChoice", {
      match: value("probe-spell-choice") || undefined, to: Number(value("level") ?? 5), jump: flag("jump")
    }), null, 2));
  } else if ( flag("probe-magic-climb") ) {
    console.log(JSON.stringify(await harness("probeMagicShopClimb", {
      match: value("probe-magic-climb") || undefined, to: Number(value("level") ?? 5)
    }), null, 2));
  } else if ( flag("probe-import") ) {
    // Import an actor export the way the sidebar's "Import Data" does, and report what fails.
    const { readFileSync } = await import("node:fs");
    const json = readFileSync(value("probe-import"), "utf8");
    console.log(JSON.stringify(await harness("probeImportActor", { json }), null, 2));
  } else if ( flag("probe-cantrip-plan") ) {
    console.log(JSON.stringify(await harness("probeCantripPlan", { match: value("probe-cantrip-plan") || undefined }), null, 2));
  } else if ( flag("probe-magic-shop") ) {
    console.log(JSON.stringify(await harness("probeMagicShopStep", { level: Number(value("level") ?? 5) }), null, 2));
  } else if ( flag("probe-bookorder") ) {
    console.log(JSON.stringify(await harness("probeBookOrdering"), null, 2));
  } else if ( flag("probe-minbook") ) {
    console.log(JSON.stringify(await harness("probeMinimalBookRepro"), null, 2));
  } else if ( flag("probe-warmsources") ) {
    console.log(JSON.stringify(await harness("probeWarm"), null, 2));
  } else if ( flag("probe-bookwriter") ) {
    console.log(JSON.stringify(await harness("probeBookWriter"), null, 2));
  } else if ( flag("probe-books") ) {
    console.log(JSON.stringify(await harness("probeBuildBooks"), null, 2));
  } else if ( flag("probe-pollution") ) {
    console.log(JSON.stringify(await harness("probeBuildPollution"), null, 2));
  } else if ( flag("probe-detail") ) {
    console.log(JSON.stringify(await harness("probeDetailWriter"), null, 2));
  } else if ( flag("probe-apps") ) {
    console.log(JSON.stringify(await harness("probeOpenApps"), null, 2));
  } else if ( flag("probe-replacement") ) {
    console.log(JSON.stringify(await harness("probeReplacement", value("probe-replacement")), null, 2));
  } else if ( flag("probe-warm") ) {
    console.log(JSON.stringify(await harness("probeWarmCalls"), null, 2));
  } else if ( flag("probe") ) {
    const probe = { uuid: value("probe"), warm: flag("warm") };
    console.log(JSON.stringify(await harness("probeSource", probe), null, 2));
  } else if ( flag("find") ) {
    for ( const i of await harness("findItems", value("find")) ) {
      console.log(`${i.type.padEnd(12)} ${i.name.padEnd(30)} ${i.uuid}`);
    }
  } else if ( flag("sidekicks") ) {
    const r = await harness("checkSidekicks");
    for ( const c of r.checks ) {
      const mark = c.identifier === "artificer"
        ? (c.offered ? "offered (expected)" : "MISSING")
        : (c.offered ? "OFFERED" : (c.installed ? "hidden (expected)" : "not installed"));
      console.log(`  ${c.identifier.padEnd(12)} ${String(c.name ?? "—").padEnd(22)} ${mark}`);
    }
    console.log(`\n${r.classesOffered} class(es) offered by the creator:`);
    for ( const c of r.offered ) console.log(`  ${c}`);
    if ( r.ok ) console.log("\nPASS   no sidekick class is offered");
    else {
      console.log(`\nFAIL   ${r.failures.length} problem(s)`);
      for ( const f of r.failures ) console.log(`  ${f}`);
      exitCode = 1;
    }
  } else if ( flag("content-update") ) {
    // "Update to New Content": rebuild against unchanged content must be a no-op, and a refresh keeps
    // id and state. See in-world/content-update.mjs.
    if ( keep ) await session.eval(() => { globalThis.__keepActors = true; });
    // --srd: the 3.5.0 gate instead, every SRD subclass built on the dnd5e 6.0.0 fixture and updated
    // (at --level, default 20).
    const r = await harness("checkContentUpdate", {
      only: value("only") || null, srd: flag("srd"), level: Number(value("level") ?? 20)
    });
    for ( const c of r.cases ) {
      console.log(`\n${c.ok ? "PASS  " : "FAIL  "} ${c.label}`);
      if ( c.error ) {
        console.log(`  error: ${c.error.split("\n").slice(0, 6).join("\n         ")}`);
        continue;
      }
      for ( const n of c.notes ?? [] ) console.log(`  note: ${n}`);
      for ( const d of c.differences.slice(0, 25) ) {
        console.log(`  ! ${d.path}\n      before: ${d.native}\n      after : ${d.creator}`);
      }
      if ( c.differences.length > 25 ) console.log(`  … and ${c.differences.length - 25} more`);
    }
    console.log(r.ok ? "\nPASS   every content-update case" : "\nFAIL   a content-update case");
    if ( !r.ok ) exitCode = 1;
  } else if ( flag("repair") ) {
    // "Repair this level": a native build with decisions skipped, repaired, and compared against
    // the fully answered native build. See in-world/repair.mjs.
    const r = await harness("checkRepair");
    for ( const c of r.cases ) {
      console.log(`\n${c.ok ? "PASS  " : "FAIL  "} ${c.label}`);
      if ( c.error ) {
        console.log(`  error: ${c.error.split("\n").slice(0, 4).join("\n         ")}`);
        continue;
      }
      for ( const g of c.gaps ) console.log(`  gap      ${g}`);
      for ( const p of c.repaired ) console.log(`  repaired level ${p.level} (${p.steps} step(s))`);
      for ( const g of c.left ) console.log(`  ! still unanswered: ${g}`);
      for ( const d of c.differences.slice(0, 20) ) {
        console.log(`  ! ${d.path}\n      reference: ${d.native}\n      repaired : ${d.creator}`);
      }
      if ( c.differences.length > 20 ) console.log(`  … and ${c.differences.length - 20} more`);
    }
    console.log(r.ok ? "\nPASS   every repaired character matches its fully answered reference"
      : "\nFAIL   a repair did not reproduce the fully answered character");
    if ( !r.ok ) exitCode = 1;
  } else if ( flag("granted-spells") ) {
    const r = await harness("checkGrantedSpells");
    for ( const c of r.cases ) {
      console.log(`\n${c.ok ? "PASS  " : "FAIL  "} ${c.label}`);
      if ( c.error ) console.log(`  error: ${c.error}`);
      else {
        console.log(`  spell under test: ${c.overlap} — ${c.copies} cop(y|ies) on the character`);
        console.log(`  prepared: ${c.prepared} leveled, preparation.value = ${c.reportedPrepared ?? "—"}`);
        for ( const f of c.failures ) console.log(`  ! ${f}`);
      }
      for ( const s of c.spells ?? [] ) console.log(`      ${s}`);
    }
    if ( r.ok ) console.log("\nPASS   no granted spell is duplicated, and feat spells stay separate");
    else {
      console.log(`\nFAIL   ${r.failures.length} problem(s)`);
      for ( const f of r.failures ) console.log(`  ${f}`);
      exitCode = 1;
    }
  } else if ( flag("quick-build") ) {
    // Quick Build has no native counterpart, so this asserts invariants on the finished character
    // rather than diffing one. See in-world/quick-build.mjs.
    const r = await harness("checkQuickBuild", {
      level: Number(value("level")) || 1,
      only: value("only") ?? null
    });
    for ( const c of r.cases ) {
      console.log(`${c.ok ? "PASS  " : "FAIL  "} ${c.label}`
        + (c.error ? "" : ` — ${c.items} item(s), ${c.spells} spell(s)`)
        + (c.spellbook ? ` — ${c.spellbook}` : ""));
      if ( c.error ) console.log(`  error: ${c.error}`);
      for ( const f of c.failures ?? [] ) console.log(`  ! ${f}`);
    }
    const passed = r.cases.filter(c => c.ok).length;
    if ( r.ok ) console.log(`\nPASS   ${passed}/${r.cases.length} quick builds are complete and correct`);
    else {
      console.log(`\nFAIL   ${r.failures.length} problem(s) across ${r.cases.length} quick build(s)`);
      for ( const f of r.failures ) console.log(`  ${f}`);
      exitCode = 1;
    }
  } else if ( flag("pregens") ) {
    // The Ready-made path. The compendium document is the expected result, which makes this an
    // unusually strong oracle: a pregen is copied, not rebuilt. See in-world/pregens.mjs.
    const r = await harness("checkPregens", {
      only: value("only") ?? null,
      limit: Number(value("limit")) || null
    });
    for ( const c of r.cases ) {
      console.log(`${c.ok ? "PASS  " : "FAIL  "} ${c.label}${c.error ? "" : ` — ${c.items} item(s)`}`);
      if ( c.error ) console.log(`  error: ${c.error}`);
      for ( const f of c.failures ?? [] ) console.log(`  ! ${f}`);
    }
    const passed = r.cases.filter(c => c.ok).length;
    if ( r.ok ) console.log(`\nPASS   ${passed}/${r.cases.length} ready-made character(s) imported whole`
      + ` from ${r.groups} book(s)`);
    else {
      console.log(`\nFAIL   ${r.failures.length} problem(s)`);
      for ( const f of r.failures ) console.log(`  ${f}`);
      exitCode = 1;
    }
  } else if ( flag("features") ) {
    // The 3.3.0 creation features, through real clicks and a real chat card. See in-world/features.mjs.
    const r = await harness("checkFeatures");
    // Card buttons on cards already in chat when the world loads: post, reload the page, check. The
    // reload is the test — the chat log renders those cards before `ready` — so it is driven from here.
    const staged = await harness("stageReloadCards");
    await session.reload();
    const reloaded = await (await load(session))("checkReloadedCards", staged);
    r.cases.push(reloaded);
    if ( !reloaded.ok ) {
      r.ok = false;
      r.failures.push(...reloaded.failures.map(f => `${reloaded.label}: ${f}`));
    }
    for ( const c of r.cases ) {
      console.log(`
${c.ok ? "PASS  " : "FAIL  "} ${c.label}`);
      for ( const n of c.notes ?? [] ) console.log(`  ${n}`);
      for ( const f of c.failures ) console.log(`  ! ${f}`);
    }
    const passed = r.cases.filter(c => c.ok).length;
    if ( r.ok ) console.log(`
PASS   ${passed}/${r.cases.length} feature cases`);
    else {
      console.log(`
FAIL   ${r.failures.length} problem(s)`);
      for ( const f of r.failures ) console.log(`  ${f}`);
      exitCode = 1;
    }
  } else if ( flag("spellbook") ) {
    // The Wizard's spellbook and the spell-step changes with it, through real windows and clicks.
    // See in-world/spellbook.mjs.
    const r = await harness("checkSpellbook", { only: value("only") ?? null });
    for ( const c of r.cases ) {
      console.log(`${c.ok ? "PASS  " : "FAIL  "} ${c.label}`);
      for ( const n of c.notes ?? [] ) console.log(`  ${n}`);
      for ( const f of c.failures ) console.log(`  ! ${f}`);
    }
    const passed = r.cases.filter(c => c.ok).length;
    if ( r.ok ) console.log(`
PASS   ${passed}/${r.cases.length} spellbook cases`);
    else {
      console.log(`
FAIL   ${r.failures.length} problem(s)`);
      for ( const f of r.failures ) console.log(`  ${f}`);
      exitCode = 1;
    }
  } else if ( flag("blank-build") ) {
    // Building into a blank character the GM prepared: where the character lands, what the button
    // does, rollback on failure, and Ready-made into the sheet. See in-world/blank-build.mjs.
    const r = await harness("checkBlankBuild");
    for ( const c of r.cases ) {
      console.log(`
${c.ok ? "PASS  " : "FAIL  "} ${c.label}`);
      for ( const n of c.notes ?? [] ) console.log(`  ${n}`);
      for ( const f of c.failures ) console.log(`  ! ${f}`);
    }
    const passed = r.cases.filter(c => c.ok).length;
    if ( r.ok ) console.log(`
PASS   ${passed}/${r.cases.length} blank-sheet cases`);
    else {
      console.log(`
FAIL   ${r.failures.length} problem(s)`);
      for ( const f of r.failures ) console.log(`  ${f}`);
      exitCode = 1;
    }
  } else if ( flag("hooks") ) {
    // The public surface, driven through the real wizards. Unlike a scenario this asserts rather
    // than compares — hooks have no native counterpart to diff against.
    const r = await harness("checkHooks");
    for ( const c of r.cases ) {
      console.log(`\n${c.ok ? "PASS  " : "FAIL  "} ${c.label}`);
      for ( const n of c.notes ?? [] ) console.log(`  ${n}`);
      for ( const f of c.failures ) console.log(`  ! ${f}`);
    }
    if ( r.ok ) console.log("\nPASS   every hook fires where and when it should");
    else {
      console.log(`\nFAIL   ${r.failures.length} problem(s)`);
      for ( const f of r.failures ) console.log(`  ${f}`);
      exitCode = 1;
    }
  } else if ( flag("subclasses") ) {
    for ( const s of await harness("listSubclasses", value("subclasses")) ) {
      console.log(`${s.name.padEnd(28)} ${s.uuid}`);
    }
  } else if ( flag("sweep") ) {
    exitCode = await runSweep(harness, session);
  } else {
    const result = await harness("run", { only, keep });
    exitCode = report(result, { debug: flag("debug") });
    // A scenario that threw is usually a harness/content mismatch rather than a real difference,
    // and the world's own console is where the explanation lives.
    if ( result.reports.some(r => r.error) ) {
      const errors = session.consoleLog.filter(l => /^\[(error|warning|pageerror)\]/.test(l));
      console.log(`\n--- world errors & warnings (${errors.length}) ---\n${errors.slice(-25).join("\n")}`);
      const { writeFileSync } = await import("node:fs");
      writeFileSync(new URL("./console.log", import.meta.url), session.consoleLog.join("\n"), "utf8");
      console.log("full world console written to test-e2e/console.log");
    }
  }

  // Every suite is also a console check: an error that leaves the build intact passes every
  // assertion above, and that is how two reached a release candidate (see lib/console-gate.mjs).
  // The sweep reports per scenario instead, and the probes and listings are diagnostics.
  const gated = SUITE_MODES.find(m => flag(m)) ?? (argv.some(a => /^--(probe-|list$|ids$|compare-item$|subclasses$|sweep$)/.test(a)) ? null : "base");
  if ( gated ) {
    await new Promise(r => setTimeout(r, 2000));   // an un-awaited render or delete lands late
    if ( !reportConsole(session.consoleLog, { mode: gated, world: worldId }) ) {
      const { writeFileSync } = await import("node:fs");
      writeFileSync(new URL("./console.log", import.meta.url), session.consoleLog.join("\n"), "utf8");
      console.log("full world console written to test-e2e/console.log");
      exitCode = 1;
    }
  }
} catch ( err ) {
  console.error(`\n${err.message}`);
  if ( session ) console.error(`--- world console tail ---\n${session.tail(50)}`);
  exitCode = 1;
} finally {
  // `--console` writes the world's console whatever happened. The suite only keeps it on a failure,
  // which is right for a diff — but some questions are *about* what the world said rather than what
  // it built, and a warning raised mid-build leaves no trace in the committed actor at all.
  if ( flag("console") && session ) {
    const { writeFileSync } = await import("node:fs");
    writeFileSync(new URL("./console.log", import.meta.url), session.consoleLog.join("\n"), "utf8");
    console.log(`\nworld console written to test-e2e/console.log (${session.consoleLog.length} lines)`);
  }
  if ( session ) await session.close();
  await server.stop();
}
process.exit(exitCode);

/* -------------------------------------------- */

/**
 * Import the in-world harness into the page and return a caller for its exports.
 *
 * The module is served from Foundry's own static route, because the repo is junction-linked into
 * `Data/modules` — so these files are real ES modules with real imports, not stringified blobs.
 * The cache-buster makes an edited harness take effect without restarting Foundry.
 */
async function load(session) {
  const bust = Date.now();
  await session.eval(async bust => {
    const url = `/modules/sogrom-dnd5e-character-creator/test-e2e/in-world/harness.mjs?v=${bust}`;
    globalThis.__harness = await import(url);
  }, bust);
  // `--keep-riders` turns off the normaliser's empty-rider strip, to check whether that strip is
  // still doing any work now the driver cleans the flag at commit.
  if ( flag("keep-riders") ) await session.eval(() => { globalThis.__keepRiders = true; });

  return (fn, arg) => session.eval(
    ({ fn, arg }) => globalThis.__harness[fn](arg),
    { fn, arg }
  );
}

/* -------------------------------------------- */
/*  The subclass sweep                           */
/* -------------------------------------------- */

/**
 * Run the sweep, one scenario at a time, appending each result to `sweep-results.jsonl` as it lands.
 *
 * Driving the loop from here rather than in the world is the whole point: a level-20 build of ninety
 * subclasses, twice each, through a rendered wizard, is measured in hours. A run that returned only
 * at the end would lose everything to one stranded flow, and there would be no way to pick it back
 * up. So each scenario crosses the bridge on its own, is written out immediately, and `--resume`
 * reads the file back to decide what is left.
 *
 * The console gets one line per scenario; the full difference list goes to the file, because sixty
 * differences across ninety scenarios is not something to read as it scrolls past.
 * @returns {Promise<number>}   The process exit code.
 */
async function runSweep(harness, session) {
  const { appendFileSync, readFileSync, existsSync, writeFileSync } = await import("node:fs");
  const level = Number(value("level") ?? 20);
  // Incremental by default, because it is what a player actually does: one level at a time, each
  // with its own commit. The single-jump walk is the special case — it is how the *creator* reaches
  // a target level in one manager, so it is still worth testing, but it is not the shape a
  // level-by-level character takes and it should not be what an unqualified `--sweep` measures.
  //
  // The two hide different bugs and neither subsumes the other: only the increments test what
  // survives a commit (a level-5 divergence that a later level papers over), while the jump alone
  // can misorder a level-20 capstone against level-4 points. Defaulting to the player's shape means
  // an unflagged run is the one whose result can be read as "would a real character come out right".
  // `--incremental` is still accepted, and now redundant, so existing scripts keep working.
  const incremental = !flag("jump");
  const mode = incremental ? "incremental" : "jump";
  // Which axis to sweep. "subclass" is the original and the default; "species" holds the class fixed
  // and varies the species instead, covering the advancements a species gains above level 1.
  const axis = value("axis") ?? "subclass";

  const plan = await harness("sweepList", { level, incremental, axis });
  if ( plan.skipped.length ) {
    console.log(`skipping ${plan.skipped.length} subclass(es):`);
    for ( const s of plan.skipped ) console.log(`  ${s.subclass.padEnd(30)} ${s.reason}`);
  }
  // A lineage no scenario picks is a coverage hole, not a skip: the run exits non-zero for it even
  // when every scenario passes. See `sweep.mjs#speciesScenarios`.
  const uncovered = plan.uncovered ?? [];
  if ( uncovered.length ) {
    console.log(`\nUNCOVERED: ${uncovered.length} lineage(s) no scenario picks — the run will fail:`);
    for ( const l of uncovered ) console.log(`  ${`${l.name} (${l.pack})`.padEnd(50)} ${l.reason}`);
  }

  let ids = plan.scenarios.map(s => s.id);

  // `--only` takes substrings, not exact ids — chasing one finding usually means "every Artificer"
  // or "every subclass of this class", and the ids are shaped `sweep:<class>/<subclass>` for it.
  if ( only ) {
    ids = ids.filter(id => only.some(q => id.includes(q)));
    if ( !ids.length ) throw new Error(`no sweep scenario matches ${JSON.stringify(only)}`);
  }

  // `--shard i/n` takes every nth scenario rather than a contiguous block, so one shard covers a
  // spread of classes instead of the first two alphabetically — a smoke test wants variety.
  const shard = value("shard");
  if ( shard ) {
    const [i, n] = shard.split("/").map(Number);
    if ( !(i >= 1 && i <= n) ) throw new Error(`--shard wants "i/n" with 1 <= i <= n, got "${shard}"`);
    ids = ids.filter((_, idx) => (idx % n) === (i - 1));
  }

  const resuming = flag("resume") && existsSync(SWEEP_RESULTS);
  if ( resuming ) {
    const done = new Set(readFileSync(SWEEP_RESULTS, "utf8").split("\n").filter(Boolean)
      .map(line => { try { return JSON.parse(line).id; } catch { return null; } }).filter(Boolean));
    const before = ids.length;
    ids = ids.filter(id => !done.has(id));
    console.log(`resuming: ${before - ids.length} already recorded, ${ids.length} to go`);

    // Resuming a file recorded under other flags splices two different runs into one baseline —
    // the failure this whole header exists to make visible. Only possible where there is a header.
    const prior = readMeta(SWEEP_RESULTS);
    const drift = prior ? describeDrift(prior, { mode, level, axis }) : [];
    if ( drift.length ) throw new Error("--resume would splice two different runs into one file: "
      + `they differ in ${drift.join(", ")}`
      + "\n    archive that file under a name of its own and start a fresh run instead.");
  }

  if ( flag("plan") ) {
    // The name carries `[class: <pack>]` whenever two modules publish a class under one identifier,
    // which is the part of a plan worth checking by eye — see `sweep.mjs#classFor`.
    const names = new Map(plan.scenarios.map(s => [s.id, s.name]));
    for ( const id of ids ) {
      const markers = (names.get(id)?.match(/\[[^\]]+\]/g) ?? []).join(" ");
      console.log(`${id}${markers ? `  ${markers}` : ""}`);
    }
    console.log(`\n${ids.length} scenario(s) at level ${level}`
      + `${uncovered.length ? `; ${uncovered.length} lineage(s) UNCOVERED` : ""}`);
    return uncovered.length ? 1 : 0;
  }

  // Without this a second unflagged run appends straight onto the first: `--resume` is the only
  // thing that ever read the file back, and nothing truncated it. Two runs then share one file,
  // later records shadowing earlier ones by id, and what is archived as a baseline is really two
  // builds spliced together — `sweep-results-scratch.jsonl` (136 records, 122 scenarios) is one,
  // and so is `sweep-results-pre-14367-aug16.jsonl` (128/125). Refusing rather than truncating
  // leaves the choice with whoever knows what the old file was worth.
  if ( existsSync(SWEEP_RESULTS) && !resuming && !flag("fresh")
    && readFileSync(SWEEP_RESULTS, "utf8").trim() ) {
    const prior = readMeta(SWEEP_RESULTS);
    throw new Error("test-e2e/sweep-results.jsonl already holds a run"
      + (prior ? ` — ${describeMeta(prior)}` : " with no header (it predates run provenance)")
      + "\n    archive it   mv sweep-results.jsonl sweep-results-<what-it-is>.jsonl"
      + "\n    continue it  node run.mjs --sweep --resume"
      + "\n    discard it   node run.mjs --sweep --fresh");
  }

  console.log(`\nsweeping ${ids.length} subclass(es) at level ${level}`
    + `${incremental ? ", one level at a time" : ", in a single jump"} → test-e2e/sweep-results.jsonl\n`);

  // The provenance header, written before the first scenario so that even an abandoned run says
  // what it was. A resumed run keeps the header it already carries.
  if ( !resuming ) {
    const meta = await sweepMeta(session, { mode, level, axis, world: worldId,
      scenarios: ids.length, shard: shard ?? null, only });
    writeFileSync(SWEEP_RESULTS, `${JSON.stringify(meta)}\n`, "utf8");
    console.log(describeMeta(meta._meta));
  }
  let passed = 0;
  let failed = 0;
  let errored = 0;

  for ( const [i, id] of ids.entries() ) {
    const position = `[${String(i + 1).padStart(3)}/${ids.length}]`;
    let r;
    try {
      r = await harness("sweepOne", { id, level, incremental, keep, render: flag("render"), axis });
    } catch ( err ) {
      // A scenario that takes the page down with it must not take the run down with it.
      r = { id, name: id, ok: false, error: err.message, differences: [], ms: 0 };
    }
    appendFileSync(SWEEP_RESULTS, `${JSON.stringify(r)}\n`, "utf8");

    // Deletion failures are orthogonal to the diff: a build can come out identical and still have
    // had a delete batch rejected on the way, so this is reported on every line rather than only
    // on failures. See the README's "Foundry 14.367" section.
    const de = r.deleteErrors?.total
      ? `  [${r.deleteErrors.total} delete error(s), first `
        + `${r.deleteErrors.first ? `${r.deleteErrors.first.side} L${r.deleteErrors.first.level}` : "unattributed"}]`
      : "";

    if ( r.error ) {
      errored++;
      console.log(`${position} ERROR ${r.name} — ${r.error.split("\n")[0]}${de}`);
    } else if ( r.ok ) {
      passed++;
      console.log(`${position} PASS  ${r.name} (${r.ms}ms)${de}`);
    } else {
      failed++;
      // The level a difference *starts* at is the useful part of an incremental run; the count at
      // level 20 is mostly that same difference still being there.
      const at = r.levels?.firstDivergence
        ? ` — diverges at level ${r.levels.firstDivergence.level}`
        + ` (${r.levels.firstDivergence.differences.length} row(s))`
        : ` — ${r.differences.length} difference(s)`;
      console.log(`${position} FAIL  ${r.name} (${r.ms}ms)${at}`
        + `: ${[...new Set(r.differences.map(d => d.path.split(".")[0]))].join(", ")}${de}`);
    }
  }

  console.log(`\n${passed} identical, ${failed} differing, ${errored} errored (of ${ids.length})`
    + `${uncovered.length ? `, ${uncovered.length} lineage(s) UNCOVERED` : ""}`);
  console.log("group sweep-results.jsonl by difference path to triage — one cause spans many subclasses");
  return (failed || errored || uncovered.length) ? 1 : 0;
}

/* -------------------------------------------- */

/**
 * Print a suite result. Returns the process exit code.
 * @param {{reports: object[], passed: number, total: number}} result
 */
function report({ reports, passed, total }, { debug = false } = {}) {
  for ( const r of reports ) {
    if ( r.error ) {
      console.log(`\nERROR  ${r.name} (${r.ms}ms)\n${indent(r.error)}`);
      printDiagnostics(r, debug);
      continue;
    }
    if ( r.ok ) {
      console.log(`\nPASS   ${r.name} (${r.ms}ms) — `
        + `${r.summary.native.items} items, ${r.summary.native.hp} hp, identical both ways`);
      printDiagnostics(r, debug);
      continue;
    }
    console.log(`\nFAIL   ${r.name} (${r.ms}ms) — ${r.differences.length} difference(s)`);
    console.log(`       native: ${r.summary.native.items} items / ${r.summary.native.hp} hp`
      + `   creator: ${r.summary.creator.items} items / ${r.summary.creator.hp} hp`);
    for ( const d of r.differences.slice(0, 60) ) {
      console.log(`  ${d.path}`);
      console.log(`      native : ${d.native}`);
      console.log(`      creator: ${d.creator}`);
    }
    if ( r.differences.length > 60 ) {
      console.log(`  … and ${r.differences.length - 60} more`);
    }
    printDiagnostics(r, debug);
  }

  const failed = total - passed;
  console.log(`\n${passed}/${total} scenarios identical${failed ? `, ${failed} failing` : ""}`);
  return failed ? 1 : 0;
}

function indent(text) {
  return text.split("\n").map(l => `       ${l}`).join("\n");
}

/**
 * Print the creator's view of the scenario: every choice its resolver raised, whether the
 * scenario answered it, and what it settled on. This is the answer to "did the creator even ask
 * about that?", which is the first question whenever a difference looks like a missing pick.
 */
function printDiagnostics(report, debug) {
  const d = report.diagnostics;
  if ( !debug || !d?.requirements ) {
    if ( !debug && d?.requirements ) console.log("       (re-run with --debug for the resolver dump)");
    return;
  }

  console.log(`\n  resolver dump — ${d.requirements.length} requirement(s) `
    + `over ${d.passes} pass(es):`);
  for ( const r of d.requirements ) {
    const mark = r.answered ? "answered" : "UNANSWERED";
    console.log(`    [${mark.padEnd(10)}] ${r.type.padEnd(12)} ${r.source.padEnd(10)} `
      + `${r.selKey}  "${r.title}" (choose ${r.count})`);
    console.log(`                   chosen : ${JSON.stringify(r.chosen)}`);
    console.log(`                   offers : ${r.options.join(", ")}`
      + `${r.moreOptions ? ` … +${r.moreOptions} more` : ""}`);
  }
  console.log(`\n  state.advChoices: ${JSON.stringify(d.advChoices, null, 2).split("\n").join("\n  ")}`);
}
