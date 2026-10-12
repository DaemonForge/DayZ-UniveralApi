const client = require("./bot.js");
const { User, GuildMember, Guild, PermissionFlagsBits, ChannelType, OverwriteType } = require("discord.js");
const { ReMapMessage, GetDiscordObj, discordFailure } = require("./dsUtils");
const { CheckServerAuth, CheckAuth, AuthPlayerGuid, CheckPlayerAuth } = require("../auth/utils");
const { createLogger, keyFingerprint } = require("../utils");
const logger = createLogger(global.logger, "discord");

// Short-TTL single-flight cache for channel message reads (see GetMessagesChannel). Discord is read
// live on every request, so without this a channel polled by N players costs N live fetches per
// interval - untenable at hundreds/thousands of players. Keyed by channel + filter; the per-player
// permission check stays OUTSIDE the cache (below), so this only shares the message CONTENT, which is
// identical for everyone allowed to see the channel. Storing the promise synchronously collapses a
// burst of simultaneous cold-cache calls into ONE fetch (the thundering herd that matters at scale).
const CHANNEL_MESSAGES_CACHE_MS = 1300;
const channelMessagesCache = new Map(); // key -> { at: ms, result: Promise<mapped messages> }
function cachedChannelMessages(cid, filter, produce) {
    const key = cid + "|" + JSON.stringify(filter);
    const now = Date.now();
    const hit = channelMessagesCache.get(key);
    if (hit && now - hit.at < CHANNEL_MESSAGES_CACHE_MS) return hit.result;
    // Evict on failure so a transient error isn't served for the whole TTL.
    const result = produce().catch((e) => { channelMessagesCache.delete(key); throw e; });
    channelMessagesCache.set(key, { at: now, result });
    // ponytail: key space is ~channels (clients poll one canonical latest-N filter); only sweep if a
    // spread of cursors ever grows it, so the map can't leak.
    if (channelMessagesCache.size > 256)
        for (const [k, v] of channelMessagesCache)
            if (now - v.at >= CHANNEL_MESSAGES_CACHE_MS) channelMessagesCache.delete(k);
    return result;
}

// UChannelCreateOptions on the Enforce side still sends v12 channel-type words (and defaults to
// "text"), but v14 wants the numeric ChannelType. Map here rather than in the SDK - servers run
// whatever mod build they have, so the fix has to work for the old wire too.
const LEGACY_CHANNEL_TYPES = {
    text: ChannelType.GuildText,
    voice: ChannelType.GuildVoice,
    category: ChannelType.GuildCategory,
    news: ChannelType.GuildAnnouncement,
    announcement: ChannelType.GuildAnnouncement,
    stage: ChannelType.GuildStageVoice,
    forum: ChannelType.GuildForum
};

// Old mod builds send discord.js v12 SCREAMING_SNAKE permission names; v14 wants PermissionFlagsBits keys.
const LEGACY_PERMS = {};
for (const key of Object.keys(PermissionFlagsBits)) {
    LEGACY_PERMS[key.replace(/([a-z\d])([A-Z])/g, "$1_$2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2").toUpperCase()] = key;
}
Object.assign(LEGACY_PERMS, { MANAGE_EMOJIS: "ManageGuildExpressions", USE_PUBLIC_THREADS: "CreatePublicThreads", USE_PRIVATE_THREADS: "CreatePrivateThreads" });
function normalizePerm(p) { return typeof p === "string" ? (LEGACY_PERMS[p] ?? p) : p; }

// Enforce serialises every field of UChannelOptions, so the mod's "unset" sentinels (parent "",
// position -1, rateLimitPerUser -1, empty strings) arrive literally and Discord rejects them (400).
function normalizeChannelOptions(options, guild) {
    const o = { ...(options || {}) };
    for (const k of ["parent", "topic", "name"]) if (o[k] === "" || o[k] == null) delete o[k];
    for (const k of ["position", "rateLimitPerUser"]) if (!(o[k] >= 0)) delete o[k];
    if (o.nsfw !== true) delete o.nsfw; // a bool has no 'unset': Enforce always sends false, which cleared NSFW on every edit
    if (Array.isArray(o.permissionOverwrites)) {
        o.permissionOverwrites = o.permissionOverwrites
            .filter((ov) => ov && ov.id)
            .map((ov) => ({ ...ov,
                // no type -> discord.js must find the id in its user/role cache and throws for an unseen member
                type: ov.type ?? (guild.roles.cache.has(ov.id) ? OverwriteType.Role : OverwriteType.Member),
                allow: (ov.allow || []).map(normalizePerm), deny: (ov.deny || []).map(normalizePerm) }));
    } else {
        delete o.permissionOverwrites;
    }
    return o;
}

async function CreateChannel(req, res) {
    let RawData = req.body;
    try {
        let guild = await client.guilds.fetch(global.config.Discord.Guild_Id);
        let options = normalizeChannelOptions(RawData.Options, guild);
        let type = typeof options.type === "string"
            ? (LEGACY_CHANNEL_TYPES[options.type.toLowerCase()] ?? ChannelType.GuildText)
            : options.type;
        // discord.js v14 takes a single options object; the old (name, options) form
        // destructures a string and creates a channel with no name (API 400).
        let channel = await guild.channels.create({ ...options, name: RawData.Name, type });
        let id = channel.id;

        res.status(200);
        res.json({ Status: "Success", Error: "", oid: `${id}` });
    } catch (e) {
        res.status(200); // Discord-side failures are ordinary outcomes; 4xx is reserved for auth/bad requests
        res.json({ ...discordFailure(e), oid: "0" });
        logger.error(`Error creating channel "${RawData?.Name}": ${e.message}`, { error: e, rawData: RawData });
    }
}

async function DeleteChannel(req, res) {
    let id = req.params.id;
    let RawData = req.body;
    try {
        let guild = await client.guilds.fetch(global.config.Discord.Guild_Id);
        let reason = RawData.Reason;
        try {
            let channel = guild.channels.cache.get(id);
            if (channel) {
                channel.delete(reason)
                    .then(() => {
                        logger.info(`Deleted channel ${id} successfully`, { channelId: id, reason });
                        res.status(200);
                        res.json({ Status: "Success", Error: "", oid: `${id}` });
                    })
                    .catch((e) => {
                        logger.error(`Error deleting channel ${id}: ${e.message}`, { error: e, channelId: id, reason });
                        res.status(200);
                        res.json({ ...discordFailure(e), oid: `${id}` });
                    });
            } else {
                logger.warn(`Channel ${id} not found for deletion`, { channelId: id, reason });
                res.status(200);
                res.json({ Status: "NotFound", Error: "", oid: `${id}` });
            }
        } catch (e) {
            logger.error(`Error accessing channel ${id} for deletion: ${e.message}`, { error: e, channelId: id, reason });
            res.status(200);
            res.json({ Status: "NotFound", Error: `${e.message}`, oid: `${id}` });
        }
    } catch (e) {
        logger.error(`Error deleting channel ${id}: ${e.message}`, { error: e, channelId: id });
        res.status(200); // Discord-side failures are ordinary outcomes; 4xx is reserved for auth/bad requests
        res.json({ ...discordFailure(e), oid: "0" });
    }
}

async function EditChannel(req, res) {
    let id = req.params.id;
    let RawData = req.body;
    try {
        let guild = await client.guilds.fetch(global.config.Discord.Guild_Id);
        let reason = RawData.Reason;
        let options = normalizeChannelOptions(RawData.Options, guild);
        try {
            let channel = guild.channels.cache.get(id);
            if (channel) {
                channel.edit({ ...options, reason }) // v14 takes reason inside the options object; the 2nd argument was ignored
                    .then(() => {
                        logger.info(`Edited channel ${id} successfully`, { channelId: id, reason, options });
                        res.status(200);
                        res.json({ Status: "Success", Error: "", oid: `${id}` });
                    })
                    .catch((e) => {
                        logger.error(`Error editing channel ${id}: ${e.message}`, { error: e, channelId: id, reason, options });
                        res.status(200);
                        res.json({ ...discordFailure(e), oid: `${id}` });
                    });
            } else {
                logger.warn(`Channel ${id} not found for editing`, { channelId: id, reason });
                res.status(200);
                res.json({ Status: "NotFound", Error: "", oid: `${id}` });
            }
        } catch (e) {
            logger.error(`Error accessing channel ${id} for editing: ${e.message}`, { error: e, channelId: id, reason });
            res.status(200);
            res.json({ Status: "NotFound", Error: `${e.message}`, oid: `${id}` });
        }
    } catch (e) {
        logger.error(`Error editing channel ${id}: ${e.message}`, { error: e, channelId: id });
        res.status(200); // Discord-side failures are ordinary outcomes; 4xx is reserved for auth/bad requests
        res.json({ ...discordFailure(e), oid: "0" });
    }
}

async function SendMessageChannel(req, res) {
    let id = req.params.id;
    let auth = req.headers["auth-key"];
    let isServerAuth = CheckServerAuth(auth);
    let isClientAuth = false;
    let GUID = "";
    let did = "";
    if (!isServerAuth) {
        isClientAuth = await CheckAuth(auth);
        if (isClientAuth) {
            GUID = AuthPlayerGuid(auth);
            isClientAuth = await CheckPlayerAuth(GUID, auth);
            did = (await GetDiscordObj(GUID))?.id || "";
        }
    }
    if (isServerAuth || isClientAuth) {
        try {
            let data = req.body;
            let guild = await client.guilds.fetch(global.config.Discord.Guild_Id);
            let cid = id;
            // Force the string shape the DTO defines: a raw player-supplied object would let channel.send read
            // and upload local files ('files': ['config.json']) or fetch URLs with the bot's credentials.
            let message = data.Message !== undefined ? { content: String(data.Message) } : { embeds: [data] };
            try {
                if (!cid) throw new Error("Channel ID is not defined");
                let channel = guild.channels.cache.get(cid);
                // Only the client path needs the member (for the perms check). did is "" for a
                // server-auth call and for an unlinked player, and members.fetch("") hits the
                // no-options branch -> a FULL guild member chunk fetch on every single request.
                let user = did ? await guild.members.fetch(did) : null;
                if (channel && (isServerAuth || user)) {
                    let perms = false;
                    if (isClientAuth) {
                        // v14 removed the SCREAMING_SNAKE permission names - they throw
                        // "Invalid bitfield flag or number". Use the exported flag bits.
                        perms = channel.permissionsFor(user)?.has([
                            PermissionFlagsBits.ViewChannel,
                            PermissionFlagsBits.SendMessages
                        ]) ?? false;
                    }
                    if (isServerAuth || (isClientAuth && perms)) {
                        // Players would otherwise post with the bot's mention rights (@everyone/@here/roles).
                        if (isClientAuth && !channel.permissionsFor(user)?.has(PermissionFlagsBits.MentionEveryone)) message.allowedMentions = { parse: ['users'] };
                        let msg = await channel.send(message);
                        logger.info(`Sent message to channel ${cid} successfully`, { channelId: cid, messageId: msg.id });
                        res.status(200).json({ Status: "Success", Error: "", oid: `${msg.id}` });
                    } else {
                        logger.warn(`Insufficient permissions for user ${GUID} to send message in channel ${cid}`, { GUID, channelId: cid });
                        res.status(200).json({ Status: "NoPerms", Error: "User does not have permissions to use this channel", oid: "0" });
                    }
                } else {
                    logger.warn(`Channel ${cid} not found or user ${did} not found`, { channelId: cid, userId: did });
                    res.status(200).json({ Status: "NotFound", Error: "Channel not found in discord", oid: "0" });
                }
            } catch (e) {
                logger.error(`Error sending message to channel ${id}: ${e.message}`, { error: e, channelId: id });
                return res.status(200).json({ ...discordFailure(e), oid: "0" }); // missing SendMessages / 2000-char overflow are NoPerms / Error, not NotFound
            }
        } catch (e) {
            logger.error(`Error sending message to channel ${id}: ${e.message}`, { error: e, channelId: id });
            return res.status(200).json({ ...discordFailure(e), oid: "0" });
        }
    } else {
        logger.warn("AUTH ERROR: Invalid auth key", { url: req.url, authKey: keyFingerprint(auth) });
        return res.status(401).json({ Status: "Error", Error: "Invalid Auth", oid: "0" });
    }
}

async function GetMessagesChannel(req, res) {
    let id = req.params.id;
    let auth = req.headers["auth-key"];
    let isServerAuth = CheckServerAuth(auth);
    let isClientAuth = false;
    let GUID = "";
    let did = "";
    if (!isServerAuth) {
        isClientAuth = await CheckAuth(auth);
        if (isClientAuth) {
            GUID = AuthPlayerGuid(auth);
            isClientAuth = await CheckPlayerAuth(GUID, auth);
            did = (await GetDiscordObj(GUID))?.id || "";
        }
    }
    if (isServerAuth || isClientAuth) {
        try {
            let RawData = req.body;
            let guild = await client.guilds.fetch(global.config.Discord.Guild_Id);
            let cid = id;
            let filter = {};
            const limit = Math.trunc(Number(RawData.Limit));
            if (limit > 0) { filter.limit = Math.min(100, limit); } // Discord rejects limit > 100 (50035)
            if (RawData.Before !== undefined && RawData.Before !== "") { filter.before = RawData.Before; }
            if (RawData.After !== undefined && RawData.After !== "") { filter.after = RawData.After; }
            try {
                let channel = guild.channels.cache.get(cid);
                // See SendMessageChannel: never members.fetch("") - that is a full guild chunk fetch.
                let user = did ? await guild.members.fetch(did) : null;
                if (channel && (isServerAuth || user)) {
                    let perms = false;
                    if (isClientAuth) {
                        // v14 removed the SCREAMING_SNAKE permission names - they throw
                        // "Invalid bitfield flag or number". Use the exported flag bits.
                        // Read path: SendMessages is not required (announcement/rules channels are read-only).
                        perms = channel.permissionsFor(user)?.has([
                            PermissionFlagsBits.ViewChannel,
                            PermissionFlagsBits.ReadMessageHistory
                        ]) ?? false;
                    }
                    if (isServerAuth || (isClientAuth && perms)) {
                        // Perms are already checked per-caller above; the cache only shares the fetched
                        // messages, so one Discord read serves every player polling this channel/filter.
                        let msgs = await cachedChannelMessages(cid, filter, async () => {
                            // Collection#array() was removed in discord.js v13.
                            let messages = [...(await channel.messages.fetch(filter)).values()];
                            return await Promise.all(messages.map(ReMapMessage));
                        });
                        res.status(200);
                        res.json({ Status: "Success", Error: "", Messages: msgs });
                    } else {
                        logger.warn(`Insufficient permissions for user ${GUID} to read messages in channel ${cid}`, { GUID, channelId: cid });
                        res.status(200);
                        res.json({ Status: "NoPerms", Error: "User does not have permissions to use this channel", Messages: [] });
                    }
                } else {
                    logger.warn(`Channel ${cid} not found for message fetch`, { channelId: cid });
                    res.status(200);
                    res.json({ Status: "NotFound", Error: "Channel not found in discord", Messages: [] });
                }
            } catch (e) {
                logger.error(`Error fetching messages from channel ${id}: ${e.message}`, { error: e, channelId: id });
                res.status(200);
                res.json({ ...discordFailure(e), Messages: [] });
            }
        } catch (e) {
            logger.error(`Error getting messages from channel ${id}: ${e.message}`, { error: e, channelId: id });
            res.status(200);
            res.json({ ...discordFailure(e), Messages: [] });
        }
    } else {
        logger.warn("AUTH ERROR: Invalid auth key for message fetch", { url: req.url });
        res.status(401);
        res.json({ Status: "Error", Error: "Invalid Auth Key", Messages: [] });
    }
}

/**
 * Creates an invite for a Discord channel.
 */
async function InviteChannel(req, res) {
    let id = req.params.id;
    try {
        let RawData = req.body;
        let guild = await client.guilds.fetch(global.config.Discord.Guild_Id);
        let options = RawData.Options || {};

        try {
            let channel = guild.channels.cache.get(id);
            if (channel) {
                // Check if channel supports invites (text, voice, etc.)
                // discord.js v14 renamed isText()/isVoice() -> isTextBased()/isVoiceBased();
                // the old names throw "is not a function", which broke every invite.
                if (channel.isTextBased() || channel.isVoiceBased()) {
                    const invite = await channel.createInvite({
                        maxAge: options.maxAge || 86400, // 24 hours by default
                        maxUses: options.maxUses || 0,      // unlimited uses by default
                        unique: options.unique !== undefined ? options.unique : true,
                        reason: options.reason || "API requested invite"
                    });

                    logger.info(`Created invite for channel ${id}`, { channelId: id, inviteCode: invite.code });
                    res.status(200).json({
                        Status: "Success",
                        Error: "",
                        oid: `${invite.code}`,
                        url: invite.url
                    });
                } else {
                    logger.warn(`Channel ${id} does not support invites`, { channelId: id });
                    res.status(200).json({
                        Status: "Error",
                        Error: "This channel type doesn't support invites",
                        oid: id
                    });
                }
            } else {
                logger.warn(`Channel ${id} not found for invite creation`, { channelId: id });
                res.status(200).json({ Status: "NotFound", Error: "", oid: `${id}` });
            }
        } catch (e) {
            logger.error(`Error creating invite for channel ${id}: ${e.message}`, { error: e, channelId: id });
            res.status(200).json({ ...discordFailure(e), oid: `${id}` });
        }
    } catch (e) {
        logger.error(`Error in InviteChannel for channel ${id}: ${e.message}`, { error: e, channelId: id });
        res.status(200).json({ ...discordFailure(e), oid: "0" });
    }
}

module.exports = { CreateChannel, DeleteChannel, EditChannel, SendMessageChannel, GetMessagesChannel, InviteChannel, cachedChannelMessages, normalizeChannelOptions };
