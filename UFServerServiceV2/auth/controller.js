const {Router} = require('express');
const { requireServerAuth, makeAuthToken } = require('./utils');
const { saveAuthToken } = require('../models/player');
const { createLogger, NormalizeToGUID } = require('../utils');

// Use logger from global object instead of direct import
const logger = createLogger(global.logger, 'auth');

const router = Router();

/**
 *  Generate Auth Token
 *  Post: Auth/[GUID]
 *  
 *  Description: This generates an auth token for the specified GUID and 
 *   updates the database so that way we can validate that the user has 
 *   already been issued a new token. The AUTHTOKEN will expire in 15 minutes.
 *   Tokens are renewed every 10 minutes by the client.
 * 
 *  Returns: `{ 
 *                "GUID": "|THEPASSEDGUID|", 
 *                "AUTH": "|AUTHTOKEN|" 
 *            }`
 * 
 */
router.post('/:GUID', requireServerAuth, runGetAuth);

async function runGetAuth(req, res) {
    // Token and Players document always carry the hashed GUID: every consumer compares against
    // NormalizeToGUID(param), so a token minted for a raw SteamID64 failed every explicit route and
    // split the player into two identities. The response echoes the id as sent, because
    // UFAuthCallBack checks authToken.GUID against the string it requested.
    const GUID = NormalizeToGUID(req.params.GUID);
    logger.info("Received request for auth token generation", { GUID });
    try {
        const AUTH = makeAuthToken(GUID, req.serverId);
        res.json({ GUID: req.params.GUID, AUTH });
        logger.info("Auth Token Generated", { GUID });
        // Best-effort and NOT awaited: Players.AUTH is never read back (only the JWT is verified), and
        // against a black-holed DB the pool's liveness ping can hang for socketTimeoutMS (45 s), past
        // the mod's 30 s timeout - a DB outage must not take player auth down with it.
        saveAuthToken(GUID, AUTH).catch((err) => logger.error("AUTH save failed", { GUID, error: err.message }));
    } catch (err) {
        res.json({ GUID: req.params.GUID, AUTH: "ERROR" });
        logger.error("AUTH ERROR", { 
            url: req.url, 
            error: err.message, 
            stack: err.stack 
        });
        logger.debug("Error details", { GUID, errorObject: err });
    }
};

module.exports = router;
