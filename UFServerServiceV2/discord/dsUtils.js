
const {getPlayerModData,playerExists,updatePlayerField} = require('../models/player');
const { getDb } = require('../models/db');
const {createHash} = require('crypto');
const {createLogger, getClientIp} = require('../utils');
const client = require('./bot.js');
const logger = createLogger(global.logger, 'discord');


async function GetGUIDFromDiscordId(dsid){
    try{
        const db = await getDb();
        let collection = db.collection("Players");
        let data = await collection.findOne({ "Discord.id": dsid }, { projection: { GUID: 1 } });
        if (!data){
            // Debug, not warn: an unlinked Discord user is a normal outcome, and on a synced
            // chat channel every bot/relay author hits this on every poll.
            logger.debug("Can't find Player with Discord ID " + dsid);
            return "";
        }
        return data.GUID || "";
    }catch(err){
        logger.warn(`Error Fetching Player Obj`, { error: err });
        return "";
    }
}

async function GetDiscordObj(guid, rethrow = false){
    try{
        if ((await playerExists(guid))){
            // Pass rethrow through as throwOnError so a DB blip on THIS read
            // (getPlayer's findOne, a second round-trip after playerExists's
            // countDocuments) surfaces as an error too, not a false "not linked".
            let data = await getPlayerModData(guid, "Discord", undefined, rethrow);
            // Only a real Discord user id counts as linked (callers test === undefined): a legacy
            // ""/undefined/"0" id would otherwise reach guild.members.fetch("") - a FULL guild
            // member chunk fetch - from the public CheckRole route.
            return isSnowflake(data?.id) ? data : undefined;
        } else {
            return undefined;
        }
    }catch(err){
        logger.warn("Error Fetching Discord Obj", { error: err });
        // rethrow lets callers report a DB failure as Status "Error" instead of
        // conflating it with "NotSetup" (the game client clears its cached
        // profile and re-prompts on NotSetup, but ignores Error)
        if (rethrow) throw err;
        return undefined;
    }
}

/**
 * Re-fetches a player's CURRENT Discord avatar via the bot (by Discord user ID)
 * and persists it, so a stored URL that has gone stale (Discord rotates the
 * avatar hash whenever the user changes their avatar) is repaired on the fly.
 *
 * Forces a PNG so texconv/ImageMagick can read it (animated avatars are served
 * as a_-prefixed gifs otherwise). displayAvatarURL always returns a valid image
 * - the user's avatar, or Discord's default embed avatar if they have none.
 *
 * @param {string} guid - The player's GUID (to persist the refreshed URL under).
 * @param {string} discordId - The player's Discord user ID.
 * @returns {Promise<string>} The fresh avatar URL, or "" if it could not be fetched.
 */
async function RefreshDiscordAvatar(guid, discordId){
    try {
        const user = await client.users.fetch(discordId);
        const url = user.displayAvatarURL({ extension: 'png', size: 256 });
        if (!url) return "";
        // Persist so later requests use the fresh URL until it rotates again.
        await updatePlayerField(guid, "Discord", "avatar", "set", url);
        logger.info("Refreshed Discord avatar URL", { guid, discordId });
        return url;
    } catch (err) {
        logger.warn("Failed to refresh Discord avatar", { guid, discordId, error: `${err}` });
        return "";
    }
}

function GetClientID(req){
    // Use the shared IP helper: it reads Cloudflare/XFF headers only when
    // TrustProxyHeaders is set. The old 'CF-Connecting-IP' literal never matched
    // (Node lowercases header names) and trusted X-Forwarded-For unconditionally.
    let ip = getClientIp(req) || '';
    let  hash = createHash('sha256');
    let theHash = hash.update(ip).digest('base64');
    return theHash.substring(0,32); //Cutting the last few digets to save a bit of data and make sure people don't mistake it for the GUIDS
}


// Maps a discord.js Message onto the wire shape the Enforce SDK parses.
//
// Webhook- and bot-authored messages are mapped exactly like human ones: they are never filtered
// out, and the result carries no flag saying where a message came from. That is deliberate - the
// echo path depends on a relayed in-game message being readable back out of the channel, and a
// consumer that wanted to hide bots could not do it from this payload anyway.
async function ReMapMessage(obj) {
    // A webhook id is not a Discord USER id, so the player lookup can never match it. Skip the
    // per-message DB round trip instead of spending one on every relayed message.
    let guid = "";
    if (!obj.webhookId) {
        guid = await GetGUIDFromDiscordId(obj.author.id);
    }
    // messageId, not messageID - v14 renamed it, so the old key silently made every reply look
    // like a top-level message.
    let RepliedTo = obj?.reference?.messageId || "";
    // AuthorName: server nickname first, then global/user name. For a WEBHOOK message member is
    // null and author.username is the webhook's per-message name, which is how a relayed in-game
    // message keeps its original author when it is read back out of the channel.
    let AuthorName = obj?.member?.displayName || obj?.author?.globalName || obj?.author?.username || "";
    // SECONDS, not milliseconds: the Enforce side parses this into a 32-bit int and a ms epoch
    // (~1.75e12) overflows it.
    let TimeStamp = Math.floor(obj.createdTimestamp / 1000);
    return {id: obj.id, AuthorId: obj.author.id, AuthorGUID: guid, AuthorName: AuthorName, RepliedTo: RepliedTo, Embed: obj.embeds[0], Content: obj.content, ChannelId: obj.channel.id, TimeStamp: TimeStamp}

}

// Discord snowflake id (role/user/channel). roles.fetch(undefined) returns EVERY guild role and
// members.fetch(undefined) chunks the whole guild, so ids are checked before they reach discord.js.
const SNOWFLAKE = /^\d{17,20}$/;
function isSnowflake(v){ return typeof v === "string" && SNOWFLAKE.test(v); }

// Maps a Discord failure onto the mod's Status envelope. Always answered with HTTP 200: a 4xx makes
// the client treat the call as an auth failure (token renewal), and the mod maps NoPerms ->
// UF_UNAUTHORIZED, NotFound -> UF_NOTFOUND, anything else -> UF_ERROR.
const DS_NOT_FOUND = new Set([10003, 10004, 10007, 10008, 10011, 10013, 40032]); // Unknown channel/guild/member/message/role/user, not in voice
function discordFailure(e, notFoundText){
    const code = e?.code;
    const Status = DS_NOT_FOUND.has(code) ? "NotFound" : (code === 50001 || code === 50013) ? "NoPerms" : "Error";
    return { Status, Error: (Status === "NotFound" && notFoundText) ? notFoundText : `${e?.message || e}` };
}

module.exports = {GetGUIDFromDiscordId,GetDiscordObj,RefreshDiscordAvatar,GetClientID,ReMapMessage,discordFailure,isSnowflake}  //Exporting the functions to be used in other files