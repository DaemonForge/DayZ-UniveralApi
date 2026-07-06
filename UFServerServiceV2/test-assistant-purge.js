/**
 * Self-check for the Assistants collection in the per-mod scan/purge.
 * No DB needed. Run with: node test-assistant-purge.js
 *
 * Assistants are stored with an uppercase `Mod` field (see aiAssistant.js
 * createAssistant/registerExistingAssistant). scanInstalledMods must group by
 * `$Mod` so the mod is listed, and deleteModData must filter `{ Mod }` so the
 * registrations actually delete — the same casing bug that bit Objects
 * (test-object-delete.js). The delete must also report the OpenAI-side
 * AssistantApiIds it orphans, skipping empty ones.
 */
const assert = require('assert');

global.logger = { info(){}, warn(){}, error(){}, debug(){} };
global.config = { DBServer: 'mongodb://localhost:27017', DB: 'test' };

// In-memory store keyed by collection name. Only Assistants is seeded; every
// other collection deleteModData touches resolves to an empty stub.
const store = {
  Assistants: [
    { AssistantId: 'a1', AssistantApiId: 'asst_111', Mod: 'testmod',  Name: 'One' },
    { AssistantId: 'a2', AssistantApiId: 'asst_222', Mod: 'testmod',  Name: 'Two' },
    { AssistantId: 'a3', AssistantApiId: '',         Mod: 'testmod',  Name: 'NoApi' }, // empty id -> filtered from orphan list
    { AssistantId: 'a4', AssistantApiId: 'asst_999', Mod: 'othermod', Name: 'Other' },
  ],
};

const matches = (doc, filter) => Object.keys(filter).every(k => doc[k] === filter[k]);

function makeCollection(name) {
  if (!store[name]) store[name] = [];
  const arr = () => store[name];
  return {
    // Only supports [{ $group: { _id: "$<field>", count: { $sum: 1 } } }].
    aggregate: (pipeline) => ({
      toArray: async () => {
        const field = pipeline[0].$group._id.slice(1); // "$Mod" -> "Mod"
        const counts = new Map();
        for (const d of arr()) counts.set(d[field], (counts.get(d[field]) || 0) + 1);
        return Array.from(counts.entries()).map(([_id, count]) => ({ _id, count }));
      },
    }),
    find: (filter) => ({ toArray: async () => arr().filter(d => matches(d, filter)) }),
    deleteMany: async (filter) => {
      const before = arr().length;
      store[name] = arr().filter(d => !matches(d, filter));
      return { deletedCount: before - store[name].length };
    },
    updateMany: async () => ({ modifiedCount: 0 }),
  };
}

const fakeDb = { collection: (name) => makeCollection(name), command: async () => ({ ok: 1 }) };
class FakeMongoClient {
  async connect() {}
  db() { return fakeDb; }
  on() {}
  close() {}
}
require.cache[require.resolve('mongodb')] = {
  id: require.resolve('mongodb'),
  filename: require.resolve('mongodb'),
  loaded: true,
  exports: { MongoClient: FakeMongoClient },
};

const { scanInstalledMods, deleteModData } = require('./models/modData');

(async () => {
  // Scan must surface both mods with their Assistants counts (grouped by capital Mod).
  const mods = await scanInstalledMods();
  const testmod = mods.find(m => m.modName === 'testmod');
  assert(testmod, "scan must list 'testmod' (Assistants grouped by capital Mod)");
  assert.strictEqual(testmod.collections['Assistants'], 3, 'testmod has 3 assistant registrations');

  // Delete must match the stored capital `Mod` and remove only testmod's assistants.
  const summary = await deleteModData('testmod');
  assert.strictEqual(summary.collections['Assistants'], 3, 'all 3 testmod assistants deleted');
  assert.deepStrictEqual(
    summary.orphanedOpenAIAssistants.slice().sort(),
    ['asst_111', 'asst_222'],
    'orphan list = non-empty API ids of deleted mod (empty AssistantApiId filtered out)'
  );
  assert.strictEqual(store.Assistants.length, 1, "othermod's assistant must survive");
  assert.strictEqual(store.Assistants[0].Mod, 'othermod');

  // Deleting a mod with no assistants reports zero and sets no orphan field.
  const empty = await deleteModData('ghostmod');
  assert.strictEqual(empty.collections['Assistants'], 0);
  assert.strictEqual(empty.orphanedOpenAIAssistants, undefined, 'no orphan field when nothing orphaned');

  console.log('assistant-purge self-check passed');
})().catch(err => { console.error(err); process.exit(1); });
