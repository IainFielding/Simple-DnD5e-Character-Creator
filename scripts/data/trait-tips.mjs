/**
 * Hover explainers and ability tags for trait options (skills, saves, tools, weapons), shared by the
 * creation Choices page and the level-up trait screen.
 *
 * The explainer is dnd5e's own text, never ours: every skill and ability names its rules page in
 * `CONFIG.DND5E.skills[k].reference` / `abilities[k].reference`, and every tool and weapon its
 * compendium item (`tools[k].id`, `weaponIds[k]`). dnd5e swaps those for the 2014 pages and items in
 * a legacy-rules world (`applyLegacyRules`), so reading CONFIG at render time follows the world's
 * edition, and the text arrives translated wherever dnd5e is. Nothing is fetched here: the card
 * carries the uuid, and dnd5e's tooltip observer loads the page only when it is hovered.
 *
 * Languages and armour categories have no per-key page, so they get neither a tip nor a tag.
 */

/**
 * The explainer and governing ability for one prefixed trait key.
 * @param {string} key   e.g. `skills:arc`, `saves:con`, `tool:art:smith`, `weapon:mar:longsword`.
 * @returns {{tipUuid?: string, tipKind?: "rule"|"item", ability?: string}}
 */
export function traitTip(key) {
  if ( typeof key !== "string" ) return {};
  const [type, ...rest] = key.split(":");
  const leaf = rest.at(-1);
  const cfg = globalThis.CONFIG?.DND5E;
  if ( !leaf || !cfg ) return {};
  switch ( type ) {
    case "skills": {
      const s = cfg.skills?.[leaf];
      return s ? compact({ tipUuid: s.reference, tipKind: "rule", ability: s.ability }) : {};
    }
    case "saves": {
      const a = cfg.abilities?.[leaf];
      return a ? compact({ tipUuid: a.reference, tipKind: "rule", ability: leaf }) : {};
    }
    case "tool": {
      const tool = cfg.tools?.[leaf];
      return tool ? compact({ tipUuid: tool.id, tipKind: "item", ability: tool.ability }) : {};
    }
    case "weapon":
      return compact({ tipUuid: cfg.weaponIds?.[leaf], tipKind: "item" });
    default:
      return {};
  }
}

/** Drop a tip whose uuid is missing, so a key with no page never claims a tooltip. */
function compact(tip) {
  if ( !tip.tipUuid ) { delete tip.tipUuid; delete tip.tipKind; }
  if ( !tip.ability ) delete tip.ability;
  return tip;
}

/**
 * The character's best abilities: the two highest scores, plus any tied with the second. Empty while
 * every score is equal (nothing assigned yet), when "best" would mean nothing.
 * @param {Record<string, number>|null|undefined} scores
 * @returns {Set<string>}
 */
export function strongAbilities(scores) {
  const entries = Object.entries(scores ?? {}).filter(([, v]) => Number.isFinite(Number(v)));
  if ( entries.length < 2 ) return new Set();
  const values = entries.map(([, v]) => Number(v)).sort((a, b) => b - a);
  if ( values[0] === values.at(-1) ) return new Set();
  const cut = values[1];
  return new Set(entries.filter(([, v]) => Number(v) >= cut).map(([k]) => k));
}

/**
 * Stamp tip and ability-tag fields onto trait options. An option that already links a document
 * (`uuid`, e.g. a tool picked from the compendium) keeps that as its tooltip.
 * @param {object[]} options       Options with a prefixed `key`.
 * @param {Set<string>} [strong]   From {@link strongAbilities}.
 * @returns {object[]}             The same options, for chaining.
 */
export function withTraitTips(options, strong = new Set()) {
  for ( const o of options ) {
    const { tipUuid, tipKind, ability } = traitTip(o.key);
    // `tipClass` is the dnd5e tooltip style for the document behind it: a rules page or an item.
    if ( tipUuid && !o.uuid ) Object.assign(o, { tipUuid, tipClass: (tipKind === "rule") ? "rule-tooltip" : "item-tooltip" });
    if ( ability ) {
      const abbr = globalThis.CONFIG?.DND5E?.abilities?.[ability]?.abbreviation;
      o.abilityAbbr = abbr ? game.i18n.localize(abbr) : ability.toUpperCase();
      o.abilityStrong = strong.has(ability);
    }
  }
  return options;
}

/**
 * The legend explaining highlighted tags, or null when no option is highlighted.
 * @param {object[]} options
 * @param {Set<string>} strong
 * @param {(key: string, data?: object) => string} t   The module's localiser.
 * @returns {string|null}
 */
export function abilityLegend(options, strong, t) {
  if ( !options.some(o => o.abilityStrong) ) return null;
  const cfg = globalThis.CONFIG?.DND5E?.abilities ?? {};
  const names = [...strong].map(k => (cfg[k]?.label ? game.i18n.localize(cfg[k].label) : k));
  return t("choice.abilityLegend", { abilities: new Intl.ListFormat(game.i18n.lang, { type: "conjunction" }).format(names) });
}
