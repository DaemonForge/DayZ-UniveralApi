const { GameDig } = require('gamedig');
const { Router } = require('express');
const { requirePlayerOrServerAuth } = require("../auth/utils");
const { GenerateLimiter, createLogger } = require('../utils');
const logger = createLogger(global.logger, 'ServerQuery');

const router = Router();

router.use(GenerateLimiter(global.config.RequestLimitServerQuery || 200, 5));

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

/**
 * Returns true for hosts that a non-server (player) caller must not be allowed
 * to probe: loopback, RFC-1918 private ranges, link-local (incl. cloud metadata
 * 169.254.169.254), CGNAT and reserved/multicast. This blocks using the query
 * endpoint as an internal-network scanner. Hostnames that resolve to private IPs
 * are a residual (DNS rebinding); server-auth callers are exempt entirely.
 */
function isBlockedHost(host) {
    if (typeof host !== 'string' || host === '') return true;
    const h = host.toLowerCase();
    if (h === 'localhost' || h === '0.0.0.0' || h === '::1' || h === '::') return true;
    const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (m) {
        const a = parseInt(m[1], 10), b = parseInt(m[2], 10);
        if (a === 0 || a === 127 || a >= 224) return true;          // this-network, loopback, reserved/multicast
        if (a === 10) return true;                                   // 10.0.0.0/8
        if (a === 172 && b >= 16 && b <= 31) return true;            // 172.16.0.0/12
        if (a === 192 && b === 168) return true;                     // 192.168.0.0/16
        if (a === 169 && b === 254) return true;                     // link-local / metadata
        if (a === 100 && b >= 64 && b <= 127) return true;           // CGNAT 100.64.0.0/10
    }
    return false;
}

async function QueryServer(ip, port) {
    try {
        logger.debug(`Querying ${ip}:${port}...`);
        const digInstance = new GameDig({
            socketTimeout: 5000,
            attemptTimeout: 15000,
            maxRetries: 2,
            givenPortOnly: true,
            requestRules: true,
        });
        let data = digInstance.query({
            type: 'dayz',
            host: ip,
            port: port,
        }).then((state) => {
            let keywords = state.raw.tags || [];
            return {
                ip: state.connect.split(':')[0],
                query_port: parseInt(port),
                game_port: parseInt(state.connect.split(':')[1]),
                status: "Online",
                name: state.name,
                version: state.raw.version,
                players: state.raw.numplayers,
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
            }
        }).catch((error) => {
            logger.error(`Server query failed for ${ip}:${port}: ${error.message}`, { stack: error.stack });
            return { ip: ip, query_port: parseInt(port), status: "offline", error: "Server is offline or wrong ip/query port" };
        });
        const theData = await data;
        return theData;
    } catch (error) {
        logger.error(`Server query exception for ${ip}:${port}: ${error.message}`, { stack: error.stack });
        return { ip: ip, query_port: parseInt(port), status: "offline", error: "Server is offline or wrong ip/query port" };
    }
};

async function GetServerStatus(req, res) {
    const { ip, port } = req.params;
    const portNum = Number(port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
        return res.status(400).json({ Status: "Error", Error: "Invalid port" });
    }
    // Untrusted (player-auth) callers may not probe internal/reserved hosts.
    // Server auth is a trusted operator and may query any address (e.g. LAN).
    if (!req.isServer && isBlockedHost(ip)) {
        logger.warn(`Blocked server query to internal/reserved host from non-server auth`, { ip, port: portNum });
        return res.status(403).json({ Status: "Error", Error: "Host not allowed" });
    }
    let response;
    let isSent = false;
    try {
        response = await QueryServer(ip, port);
        if (response.error === undefined) {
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
            isSent = true;
            logger.info(`Server Status Check successful for ${response.ip}:${response.query_port} - ${response.name}`, { ip: response.ip, port: response.query_port });
            return res.status(200).json(statusobj);
        }
    } catch (e) {
        logger.error(`Error getting server status: ${e.message}`, { error: e, ip, port });
    }
    if (isSent) return;
    res.status(200).json({
        Status: "Offline",
        Error: response.error || "Error Unknown",
        IP: ip,
        GamePort: -1,
        QueryPort: parseInt(port),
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
    return;
}

module.exports = router;
