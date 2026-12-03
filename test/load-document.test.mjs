import { describe, it, expect, afterEach, beforeEach } from "vitest";
import { loadDocument } from "../scripts/data/compendium-util.mjs";

// loadDocument is fromUuid, batched: asks for one pack in the same tick become one getDocuments
// request, a load in flight is shared, and anything it cannot batch goes to fromUuid unchanged.

class Document {
  constructor(id) { this.id = id; }
}

let requests;
let fromUuidCalls;
function makePack(collection, ids, { fail = false } = {}) {
  const cache = new Map();
  return {
    collection,
    metadata: { id: collection },
    get: id => cache.get(id),
    getDocuments: async ({ _id__in }) => {
      requests.push({ collection, ids: [..._id__in] });
      if ( fail ) throw new Error("offline");
      const docs = _id__in.filter(id => ids.includes(id)).map(id => new Document(id));
      for ( const d of docs ) if ( !cache.has(d.id) ) cache.set(d.id, d);   // as Foundry caches them
      return docs;
    }
  };
}

let packs;
beforeEach(() => {
  requests = [];
  fromUuidCalls = [];
  packs = { a: makePack("mod.a", ["1", "2", "3"]), b: makePack("mod.b", ["9"]), bad: makePack("mod.bad", ["5"], { fail: true }) };
  globalThis.foundry = {
    abstract: { Document },
    utils: {
      parseUuid: uuid => {
        const m = /^Compendium\.mod\.(\w+)\.Item\.(\w+)$/.exec(uuid);
        return m ? { collection: packs[m[1]], documentId: m[2], embedded: [] } : { collection: { contents: [] }, documentId: uuid, embedded: [] };
      }
    }
  };
  globalThis.fromUuid = async uuid => { fromUuidCalls.push(uuid); return uuid === "Item.world" ? new Document("world") : null; };
});
afterEach(() => { delete globalThis.foundry; delete globalThis.fromUuid; });

describe("loadDocument", () => {
  it("fetches one pack's asks from the same tick in a single request", async () => {
    const docs = await Promise.all(["1", "2", "3"].map(id => loadDocument(`Compendium.mod.a.Item.${id}`)));
    expect(docs.map(d => d.id)).toEqual(["1", "2", "3"]);
    expect(requests).toEqual([{ collection: "mod.a", ids: ["1", "2", "3"] }]);
  });

  it("asks each pack separately", async () => {
    await Promise.all([loadDocument("Compendium.mod.a.Item.1"), loadDocument("Compendium.mod.b.Item.9")]);
    expect(requests.map(r => r.collection).sort()).toEqual(["mod.a", "mod.b"]);
  });

  it("shares a load already in flight, and hands every caller the same document", async () => {
    const [x, y] = await Promise.all([loadDocument("Compendium.mod.a.Item.1"), loadDocument("Compendium.mod.a.Item.1")]);
    expect(x).toBe(y);
    expect(requests).toEqual([{ collection: "mod.a", ids: ["1"] }]);
  });

  it("answers from the pack's cache once loaded, with no request", async () => {
    const first = await loadDocument("Compendium.mod.a.Item.2");
    requests = [];
    expect(await loadDocument("Compendium.mod.a.Item.2")).toBe(first);
    expect(requests).toEqual([]);
  });

  it("resolves null for a document the pack does not hold, and never rejects", async () => {
    expect(await loadDocument("Compendium.mod.a.Item.missing")).toBeNull();
  });

  it("leaves anything it cannot batch to fromUuid", async () => {
    expect((await loadDocument("Item.world")).id).toBe("world");
    expect(fromUuidCalls).toEqual(["Item.world"]);
    expect(requests).toEqual([]);
  });

  it("falls back to fromUuid, one at a time, when the batched request fails", async () => {
    globalThis.fromUuid = async uuid => { fromUuidCalls.push(uuid); return new Document("5"); };
    const doc = await loadDocument("Compendium.mod.bad.Item.5");
    expect(doc.id).toBe("5");
    expect(fromUuidCalls).toEqual(["Compendium.mod.bad.Item.5"]);
  });

  it("goes straight to fromUuid when there is no parseUuid", async () => {
    globalThis.foundry = { abstract: { Document }, utils: {} };
    await loadDocument("Compendium.mod.a.Item.1");
    expect(fromUuidCalls).toEqual(["Compendium.mod.a.Item.1"]);
  });

  it("resolves null when fromUuid itself throws", async () => {
    globalThis.fromUuid = async () => { throw new Error("bad"); };
    expect(await loadDocument("Item.broken")).toBeNull();
  });
});
