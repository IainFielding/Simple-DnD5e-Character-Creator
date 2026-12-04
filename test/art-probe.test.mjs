import { beforeEach, describe, expect, it, vi } from "vitest";
import { installFoundryShims } from "./helpers/foundry-shims.mjs";
import { invalidateArtCache, publishArtListings, resolveArtFor } from "../scripts/data/art-cache.mjs";
import { allArtDirectories } from "../scripts/data/origin-art.mjs";
import { artPathsFor } from "../scripts/data/origin-art.mjs";

/**
 * Origin art when a directory listing can't be trusted: for a user who may not browse (most players,
 * since Foundry withholds "Use File Browser" by default), and for a GM on a host whose listings come
 * back empty for files that exist (The Forge serves Bazaar packages from outside the plain `data`
 * source). Either way each candidate is checked by loading it as an image, and the plan's preference
 * order still decides between several that exist.
 */
const acolyte = { uuid: "Compendium.dnd-players-handbook.origins.Item.bgAcolyte0000000", name: "Acolyte", identifier: "acolyte" };

let browse;
let served;
let loads;
beforeEach(() => {
  installFoundryShims();
  invalidateArtCache();
  served = new Set();
  loads = [];
  browse = vi.fn(async () => { throw new Error("You do not have permission to browse files"); });
  foundry.applications = { apps: { FilePicker: { implementation: { browse } } } };
  foundry.utils.getRoute = path => `/${path}`;
  // An image loader that "finds" whatever is in `served`, asynchronously, as a browser would.
  globalThis.Image = class {
    set src(url) {
      loads.push(url);
      queueMicrotask(() => (served.has(url) ? this.onload?.() : this.onerror?.()));
    }
  };
  globalThis.fetch = vi.fn();
});

const asPlayer = () => { game.user = { isGM: false, can: () => false }; };
const asGM = () => { game.user = { isGM: true, can: () => true }; };

describe("origin art for a player before any GM has saved the art lists", () => {
  let info;
  beforeEach(() => {
    info = vi.fn();
    globalThis.ui = { notifications: { info } };
  });

  // Guessing found the art but logged a 404 for every miss, a dozen for one card.
  it("shows the icon, loading no image and browsing nothing", async () => {
    asPlayer();
    const [first] = artPathsFor(acolyte, "background");
    served.add(`/${first.path}`);
    const art = await resolveArtFor([{ card: acolyte, category: "background" }]);
    expect(art.has(acolyte.uuid)).toBe(false);
    expect(loads).toEqual([]);
    expect(browse).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("tells the player once per session that the artwork waits on the GM", async () => {
    asPlayer();
    await resolveArtFor([{ card: acolyte, category: "background" }]);
    await resolveArtFor([{ card: acolyte, category: "background" }]);
    expect(info).toHaveBeenCalledTimes(1);
    expect(info.mock.calls[0][0]).toMatch(/notify.artAwaitsGM$/);
  });

  // The Forge: the GM's listing came back empty although the files are served, so a player checks
  // each candidate by loading it as an image, as the GM does, and the plan's order still decides.
  it("checks file by file when the GM's saved list is empty", async () => {
    asPlayer();
    const plan = artPathsFor(acolyte, "background");
    game.settings.set("x", "artListings", { dirs: Object.fromEntries(plan.map(c => [c.dir, []])) });
    served.add(`/${plan[2].path}`);
    served.add(`/${plan[1].path}`);
    const art = await resolveArtFor([{ card: acolyte, category: "background" }]);
    expect(art.get(acolyte.uuid)?.path).toBe(plan[1].path);
    expect(fetch).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
    // Tried in order and stopped at the first that loads: nothing after it, so no 404s after it.
    expect(loads).toEqual([`/${plan[0].path}`, `/${plan[1].path}`]);
    const count = loads.length;
    await resolveArtFor([{ card: acolyte, category: "background" }]);
    expect(loads.length).toBe(count);
  });
});

describe("origin art for a GM", () => {
  it("uses the listing when it has the file, loading nothing", async () => {
    asGM();
    browse.mockImplementation(async dir => ({ files: [`${dir}/acolyte-origin.webp`] }));
    const art = await resolveArtFor([{ card: acolyte, category: "background" }]);
    expect(art.get(acolyte.uuid)?.file).toBe("acolyte-origin.webp");
    expect(loads).toEqual([]);
  });

  // The Forge case: the listing is empty although the files are served.
  it("checks file by file when every directory lists empty", async () => {
    asGM();
    browse.mockImplementation(async () => ({ files: [] }));
    const [first] = artPathsFor(acolyte, "background");
    served.add(`/${first.path}`);
    const art = await resolveArtFor([{ card: acolyte, category: "background" }]);
    expect(art.get(acolyte.uuid)?.path).toBe(first.path);
  });

  // A module with no art directories at all (the browse fails): "no art here", not "check each
  // file", which logged a 404 per candidate — twelve for one species.
  it("loads nothing when the directories do not exist", async () => {
    asGM();
    browse.mockImplementation(async () => { throw new Error("The directory does not exist"); });
    const art = await resolveArtFor([{ card: acolyte, category: "background" }]);
    expect(art.has(acolyte.uuid)).toBe(false);
    expect(loads).toEqual([]);
  });

  // A listing that has files but not this card's is an answer, not a gap: no probing.
  it("trusts a listing that has other files but not this one", async () => {
    asGM();
    browse.mockImplementation(async dir => ({ files: [`${dir}/something-else.webp`] }));
    const art = await resolveArtFor([{ card: acolyte, category: "background" }]);
    expect(art.has(acolyte.uuid)).toBe(false);
    expect(loads).toEqual([]);
  });
});

/**
 * The GM's client lists every art directory and saves the names; a player resolves against them.
 * Probing each candidate found the art but logged a 404 for every miss in the player's console.
 */
describe("art listings saved by the GM for players", () => {
  const phb = { id: "dnd-players-handbook", active: true };
  const publishAsGM = async files => {
    asGM();
    game.modules = [phb, { id: "inactive-book", active: false }];
    browse.mockImplementation(async (_source, dir) => ({ files: (files[dir] ?? []).map(f => `${dir}/${f}`) }));
    return publishArtListings();
  };

  it("saves only active modules' art directories, and only .webp names", async () => {
    const dir = "modules/dnd-players-handbook/assets/journal-art";
    expect(await publishAsGM({ [dir]: ["acolyte-origin.webp", "notes.txt"] })).toBe(true);
    const saved = game.settings.get("x", "artListings");
    expect(Object.keys(saved.dirs).sort()).toEqual(allArtDirectories("dnd-players-handbook").sort());
    expect(saved.dirs[dir]).toEqual(["acolyte-origin.webp"]);
  });

  it("writes the setting only when the lists changed", async () => {
    const dir = "modules/dnd-players-handbook/assets/journal-art";
    await publishAsGM({ [dir]: ["acolyte-origin.webp"] });
    invalidateArtCache();
    const set = vi.spyOn(game.settings, "set");
    expect(await publishAsGM({ [dir]: ["acolyte-origin.webp"] })).toBe(false);
    expect(set).not.toHaveBeenCalled();
  });

  it("does nothing for a player", async () => {
    asPlayer();
    expect(await publishArtListings()).toBe(false);
    expect(browse).not.toHaveBeenCalled();
  });

  it("lets a player resolve from the saved lists without loading a single image", async () => {
    const [first] = artPathsFor(acolyte, "background");
    await publishAsGM({ [first.dir]: [first.file, "other.webp"] });
    invalidateArtCache();
    browse.mockClear();
    asPlayer();
    const art = await resolveArtFor([{ card: acolyte, category: "background" }]);
    expect(art.get(acolyte.uuid)?.path).toBe(first.path);
    expect(loads).toEqual([]);
    expect(browse).not.toHaveBeenCalled();
  });

  it("saves a directory that does not exist as missing, and a player loads nothing for it", async () => {
    asGM();
    game.modules = [phb];
    browse.mockImplementation(async () => { throw new Error("The directory does not exist"); });
    await publishArtListings();
    expect(Object.values(game.settings.get("x", "artListings").dirs).every(v => v === null)).toBe(true);
    invalidateArtCache();
    globalThis.ui = { notifications: { info: vi.fn() } };
    asPlayer();
    const art = await resolveArtFor([{ card: acolyte, category: "background" }]);
    expect(art.has(acolyte.uuid)).toBe(false);
    expect(loads).toEqual([]);
    // Listed, if only as missing: nothing to wait for the GM about.
    expect(ui.notifications.info).not.toHaveBeenCalled();
  });

  it("trusts a saved list that lacks the card: icon, no probing", async () => {
    const [first] = artPathsFor(acolyte, "background");
    await publishAsGM({ [first.dir]: ["other.webp"] });
    invalidateArtCache();
    asPlayer();
    const art = await resolveArtFor([{ card: acolyte, category: "background" }]);
    expect(art.has(acolyte.uuid)).toBe(false);
    expect(loads).toEqual([]);
  });
});
