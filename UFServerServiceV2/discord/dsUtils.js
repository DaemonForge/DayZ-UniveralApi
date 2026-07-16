
const {getPlayerModData,playerExists} = require('../models/player');
const { getDb } = require('../models/db');
const {createHash} = require('crypto');
const {createLogger, getClientIp} = require('../utils');
const logger = createLogger(global.logger, 'discord');


async function GetGUIDFromDiscordId(dsid){
    try{
        const db = await getDb();
        let collection = db.collection("Players");
        let data = await collection.findOne({ "Discord.id": dsid }, { projection: { GUID: 1 } });
        if (!data){
            logger.warn("Can't find Player with Discord ID " + dsid);
            return "";
        }
        return data.GUID || "";
    }catch(err){
        logger.warn(`Error Fetching Player Obj`, { error: err });
        return "";
    }
}

async function GetDiscordObj(guid){
    try{
        if ((await playerExists(guid))){
            let data = await getPlayerModData(guid, "Discord");
            return data;
        } else {
            return undefined;
        }
    }catch(err){
        logger.warn("Error Fetching Discord Obj", { error: err });
        return undefined;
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


async function ReMapMessage(obj) {
    let guid = await GetGUIDFromDiscordId(obj.author.id);
    let RepliedTo = obj?.reference?.messageID || "";
    return {id: obj.id, AuthorId: obj.author.id, AuthorGUID: guid, RepliedTo: RepliedTo, Embed: obj.embeds[0], Content: obj.content, ChannelId: obj.channel.id, TimeStamp: obj.createdTimestamp}
    
}

module.exports = {GetGUIDFromDiscordId,GetDiscordObj,GetClientID,ReMapMessage}  //Exporting the functions to be used in other files