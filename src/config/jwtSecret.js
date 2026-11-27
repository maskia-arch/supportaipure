const crypto = require('crypto');
const logger = require('../utils/logger');

let _ephemeralJwtSecret = null;

/**
 * Liefert das JWT-Secret für Admin-Sessions konsistent für Login & Middleware.
 * Verwendet NIEMALS hartcodierte unsichere Standard-Passphrasen.
 */
function getJwtSecret() {
  const envSecret = typeof process.env.JWT_SECRET === 'string' ? process.env.JWT_SECRET.trim() : '';
  if (envSecret.length >= 16) {
    return envSecret;
  }

  if (!_ephemeralJwtSecret) {
    _ephemeralJwtSecret = crypto.randomBytes(48).toString('hex');
    logger.warn('[Security] JWT_SECRET fehlt oder ist zu kurz (<16 Zeichen). Verwende ephemeres 384-Bit Prozess-Secret.');
  }

  return _ephemeralJwtSecret;
}

module.exports = { getJwtSecret };
