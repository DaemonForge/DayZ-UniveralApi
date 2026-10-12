const { Client, GatewayIntentBits } = require("discord.js");
const cluster = require("cluster");
const {createLogger, effectiveWorkerCount} = require('../utils');
const logger = createLogger(global.logger, 'discord');
global.DISCORDSTATUS = "Pending";

// In cluster mode the master process forks workers and never serves HTTP, so its
// Discord client would just be an extra gateway session fighting the workers for
// the same bot token. Skip login in the master. (Note: each worker still logs in
// - true multi-worker Discord needs a single dedicated bot process; run with
// cpuCount = 1 if you rely heavily on Discord features.)
const cpuCount = effectiveWorkerCount(); // 1 whenever the bot is configured (see utils)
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
// REST deadline: the mod gives up after 30 s, so a Discord stall/rate-limit must fail well before
// that (defaults were 15 s x 3 retries and an unbounded rate-limit queue). Worst case now is a 10 s
// rate-limit wait + one 10 s request = 20 s; a rejected call lands in the route's catch as a
// 200 {Status:"Error"} the client can act on (and retry itself).
const client = new Client({ intents, rest: { timeout: 10_000, retries: 0, rejectOnRateLimit: (info) => info.timeToReset > 10_000 } });

let loginAttempt = 0;
function login(){
    client.login(global.config.Discord.Bot_Token).then(() => { loginAttempt = 0; }).catch((e) => {
        global.DISCORDSTATUS = "Error"; // router.js gates on it
        if (e?.code === 'TokenInvalid'){
            logger.error("Discord Bot Token is invalid - fix Discord.Bot_Token and restart", { error: e?.message || e });
            return;
        }
        // Network not up yet / Discord outage: retry with backoff instead of staying "Error" until a restart.
        const delay = Math.min(60_000, 5_000 * 2 ** loginAttempt++);
        logger.warn("Discord Bot login failed - retrying", { error: e?.message || e, retryInMs: delay });
        setTimeout(login, delay).unref();
    });
}

if (isClusterMaster) {
    logger.debug("Cluster master: skipping Discord bot login (workers handle Discord)");
} else if (global.config.Discord?.Bot_Token){
    logger.info("Logging in to discord bot");
    login();
} else {
    logger.warn("Discord Bot Token not present you will not be able to use any discord functions");
    global.DISCORDSTATUS = "Disabled";
}

// discord.js v14 event names: 'ready'/'disconnect'/'error' are v12 and never fire on a non-sharded client.
client.on('clientReady', () => {
    logger.info(`Discord Bot Ready! ${client.user.tag}`, { username: client.user.tag });
    global.DISCORDSTATUS = "Online";
});

// Only unrecoverable closes (bad token 4004, disallowed intents 4014...) come through here; transient
// drops reconnect on their own and report back via shardResume/shardReady.
client.on('shardDisconnect', (event) => {
    logger.warn(`Bot Disconnected!`, { code: event?.code });
    global.DISCORDSTATUS = "Disconnected";
});
client.on('shardReconnecting', () => logger.info("Discord gateway reconnecting"));
client.on('shardResume', () => { global.DISCORDSTATUS = "Online"; });
client.on('shardReady', () => { global.DISCORDSTATUS = "Online"; });

client.on('shardError', error => {
    logger.error(`Discord Bot Error`, { error: error.message, stack: error.stack });
});
// Nothing in 14.26.4 emits 'error' on a non-sharded client, but the AsyncEventEmitter throws on an
// unhandled one, so keep a logging no-op rather than let a future emit crash the process.
client.on('error', error => {
    logger.error(`Discord Client Error`, { error: error?.message || `${error}` });
});

client.on('warn', warning => {
    logger.warn(`Discord Bot Warning`, { warning });
});

module.exports = client;
