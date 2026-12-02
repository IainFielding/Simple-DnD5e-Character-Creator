/**
 * Shared compendium helpers for the data layer. Kept tiny and dependency-free so the
 * spell and equipment loaders can share one definition of "which packs count".
 *
 * For a junior dev: a "compendium pack" is a Foundry content library (a bundle of Items,
 * Actors, etc.) shipped by a system or module — e.g. the dnd5e classes pack, or the PHB
 * module's spells pack. A GM can toggle sources on/off in dnd5e's settings, and these two
 * helpers answer "which packs are we allowed to read from?" so every loader agrees.
 */

/**
 * The set of pack collection ids the world's dnd5e source configuration leaves
 * enabled, or `null` when nothing is excluded (meaning: don't filter at all).
 * Mirrors how the Compendium Browser honours `packSourceConfiguration`.
 * @returns {Set<string>|null}
 */
export function getEnabledPacks() {
  // Asked of dnd5e's own rule, the one its Compendium Browser — and so our origin grids — applies:
  // the GM's per-pack source settings, and by default no pack of the *other* rules edition (no 2014
  // SRD pack in a 2024 world, and the reverse). Asking the same function keeps the spell, equipment
  // and feat scans in step with the grids. It exists from dnd5e 6.1, the module's minimum.
  const config = dnd5e?.applications?.settings?.CompendiumBrowserSettingsConfig;
  if ( typeof config?.isSourceEnabled !== "function" ) return null;
  try {
    const sources = new Set();
    let excluded = false;
    for ( const pack of game.packs ) {
      if ( pack.documentName !== "Actor" && pack.documentName !== "Item" ) continue;
      if ( config.isSourceEnabled(pack) ) sources.add(pack.collection);
      else excluded = true;
    }
    return excluded ? sources : null;
  } catch {
    return null;
  }
}

/**
 * Whether a pack should be scanned for dnd5e content: it must hold Items, belong to dnd5e (or
 * declare no system at all), and — when source filtering is active — be in the enabled set.
 *
 * The system guard applies in both cases. `packSourceConfiguration` only ever names packs the
 * GM has switched *off*, so a foreign system's pack is absent from it and therefore counts as
 * "enabled"; without this check an enabled set would let it through, which is exactly what the
 * "never trawl unrelated systems" rule exists to prevent.
 * @param {CompendiumCollection} pack
 * @param {Set<string>|null} enabled  Result of {@link getEnabledPacks}.
 */
export function isUsableItemPack(pack, enabled) {
  if ( pack.metadata.type !== "Item" ) return false;
  if ( pack.metadata.system && pack.metadata.system !== "dnd5e" ) return false;
  return enabled ? enabled.has(pack.collection) : true;
}

/**
 * Index every usable Item pack once, with {@link itemIndexFields}, before anything else reads them.
 *
 * Foundry's `getIndex` shares no fetch in flight and records the fields it holds only when a fetch
 * finishes. So in the `ready` warm, where `packIndex`, several `CompendiumBrowser.fetch` passes and
 * dnd5e's own `getBaseItem` all reach the same pack within a second or two, each one that arrived
 * while another's fetch was still running fetched the pack again: the 2024 equipment pack four
 * times. Indexed first, with every field those readers ask for, each later request is a subset of
 * what the pack already holds and is answered without a round trip.
 * @returns {Promise<void>}
 */
export async function primeItemIndexes() {
  const enabled = getEnabledPacks();
  const packs = [...(globalThis.game?.packs ?? [])].filter(pack => isUsableItemPack(pack, enabled));
  await Promise.all(packs.map(pack => packIndex(pack).catch(() => null)));
}

/**
 * What {@link packIndex} has fetched per pack: whether it has indexed at all, the extra fields it
 * has asked for, the fetch in flight, and fields waiting on that fetch to ask for next.
 * @type {WeakMap<CompendiumCollection, {index: any, fetched: Set<string>, queued: Set<string>, pending: Promise|null}>}
 */
let indexState = new WeakMap();

/**
 * The index fields every Item-pack read on the warm path asks for, requested together.
 *
 * Foundry's `getIndex` rebuilds whenever a request is not a subset of the *latest* request's
 * fields, and dnd5e's `CompendiumBrowser.fetch` calls it too, with whatever fields its caller
 * names. So as long as each reader asked for its own few fields, readers took turns knocking each
 * other's set out and every pack was re-indexed seven or eight times in one warm. With everyone —
 * {@link packIndex} and each `CompendiumBrowser.fetch` this module makes — asking for this one set,
 * the first read indexes a pack and every later one is a subset of it.
 *
 * Kept to small scalar fields: the magic shop's descriptions are asked for by the magic shop alone,
 * rather than being pulled for every item in every pack. `system.container` and `system.level` are
 * here because `CompendiumBrowser.fetch` adds them itself (its container filter, the spell-level
 * filter), and a set missing them would never be the superset. No field may sit under another here:
 * Foundry builds the projection with `setProperty`, and a parent plus a sub-path throws server-side.
 */
export const ITEM_INDEX_FIELDS = Object.freeze([
  "type", "system.identifier", "system.classIdentifier", "system.source", "system.container",
  "system.level", "system.school", "system.properties",
  "system.activation.type", "system.activation.value", "system.range.units", "system.range.value",
  "system.type.value", "system.type.baseItem", "system.type.subtype",
  "system.prerequisites.level", "system.prerequisites.items"
]);

/**
 * {@link ITEM_INDEX_FIELDS} plus the fields dnd5e's own trait lookups index items by. Every Item
 * index request this module makes — {@link packIndex} and each `CompendiumBrowser.fetch` — asks
 * for exactly this set.
 *
 * Foundry's `getIndex` remembers only the field set of its latest request. dnd5e's `getBaseItem`
 * indexes equipment packs by `system.type.value` and each trait's subtype path, which our list
 * lacked, so its request mid-warm refetched the pack and replaced the remembered set, and our next
 * read refetched it again: the equipment packs were indexed five to seven times each. With its
 * fields in ours, its request is a subset of what is already there and costs nothing. Built at call
 * time because the trait paths come from `CONFIG.DND5E`, which a module may extend.
 * @returns {string[]}
 */
export function itemIndexFields() {
  const traits = Object.values(globalThis.CONFIG?.DND5E?.traits ?? {})
    .map(trait => trait?.subtypes?.keyPath).filter(Boolean).map(path => `system.${path}`);
  return collapseFields([...ITEM_INDEX_FIELDS, "system.type.value", ...traits]);
}

/**
 * Drop any field whose parent is also present — the parent carries it, and asking for both throws.
 * @param {Iterable<string>} fields
 * @returns {string[]}
 */
export function collapseFields(fields) {
  const all = [...new Set(fields)];
  return all.filter(f => !all.some(g => (g !== f) && f.startsWith(`${g}.`)));
}

/** Whether `field` is in `fetched`, or sits under a field that is. */
function covered(field, fetched) {
  for ( let path = field; ; ) {
    if ( fetched.has(path) ) return true;
    const dot = path.lastIndexOf(".");
    if ( dot < 0 ) return false;
    path = path.slice(0, dot);
  }
}

/**
 * A pack's index carrying at least `fields` — `pack.getIndex` without the thrashing.
 *
 * Foundry's `getIndex` remembers only the field set of its *latest* request: asking for
 * `["system.level"]` and then `["system.identifier"]` makes the next `["system.level"]` go back to
 * the server, though the entries still hold it (fetched data is merged into them, never removed).
 * Nor does it share a fetch already in flight. With a dozen loaders each asking the same packs for
 * a different field set, concurrently, one creator open rebuilt the PHB spell index 162 times.
 *
 * So the fields fetched are remembered here, per pack, and a request they cover returns the index
 * without a round trip. A request that needs more asks in one call for everything fetched so far,
 * its own fields and, for an Item pack, {@link ITEM_INDEX_FIELDS}; requests arriving while it runs
 * wait for it and then fold their fields into the next one, so concurrent callers cost one fetch
 * each round rather than one each.
 * @param {CompendiumCollection} pack
 * @param {{fields?: string[]}} [options]
 * @returns {Promise<Collection>}  What `getIndex` returned — for a real pack, `pack.index` itself.
 */
export async function packIndex(pack, { fields = [] } = {}) {
  let state = indexState.get(pack);
  if ( !state ) indexState.set(pack, state = { index: null, fetched: new Set(), queued: new Set(), pending: null });
  for ( ;; ) {
    if ( state.index && fields.every(f => covered(f, state.fetched)) ) return state.index;
    if ( state.pending ) {
      for ( const f of fields ) state.queued.add(f);
      await state.pending.catch(() => {});
      continue;
    }
    const shared = (pack.documentName ?? pack.metadata?.type) === "Item" ? itemIndexFields() : [];
    const union = collapseFields([...state.fetched, ...state.queued, ...fields, ...shared]);
    state.queued.clear();
    state.pending = pack.getIndex({ fields: union }).then(index => {
      state.index = index;
      for ( const f of union ) state.fetched.add(f);
    }).finally(() => { state.pending = null; });
    await state.pending;
  }
}

/** Forget what {@link packIndex} has fetched, so the next request goes back to the server. */
export function resetPackIndexes() {
  indexState = new WeakMap();
}

/** Pack collection id → the batch of ids {@link loadDocument} will ask that pack for next tick. */
const pendingBatches = new Map();
/** `${pack}.${id}` → the load already under way for it, so concurrent asks share one. */
const inflight = new Map();

/**
 * `fromUuid`, batched: a compendium document asked for in the same tick as others from its pack is
 * fetched with them in one `getDocuments({_id__in})` request.
 *
 * The `ready` warm runs six phases at once, each with eight loads in flight, and every `fromUuid`
 * of an uncached compendium document is its own server round trip — about nine hundred of them,
 * each waiting behind the others. Foundry's `getDocument` does not share a load already in flight
 * either, so two phases asking for the same class fetched it twice. Here, the asks for one pack
 * within a tick become one request, a document already being fetched is not fetched again, and
 * what comes back is cached in the pack exactly as `getDocument` would cache it — so a later
 * `fromUuid` or `fromUuidSync` finds it.
 *
 * Anything that is not a top-level compendium document (a world item, an embedded page, a
 * relative link) goes to `fromUuid` unchanged, as does every ask when `parseUuid` is unavailable.
 * Never rejects: a document that cannot be loaded resolves `null`, as `fromUuid(...).catch(() =>
 * null)` did at every call site this replaces.
 * @param {string} uuid
 * @returns {Promise<foundry.abstract.Document|null>}
 */
export function loadDocument(uuid) {
  let parsed = null;
  try { parsed = foundry.utils.parseUuid?.(uuid) ?? null; } catch { parsed = null; }
  const pack = parsed?.collection;
  const batchable = pack && (typeof pack.getDocuments === "function") && pack.metadata
    && !parsed.embedded?.length && parsed.documentId;
  if ( !batchable ) return Promise.resolve().then(() => fromUuid(uuid)).catch(() => null);

  const id = parsed.documentId;
  const cached = pack.get?.(id);
  if ( cached instanceof foundry.abstract.Document ) return Promise.resolve(cached);
  const key = `${pack.collection}.${id}`;
  if ( inflight.has(key) ) return inflight.get(key);

  let batch = pendingBatches.get(pack.collection);
  if ( !batch ) {
    batch = { pack, waiters: new Map() };
    pendingBatches.set(pack.collection, batch);
    setTimeout(() => flushBatch(batch), 0);
  }
  const promise = new Promise(resolve => batch.waiters.set(id, { uuid, resolve }));
  inflight.set(key, promise);
  return promise;
}

/** Send one pack's queued ids as a single request, and settle every ask waiting on it. */
async function flushBatch(batch) {
  const { pack, waiters } = batch;
  pendingBatches.delete(pack.collection);
  let docs = null;
  try {
    docs = await pack.getDocuments({ _id__in: [...waiters.keys()] });
  } catch ( err ) {
    // This file stays dependency-free (see the header), so not the module's `log`. Rare: the
    // documents are then loaded one at a time, as before.
    console.warn(`Character Creator | batched load from ${pack.collection} failed, loading one at a time`, err);
  }
  const byId = new Map((docs ?? []).map(d => [d.id, d]));
  for ( const [id, { uuid, resolve }] of waiters ) {
    inflight.delete(`${pack.collection}.${id}`);
    if ( !docs ) resolve(Promise.resolve().then(() => fromUuid(uuid)).catch(() => null));
    // The pack's cached instance first, so every caller holds the same document, as with fromUuid.
    else resolve(pack.get?.(id) ?? byId.get(id) ?? null);
  }
}

/**
 * The index entry a compendium document's UUID points at, read from its pack's index rather than by
 * loading the document.
 *
 * For a caller that wants only what an index holds (name, img, type and {@link ITEM_INDEX_FIELDS}),
 * this is the cheap way to ask. `fromUuid` is one server round trip per document, and the `ready`
 * warm made some 1,800 of them, each queued behind the rest (842ms on average). An index is one
 * request per pack, shared with every other reader through {@link packIndex}. A document that does
 * not exist costs nothing either: `fromUuid` caches no miss, so each of the warm's 49 dangling
 * spell-list references went back to the server about six times.
 *
 * Three answers, and the caller must tell them apart:
 *   - the entry, when the pack holds the document;
 *   - `null`, when the pack is there and holds no such document — `fromUuid` would say null too;
 *   - `undefined`, when this cannot answer: not a top-level compendium document (a world item, a
 *     journal page, a relative link), a pack that isn't loaded, or no `parseUuid` to read it with.
 *     Load the document as before.
 * @param {string} uuid
 * @param {{fields?: string[]}} [options]  Extra index fields the caller needs.
 * @returns {Promise<object|null|undefined>}
 */
export async function indexEntryFor(uuid, { fields = [] } = {}) {
  let parsed;
  try { parsed = foundry.utils.parseUuid?.(uuid); } catch { return undefined; }
  const pack = parsed?.collection;
  if ( !pack || (typeof pack.getIndex !== "function") || !pack.metadata ) return undefined;
  if ( parsed.embedded?.length || !parsed.documentId ) return undefined;
  try {
    const index = await packIndex(pack, { fields });
    return index.get(parsed.documentId) ?? null;
  } catch {
    return undefined;
  }
}
