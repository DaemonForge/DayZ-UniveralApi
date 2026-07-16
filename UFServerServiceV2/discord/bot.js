const { Client, GatewayIntentBits } = require("discord.js");
const cluster = require("cluster");
const os = require("os");
const {createLogger} = require('../utils');
const logger = createLogger(global.logger, 'discord');
global.DISCORDSTATUS = "Pending";

// In cluster mode the master process forks workers and never serves HTTP, so its
// Discord client would just be an extra gateway session fighting the workers for
// the same bot token. Skip login in the master. (Note: each worker still logs in
// - true multi-worker Discord needs a single dedicated bot process; run with
// cpuCount = 1 if you rely heavily on Discord features.)
const cpuCount = Math.max(1, (global.config && global.config.cpuCount) || os.cpus().length);
const isClusterMaster = (cluster.isMaster || cluster.isPrimary) && cpuCount > 1 && !global.isElectron;

const intents = [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.DirectMessages,
    GatewayIntentBits.DirectMessageReactions,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildInvites,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildMessageReactions
];
const client = new Client({ intents });

try {
    if (isClusterMaster) {
        logger.debug("Cluster master: skipping Discord bot login (workers handle Discord)");
    } else if (global.config.Discord?.Bot_Token !== "" && global.config.Discord?.Bot_Token !== undefined){
        // login() is async - a bad/revoked token rejects later, so the sync
        // try/catch below can't see it. Catch the rejection explicitly and
        // move DISCORDSTATUS to "Error" (router.js gates on it) instead of
        // leaving it stuck on "Pending" with an unhandled rejection.
        client.login(global.config.Discord.Bot_Token).catch((e) => {
            logger.warn("Discord Bot login failed", { error: e?.message || e });
            global.DISCORDSTATUS = "Error";
        });
        logger.info("Logging in to discord bot");
    } else {
        logger.warn("Discord Bot Token not present you will not be able to use any discord functions");
        global.DISCORDSTATUS = "Disabled";
    }
} catch (e){
    logger.warn("Discord Bot Token is invalid", { error: e });
    global.DISCORDSTATUS = "Error";
}

// Use 'clientReady' instead of deprecated 'ready' event (deprecated in discord.js v14, removed in v15)
client.on('clientReady', () => {
    logger.info(`Discord Bot Ready! ${client.user.tag}`, { username: client.user.tag });
    global.DISCORDSTATUS = "Online";
});

client.on('disconnect', () => {
    logger.warn(`Bot Disconnected!`, { event: 'disconnect' });
    global.DISCORDSTATUS = "Disconnected";
});

client.on('error', error => {
    logger.error(`Discord Bot Error`, { error: error.message, stack: error.stack });
    global.DISCORDSTATUS = "Error";
});

client.on('warn', warning => {
    logger.warn(`Discord Bot Warning`, { warning });
});

module.exports = client;
