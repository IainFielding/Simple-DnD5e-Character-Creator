import { MODULE_ID, SETTINGS, systemRulesEdition } from "../config.mjs";
import { getSources, warmSources, warmStatus } from "./source-cache.mjs";
import { forEachLimit } from "./concurrency.mjs";
import { advancementTitle } from "./advancement-util.mjs";

/**
 * The diagnostics report behind the settings menu's Diagnostics window (app/diagnostics.mjs).
 *
 * Written for a bug report. Issue #94 arrived as "the Artificer stops before Equipment" with no
 * logs, and the cause turned out to be visible in three facts a player can't see and a GM rarely
 * thinks to mention: the world's rules version, which compendium packs dnd5e is hiding, and what
 * the creator built from what was left (a 2014 class with no 2014 backgrounds to pick). This
 * collects those facts, the recent console errors, and the versions, as Markdown that pastes
 * straight into a GitHub issue.
 *
 * Nothing that names the table goes in it: no world title, user names, or character names of its
 * own making. A captured console message may still quote a character's name, which the window says.
 */

/** How many console messages are kept: the most recent ones, which are the ones a report needs. */
const MAX_MESSAGES = 40;

/** How much of a single console message is kept. A stack past this is rarely the useful part. */
const MAX_MESSAGE_LENGTH = 800;

/** @type {{level: string, time: string, text: string, count: number}[]} */
const messages = [];

let captureInstalled = false;

/**
 * Start keeping the console's errors and warnings, and uncaught errors and rejections, for the
 * report. Called once, as main.mjs is first imported, so a failure during `init` is caught too.
 *
 * `console.error` and `console.warn` are wrapped rather than replaced: the original still runs
 * first with the same arguments, so the browser console and anything else watching it see exactly
 * what they did before. The wrapper only copies a string of the message into a small ring buffer,
 * and never throws.
 */
export function installErrorCapture() {
  if ( captureInstalled ) return;
  captureInstalled = true;
  for ( const level of ["error", "warn"] ) {
    const original = console[level];
    if ( typeof original !== "function" ) continue;
    console[level] = function(...args) {
      original.apply(this, args);
      record(level, args);
    };
  }
  globalThis.addEventListener?.("error", event => record("uncaught", [event.error ?? event.message]));
  globalThis.addEventListener?.("unhandledrejection", event => record("unhandled rejection", [event.reason]));
}

/**
 * Add one message to the buffer. A repeat of the last message bumps its count instead of filling
 * the buffer with copies, which is what a failure inside a loop would otherwise do.
 * @param {string} level
 * @param {any[]} args
 */
export function record(level, args) {
  try {
    const text = args.map(stringify).join(" ").slice(0, MAX_MESSAGE_LENGTH);
    const last = messages.at(-1);
    if ( last && (last.level === level) && (last.text === text) ) {
      last.count++;
      return;
    }
    messages.push({ level, time: new Date().toISOString().slice(11, 19), text, count: 1 });
    if ( messages.length > MAX_MESSAGES ) messages.splice(0, messages.length - MAX_MESSAGES);
  } catch {
    // A diagnostic must never be the thing that breaks the page.
  }
}

/** The captured messages, oldest first. */
export function capturedMessages() {
  return messages.map(m => ({ ...m }));
}

/** Empty the buffer. For tests. */
export function clearCapturedMessages() {
  messages.length = 0;
}

/** One console argument as text: an error as its stack (which starts with its message). */
function stringify(arg) {
  if ( arg instanceof Error ) return arg.stack || `${arg.name}: ${arg.message}`;
  if ( typeof arg === "string" ) return arg;
  try {
    return JSON.stringify(arg) ?? String(arg);
  } catch {
    return String(arg);
  }
}

/* -------------------------------------------- */

/**
 * Gather everything the report shows. Async because the creator's view of the content is read
 * through the same warmed source index the wizard uses, so the report shows what a player would be
 * offered, not a second opinion about it.
 * @returns {Promise<object>}
 */
export async function collectDiagnostics() {
  const data = {
    generated: new Date().toISOString(),
    foundry: game.release?.version ?? game.version ?? "unknown",
    system: { id: game.system?.id, version: game.system?.version },
    creator: game.modules.get(MODULE_ID)?.version ?? "unknown",
    rulesSetting: settingOrNull("dnd5e", "rulesVersion"),
    edition: systemRulesEdition(),
    viewer: game.user?.isGM ? "GM" : "player",
    browser: globalThis.navigator?.userAgent ?? "unknown",
    modules: [...game.modules].filter(m => m.active)
      .map(m => ({ id: m.id, version: m.version ?? "" }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    packs: collectPacks(),
    settings: collectSettings(),
    creatorView: null,
    creatorError: null,
    contentChecks: null,
    contentChecksError: null,
    warm: null,
    messages: capturedMessages()
  };
  try {
    await warmSources();
    data.creatorView = await collectCreatorView();
  } catch ( err ) {
    data.creatorError = String(err?.stack ?? err?.message ?? err);
  }
  // Separate from the view above, so a failure checking content still leaves the offer table.
  if ( data.creatorView ) {
    try {
      data.contentChecks = await collectContentChecks();
    } catch ( err ) {
      data.contentChecksError = String(err?.message ?? err);
    }
  }
  data.warm = warmStatus();
  return data;
}

/** A setting's value, or null when it isn't registered (an older system, or a test). */
function settingOrNull(namespace, key) {
  try {
    return game.settings.get(namespace, key);
  } catch {
    return null;
  }
}

/**
 * Every Item and Actor pack, with dnd5e's verdict on whether its Compendium Browser (and so the
 * creator) reads it, and why. The why is the point: dnd5e hides the other rules edition's packs by
 * default, which looks exactly like missing content from the creator's side.
 */
function collectPacks() {
  const config = settingOrNull("dnd5e", "packSourceConfiguration") ?? {};
  const browser = globalThis.dnd5e?.applications?.settings?.CompendiumBrowserSettingsConfig;
  const out = [];
  for ( const pack of game.packs ) {
    if ( (pack.documentName !== "Item") && (pack.documentName !== "Actor") ) continue;
    let enabled = null;
    try {
      if ( typeof browser?.isSourceEnabled === "function" ) enabled = !!browser.isSourceEnabled(pack);
    } catch {
      enabled = null;
    }
    out.push({
      collection: pack.collection,
      type: pack.documentName,
      packageType: pack.metadata.packageType ?? "",
      edition: pack.metadata.flags?.dnd5e?.rulesVersion ?? null,
      setting: (pack.collection in config) ? !!config[pack.collection] : null,
      enabled,
      visible: pack.visible !== false
    });
  }
  return out.sort((a, b) => a.collection.localeCompare(b.collection));
}

/**
 * This module's settings, as stored. The two inventory objects and the art-folder cache are
 * summarised to their sizes: they are long lists, and nothing in them has caused a bug the size
 * didn't already show.
 */
function collectSettings() {
  const out = {};
  for ( const key of Object.values(SETTINGS) ) {
    const value = settingOrNull(MODULE_ID, key);
    if ( key === SETTINGS.storeConfig ) {
      out[key] = value && {
        priceMultiplier: value.priceMultiplier,
        inventory: Array.isArray(value.inventory) ? `${value.inventory.length} item(s)` : "default"
      };
    } else if ( key === SETTINGS.artListings ) {
      const dirs = Object.values(value?.dirs ?? {});
      out[key] = value && `${dirs.length} folder(s), ${dirs.reduce((n, d) => n + (d?.length ?? 0), 0)} file(s)`;
    } else if ( key === SETTINGS.magicShopConfig ) {
      out[key] = value && {
        inventory: `${value.inventory?.length ?? 0} item(s)`,
        wealthTable: value.wealthTable ? "custom" : "default"
      };
    } else {
      out[key] = value;
    }
  }
  return out;
}

/**
 * What the creator offers, read from its own source index: every class, and for each the origins
 * and subclasses its edition gets. This is where issue #94 would have shown itself at once, as a
 * 2014 class with zero backgrounds.
 */
async function collectCreatorView() {
  const { source } = getSources();
  const byEdition = cards => {
    const out = {};
    for ( const c of cards ) out[c.rules ?? "none"] = (out[c.rules ?? "none"] ?? 0) + 1;
    return out;
  };
  const allSpecies = source.species();
  const allBackgrounds = source.backgrounds();
  const classes = [];
  for ( const cls of source.classes() ) {
    const rules = cls.rules ?? null;
    let subclasses = null;
    let allSubclasses = null;
    try {
      subclasses = (await source.subclasses(cls.identifier, { rules })).length;
      allSubclasses = (await source.subclasses(cls.identifier)).length;
    } catch {
      // Left null: the report shows "?" for a class whose subclasses could not be read.
    }
    classes.push({
      name: cls.name,
      identifier: cls.identifier,
      rules,
      pack: packOf(cls.uuid),
      species: source.species({ rules }).length,
      backgrounds: source.backgrounds({ rules }).length,
      speciesFallback: !!source.originFallback?.("species", rules),
      backgroundFallback: !!source.originFallback?.("background", rules),
      subclasses,
      allSubclasses
    });
  }
  return {
    classes,
    species: byEdition(allSpecies),
    backgrounds: byEdition(allBackgrounds)
  };
}

/* -------------------------------------------- */
/*  Content checks                              */
/* -------------------------------------------- */

/** How many content findings the report lists before summarising the rest. */
const MAX_FINDINGS = 60;

/** Items whose content is checked at once. Reading a feature from a pack is the slow part. */
const CHECK_CONCURRENCY = 8;

/**
 * Advancement data that dnd5e accepts but that no player can finish, or that only dnd5e's
 * replacement rule rescues, in the classes, species and backgrounds the creator offers and the
 * features they grant. Imported content is where these turn up. Issue #94's Thieves' Cant asked for
 * two languages from a list of one, and finding that took an exchange of exports a line here would
 * have saved.
 *
 * Checks, per item:
 * - **Trait choices** (proficiencies, languages, masteries) whose list, once the advancement's own
 *   grants are taken out, holds fewer options than the picks asked for. With `allowReplacements`
 *   dnd5e offers every trait of the same type for the rest; without it the choice can't be finished.
 *   Expertise choices are skipped: their options depend on the character, not the item.
 * - **Item choices** whose fixed list holds fewer items than the picks asked for across all levels,
 *   where dropping or browsing for another item isn't allowed.
 * - **Grants and item-choice lists that point at an item that doesn't exist**, as left behind when a
 *   pack is renamed or an import is partly redone.
 * @returns {Promise<{item: string, pack: string, level: number|null, advancement: string, problem: string}[]>}
 */
export async function collectContentChecks() {
  const { source } = getSources();
  const origins = [...source.classes(), ...source.species(), ...source.backgrounds()];
  const findings = [];
  const seen = new Set();
  const features = new Set();
  await forEachLimit(origins, CHECK_CONCURRENCY, async card => {
    const doc = await loadForCheck(card.uuid);
    if ( !doc ) return;
    seen.add(card.uuid);
    findings.push(...await checkItem(doc, card.uuid, granted => features.add(granted)));
  });
  // One level down: the features those origins grant, where an imported language or skill choice
  // usually lives. Not recursed further — a grant of a grant is rare, and each level costs a read.
  await forEachLimit([...features].filter(u => !seen.has(u)), CHECK_CONCURRENCY, async uuid => {
    const doc = await loadForCheck(uuid);
    if ( doc ) findings.push(...await checkItem(doc, uuid));
  });
  return findings.sort((a, b) => (a.item.localeCompare(b.item)) || ((a.level ?? 0) - (b.level ?? 0)));
}

/** An item for checking, or null when it can't be read (reported elsewhere as a missing reference). */
async function loadForCheck(uuid) {
  try {
    return await fromUuid(uuid);
  } catch {
    return null;
  }
}

/** An item's advancement data, whether stored as an array or keyed by id. */
function advancementData(doc) {
  const raw = doc?._source?.system?.advancement ?? doc?.system?.advancement ?? [];
  return Array.isArray(raw) ? raw : Object.values(raw);
}

/** Whether a reference resolves, read from the pack index so nothing is loaded. */
function resolves(uuid) {
  try {
    return !!fromUuidSync(uuid, { strict: false });
  } catch {
    return false;
  }
}

/**
 * The findings for one item's own advancements.
 * @param {Item5e} doc
 * @param {string} uuid
 * @param {(uuid: string) => void} [onGrant]   Told about each item a grant hands out, to check next.
 */
export async function checkItem(doc, uuid, onGrant = null) {
  const out = [];
  const finding = (adv, problem) => out.push({
    item: doc.name, pack: packOf(uuid), level: Number.isFinite(adv.level) ? adv.level : null,
    advancement: advancementTitle(adv) || adv.type, problem
  });
  for ( const adv of advancementData(doc) ) {
    const cfg = adv.configuration ?? {};
    if ( adv.type === "Trait" ) {
      const problem = await traitProblem(cfg);
      if ( problem ) finding(adv, problem);
    } else if ( adv.type === "ItemGrant" ) {
      for ( const ref of cfg.items ?? [] ) {
        const target = typeof ref === "string" ? ref : ref?.uuid;
        if ( !target ) continue;
        if ( !resolves(target) ) finding(adv, `grants ${target}, which doesn't exist`);
        else onGrant?.(target);
      }
    } else if ( adv.type === "ItemChoice" ) {
      const pool = (cfg.pool ?? []).map(p => (typeof p === "string" ? p : p?.uuid)).filter(Boolean);
      const missing = pool.filter(u => !resolves(u));
      for ( const target of missing ) finding(adv, `lists ${target}, which doesn't exist`);
      const asked = Object.values(cfg.choices ?? {})
        .reduce((n, c) => n + (typeof c === "number" ? c : (c?.count ?? 0)), 0);
      const usable = pool.length - missing.length;
      if ( !cfg.allowDrops && pool.length && (usable < asked) ) {
        finding(adv, `asks for ${asked} item(s) across its levels but lists only ${usable}, and doesn't allow others`);
      }
    }
  }
  return out;
}

/**
 * What is wrong with one Trait advancement's choices, or null. Pools are expanded by dnd5e itself
 * (`Trait.mixedChoices`), so a wildcard counts as everything it stands for.
 * @param {object} cfg   The advancement's configuration.
 * @returns {Promise<string|null>}
 */
export async function traitProblem(cfg) {
  const mode = cfg.mode || "default";
  if ( !["default", "mastery"].includes(mode) ) return null;
  const Trait = globalThis.dnd5e?.documents?.Trait;
  if ( typeof Trait?.mixedChoices !== "function" ) return null;
  const grants = new Set(cfg.grants ?? []);
  const problems = [];
  for ( const choice of cfg.choices ?? [] ) {
    const count = choice?.count ?? 0;
    const pool = Array.from(choice?.pool ?? []);
    if ( !count || !pool.length ) continue;
    let options;
    try {
      options = [...(await Trait.mixedChoices(new Set(pool))).asSet()]
        .filter(k => !grants.has(k) && !k.endsWith(":ALL"));
    } catch {
      continue;
    }
    if ( options.length >= count ) continue;
    const types = new Set(pool.map(k => String(k).split(":")[0]));
    const listed = `asks for ${count} from [${pool.join(", ")}] but that offers ${options.length}`;
    problems.push(cfg.allowReplacements && (types.size === 1)
      ? `${listed}; dnd5e and the creator offer any ${[...types][0]} for the rest`
      : `${listed}, so it can't be finished`);
  }
  return problems.length ? problems.join("; ") : null;
}

/** `Compendium.<package>.<pack>.Item.<id>` → `<package>.<pack>`. */
export function packOf(uuid) {
  const parts = String(uuid ?? "").split(".");
  return (parts[0] === "Compendium") && (parts.length > 2) ? `${parts[1]}.${parts[2]}` : String(uuid ?? "");
}

/* -------------------------------------------- */

/** How dnd5e stores the edition, as a reader would write it. */
const EDITION_LABEL = { modern: "2024", legacy: "2014" };

/**
 * The report as Markdown, ready to paste into a GitHub issue. Pure: every fact comes in `data`.
 * @param {object} data   From {@link collectDiagnostics}.
 * @returns {string}
 */
export function formatDiagnostics(data) {
  const lines = [];
  const push = (...l) => lines.push(...l);

  push("### Simple D&D Character Creator diagnostics", "");
  push(`- Generated: ${data.generated}`);
  push(`- Foundry: ${data.foundry}`);
  push(`- System: ${data.system?.id ?? "?"} ${data.system?.version ?? "?"}`);
  push(`- Character Creator: ${data.creator}`);
  push(`- Rules version: ${data.rulesSetting ?? "not set"} (the creator reads it as ${data.edition})`);
  push(`- Generated by: ${data.viewer}`);
  push(`- Browser: ${data.browser}`, "");

  push("#### What the creator offers", "");
  if ( data.creatorView ) {
    const v = data.creatorView;
    push(`- Species by edition: ${formatCounts(v.species)}`);
    push(`- Backgrounds by edition: ${formatCounts(v.backgrounds)}`, "");
    push("| Class | Edition | Pack | Species | Backgrounds | Subclasses offered (of all) |");
    push("| --- | --- | --- | --- | --- | --- |");
    for ( const c of v.classes ) {
      const sp = `${c.species}${c.speciesFallback ? " (other edition)" : ""}`;
      const bg = `${c.backgrounds}${c.backgroundFallback ? " (other edition)" : ""}`;
      const sub = c.subclasses == null ? "?" : `${c.subclasses} (of ${c.allSubclasses})`;
      push(`| ${c.name} | ${c.rules ?? "none"} | ${c.pack} | ${sp} | ${bg} | ${sub} |`);
    }
    if ( !v.classes.length ) push("| (no classes found) | | | | | |");
  } else {
    push("The creator could not read the compendiums:", "", "```text", data.creatorError ?? "unknown error", "```");
  }
  push("");

  push(...formatContentChecks(data), "");

  const failed = (data.warm?.phases ?? []).filter(p => p.error || !p.done);
  if ( failed.length ) {
    push("#### Loading problems", "");
    for ( const p of failed ) push(`- ${p.name}: ${p.error ?? `still running after ${p.ms} ms`}`);
    push("");
  }

  push("#### Compendium sources", "");
  push("Packs dnd5e's Compendium Browser does not read are hidden from the creator too.", "");
  const hidden = data.packs.filter(p => p.enabled === false);
  const shown = data.packs.filter(p => p.enabled !== false);
  push(`- Read: ${shown.length}`);
  for ( const p of shown ) push(`  - ${formatPack(p)}`);
  push(`- Hidden: ${hidden.length}`);
  for ( const p of hidden ) push(`  - ${formatPack(p)}`);
  push("");

  push("#### Active modules", "");
  for ( const m of data.modules ) push(`- ${m.id} ${m.version}`);
  if ( !data.modules.length ) push("- (none)");
  push("");

  push("#### Character Creator settings", "");
  for ( const [key, value] of Object.entries(data.settings) ) push(`- ${key}: ${formatValue(value)}`);
  push("");

  push("#### Recent console errors and warnings", "");
  if ( data.messages.length ) {
    push("```text");
    for ( const m of data.messages ) {
      push(`[${m.time}] ${m.level}${m.count > 1 ? ` (x${m.count})` : ""}: ${m.text}`);
    }
    push("```");
  } else {
    push("None since the page was loaded.");
  }
  return `${lines.join("\n")}\n`;
}

/**
 * The content-check section's lines: one per finding, capped, or a line saying nothing was found.
 * @param {object} data
 * @returns {string[]}
 */
export function formatContentChecks(data) {
  const lines = ["#### Content checks", ""];
  if ( data.contentChecksError ) return [...lines, `The checks could not run: ${data.contentChecksError}`];
  const found = data.contentChecks;
  if ( !found ) return [...lines, "Not run: the creator could not read the compendiums."];
  if ( !found.length ) return [...lines, "No problems found in the classes, species and backgrounds offered, or the features they grant."];
  lines.push("Choices in the offered content that a player can't finish as written, and broken references.", "");
  for ( const f of found.slice(0, MAX_FINDINGS) ) {
    const level = f.level == null ? "" : `, level ${f.level}`;
    lines.push(`- ${f.item} (${f.pack}${level}), "${f.advancement}": ${f.problem}`);
  }
  if ( found.length > MAX_FINDINGS ) lines.push(`- …and ${found.length - MAX_FINDINGS} more`);
  return lines;
}

function formatCounts(counts = {}) {
  const entries = Object.entries(counts);
  return entries.length ? entries.map(([k, n]) => `${k}: ${n}`).join(", ") : "none";
}

function formatPack(p) {
  const edition = p.edition ? `, ${EDITION_LABEL[p.edition] ?? p.edition} rules` : "";
  let why = "";
  if ( p.setting === false ) why = ", switched off in Compendium Browser Sources";
  else if ( p.setting === true ) why = ", switched on in Compendium Browser Sources";
  else if ( (p.enabled === false) && p.edition ) why = ", hidden by default as the other rules edition";
  const visible = p.visible ? "" : ", not visible to this user";
  return `${p.collection} (${p.type}, ${p.packageType || "unknown package"}${edition}${why}${visible})`;
}

function formatValue(value) {
  if ( value == null ) return "unset";
  if ( typeof value === "object" ) return JSON.stringify(value);
  return String(value);
}
