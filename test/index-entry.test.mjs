import { describe, it, expect, afterEach, beforeEach } from "vitest";
import { indexEntryFor, resetPackIndexes } from "../scripts/data/compendium-util.mjs";

// indexEntryFor reads a compendium document's index entry instead of loading the document. Its
// three answers drive three different caller paths, so each is pinned here: the entry, `null` (the
// pack has no such document, so nothing is loaded), and `undefined` (it cannot say, so the caller
// falls back to fromUuid exactly as before).

let getIndexCalls;
const entry = { _id: "abc", uuid: "Compendium.mod.spells.Item.abc", name: "Bless", type: "spell", system: { level: 1 } };
const pack = {
  metadata: { id: "mod.spells" },
  documentName: "Item",
  getIndex: async ({ fields }) => {
    getIndexCalls.push(fields);
    return new Map([["abc", entry]]);
  }
};

function install(parseUuid) {
  globalThis.foundry = { utils: { parseUuid } };
}

beforeEach(() => { getIndexCalls = []; resetPackIndexes(); });
afterEach(() => { delete globalThis.foundry; });

const parsesTo = (map) => uuid => map[uuid] ?? null;

describe("indexEntryFor", () => {
  it("answers from the pack's index, without loading the document", async () => {
    install(parsesTo({ "Compendium.mod.spells.Item.abc": { collection: pack, documentId: "abc", embedded: [] } }));
    expect(await indexEntryFor("Compendium.mod.spells.Item.abc")).toBe(entry);
    expect(getIndexCalls).toHaveLength(1);
  });

  it("shares one index fetch across lookups in the same pack", async () => {
    install(uuid => ({ collection: pack, documentId: uuid.split(".").at(-1), embedded: [] }));
    await Promise.all(["Compendium.mod.spells.Item.abc", "Compendium.mod.spells.Item.zzz", "Compendium.mod.spells.Item.abc"]
      .map(u => indexEntryFor(u)));
    expect(getIndexCalls).toHaveLength(1);
  });

  it("is null for a document the pack does not hold, so a dangling reference costs no load", async () => {
    install(() => ({ collection: pack, documentId: "gone", embedded: [] }));
    expect(await indexEntryFor("Compendium.mod.spells.Item.gone")).toBeNull();
  });

  it("asks for the caller's extra fields along with the shared item fields", async () => {
    install(() => ({ collection: pack, documentId: "abc", embedded: [] }));
    await indexEntryFor("Compendium.mod.spells.Item.abc", { fields: ["system.school"] });
    expect(getIndexCalls[0]).toEqual(expect.arrayContaining(["system.school", "system.identifier", "type"]));
  });

  it("is undefined — load it yourself — for what it cannot answer", async () => {
    install(parsesTo({
      "Item.world1": { collection: { contents: [] }, documentId: "world1", embedded: [] },   // a world item
      "Compendium.mod.book.JournalEntry.j.JournalEntryPage.p": { collection: pack, documentId: "j", embedded: ["JournalEntryPage", "p"] }
    }));
    expect(await indexEntryFor("Item.world1")).toBeUndefined();
    expect(await indexEntryFor("Compendium.mod.book.JournalEntry.j.JournalEntryPage.p")).toBeUndefined();
    expect(await indexEntryFor(".relativeId")).toBeUndefined();
    expect(getIndexCalls).toHaveLength(0);
  });

  it("is undefined when there is no parseUuid, or it throws", async () => {
    globalThis.foundry = { utils: {} };
    expect(await indexEntryFor("Compendium.mod.spells.Item.abc")).toBeUndefined();
    install(() => { throw new Error("bad uuid"); });
    expect(await indexEntryFor("nonsense")).toBeUndefined();
  });

  it("is undefined when the index fetch fails, so the caller can still load the document", async () => {
    const broken = { ...pack, getIndex: async () => { throw new Error("offline"); } };
    install(() => ({ collection: broken, documentId: "abc", embedded: [] }));
    expect(await indexEntryFor("Compendium.mod.spells.Item.abc")).toBeUndefined();
  });
});
