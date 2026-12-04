import { log, MODULE_ID, SETTINGS, t } from "../config.mjs";
import { allArtDirectories, artDirectoriesFor, artPathsFor, resolveOriginArt } from "./origin-art.mjs";

/**
 * The Foundry half of the art lookup: browse each art directory once, remember what was in it, and
 * hand the filename sets to the pure resolver in {@link module:data/origin-art}.
 *
 * Split from that module on purpose. Everything here touches a Foundry global (`FilePicker`,
 * `game`), and everything there is a decision about filenames; keeping the decisions on the pure
 * side is what lets 25 unit tests cover the naming irregularities without a browser.
 *
 * ## Why browse at all
 *
 * Because the alternative is constructing a path and hoping. There is no field linking a compendium
 * item to the journal page that illustrates it, so the filename is the only join, and the filenames
 * are irregular (see the note atop `origin-art.mjs`). A `<img src>` pointing at a file that isn't
 * there is a broken image on the first screen a new player sees, and a browse costs one request per
 * directory per session — three, in a typical Player's Handbook world.
 *
 * ## Players who may not browse
 *
 * `FilePicker.browse` needs the "Use File Browser" permission, which Foundry withholds from players
 * by default — so for most players every browse failed, read as "no art here", and every card fell
 * back to its icon. So the GM's client lists every art directory of every active module during its
 * `ready` warm and saves the file names to a hidden world setting ({@link publishArtListings}), and a
 * player resolves against those saved lists exactly as the GM does against live ones.
 *
 * This replaced checking each candidate file directly, which found the art but logged a 404 in the
 * player's console for every miss: a dozen for one Wizard and Acolyte card. A directory the GM has
 * never listed (no GM has loaded the world since the module or a book was installed) is not guessed
 * at either: its cards show their icons, and the player is told once per session that the artwork
 * waits on the GM. Foundry sends the setting to connected clients when the GM saves it, so the art
 * appears without a reload. Checking each file directly survives only for directories listed *empty*
 * (see The Forge below): module assets are served to anyone, so no permission is involved, and each
 * answer is cached for the session.
 *
 * ## Hosts that serve module files from somewhere else (The Forge)
 *
 * Two things differ on a host like The Forge, and neither can be seen from a local install:
 *
 *   - **A listing can come back empty for files that exist.** Premium content installed from the
 *     Bazaar is not in the plain `data` source a browse asks, so even a GM can get nothing back.
 *     When every directory a card's art could be in lists empty, that card is checked file by file
 *     rather than given up on. A real local install never lists a directory it has as empty, so there
 *     this costs nothing.
 *   - **The file may be redirected to a CDN on another domain.** A `fetch` that follows that redirect
 *     is subject to CORS and fails if the CDN doesn't allow it, which would read as "no file". So a
 *     candidate is checked by loading it as an image instead, which CORS does not govern and which
 *     follows redirects the way the page's own `<img>` will. The one that exists is then already in
 *     the browser's cache for the card that shows it.
 *
 * ## Lifetime
 *
 * Module-level, and deliberately not per-window: a player who opens the creator, closes it and
 * opens it again should not re-browse. {@link invalidateArtCache} exists for the case where the set
 * of installed modules can have changed under us, and is wired to the same signal that invalidates
 * the source cache.
 */

/** Whether this session has told the player that the artwork waits on the GM. */
let toldAwaitsGM = false;

/** directory path -> Promise<Set<string>> of the filenames in it. */
const listings = new Map();

/** file path -> Promise<boolean>: whether it exists, for users who can't browse. */
const probes = new Map();

/** Whether this user may list directories (the "Use File Browser" permission). */
function canBrowse() {
  return game.user?.isGM || !!game.user?.can?.("FILES_BROWSE");
}

/** How long an image probe may take before it counts as "not there". */
const PROBE_TIMEOUT_MS = 10_000;

/**
 * Whether one image exists, by loading it the way the card's `<img>` would. Routed through
 * `getRoute` so a world served under a route prefix is asked at the right address. See the note on
 * other hosts above for why this is an image load rather than a `HEAD` request.
 * @param {string} path  A Data-relative path, e.g. `modules/x/assets/art/wizard.webp`.
 * @returns {Promise<boolean>}
 */
function exists(path) {
  if ( probes.has(path) ) return probes.get(path);
  const url = foundry.utils.getRoute?.(path) ?? `/${path}`;
  const promise = new Promise(resolve => {
    const img = new Image();
    const done = ok => { clearTimeout(timer); img.onload = img.onerror = null; resolve(ok); };
    const timer = setTimeout(() => done(false), PROBE_TIMEOUT_MS);
    img.onload = () => done(true);
    img.onerror = () => done(false);
    img.src = url;
  });
  probes.set(path, promise);
  return promise;
}

/**
 * One card's art without a directory listing: the first candidate, in the plan's preference order,
 * that exists — the same answer a listing gives.
 * @returns {Promise<object|null>}
 */
async function probeArt(card, category) {
  // One at a time, in the plan's order, stopping at the first that loads: the same answer as
  // checking them all at once, without loading the misses after it, each of which logs a 404 in the
  // console. A book's art is usually its first or second candidate.
  for ( const candidate of artPathsFor(card, category) ) {
    if ( await exists(candidate.path) ) return candidate;
  }
  return null;
}

/**
 * The file names the GM's client saved for a directory, for a user who may not browse it, in the
 * same three answers {@link browse} gives plus one: a set (empty when the directory listed empty),
 * null when it does not exist, or undefined when the GM's client has not listed it yet.
 * @param {string} dir
 * @returns {Set<string>|null|undefined}
 */
function savedListing(dir) {
  let saved;
  try { saved = game.settings.get(MODULE_ID, SETTINGS.artListings); } catch { return undefined; }
  const dirs = saved?.dirs ?? {};
  if ( !Object.hasOwn(dirs, dir) ) return undefined;
  return Array.isArray(dirs[dir]) ? new Set(dirs[dir]) : null;
}

/**
 * List every art directory of every active module and save the file names for players who may not
 * browse ({@link savedListing}). GM only; run by the `ready` warm. Writes the setting only when the
 * lists changed, so an ordinary load costs one browse per directory and no database write.
 *
 * Only `.webp` names are kept, the only kind the resolver asks for, which keeps the setting to a
 * few kilobytes per book.
 * @returns {Promise<boolean>}  Whether the saved lists changed.
 */
export async function publishArtListings() {
  if ( !game.user?.isGM ) return false;
  const dirs = [...game.modules].filter(m => m.active).flatMap(m => allArtDirectories(m.id));
  const listed = {};
  await Promise.all(dirs.map(async dir => {
    const names = await browse(dir);
    listed[dir] = names ? [...names].filter(name => name.endsWith(".webp")).sort() : null;
  }));
  const next = { dirs: Object.fromEntries(Object.entries(listed).sort(([a], [b]) => a.localeCompare(b))) };
  const current = game.settings.get(MODULE_ID, SETTINGS.artListings) ?? {};
  if ( JSON.stringify(current) === JSON.stringify(next) ) return false;
  await game.settings.set(MODULE_ID, SETTINGS.artListings, next);
  log(`saved art listings for ${dirs.length} directories`);
  return true;
}

/**
 * Browse one directory and remember its contents. A directory that does not exist — a class module
 * with no `subjects/` — resolves to null rather than rejecting, because "this package has no species
 * art" is an ordinary answer, not a failure. It is kept apart from a directory that lists *empty*,
 * which on The Forge says nothing about what is served: a missing directory is "no art here", and
 * checking its candidate files one by one only logged a 404 for each (twelve for a Tortle from a
 * module with no art at all).
 * @param {string} dir
 * @returns {Promise<Set<string>|null>}
 */
function browse(dir) {
  if ( listings.has(dir) ) return listings.get(dir);
  // FilePicker moved namespace across Foundry versions; the details step resolves it the same way.
  const Picker = foundry.applications?.apps?.FilePicker?.implementation ?? globalThis.FilePicker;
  const promise = (async () => {
    try {
      const result = await Picker.browse("data", dir);
      // `files` are full paths; we match on basenames.
      return new Set((result?.files ?? []).map(f => f.split("/").pop()));
    } catch {
      // Almost always "directory does not exist", which is not worth a console warning on every
      // world that lacks a premium module. Logged at debug level only.
      log(`no art directory at ${dir}`);
      return null;
    }
  })();
  listings.set(dir, promise);
  return promise;
}

/**
 * Resolve banner art for a batch of cards, browsing each directory they need exactly once.
 *
 * Batched rather than per-card because the three origin cards in a Player's Handbook world touch
 * two directories between them, and doing it one card at a time would serialise three awaits behind
 * each other for no reason.
 *
 * @param {Array<{card: object, category: "class"|"species"|"background"}>} requests
 * @returns {Promise<Map<string, {path: string, packageId: string}>>}
 *   Keyed by card uuid. A card with no match is simply absent from the map, which is the caller's
 *   signal to fall back to the item's own icon.
 */
export async function resolveArtFor(requests) {
  const out = new Map();
  const wanted = (requests ?? []).filter(r => r?.card?.uuid);
  if ( !wanted.length ) return out;

  // Live listings for a user who may browse; the GM's saved ones for a user who may not.
  const dirs = artDirectoriesFor(wanted);
  const sets = new Map();
  const browsing = canBrowse();
  if ( browsing ) await Promise.all(dirs.map(async dir => sets.set(dir, await browse(dir))));
  else for ( const dir of dirs ) sets.set(dir, savedListing(dir));
  if ( !browsing && dirs.some(dir => sets.get(dir) === undefined) && !toldAwaitsGM ) {
    toldAwaitsGM = true;
    globalThis.ui?.notifications?.info(t("notify.artAwaitsGM"));
  }

  const unlisted = [];
  for ( const { card, category } of wanted ) {
    const art = resolveOriginArt(card, category, dir => sets.get(dir) ?? null);
    if ( art ) { out.set(card.uuid, art); continue; }
    // Every directory this card could draw on listed empty: on a host that serves packages from
    // elsewhere that says nothing about whether the files exist, so ask about each one directly. A
    // directory that does not exist, or that no GM has listed for a player yet, is not guessed at.
    const cardDirs = [...new Set(artPathsFor(card, category).map(c => c.dir))];
    if ( cardDirs.length && cardDirs.every(dir => sets.get(dir) && !sets.get(dir).size) ) {
      unlisted.push({ card, category });
    }
  }
  await Promise.all(unlisted.map(async ({ card, category }) => {
    const art = await probeArt(card, category);
    if ( art ) out.set(card.uuid, art);
  }));
  return out;
}

/**
 * Whether any art at all was found for a package — used for the credit line, which should name the
 * books actually on screen rather than every book installed.
 * @param {Map<string, {packageId: string}>} art
 * @returns {string[]}  Package titles, deduplicated, in the order they were first used.
 */
export function creditFor(art) {
  const seen = new Set();
  const titles = [];
  for ( const { packageId } of art.values() ) {
    if ( seen.has(packageId) ) continue;
    seen.add(packageId);
    const title = game.modules.get(packageId)?.title;
    if ( title ) titles.push(title);
  }
  return titles;
}

/** Drop everything, so the next lookup re-browses. Called when the installed content may have changed. */
export function invalidateArtCache() {
  listings.clear();
  probes.clear();
  toldAwaitsGM = false;
}
