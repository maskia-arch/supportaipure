const net = require('net');
const crypto = require('crypto');

const STRICT_UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHORT_INV_REGEX = /^(?:INV[-_:\s]*|#)?([0-9a-f]{8})$/i;
const ICCID_REGEX = /^89\d{15,21}$/;
const SETUP_TOKEN_REGEX = /^[0-9a-f]{32}$/i;

// Offizielle Cloudflare IPv4 & IPv6 Ranges (verhindert Header-Spoofing auf Origin)
const cfBlockList = new net.BlockList();
[
  ['173.245.48.0', 20],
  ['103.21.244.0', 22],
  ['103.22.200.0', 22],
  ['103.31.4.0', 22],
  ['141.101.64.0', 18],
  ['108.162.192.0', 18],
  ['190.93.240.0', 20],
  ['188.114.96.0', 20],
  ['197.234.240.0', 22],
  ['198.41.128.0', 17],
  ['162.158.0.0', 15],
  ['104.16.0.0', 13],
  ['104.24.0.0', 14],
  ['172.64.0.0', 13],
  ['131.0.72.0', 22],
].forEach(([ip, prefix]) => cfBlockList.addSubnet(ip, prefix, 'ipv4'));

[
  ['2400:cb00::', 32],
  ['2606:4700::', 32],
  ['2803:f800::', 32],
  ['2405:b500::', 32],
  ['2405:8100::', 32],
  ['2a06:98c0::', 29],
  ['2c0f:f248::', 32],
].forEach(([ip, prefix]) => cfBlockList.addSubnet(ip, prefix, 'ipv6'));

const privateBlockList = new net.BlockList();
[
  ['127.0.0.0', 8],
  ['10.0.0.0', 8],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['169.254.0.0', 16],
].forEach(([ip, prefix]) => privateBlockList.addSubnet(ip, prefix, 'ipv4'));
privateBlockList.addAddress('::1', 'ipv6');
privateBlockList.addSubnet('fc00::', 7, 'ipv6');
privateBlockList.addSubnet('fe80::', 10, 'ipv6');

function normalizeIp(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let ip = raw.trim();
  if (ip.startsWith('::ffff:')) {
    ip = ip.slice(7);
  }
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx !== -1) ip = ip.slice(0, zoneIdx);
  return net.isIP(ip) ? ip : '';
}

function isCloudflareIp(ip) {
  const clean = normalizeIp(ip);
  if (!clean) return false;
  const family = net.isIPv6(clean) ? 'ipv6' : 'ipv4';
  try {
    return cfBlockList.check(clean, family);
  } catch {
    return false;
  }
}

function isPrivateOrLoopback(ip) {
  const clean = normalizeIp(ip);
  if (!clean) return false;
  const family = net.isIPv6(clean) ? 'ipv6' : 'ipv4';
  try {
    return privateBlockList.check(clean, family);
  } catch {
    return false;
  }
}

function isStrictUuid(val) {
  return typeof val === 'string' && STRICT_UUID_REGEX.test(val.trim());
}

/**
 * Extrahiert die vertrauenswürdige Client-IP.
 * Vertraut CF-Connecting-IP NUR, wenn der direkte Proxy/Peer ein verifizierter Cloudflare-Node ist.
 */
function extractTrustedClientIp(req) {
  const headers = (req && req.headers) || {};
  const socketIp = normalizeIp(req?.socket?.remoteAddress || req?.connection?.remoteAddress || '');

  const xffRaw = typeof headers['x-forwarded-for'] === 'string' ? headers['x-forwarded-for'] : '';
  const xffList = xffRaw
    .split(',')
    .map((p) => normalizeIp(p))
    .filter(Boolean);

  // Rechtsbündiger Nicht-Private-Hop in XFF ist der unmittelbare Peer vor dem Traefik/Coolify-Reverse-Proxy
  let proxyPeerIp = socketIp;
  for (let i = xffList.length - 1; i >= 0; i--) {
    if (!isPrivateOrLoopback(xffList[i])) {
      proxyPeerIp = xffList[i];
      break;
    }
  }

  const cfIp = normalizeIp(headers['cf-connecting-ip']);
  if (cfIp && isCloudflareIp(proxyPeerIp)) {
    return cfIp;
  }

  if (proxyPeerIp && !isPrivateOrLoopback(proxyPeerIp)) {
    return proxyPeerIp;
  }

  const xRealIp = normalizeIp(headers['x-real-ip']);
  if (xRealIp && !isPrivateOrLoopback(xRealIp)) {
    return xRealIp;
  }

  return proxyPeerIp || xRealIp || socketIp || '0.0.0.0';
}

// ── Sliding-Window In-Memory Rate Limiter ──────────────────────────────────
const _buckets = new Map();
const _failedOrderBlocks = new Map(); // ip -> { count, windowStart, blockedUntil }

function _getBucket(name) {
  let b = _buckets.get(name);
  if (!b) {
    b = new Map();
    _buckets.set(name, b);
  }
  return b;
}

setInterval(() => {
  const now = Date.now();
  for (const bucket of _buckets.values()) {
    for (const [key, entry] of bucket.entries()) {
      if (now - entry.windowStart > 60 * 60 * 1000) {
        bucket.delete(key);
      }
    }
  }
  for (const [ip, st] of _failedOrderBlocks.entries()) {
    if (now > st.blockedUntil && now - st.windowStart > 60 * 60 * 1000) {
      _failedOrderBlocks.delete(ip);
    }
  }
}, 10 * 60 * 1000).unref?.();

function checkSlidingWindow(bucketName, key, maxCount, windowMs) {
  if (!key) return { allowed: true, remaining: maxCount, retryAfterSec: 0 };
  const bucket = _getBucket(bucketName);
  const now = Date.now();
  let entry = bucket.get(key);
  if (!entry) {
    entry = { timestamps: [], windowStart: now };
    bucket.set(key, entry);
  }
  entry.timestamps = entry.timestamps.filter((t) => now - t < windowMs);
  entry.windowStart = now;

  if (entry.timestamps.length >= maxCount) {
    const oldest = entry.timestamps[0];
    const retryAfterSec = Math.max(1, Math.ceil((windowMs - (now - oldest)) / 1000));
    return { allowed: false, remaining: 0, retryAfterSec };
  }

  entry.timestamps.push(now);
  return {
    allowed: true,
    remaining: maxCount - entry.timestamps.length,
    retryAfterSec: 0,
  };
}

function checkOrderLookupRateLimit(ip, chatId) {
  const now = Date.now();
  const cleanIp = normalizeIp(ip) || (typeof ip === 'string' ? ip.trim() : '');
  if (cleanIp) {
    const blk = _failedOrderBlocks.get(cleanIp);
    if (blk && blk.blockedUntil > now) {
      return {
        allowed: false,
        reason: 'BLOCKED_FAILED_LOOKUPS',
        retryAfterSec: Math.ceil((blk.blockedUntil - now) / 1000),
      };
    }
    const ipCheck = checkSlidingWindow('order_lookup_ip', cleanIp, 5, 10 * 60 * 1000);
    if (!ipCheck.allowed) {
      return { allowed: false, reason: 'IP_RATE_LIMIT', retryAfterSec: ipCheck.retryAfterSec };
    }
  }

  if (chatId) {
    const chatCheck = checkSlidingWindow('order_lookup_chat', String(chatId), 5, 10 * 60 * 1000);
    if (!chatCheck.allowed) {
      return { allowed: false, reason: 'CHAT_RATE_LIMIT', retryAfterSec: chatCheck.retryAfterSec };
    }
  }

  return { allowed: true, retryAfterSec: 0 };
}

function recordFailedOrderLookup(ip) {
  const cleanIp = normalizeIp(ip) || (typeof ip === 'string' ? ip.trim() : '');
  if (!cleanIp || cleanIp === '0.0.0.0') return;
  const now = Date.now();
  const windowMs = 10 * 60 * 1000;
  let st = _failedOrderBlocks.get(cleanIp);
  if (!st || now - st.windowStart > windowMs) {
    st = { count: 1, windowStart: now, blockedUntil: 0 };
  } else {
    st.count += 1;
  }
  if (st.count >= 5) {
    st.blockedUntil = now + 30 * 60 * 1000;
  }
  _failedOrderBlocks.set(cleanIp, st);
}

function checkSessionInitRateLimit(ip) {
  const cleanIp = normalizeIp(ip) || (typeof ip === 'string' ? ip.trim() : '');
  if (!cleanIp) return { allowed: true, retryAfterSec: 0 };
  return checkSlidingWindow('session_init_ip', cleanIp, 8, 10 * 60 * 1000);
}

function checkAdminLoginRateLimit(ip) {
  const cleanIp = normalizeIp(ip) || (typeof ip === 'string' ? ip.trim() : '');
  if (!cleanIp) return { allowed: true, retryAfterSec: 0 };
  return checkSlidingWindow('admin_login_ip', cleanIp, 5, 15 * 60 * 1000);
}

function safeTimingEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

/**
 * Maskiert historische oder versehentlich gespeicherte sensible Daten in Widget-Verläufen.
 */
function redactSensitiveHistoryContent(text) {
  if (!text || typeof text !== 'string') return text;
  let out = text;

  // Setup-View URLs (32-hex/token)
  out = out.replace(/https?:\/\/[^\s/]+\/setup-view\/[a-zA-Z0-9_-]+/gi, '[Installationslink aus Sicherheitsgründen ausgeblendet]');
  // Order?ref= URLs
  out = out.replace(/https?:\/\/[^\s/]+\/order\?ref=[0-9a-f-]{8,64}/gi, '[Bestell-Link aus Sicherheitsgründen ausgeblendet]');
  // SM-DP+ & Aktivierungscode Zeilen
  out = out.replace(/(SM-DP\+\s*Adresse:\s*)([^\n]+)/gi, '$1[aus Sicherheitsgründen ausgeblendet]');
  out = out.replace(/(Aktivierungscode:\s*)([^\n]+)/gi, '$1[aus Sicherheitsgründen ausgeblendet]');
  // Rohe UUIDs mit Label
  out = out.replace(/(UUID:\s*)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '$1[ausgeblendet]');
  // Vollständige ICCIDs (89 + 15-21 Ziffern) -> letzte 4 Ziffern
  out = out.replace(/\b89\d{11,17}(\d{4})\b/g, '•••• $1');

  return out;
}

function _resetRateLimitStateForTests() {
  _buckets.clear();
  _failedOrderBlocks.clear();
}

module.exports = {
  STRICT_UUID_REGEX,
  SHORT_INV_REGEX,
  ICCID_REGEX,
  SETUP_TOKEN_REGEX,
  isStrictUuid,
  normalizeIp,
  isCloudflareIp,
  extractTrustedClientIp,
  checkSlidingWindow,
  checkOrderLookupRateLimit,
  recordFailedOrderLookup,
  checkSessionInitRateLimit,
  checkAdminLoginRateLimit,
  safeTimingEqual,
  redactSensitiveHistoryContent,
  _resetRateLimitStateForTests,
};
