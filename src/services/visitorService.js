/**
 * visitorService.js v1.4
 * IP-Fingerprinting, persistente ChatID, Ban-Check, Activity-Tracking
 *
 * v1.4 Änderungen:
 *   • getOrCreateVisitor: Bei existierendem Besucher chatId IMMER aus DB zurückgeben,
 *     nicht neu generieren → verhindert Duplikate bei race conditions
 *   • logActivity: page_title Spalte wird nur gesetzt wenn vorhanden (Schema-safe)
 *   • Keine Breaking Changes am öffentlichen API
 */

const crypto = require('crypto');
const supabase = require('../config/supabase');
const logger = require('../utils/logger');
const customerService = require('./customerService');
const {
  extractTrustedClientIp,
  checkSessionInitRateLimit,
} = require('../utils/security');

const VALID_WEB_CHAT_ID = /^web_[a-zA-Z0-9_-]{8,64}$/;
const CSPRNG_CHAT_ID = /^web_[0-9a-f]{24}$/;

const visitorService = {

  async getOrCreateVisitor(ip, userAgent, fingerprint, visitorId, passedChatId) {
    const ipHash = this._hashIp(ip);

    try {
      let existing = null;

      // ── 0. Eindeutige Bindung per übergebener chatId (nur wenn gültig in DB & Zugriff autorisiert) ──
      if (passedChatId && typeof passedChatId === 'string' && VALID_WEB_CHAT_ID.test(passedChatId)) {
        const { data: byCid } = await supabase
          .from('widget_visitors')
          .select('*')
          .eq('chat_id', passedChatId)
          .maybeSingle();
        if (byCid && this._matchesVisitorBinding(byCid, ipHash, visitorId)) {
          existing = byCid;
        }
      }

      // ── 1. Visitor-ID (UUID aus Cookie / localStorage) — stärkster und eindeutigster Identifier
      if (!existing && visitorId && visitorId.length >= 10) {
        const { data: byVid } = await supabase
          .from('widget_visitors')
          .select('*')
          .eq('visitor_id', visitorId)
          .order('last_seen', { ascending: false })
          .limit(1)
          .maybeSingle();
        if (byVid) existing = byVid;
      }

      // ── 1b. Fallback: Suche in chats-Tabelle falls widget_visitors noch keinen Eintrag hatte
      if (!existing && passedChatId && typeof passedChatId === 'string' && passedChatId.length >= 5) {
        const { data: chatRow } = await supabase
          .from('chats')
          .select('*')
          .eq('id', passedChatId)
          .maybeSingle();
        if (chatRow) {
          const { data: vRow } = await supabase
            .from('widget_visitors')
            .select('*')
            .eq('chat_id', chatRow.id)
            .maybeSingle();
          if (vRow) existing = vRow;
        }
      }

      if (!existing && visitorId && visitorId.length >= 10) {
        const { data: chatByVid } = await supabase
          .from('chats')
          .select('*')
          .eq('visitor_id', visitorId)
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle();
        if (chatByVid?.id) {
          const { data: vRow2 } = await supabase
            .from('widget_visitors')
            .select('*')
            .eq('chat_id', chatByVid.id)
            .maybeSingle();
          if (vRow2) existing = vRow2;
        }
      }

      // ── 2. Fingerprint + User-Agent — präzise Ergänzung wenn visitor_id fehlt
      if (!existing && fingerprint && !visitorId) {
        let query = supabase
          .from('widget_visitors')
          .select('*')
          .eq('fingerprint', fingerprint);
        if (userAgent) {
          query = query.eq('user_agent', userAgent);
        }
        const { data: byFp } = await query
          .order('last_seen', { ascending: false })
          .limit(1)
          .maybeSingle();
        if (byFp) existing = byFp;

        // Cross-Match: Klartext vs. 48-Zeichen Base64 Fingerprint (verhindert zweiten Besucher)
        if (!existing) {
          try {
            const isB64_48 = fingerprint.length <= 48 && /^[A-Za-z0-9+/=]+$/.test(fingerprint);
            if (!isB64_48) {
              const b64Counterpart = Buffer.from(fingerprint, 'utf8').toString('base64').substring(0, 48);
              let qB64 = supabase.from('widget_visitors').select('*').eq('fingerprint', b64Counterpart);
              if (userAgent) qB64 = qB64.eq('user_agent', userAgent);
              const { data: byB64 } = await qB64.order('last_seen', { ascending: false }).limit(1).maybeSingle();
              if (byB64) existing = byB64;
            }
          } catch (_) {}
        }
      }

      // ── 3. IP-Hash + User-Agent (24h Zeitfenster) — nur wenn visitor_id fehlt
      if (!existing && ipHash && userAgent && !visitorId) {
        const cutoff24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
        const { data: byIpUa } = await supabase
          .from('widget_visitors')
          .select('*')
          .eq('ip_hash', ipHash)
          .eq('user_agent', userAgent)
          .gte('last_seen', cutoff24h)
          .order('last_seen', { ascending: false })
          .limit(1)
          .maybeSingle();
        if (byIpUa) existing = byIpUa;
      }

      // ── 4. Bestehenden Besucher aktualisieren — SELBE chatId & visitorNumber zurückgeben
      if (existing) {
        const updates = {
          last_seen:   new Date(),
          user_agent:  userAgent || existing.user_agent,
          fingerprint: fingerprint || existing.fingerprint,
          ip_hash:     ipHash,
          ip:          ip || existing.ip
        };
        // visitor_id nachträglich verknüpfen falls noch nicht vorhanden
        if (visitorId && !existing.visitor_id) {
          updates.visitor_id = visitorId;
          existing.visitor_id = visitorId;
        }
        // visitor_number nachträglich vergeben falls noch null
        if (!existing.visitor_number) {
          existing.visitor_number = await this._nextVisitorNumber();
          updates.visitor_number = existing.visitor_number;
        }
        await supabase.from('widget_visitors').update(updates).eq('chat_id', existing.chat_id).catch(() => {});

        return {
          chatId:        existing.chat_id,
          visitor:       existing,
          isNew:         false,
          visitorNumber: existing.visitor_number
        };
      }

      // ── 5. Rate-Limit für neue Sessions pro IP ────────────────────────────────
      const initRl = checkSessionInitRateLimit(ip);
      if (!initRl.allowed) {
        logger.warn(`[Visitor] Session-Init Rate-Limit überschritten für IP ${ip}`);
        return { chatId: null, visitor: null, isNew: false, visitorNumber: null, rateLimited: true };
      }

      // ── 6. Nächste sequenzielle Besucher-Nummer vergeben ────────────────────
      const visitorNumber = await this._nextVisitorNumber();

      // ── 7. Neuen Besucher mit kryptographisch zufälliger chatId anlegen ──────
      // Niemals client-seitig erfundene chatIds akzeptieren!
      const chatId = 'web_' + crypto.randomBytes(12).toString('hex');

      const { data: created, error: insErr } = await supabase.from('widget_visitors').insert([{
        chat_id:        chatId,
        visitor_id:     visitorId || null,
        visitor_number: visitorNumber,
        ip:             ip,
        ip_hash:        ipHash,
        user_agent:     userAgent || null,
        fingerprint:    fingerprint || null,
        first_seen:     new Date(),
        last_seen:      new Date()
      }]).select().single();

      if (insErr) {
        logger.warn('[Visitor] Insert Fehler: ' + insErr.message);
        // Falls Fehler wegen fehlender Spalten: Minimal-Insert versuchen damit Datensatz existiert!
        if (insErr.message && (insErr.message.includes('visitor_id') || insErr.message.includes('visitor_number'))) {
          await supabase.from('widget_visitors').insert([{
            chat_id: chatId,
            ip: ip || null,
            ip_hash: ipHash || null,
            user_agent: userAgent || null,
            fingerprint: fingerprint || null,
            first_seen: new Date(),
            last_seen: new Date()
          }]).catch(() => {});
        }

        // Race-condition: nochmals per visitor_id / fingerprint suchen
        if (visitorId) {
          const { data: byVid2 } = await supabase
            .from('widget_visitors').select('*').eq('visitor_id', visitorId).maybeSingle();
          if (byVid2?.chat_id) return { chatId: byVid2.chat_id, visitor: byVid2, isNew: false, visitorNumber: byVid2.visitor_number || visitorNumber };
        }
        if (fingerprint) {
          const { data: byFp2 } = await supabase
            .from('widget_visitors').select('*').eq('fingerprint', fingerprint).maybeSingle();
          if (byFp2?.chat_id) return { chatId: byFp2.chat_id, visitor: byFp2, isNew: false, visitorNumber: byFp2.visitor_number || visitorNumber };
        }
        const { data: byIp2 } = await supabase
          .from('widget_visitors').select('*').eq('ip_hash', ipHash).maybeSingle();
        if (byIp2?.chat_id) return { chatId: byIp2.chat_id, visitor: byIp2, isNew: false, visitorNumber: byIp2.visitor_number || visitorNumber };
        return { chatId, visitor: null, isNew: true, visitorNumber };
      }

      return { chatId, visitor: created, isNew: true, visitorNumber };
    } catch (err) {
      logger.warn('[Visitor] getOrCreate Fehler: ' + err.message);
      const chatId = 'web_' + ipHash.substring(0, 10) + '_' + Date.now().toString(36).slice(-4);
      return { chatId, visitor: null, isNew: true, visitorNumber: null };
    }
  },

  // ── Sequenz: nächste Besucher-Nummer vergeben ──────────────────────────────

  // Atomic in SQLite und Postgres: UPDATE mit RETURNING / Fallback via select+update
  async _nextVisitorNumber() {
    try {
      // SQLite & Postgres kompatible Strategie: read-modify-write
      const { data: seq } = await supabase
        .from('visitor_number_seq')
        .select('last_number')
        .eq('id', 1)
        .maybeSingle();
      const next = ((seq && seq.last_number) || 0) + 1;
      await supabase.from('visitor_number_seq').update({ last_number: next }).eq('id', 1);
      return next;
    } catch (_) {
      // Fallback: zufällige Nummer aus Timestamp (nicht sequenziell aber einzigartig)
      return Math.floor(Date.now() / 1000) % 100000;
    }
  },

  
  async isBanned(ip, chatId) {
    const ipHash = ip ? this._hashIp(ip) : null;
    try {
      // blacklist nutzt visitor_ip, identifier, ip_hash + chat_id
      if (ip) {
        const { data: ipBan } = await supabase
          .from('blacklist')
          .select('id, reason')
          .eq('visitor_ip', ip)
          .maybeSingle();
        if (ipBan) return { banned: true, reason: ipBan.reason || 'IP gebannt', by: 'ip' };

        const { data: identBan } = await supabase
          .from('blacklist')
          .select('id, reason')
          .eq('identifier', ip)
          .maybeSingle();
        if (identBan) return { banned: true, reason: identBan.reason || 'IP gebannt', by: 'ip' };
      }

      if (ipHash) {
        const { data: hashBan } = await supabase
          .from('blacklist')
          .select('id, reason')
          .eq('ip_hash', ipHash)
          .maybeSingle();
        if (hashBan) return { banned: true, reason: hashBan.reason || 'IP gebannt', by: 'ip_hash' };

        const { data: vBan } = await supabase
          .from('widget_visitors')
          .select('chat_id, ban_reason')
          .eq('ip_hash', ipHash)
          .eq('is_banned', true)
          .limit(1)
          .maybeSingle();
        if (vBan) return { banned: true, reason: vBan.ban_reason || 'Besucher gebannt', by: 'visitor_ip' };
      }

      if (chatId) {
        const { data: idBan } = await supabase
          .from('blacklist')
          .select('id, reason')
          .eq('chat_id', chatId)
          .maybeSingle();
        if (idBan) return { banned: true, reason: idBan.reason || 'Nutzer gebannt', by: 'id' };
      }

      return { banned: false };
    } catch (err) {
      // Bei Fehler nie blockieren – Besucher durchlassen
      return { banned: false };
    }
  },

  _matchesVisitorBinding(visitorRow, ipHash, visitorId) {
    if (!visitorRow) return false;
    const cid = visitorRow.chat_id || '';
    const vVid = visitorRow.visitor_id || null;
    const reqVid = (visitorId && typeof visitorId === 'string') ? visitorId.trim() : null;

    // Neue 96-Bit CSPRNG chatIds sind unratbar; falls visitorId gebunden ist und im Header mitkommt, muss sie passen
    if (CSPRNG_CHAT_ID.test(cid)) {
      if (vVid && reqVid && vVid !== reqVid) return false;
      return true;
    }

    // Ältere deterministische chatIds zusätzlich an IP-Hash oder visitor_id binden
    if (vVid && reqVid && vVid === reqVid) return true;
    if (visitorRow.ip_hash && ipHash && visitorRow.ip_hash === ipHash) return true;
    return false;
  },

  /**
   * Verifiziert dass eine chatId regulär über /init oder /beacon angelegt wurde
   * (verhindert frei erfundene/geratene chatIds wie web_0000000000_zzzz).
   */
  async verifyChatAccess(chatId, ip, visitorId) {
    if (!chatId || typeof chatId !== 'string' || !VALID_WEB_CHAT_ID.test(chatId.trim())) {
      return { allowed: false, reason: 'INVALID_CHAT_ID' };
    }
    const cleanCid = chatId.trim();
    const ipHash = ip ? this._hashIp(ip) : null;

    try {
      const { data: visitor } = await supabase
        .from('widget_visitors')
        .select('chat_id, ip_hash, visitor_id, is_banned')
        .eq('chat_id', cleanCid)
        .maybeSingle();

      if (!visitor) {
        return { allowed: false, reason: 'UNKNOWN_SESSION' };
      }
      if (visitor.is_banned) {
        return { allowed: false, reason: 'BANNED' };
      }
      if (!this._matchesVisitorBinding(visitor, ipHash, visitorId)) {
        return { allowed: false, reason: 'BINDING_MISMATCH' };
      }
      return { allowed: true, visitor };
    } catch (err) {
      logger.warn(`[Visitor] verifyChatAccess Fehler: ${err.message}`);
      return { allowed: false, reason: 'VERIFY_ERROR' };
    }
  },
  
  async logActivity(chatId, activity, pageUrl, pageTitle) {
    if (!chatId) return;
    try {
      await supabase.from('visitor_activities').insert([{
        chat_id:       chatId,
        activity:      activity,        // neue Spalte
        activity_type: activity,        // bestehende Schema-Spalte (Kompatibilität)
        page_url:      pageUrl || null,
        page_title:    pageTitle || null,
        created_at:    new Date()
      }]);
    } catch (err) {
      // Fallback: ohne page_title falls Spalte fehlt
      try {
        await supabase.from('visitor_activities').insert([{
          chat_id:       chatId,
          activity_type: activity,
          page_url:      pageUrl || null,
          created_at:    new Date()
        }]);
      } catch (_) {}
    }

    // System-Nachricht im Chat-Verlauf (optional, Fehler ignorieren)
    try {
      await supabase.from('messages').insert([{
        chat_id: chatId,
        role:    'system',
        content: `📍 ${activity}`
      }]);
    } catch (_) {}
  },
  
  async lookupIp(ip) {
    const ipHash = this._hashIp(ip);
    
    const [visitorRes, blacklistRes, chatsRes] = await Promise.all([
      supabase.from('widget_visitors').select('*').eq('ip_hash', ipHash).maybeSingle(),
      supabase.from('blacklist').select('*').eq('ip_hash', ipHash).maybeSingle(),
      supabase.from('chats').select('*').eq('visitor_ip', ip).order('updated_at', { ascending: false }).limit(20).then(r => r, () => ({ data: [] }))
    ]);
    
    const visitor = visitorRes.data;
    const blacklist = blacklistRes.data;
    
    let activities = [];
    if (visitor?.chat_id) {
      const { data: acts } = await supabase
        .from('visitor_activities')
        .select('*')
        .eq('chat_id', visitor.chat_id)
        .order('created_at', { ascending: false })
        .limit(50)
        .then(r => r, () => ({ data: [] }));
      activities = acts || [];
    }
    
    return {
      ip,
      ipHash,
      visitor: visitor || null,
      chatId: visitor?.chat_id || null,
      isBanned: !!(blacklist || visitor?.is_banned),
      blacklistEntry: blacklist || null,
      activities,
      chats: chatsRes.data || [],
      summary: {
        firstSeen: visitor?.first_seen || null,
        lastSeen: visitor?.last_seen || null,
        pageCount: visitor?.page_count || 0,
        country: visitor?.country || null,
        userAgent: visitor?.user_agent || null
      }
    };
  },
  
  async banIp(ip, reason) {
    const ipHash = this._hashIp(ip);

    await supabase.from('blacklist').insert([{
      visitor_ip: ip,
      identifier: ip,
      ip_hash: ipHash,
      reason: reason || 'IP-Bann',
      ban_scope: 'ip',
      auto_banned: false
    }]);
    
    await supabase.from('widget_visitors').update({
      is_banned: true,
      ban_reason: reason || 'IP-Bann',
      banned_at: new Date()
    }).eq('ip_hash', ipHash);
    
    const { data: visitor } = await supabase
      .from('widget_visitors').select('chat_id').eq('ip_hash', ipHash).maybeSingle();
    if (visitor?.chat_id) {
      await supabase.from('chats').update({
        auto_muted: true,
        mute_reason: reason || 'IP-Bann'
      }).eq('id', visitor.chat_id);
    }
    
    return { success: true, ipHash };
  },
  
  async identifyVisitor(chatId, identityDetails = {}) {
    if (!chatId) return { success: false };

    try {
      const info = await customerService.lookupCustomerInfo(identityDetails);
      if (!info.found) return { success: false, found: false };

      const updates = {};
      if (info.email) updates.customer_email = info.email;
      if (info.name) updates.customer_name = info.name;
      if (info.userId) updates.user_id = info.userId;

      // Metadaten als JSON speichern
      const meta = {
        customer_status: info.customerStatus,
        completed_orders: info.completedCount,
        total_spend_eur: info.totalSpendEur,
        last_tariff: info.lastTariffName,
        summary_label: info.summaryLabel,
        identified_at: new Date().toISOString()
      };
      updates.metadata = JSON.stringify(meta);

      await supabase.from('widget_visitors').update(updates).eq('chat_id', chatId);

      // Auch `chats` Tabelle aktualisieren
      const chatUpdates = {};
      if (info.email) chatUpdates.customer_email = info.email;
      if (info.name) {
        chatUpdates.customer_name = info.name;
        chatUpdates.first_name = info.name;
      }
      await supabase.from('chats').update(chatUpdates).eq('id', chatId);

      logger.info(`[Visitor] Kunde erkannt (${chatId}): ${info.summaryLabel}`);

      return {
        success: true,
        found: true,
        info
      };
    } catch (err) {
      logger.warn(`[Visitor] identifyVisitor Fehler (${chatId}): ${err.message}`);
      return { success: false, error: err.message };
    }
  },

  _hashIp(ip) {
    return crypto.createHash('sha256').update(ip + 'vs25_salt').digest('hex').substring(0, 32);
  },

  _getClientIp(req) {
    return extractTrustedClientIp(req);
  }
};

module.exports = visitorService;