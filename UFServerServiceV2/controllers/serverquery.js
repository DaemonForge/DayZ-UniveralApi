const { GameDig } = require('gamedig');
const { Router } = require('express');
const net = require('net');
const { requirePlayerOrServerAuth } = require("../auth/utils");
const { GenerateLimiter, createLogger } = require('../utils');
const logger = createLogger(global.logger, 'ServerQuery');

const router = Router();

router.use(GenerateLimiter(global.config.RequestLimitServerQuery || 200, 5));

// gamedig 5 reads every option from query(), not the constructor (which only takes listenUdpPort),
// so the old per-request `new GameDig({...})` dropped all of these AND bound a fresh UDP socket per
// call that was never closed. The static GameDig.query uses one process-wide instance/socket.
// Worst case per call: maxRetries x attemptTimeout = 16 s, inside the mod's 30 s read timeout.
// requestRules off: nothing below reads state.raw.rules/dayzMods, and gamedig's dayz rules query
// waits a full socketTimeout on servers with rules disabled. portCache grows per ip:port and is
// never read with givenPortOnly.
const QUERY_OPTS = { type: 'dayz', socketTimeout: 4000, attemptTimeout: 8000, maxRetries: 2, givenPortOnly: true, requestRules: false, portCache: false };

/**
 *  DayZ Server SteamQuery
 *  Post: /ServerQuery/Status/[IP]/[PORT]
 *
 *  Description: This runs a Steam Query to the specified IP and port to get some
 *    basic server information, like player count and Queue
 *
 *  Returns: `{
 *               "Status": "|STATUSOFSERVER|",
 *               "Error": "|ANYERRORMESSAGE|",
 *               "IP": "|Servers IP|",
 *               "GamePort": |GAME PORT|,
 *               "QueryPort": |STEAMQUERYPORT|,
 *               "Name": "|SERVERNAME|",
 *               "ServerVersion": "|SERVERSVERSION|",
 *               "Players": |#OFPLAYERSONLINE|,
 *               "QueuePlayers": |#OFPLAYERSINQUEUE|,
 *               "MaxPlayers": |MAX#OFPLAYERCANBEONSERVER|,
 *               "GameTime": "|CURRENTINGAMETIME|",
 *               "GameMap": "|MAPSERVERISRUNNING|",
 *               "Password": |1?0HASPASSWORD|,
 *               "FirstPerson": |1?0ISFIRSTPERSON|
 *            }`
 *
 */
router.post('/Status/:ip/:port', requirePlayerOrServerAuth, GetServerStatus);

// Addresses a non-server (player) caller must not be allowed to probe: loopback, RFC-1918,
// link-local (incl. cloud metadata 169.254.169.254), CGNAT, this-network, multicast/reserved,
// and their IPv6 counterparts. net.BlockList matches IPv4-mapped IPv6 (::ffff:a.b.c.d, ::ffff:7f00:1)
// against the IPv4 rules. Server-auth callers are trusted operators and exempt (LAN servers).
const blockedNets = new net.BlockList();
[['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
 ['172.16.0.0', 12], ['192.168.0.0', 16], ['224.0.0.0', 3]].forEach(([n, p]) => blockedNets.addSubnet(n, p, 'ipv4'));
[['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10]].forEach(([n, p]) => blockedNets.addSubnet(n, p, 'ipv6'));

/**
 * Vets the host an untrusted caller asked for. Player callers get IP literals only (the route
 * param is `:ip`, the docs say "Server IP address"): a hostname would need dns.lookup, which runs
 * on the 4-thread libuv pool - 40 in-flight player lookups of slow names stalled every other
 * dns.lookup in the worker (undici fetch to Binance/OpenAI/Discord, Mongo by hostname) for ~50 s.
 * A literal needs no resolution, so the address checked is the address gamedig queries
 * (passed as `address`, which skips gamedig's own lookup); "127.1"-style shorthands and names
 * such as localtest.me simply do not resolve here. Server-auth callers are exempt entirely.
 * @returns {{address?: string, error?: 'blocked'|'unresolvable'}}
 */
function resolveAllowed(host) {
    const h = String(host || '').replace(/^\[|\]$/g, '').toLowerCase();
    const family = net.isIP(h);
    if (!family) return { error: h ? 'unresolvable' : 'blocked' };
    if (blockedNets.check(h, family === 6 ? 'ipv6' : 'ipv4')) return { error: 'blocked' };
    return { address: h };
}

async function QueryServer(ip, port, address) {
    try {
        logger.debug(`Querying ${ip}:${port}...`);
        const state = await GameDig.query({ ...QUERY_OPTS, host: ip, port, ...(address ? { address } : {}) });
        let keywords = state.raw.tags || [];
        return {
            ip: state.connect.split(':')[0],
            query_port: port,
            game_port: parseInt(state.connect.split(':')[1]),
            status: "Online",
            name: state.name,
            // gamedig 5 puts these at the top level (lib/Results.js); state.raw.version/numplayers
            // no longer exist, which left Players 0 and ServerVersion "" for every online server.
            version: state.version,
            players: state.numplayers,
            queue: parseInt((keywords.find(tag => tag.includes('lqs')) || 'lqs0').replace('lqs', '')),
            max_players: state.maxplayers,
            time: keywords.find(tag => tag.includes(':')),
            first_person: keywords.some(tag => tag.includes('no3rd')),
            map: state.map,
            time_acceleration: parseFloat((keywords.find(tag => tag.includes('etm')) || '12').replace('etm', '')) + ", " +
                              parseFloat((keywords.find(tag => tag.includes('entm')) || '1').replace('entm', '')),
            day_time_acceleration: parseFloat((keywords.find(tag => tag.includes('etm')) || '12').replace('etm', '')),
            night_time_acceleration: parseFloat((keywords.find(tag => tag.includes('entm')) || '1').replace('entm', '')),
            password: state.password,
            battleye: keywords.some(tag => tag.includes('battleye')),
            vac: state.raw.secure == 1,
            public_hive: !keywords.some(tag => tag.includes('privHive')),
            dlc_enabled: keywords.some(tag => tag.includes('isDLC')),
            ping: state.ping
        };
    } catch (error) {
        logger.error(`Server query failed for ${ip}:${port}: ${error.message}`);
        return { ip: ip, query_port: port, status: "offline", error: "Server is offline or wrong ip/query port" };
    }
};

async function GetServerStatus(req, res) {
    const { ip, port } = req.params;
    const portNum = Number(port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
        return res.status(400).json({ Status: "Error", Error: "Invalid port" });
    }
    let address;
    let response;
    try {
        // Untrusted (player-auth) callers may not probe internal/reserved hosts.
        if (!req.isServer) {
            const vetted = resolveAllowed(ip);
            if (vetted.error === 'blocked') {
                logger.warn(`Blocked server query to internal/reserved host from non-server auth`, { ip, port: portNum });
                return res.status(403).json({ Status: "Error", Error: "Host not allowed" });
            }
            address = vetted.address; // undefined when unresolvable -> falls through as Offline
        }
        if (req.isServer || address) {
            response = await QueryServer(ip, portNum, address);
        }
        if (response && response.error === undefined) {
            let statusobj = {
                Status: response.status,
                Error: "",
                IP: response.ip,
                GamePort: response.game_port,
                QueryPort: response.query_port,
                Name: response.name,
                ServerVersion: response.version,
                Players: response.players,
                QueuePlayers: response.queue,
                MaxPlayers: response.max_players,
                GameTime: response.time,
                GameMap: response.map,
                Password: response.password ? 1 : 0,
                FirstPerson: response.first_person ? 1 : 0
            }
            logger.info(`Server Status Check successful for ${response.ip}:${response.query_port} - ${response.name}`, { ip: response.ip, port: response.query_port });
            return res.status(200).json(statusobj);
        }
    } catch (e) {
        logger.error(`Error getting server status: ${e.message}`, { error: e, ip, port });
    }
    res.status(200).json({
        Status: "Offline",
        Error: (response && response.error) || "Server is offline or wrong ip/query port",
        IP: ip,
        GamePort: -1,
        QueryPort: portNum,
        Name: "",
        ServerVersion: "",
        Players: 0,
        QueuePlayers: 0,
        MaxPlayers: 0,
        GameTime: "",
        GameMap: "",
        Password: 0,
        FirstPerson: 0
    });
}

module.exports = router;
module.exports.resolveAllowed = resolveAllowed; // exported for test-msgmisc.js
