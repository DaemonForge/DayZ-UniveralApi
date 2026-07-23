/**
 * Self-check for the Discord channel-message wire (the contract UDiscordMessage on the
 * Enforce side parses) and for the GetMessagesChannel read cache.
 * No DB, no Discord, no network. Run with: node test-discord-channel-messages.js
 */
const assert = require('assert');

global.logger = { info(){}, warn(){}, error(){}, debug(){} };
global.config = { DBServer: 'mongodb://127.0.0.1:27017', DB: 'test', Discord: {} };

// No mongo here: make the GUID lookup fail immediately instead of waiting out
// serverSelectionTimeoutMS. GetGUIDFromDiscordId catches it and yields "".
const dbPath = require.resolve('./models/db');
require.cache[dbPath] = { id: dbPath, loaded: true, exports: { getDb: async () => { throw new Error('no db in test'); } } };

const { Collection, PermissionsBitField } = require('discord.js');
const { ReMapMessage } = require('./discord/dsUtils');
const { cachedChannelMessages } = require('./discord/channels');

// ---- lock the discord.js v14 facts the channel code is written against ----
// These were v12 spellings that threw at runtime and got swallowed as "NotFound"; if a dep bump
// ever moves them again, fail here instead of silently breaking the endpoints.
assert.strictEqual(typeof new Collection().array, 'undefined', 'Collection#array is gone - do not reintroduce .array()');
assert.throws(() => new PermissionsBitField(0n).has('VIEW_CHANNEL'), 'SCREAMING_SNAKE permission names must stay unusable');
assert.strictEqual(typeof new PermissionsBitField(0n).has('ViewChannel'), 'boolean');

// A discord.js v14 Message, only the fields ReMapMessage touches.
const msg = (over = {}) => ({
    id: '1',
    author: { id: '10', username: 'RelayedPlayerName', globalName: null },
    member: null,          // null for a webhook post
    reference: null,
    embeds: [],
    content: 'hi',
    channel: { id: 'c1' },
    createdTimestamp: 1753228800000,
    ...over
});

(async () => {
    // ---- wire keys: renaming one silently breaks the mod, nothing else catches it.
    // Assert on the SERIALIZED form - res.json is what the Enforce side actually parses, and it
    // drops undefined values (Embed is absent, not null, when a message has no embed).
    const wire = JSON.parse(JSON.stringify(await ReMapMessage(msg({ embeds: [{ title: 't' }] }))));
    assert.deepStrictEqual(
        Object.keys(wire).sort(),
        ['AuthorGUID', 'AuthorId', 'AuthorName', 'ChannelId', 'Content', 'Embed', 'RepliedTo', 'TimeStamp', 'id'].sort()
    );

    // ---- AuthorName fallback order: nickname > globalName > username ----
    const named = { id: '10', username: 'user', globalName: 'Global' };
    assert.strictEqual((await ReMapMessage(msg({ member: { displayName: 'Nick' }, author: named }))).AuthorName, 'Nick');
    assert.strictEqual((await ReMapMessage(msg({ author: named }))).AuthorName, 'Global');
    // The webhook case: member is null and username carries the relayed player's name.
    assert.strictEqual((await ReMapMessage(msg())).AuthorName, 'RelayedPlayerName');
    assert.strictEqual((await ReMapMessage(msg({ author: { id: '10' } }))).AuthorName, '');

    // ---- TimeStamp must be SECONDS: Enforce parses it into a 32-bit int ----
    const ts = (await ReMapMessage(msg())).TimeStamp;
    assert.strictEqual(ts, 1753228800);
    assert.ok(Number.isInteger(ts) && ts < 2147483647, 'TimeStamp overflows the Enforce int32');

    // ---- RepliedTo reads v14's messageId (messageID was v12 and always undefined) ----
    assert.strictEqual((await ReMapMessage(msg({ reference: { messageId: '99' } }))).RepliedTo, '99');
    assert.strictEqual((await ReMapMessage(msg())).RepliedTo, '');

    // ---- read cache: a cold-cache burst collapses to ONE Discord fetch ----
    let calls = 0;
    const fetchish = () => new Promise(r => setTimeout(() => { calls++; r(['m']); }, 20));
    const burst = await Promise.all(Array.from({ length: 50 }, () => cachedChannelMessages('c1', { limit: 20 }, fetchish)));
    assert.strictEqual(calls, 1, 'cold-cache burst must collapse to one fetch (single-flight)');
    burst.forEach(r => assert.deepStrictEqual(r, ['m']));

    // A different filter is a different key.
    await cachedChannelMessages('c1', { limit: 20, before: '5' }, fetchish);
    assert.strictEqual(calls, 2);

    // ---- a failed fetch must not be served for the rest of the TTL ----
    let fails = 0;
    const boom = async () => { fails++; throw new Error('discord down'); };
    await assert.rejects(() => cachedChannelMessages('cErr', {}, boom));
    await assert.rejects(() => cachedChannelMessages('cErr', {}, boom));
    assert.strictEqual(fails, 2, 'failures must be evicted, not cached');

    // ---- and the cache must actually expire, or chat freezes forever ----
    await new Promise(r => setTimeout(r, 1400));
    await cachedChannelMessages('c1', { limit: 20 }, fetchish);
    assert.strictEqual(calls, 3, 'entry must be re-fetched after the TTL');

    console.log('discord channel message wire + read cache: all checks passed');
})().catch(e => { console.error(e); process.exit(1); });
