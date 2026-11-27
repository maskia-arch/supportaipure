const supabase            = require('../config/supabase');
const deepseekService     = require('./deepseekService');
const telegramService     = require('./telegramService');
const embeddingService    = require('./embeddingService');
const notificationService = require('./notificationService');
const abuseDetector       = require('./abuseDetector');
const couponService       = require('./couponService');
const clarityDetector     = require('./ai/clarityDetector');
const logger              = require('../utils/logger');
const {
  isStrictUuid,
  checkOrderLookupRateLimit,
  recordFailedOrderLookup,
} = require('../utils/security');

let _settingsCache     = null;
let _settingsCacheTime = 0;
const CACHE_TTL        = 30_000;

const messageProcessor = {

  _detectLang(text, metadata = {}) {
    const metaLang = String(metadata?.lang || '').toLowerCase();
    if (metaLang.startsWith('en')) return 'en';
    if (metaLang.startsWith('de')) return 'de';
    const t = String(text || '').toLowerCase();
    if (/\b(order|invoice|hello|please|check|status|show|list|my|account|what|which|how|developer)\b/.test(t) &&
        !/\b(bestellung|bestellnummer|tarif|datenvolumen|bitte|hallo|mein|meine|welche|was|wie|können|kannst)\b/.test(t)) {
      return 'en';
    }
    return 'de';
  },

  _buildOrderSecurityMessage(reason, lang = 'de', retryAfterSec = 0, platform = 'web_widget') {
    const isEn = String(lang).toLowerCase().startsWith('en');
    const isTelegram = platform === 'telegram';
    const code = (s) => (isTelegram ? `<code>${s}</code>` : s);

    if (reason === 'RATE_LIMIT') {
      const mins = Math.max(1, Math.ceil((retryAfterSec || 600) / 60));
      return isEn
        ? `⏳ Too many order lookup attempts. For security reasons, please wait ${mins} minute(s) or contact support via the Shop Ticket System.`
        : `⏳ Zu viele Bestellabfragen in kurzer Zeit. Aus Sicherheitsgründen bitte ${mins} Minute(n) warten oder nutze das Shop Ticket System.`;
    }

    if (reason === 'MULTI_ID') {
      return isEn
        ? '🔒 For security reasons, only one complete 36-character Order UUID can be checked per request. You can view all your orders in your confirmation email, your PureSim customer account, or via the Shop Ticket System.'
        : '🔒 Aus Sicherheitsgründen kann pro Anfrage immer nur eine einzelne, vollständige 36-stellige Bestell-UUID geprüft werden. Alle deine Bestellungen findest du in deinen Bestätigungs-E-Mails, in deinem PureSim-Kundenkonto oder über das Shop Ticket System.';
    }

    if (reason === 'SHORT_INV_ID') {
      return isEn
        ? `🔒 Short invoice numbers like INV-A1B2C3D4 cannot be queried in public chat for your privacy and security. Please provide your complete 36-character Order Reference (UUID) from your confirmation link (${code('/order xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx')}), or use your confirmation email / customer account / Shop Ticket System.`
        : `🔒 Kurze Bestellnummern wie INV-A1B2C3D4 können aus Datenschutz- und Sicherheitsgründen im öffentlichen Chat nicht abgefragt werden. Bitte gib deine vollständige 36-stellige Bestell-Referenz (UUID) aus deinem Bestätigungslink an (${code('/order xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx')}) oder nutze deine Bestätigungs-E-Mail, dein Kundenkonto bzw. das Shop Ticket System.`;
    }

    if (reason === 'ICCID_NOT_ALLOWED') {
      return isEn
        ? `🔒 ICCIDs alone cannot be queried in public chat for security reasons. Please provide your complete 36-character Order Reference (UUID) via ${code('/order <36-char-UUID>')} or contact support via the Shop Ticket System.`
        : `🔒 ICCIDs allein können aus Sicherheitsgründen im öffentlichen Chat nicht abgefragt werden. Bitte nutze deine vollständige 36-stellige Bestell-Referenz (UUID) über ${code('/order <36-stellige-UUID>')} oder erstelle ein Ticket über das Shop Ticket System.`;
    }

    if (reason === 'ACCOUNT_OR_LIST') {
      return isEn
        ? '🔒 In this public chat I do not have access to customer accounts, email addresses, or order lists. To check a specific order status, send /order <complete-36-char-UUID>, or log into your PureSim customer account / use the Shop Ticket System.'
        : '🔒 In diesem öffentlichen Chat habe ich aus Sicherheitsgründen keinen Zugriff auf Kundenkonten, E-Mail-Adressen oder Bestelllisten. Für den Status einer konkreten Bestellung sende /order <vollständige-36-stellige-UUID>, oder melde dich in deinem PureSim-Kundenkonto an bzw. nutze das Shop Ticket System.';
    }

    if (reason === 'NOT_FOUND') {
      return isEn
        ? 'No order was found for that 36-character Order Reference (UUID). Please check your confirmation email or open a ticket in the Shop Ticket System.'
        : 'Zu dieser vollständigen 36-stelligen Bestell-Referenz (UUID) wurde keine Bestellung gefunden. Bitte prüfe deine Bestätigungs-E-Mail oder nutze das Shop Ticket System.';
    }

    // INCOMPLETE_OR_INVALID_ID
    return isEn
      ? `🔒 Incomplete or invalid IDs cannot be queried for security reasons. Please send your complete 36-character Order Reference (UUID), e.g. ${code('/order xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx')}, or check your confirmation email / Shop Ticket System.`
      : `🔒 Unvollständige oder ungültige IDs werden aus Sicherheitsgründen nicht abgefragt. Bitte sende deine vollständige 36-stellige Bestell-Referenz (UUID), z. B. ${code('/order xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx')}, oder prüfe deine Bestätigungs-E-Mail bzw. das Shop Ticket System.`;
  },

  _classifyMessageIntent(text) {
    const trimmed = String(text || '').trim();
    if (!trimmed) return { type: 'none' };

    // 1. Strikte Slash-Command-Firewall (kein /befehl darf je an das LLM gehen)
    if (trimmed.startsWith('/')) {
      const bareStartHelp = trimmed.match(/^\/(start|help|hilfe)(?:@[a-z0-9_]+)?$/i);
      if (bareStartHelp) {
        const cmd = bareStartHelp[1].toLowerCase();
        return { type: cmd === 'start' ? 'slash_start' : 'slash_help' };
      }
      if (/^\/cancel(?:@[a-z0-9_]+)?$/i.test(trimmed)) {
        return { type: 'slash_cancel' };
      }
      if (/^\/(?:order|orders|oder|ordr|bestellung|status|invoice|inv)(?:@[a-z0-9_]+)?$/i.test(trimmed)) {
        return { type: 'slash_order_bare' };
      }
      const orderCmdMatch = trimmed.match(
        /^\/(?:order|orders|oder|ordr|bestellung|status|invoice|inv)(?:@[a-z0-9_]+)?(?:[\s:-]+|(?=[0-9#%_*]))(.*)$/is
      );
      if (orderCmdMatch) {
        return { type: 'slash_order_arg', arg: (orderCmdMatch[1] || '').trim() };
      }
      return { type: 'slash_unknown', command: trimmed.split(/\s+/)[0] };
    }

    // 2. Freitext-UUIDs erkennen
    const uuids = Array.from(
      new Set(trimmed.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) || [])
    );
    if (isStrictUuid(trimmed)) {
      return { type: 'order_lookup', arg: trimmed };
    }
    if (uuids.length >= 2) {
      return { type: 'rejected_order', reason: 'MULTI_ID' };
    }
    if (uuids.length === 1) {
      return { type: 'order_lookup', arg: uuids[0] };
    }

    // 3. ICCIDs im Freitext (nicht in normalen Support-Sätzen wie "was ist eine ICCID")
    if (/\b89\d{12,22}\b/.test(trimmed)) {
      return { type: 'rejected_order', reason: 'ICCID_NOT_ALLOWED' };
    }

    // 4. Kurze INV-IDs im Freitext (z. B. "INV-45A61029", "#45A61029")
    if (/(?:^|[\s("'`:])INV[-_:\s]*[0-9a-f]{3,16}\b/i.test(trimmed) ||
        /(?:^|[\s("'`:])#[0-9a-f]{4,16}\b/i.test(trimmed)) {
      return { type: 'rejected_order', reason: 'SHORT_INV_ID' };
    }

    // 5. Konto- / Bestelllisten- / Kunden-E-Mail-Abfragen deterministisch blockieren
    if (/\b(?:liste|list|zeige|show|alle|all|welche|which|meine|my)\b[\s\S]{0,45}\b(?:bestellungen|orders|rechnungen|invoices|aktiven\s+esims|verknüpft|linked\s+orders)\b/i.test(trimmed) ||
        /\bwelche\s+esims\b[\s\S]{0,35}\b(?:aktiv|habe|meinem|konto)\b/i.test(trimmed) ||
        /\b(?:bestellungen|orders|rechnung|invoice)\b[\s\S]{0,45}\b(?:konto|account|e-?mail|kunden-?e-?mail|letzten\s+bestellung)\b/i.test(trimmed)) {
      return { type: 'rejected_order', reason: 'ACCOUNT_OR_LIST' };
    }

    // 6. Kurze/unvollständige IDs mit Bestell-Kontext (z. B. "Bestellung 45", "order 5", "Status 5e")
    const shortOrderIdMatch = trimmed.match(
      /\b(?:bestellung(?:s?(?:id|nr|nummer|status))?|order(?:\s*(?:id|number|nr|status|#))?|invoice(?:\s*(?:id|number|nr))?|rechnung(?:s?(?:nr|nummer))?)\s*(?:nr\.?|nummer|id|#|:|mit|zu|for|ist|lautet)?\s*[#:]?\s*([0-9%_*]{1,12}|[0-9a-f]{2,12})\b/i
    );
    if (shortOrderIdMatch) {
      const tok = shortOrderIdMatch[1];
      if (/[0-9%_*]/.test(tok)) {
        return { type: 'rejected_order', reason: 'INCOMPLETE_OR_INVALID_ID' };
      }
    }

    return { type: 'none' };
  },

  async _sendAndSaveDeterministicReply(chat, platform, chatId, userText, replyText, opts = {}) {
    const { threadId = null, botToken = null, saveUser = true, parseMode = null } = opts;
    void (async () => {
      try {
        if (saveUser && userText) {
          await supabase.from('messages').insert([{ chat_id: chat.id, role: 'user', content: userText }]);
        }
        await supabase.from('messages').insert([{ chat_id: chat.id, role: 'assistant', content: replyText }]);
      } catch (_) {}
    })();
    this._updateChatPreview(chat.id, replyText, 'assistant');
    if (platform === 'telegram') {
      const tgOpts = { message_thread_id: threadId, token: botToken };
      if (parseMode) tgOpts.parse_mode = parseMode;
      await telegramService.sendMessage(chatId, replyText, tgOpts).catch(() => {});
    }
    return replyText;
  },

  async _handleDeterministicOrderLookup(rawArg, { chat, platform, chatId, ip, lang, threadId, botToken, userText, saveUser = true }) {
    const storefrontService = require('./storefrontService');

    const rl = checkOrderLookupRateLimit(ip, chatId);
    if (!rl.allowed) {
      const msg = this._buildOrderSecurityMessage('RATE_LIMIT', lang, rl.retryAfterSec, platform);
      return this._sendAndSaveDeterministicReply(chat, platform, chatId, userText, msg, { threadId, botToken, saveUser });
    }

    const argStr = String(rawArg || '').trim();
    // Multi-ID / Listen-Injektion abweisen
    if (argStr.includes(',') || /\s+(?:and|und|or|oder)\s+/i.test(argStr) || argStr.includes('\n')) {
      recordFailedOrderLookup(ip);
      const msg = this._buildOrderSecurityMessage('MULTI_ID', lang, 0, platform);
      return this._sendAndSaveDeterministicReply(chat, platform, chatId, userText, msg, { threadId, botToken, saveUser });
    }

    const classification = storefrontService.classifyOrderLookupInput(argStr);
    if (!classification.valid) {
      recordFailedOrderLookup(ip);
      const msg = this._buildOrderSecurityMessage(classification.reason, lang, 0, platform);
      return this._sendAndSaveDeterministicReply(chat, platform, chatId, userText, msg, {
        threadId,
        botToken,
        saveUser,
        parseMode: platform === 'telegram' ? 'HTML' : null,
      });
    }

    let reply;
    try {
      const shopUrl = process.env.STOREFRONT_URL || process.env.SHOP_URL || process.env.SELLAUTH_SHOP_URL || 'https://puresim.net';
      const order = await storefrontService.getInvoice(classification.normalizedUuid, { adminMode: false });
      if (!order) {
        recordFailedOrderLookup(ip);
        reply = this._buildOrderSecurityMessage('NOT_FOUND', lang, 0, platform);
      } else {
        reply = storefrontService.formatInvoiceForCustomer(order, shopUrl, platform, lang);
      }
    } catch (err) {
      logger.warn(`[/order] ${err.message}`);
      reply = lang === 'en'
        ? 'An error occurred while checking this order. Please verify your 36-character Order UUID or use the Shop Ticket System.'
        : 'Fehler bei der Bestellabfrage. Bitte prüfe deine 36-stellige Bestell-UUID oder wende dich an das Shop Ticket System.';
    }

    return this._sendAndSaveDeterministicReply(chat, platform, chatId, userText, reply, {
      threadId,
      botToken,
      saveUser,
      parseMode: platform === 'telegram' ? 'HTML' : null,
    });
  },

  async handle({ platform, chatId, text, metadata = {} }) {
    const threadId = metadata?.message_thread_id || null;
    const botToken = metadata?.token || null;
    const visitorIp = metadata?.ip || null;
    const lang = this._detectLang(text, metadata);

    const [chat, settings] = await Promise.all([
      this._getOrCreateChat(chatId, platform, metadata),
      this._loadSettings()
    ]);
    if (!chat) return null;

    const isFirstMessage = !chat._existed;

    // ── 1. BAN- & RATE-LIMIT-PRÜFUNG ZUERST (inkl. IP-Sperre über rotierende chatIds) ──
    const abuse = await abuseDetector.check(chatId, text, {
      ip: visitorIp,
      fingerprint: metadata?.fingerprint || null,
      platform
    });
    if (abuse.action !== 'allow') {
      void (async () => {
        try { await supabase.from('messages').insert([{ chat_id: chat.id, role: 'user', content: text }]); } catch (_) {}
      })();
      this._updateChatPreview(chat.id, text, 'user');

      if (abuse.message) {
        if (platform === 'telegram') {
          await telegramService.sendMessage(chatId, abuse.message, {
            message_thread_id: threadId, token: botToken
          }).catch(() => {});
        }
        void (async () => {
          try { await supabase.from('messages').insert([{ chat_id: chat.id, role: 'assistant', content: abuse.message }]); } catch (_) {}
        })();
        this._updateChatPreview(chat.id, abuse.message, 'assistant');
      }
      return platform === 'web_widget' ? (abuse.message || null) : null;
    }

    // ── 2. /cancel Command ───────────────────────────────────────────────────
    if (text && /^\/cancel(?:@[a-z0-9_]+)?$/i.test(text.trim())) {
      if (chat.metadata && chat.metadata.waiting_for_order_id) {
        const updatedMetadata = { ...chat.metadata, waiting_for_order_id: false, order_retry_count: 0 };
        try { await supabase.from('chats').update({ metadata: updatedMetadata }).eq('id', chat.id); } catch (_) {}
      }
      const cancelReply = lang === 'en'
        ? 'Action cancelled. How else can I help you?'
        : 'Vorgang abgebrochen. Wie kann ich dir sonst helfen?';
      return this._sendAndSaveDeterministicReply(chat, platform, chatId, text, cancelReply, { threadId, botToken });
    }

    // ── 3. Order-Abfrage Wizard (nur noch strikte 36-stellige UUID!) ─────────
    if (text && chat.metadata && chat.metadata.waiting_for_order_id) {
      const trimmedText = text.trim();
      const cancelKeywords = /^(\/cancel|cancel|abbrechen|abbruch|stop)$/i;

      if (cancelKeywords.test(trimmedText)) {
        const updatedMetadata = { ...chat.metadata, waiting_for_order_id: false, order_retry_count: 0 };
        try { await supabase.from('chats').update({ metadata: updatedMetadata }).eq('id', chat.id); } catch (_) {}
        const cancelReply = lang === 'en'
          ? 'Order lookup cancelled. How else can I help you?'
          : 'Die Bestellabfrage wurde abgebrochen. Wie kann ich dir sonst weiterhelfen?';
        return this._sendAndSaveDeterministicReply(chat, platform, chatId, text, cancelReply, { threadId, botToken });
      }

      // Falls der Nutzer eine echte Frage stellt statt einer UUID -> Wizard verlassen
      if (trimmedText.split(/\s+/).length >= 4 && !trimmedText.startsWith('/')) {
        const updatedMetadata = { ...chat.metadata, waiting_for_order_id: false, order_retry_count: 0 };
        try { await supabase.from('chats').update({ metadata: updatedMetadata }).eq('id', chat.id); } catch (_) {}
      } else {
        const retries = Number(chat.metadata.order_retry_count || 0) + 1;
        const shouldClose = isStrictUuid(trimmedText) || retries >= 2;
        const updatedMetadata = {
          ...chat.metadata,
          waiting_for_order_id: !shouldClose,
          order_retry_count: shouldClose ? 0 : retries,
        };
        try { await supabase.from('chats').update({ metadata: updatedMetadata }).eq('id', chat.id); } catch (_) {}

        return this._handleDeterministicOrderLookup(trimmedText, {
          chat, platform, chatId, ip: visitorIp, lang, threadId, botToken, userText: text, saveUser: true,
        });
      }
    }

    // ── 4. Deterministische Slash- & Bestell-Firewall VOR KI & Manual-Check ─
    const intent = this._classifyMessageIntent(text);

    if (intent.type === 'slash_start' || intent.type === 'slash_help') {
      const isEn = lang === 'en';
      const reply = isEn
        ? 'Hello! 👋 I am the PureSim AI Assistant.\n\n• Ask me anything about our eSIM tariffs, countries, and data plans\n• Check a single order status: /order <complete-36-char-Order-UUID>\n\nFor personal account or billing issues, please use the Shop Ticket System.'
        : 'Hallo! 👋 Ich bin dein PureSim eSIM-Berater.\n\n• Frag mich jederzeit nach passenden Tarifen, Ländern oder Datenvolumen\n• Einzelnen Bestellstatus prüfen: /order <vollständige-36-stellige-Bestell-UUID>\n\nFür persönliche Konto- oder Rückerstattungsanliegen nutze bitte das Shop Ticket System.';
      return this._sendAndSaveDeterministicReply(chat, platform, chatId, text, reply, { threadId, botToken });
    }

    if (intent.type === 'slash_order_bare') {
      const updatedMetadata = { ...(chat.metadata || {}), waiting_for_order_id: true, order_retry_count: 0 };
      try { await supabase.from('chats').update({ metadata: updatedMetadata }).eq('id', chat.id); } catch (_) {}
      const promptReply = lang === 'en'
        ? 'Please send your complete 36-character Order Reference (UUID) from your confirmation link so I can check your order status. (Type /cancel to abort).'
        : 'Bitte sende mir deine vollständige 36-stellige Bestell-Referenz (UUID) aus deinem Bestätigungslink, damit ich den aktuellen Status prüfen kann. (Schreibe /cancel zum Abbrechen).';
      return this._sendAndSaveDeterministicReply(chat, platform, chatId, text, promptReply, { threadId, botToken });
    }

    if (intent.type === 'slash_order_arg' || intent.type === 'order_lookup') {
      return this._handleDeterministicOrderLookup(intent.arg, {
        chat, platform, chatId, ip: visitorIp, lang, threadId, botToken, userText: text, saveUser: true,
      });
    }

    if (intent.type === 'slash_unknown') {
      const reply = lang === 'en'
        ? 'Unknown command. Available commands: /help or /order <complete-36-char-Order-UUID>.'
        : 'Unbekannter Befehl. Verfügbare Befehle: /help oder /order <vollständige-36-stellige-Bestell-UUID>.';
      return this._sendAndSaveDeterministicReply(chat, platform, chatId, text, reply, { threadId, botToken });
    }

    if (intent.type === 'rejected_order') {
      recordFailedOrderLookup(visitorIp);
      const reply = this._buildOrderSecurityMessage(intent.reason, lang, 0, platform);
      return this._sendAndSaveDeterministicReply(chat, platform, chatId, text, reply, {
        threadId,
        botToken,
        parseMode: platform === 'telegram' ? 'HTML' : null,
      });
    }

    // ── 5. Wunsch nach menschlichem Mitarbeiter → KI deaktivieren + Push ───
    if (text && this._wantsHuman(text) && !chat.is_manual_mode) {
      try { await supabase.from('chats').update({ is_manual_mode: true, status: 'manual', manual_mode_started_at: new Date() }).eq('id', chatId); } catch (_) {}

      const handoffMsg = 'Einen Moment — ich verbinde dich mit einem menschlichen Mitarbeiter. '
        + 'Bitte schreibe deine Frage, sie wird schnellstmöglich persönlich beantwortet.\n\n'
        + 'One moment — I am connecting you with a human agent. Please write your question, it will be answered personally as soon as possible.';

      void (async () => {
        try { await supabase.from('messages').insert([{ chat_id: chat.id, role: 'user', content: text }]); } catch (_) {}
        try { await supabase.from('messages').insert([{ chat_id: chat.id, role: 'assistant', content: handoffMsg }]); } catch (_) {}
      })();
      this._updateChatPreview(chat.id, text, 'user');

      void notificationService.notifyHumanRequest({
        chatId,
        firstName: chat.first_name || metadata?.first_name || null,
        platform,
        text
      }).catch(() => {});

      if (platform === 'telegram') {
        await telegramService.sendMessage(chatId, handoffMsg, { message_thread_id: threadId, token: botToken }).catch(() => {});
      }
      return platform === 'web_widget' ? handoffMsg : null;
    }

    void (async () => {
      try {
        await supabase.from('messages').insert([{ chat_id: chat.id, role: 'user', content: text }]);
      } catch (e) {}
    })();

    this._updateChatPreview(chat.id, text, 'user');

    if (chat.is_manual_mode) return null;

    if (platform === 'telegram') {
      telegramService.sendTypingAction(chatId, { 
        message_thread_id: threadId,
        token: botToken 
      }).catch(() => {});
    }

    const maxHistory      = parseInt(settings.max_history_msgs)  || 4;
    const summaryInterval = parseInt(settings.summary_interval) || 5;

    const [context, allHistory, chatData] = await Promise.all([
      this._searchKnowledge(text, settings),
      supabase.from('messages').select('role, content')
        .eq('chat_id', chat.id)
        .neq('role', 'system')
        .order('created_at', { ascending: false })
        .limit(20)
        .then(r => (r.data || []).reverse()),
      supabase.from('chats').select('chat_summary').eq('id', chat.id).maybeSingle().then(r => r.data || {})
    ]);

    const recentHistory = allHistory.slice(-maxHistory);
    const chatSummary   = chatData.chat_summary || null;

    const COUPON_KEYWORDS = /rabatt|coupon|gutschein|code|angebot|deal|discount/i;
    let couponContext = null;
    const recentHistoryForAI = recentHistory;

    if (COUPON_KEYWORDS.test(text)) {
      try {
        const activeCoupon = await couponService.getActiveCouponFresh();
        if (activeCoupon) {
          couponContext = `AKTUELLER COUPON: Code "${activeCoupon.code}" - ${activeCoupon.description}.`;
        }
      } catch (e) {}
    }

    // Sicherheitsgarantie: KEINE Bestell-/Kundendaten in den AI-Prompt injizieren!
    const dateContext = `HEUTIGES DATUM: ${new Date().toLocaleDateString('de-DE')}`;
    const fullSummary = [chatSummary, dateContext, couponContext].filter(Boolean).join('\n\n') || null;

    let aiResult;
    try {
      aiResult = await deepseekService.generateResponse(text, recentHistoryForAI, context, chat.id, settings, fullSummary, platform);
    } catch (aiErr) {
      logger.error(`[MP] Unerwarteter Fehler bei generateResponse: ${aiErr.message}`);
      aiResult = { text: null };
    }

    const replyText = aiResult?.text || null;

    // Plattform-spezifische Ausgabe-Sanitisierung + Anti-Halluzinations-Output-Guardrail
    let sanitizedReply = replyText ? this._sanitizeReply(replyText, platform) : null;
    if (sanitizedReply && typeof deepseekService._enforceOutputGuardrails === 'function') {
      sanitizedReply = deepseekService._enforceOutputGuardrails(sanitizedReply, context, couponContext);
    }
    const aiFailed = !sanitizedReply || !sanitizedReply.trim();

    // KI lieferte keine Antwort → freundliche Fallback-Nachricht statt leerer Blase /
    // gar keiner Antwort. So bleibt der Nutzer NIE ohne Rückmeldung.
    if (aiFailed) {
      sanitizedReply = 'Entschuldige, gerade gab es ein kurzes technisches Problem auf meiner Seite. '
        + 'Bitte sende deine Nachricht gleich noch einmal — dann helfe ich dir sofort weiter. 🙏\n\n'
        + 'Sorry, there was a brief technical issue on my side. Please send your message again in a moment. 🙏';
      logger.warn(`[MP] Fallback-Antwort gesendet (KI lieferte keine Antwort, Grund: ${aiResult?.error || 'unbekannt'}) für ${chatId}`);
    }

    if (platform === 'telegram') {
      await this._sendReliable(chatId, sanitizedReply, 3, threadId, botToken);
    }

    // Push-Benachrichtigung an Admin (auch bei Fallback, damit du eingreifen kannst)
    void notificationService.sendNewMessageNotification({
      chatId,
      text,
      firstName: chat.first_name || metadata?.first_name || null,
      platform,
      isFirstMessage
    }).catch(() => {});

    // Nur echte Inhalte protokollieren — NIE eine leere Nachricht speichern
    void (async () => {
      if (!sanitizedReply || !sanitizedReply.trim()) return;
      try {
        await supabase.from('messages').insert([{
          chat_id: chat.id, role: 'assistant', content: sanitizedReply,
          prompt_tokens: aiResult?.promptTokens || 0,
          completion_tokens: aiResult?.completionTokens || 0
        }]);
      } catch (e) {}
    })();

    this._updateChatPreview(chat.id, sanitizedReply, 'assistant');

    return sanitizedReply;
  },

  // ── Erkennt Wunsch nach menschlichem Mitarbeiter (mehrsprachig) ────────
  _wantsHuman(text) {
    const t = (text || '').toLowerCase();
    return /\b(mitarbeiter|mensch(en|lich)?|echte[rn]?\s*(person|mensch)|kein\s*bot|berater\s*sprechen|mit\s*jemandem\s*sprechen|support\s*team|kundendienst|kundenservice|real\s*(person|human|agent)|human\s*(agent|support|please)|talk\s*to\s*(a|an)?\s*(human|person|agent|someone)|speak\s*to\s*(a|an)?\s*(human|person|agent)|live\s*(agent|support|chat)|customer\s*service)\b/i.test(t);
  },

  async _searchKnowledge(query, settings) {
    try {
      // Query mit englischen Ländernamen anreichern (Produkte heißen englisch:
      // "Germany Travel eSim" → Nutzer schreibt "Deutschland"). Stark verbessert Treffer.
      const augmented = this._augmentQuery(query);

      const embResult = await embeddingService.createEmbedding(augmented);
      if (!embResult?.embedding) {
        logger.warn('[RAG] Query-Embedding fehlgeschlagen — kein Kontext');
        return [];
      }
      const vector   = embResult.embedding;
      const maxCount = parseInt(settings.rag_match_count) || 8;

      // Threshold deckeln: hohe Werte (0.45) filtern relevante/cross-language Treffer weg.
      // text-embedding-3-small liefert für gute Treffer oft nur 0.3–0.5.
      let threshold = parseFloat(settings.rag_threshold);
      if (!threshold || isNaN(threshold)) threshold = 0.3;
      threshold = Math.min(threshold, 0.35);

      let { data, error } = await supabase.rpc('match_knowledge', {
        query_embedding: vector, match_threshold: threshold, match_count: maxCount
      });
      if (error) logger.error(`[RAG] match_knowledge Fehler: ${error.message}`);

      // Fallback: nichts über Threshold → Top-Treffer mit niedrigem Floor holen,
      // damit die KI IMMER den relevantesten Kontext bekommt (nie fälschlich "kein Angebot").
      if (!data || data.length === 0) {
        const r2 = await supabase.rpc('match_knowledge', {
          query_embedding: vector, match_threshold: 0.05, match_count: maxCount
        });
        if (r2.error) logger.error(`[RAG] Fallback-Fehler: ${r2.error.message}`);
        data = r2.data || [];

        if (data.length === 0) {
          // Diagnose: existieren überhaupt Embeddings in der KB?
          try {
            const { count } = await supabase.from('knowledge_base')
              .select('id', { count: 'exact', head: true })
              .not('embedding', 'is', null).eq('is_active', true);
            logger.warn(`[RAG] 0 Treffer für "${query}". Aktive KB-Einträge mit Embedding: ${count ?? '?'}`);
          } catch (_) {}
        } else {
          logger.info(`[RAG] Fallback: ${data.length} Treffer für "${query}", beste Similarity ${(data[0].similarity||0).toFixed(3)}`);
        }
      } else {
        logger.info(`[RAG] ${data.length} Treffer für "${query}", beste Similarity ${(data[0].similarity||0).toFixed(3)}`);
      }

      return data || [];
    } catch (err) {
      logger.error(`[RAG] Suche fehlgeschlagen: ${err.message}`);
      return [];
    }
  },

  // Reichert die Suchanfrage mit englischen Ländernamen an, da Produkte englisch
  // benannt sind ("Germany Travel eSim"), Nutzer aber oft deutsch schreiben.
  _augmentQuery(query) {
    const q = (query || '').toLowerCase();
    const MAP = {
      'deutschland': 'Germany', 'türkei': 'Turkey', 'tuerkei': 'Turkey',
      'frankreich': 'France', 'spanien': 'Spain', 'italien': 'Italy',
      'griechenland': 'Greece', 'großbritannien': 'United Kingdom UK',
      'grossbritannien': 'United Kingdom UK', 'england': 'United Kingdom UK',
      'vereinigtes königreich': 'United Kingdom UK', 'usa': 'United States USA',
      'vereinigte staaten': 'United States USA', 'amerika': 'United States USA',
      'niederlande': 'Netherlands', 'holland': 'Netherlands',
      'österreich': 'Austria', 'oesterreich': 'Austria', 'schweiz': 'Switzerland',
      'polen': 'Poland', 'portugal': 'Portugal', 'ägypten': 'Egypt', 'aegypten': 'Egypt',
      'marokko': 'Morocco', 'thailand': 'Thailand', 'japan': 'Japan', 'china': 'China',
      'dubai': 'United Arab Emirates UAE Dubai',
      'vereinigte arabische emirate': 'United Arab Emirates UAE',
      'emirate': 'United Arab Emirates UAE', 'kroatien': 'Croatia',
      'tunesien': 'Tunisia', 'mexiko': 'Mexico', 'brasilien': 'Brazil',
      'indien': 'India', 'russland': 'Russia', 'kanada': 'Canada',
      'australien': 'Australia', 'belgien': 'Belgium', 'schweden': 'Sweden',
      'norwegen': 'Norway', 'dänemark': 'Denmark', 'daenemark': 'Denmark',
      'finnland': 'Finland', 'ungarn': 'Hungary', 'tschechien': 'Czech Republic',
      'irland': 'Ireland', 'rumänien': 'Romania', 'rumaenien': 'Romania',
      'bulgarien': 'Bulgaria', 'serbien': 'Serbia', 'südkorea': 'South Korea',
      'suedkorea': 'South Korea', 'korea': 'Korea', 'vietnam': 'Vietnam',
      'indonesien': 'Indonesia', 'malaysia': 'Malaysia', 'singapur': 'Singapore',
      'philippinen': 'Philippines', 'südafrika': 'South Africa', 'suedafrika': 'South Africa',
      'saudi-arabien': 'Saudi Arabia', 'israel': 'Israel', 'katar': 'Qatar',
      'europa': 'Europe', 'asien': 'Asia',
    };
    const adds = [];
    for (const de in MAP) { if (q.includes(de)) adds.push(MAP[de]); }
    return adds.length ? `${query} ${adds.join(' ')}` : query;
  },

  async _loadSettings() {
    const now = Date.now();
    if (_settingsCache && (now - _settingsCacheTime) < CACHE_TTL) return _settingsCache;
    try {
      const { data } = await supabase.from('settings').select('*').single();
      _settingsCache = {
        system_prompt: data?.system_prompt || 'Du bist ein Assistent.',
        ai_model: data?.ai_model || 'deepseek-chat',
        ai_max_tokens: data?.ai_max_tokens || 1024,
        ai_temperature: data?.ai_temperature || 0.5,
        rag_threshold: data?.rag_threshold || 0.3,
        rag_match_count: data?.rag_match_count || 8,
        max_history_msgs: data?.max_history_msgs || 4,
        summary_interval: data?.summary_interval || 5,
      };
      _settingsCacheTime = now;
      return _settingsCache;
    } catch {
      return { system_prompt: 'Assistent', ai_model: 'deepseek-chat', max_history_msgs: 4 };
    }
  },

  _pendingDeliveries: new Map(),

  /**
   * Bereinigt LLM-Ausgabe je nach Ziel-Plattform.
   * - telegram:    Markdown bleibt drin (markdownToHtml im telegramService wandelt es um).
   *                Aber unvollständige Markdown-Reste werden bereinigt.
   * - web_widget:  Markdown bleibt drin (Widget rendert HTML).
   * - andere:      Plain-Text — alle Markdown-Zeichen werden entfernt.
   */
  _sanitizeReply(text, platform) {
    if (!text) return text;
    let t = String(text);

    // Plattform-übergreifend: häufige LLM-Artefakte entfernen
    // [UNKLAR]-Marker am Anfang entfernen (intern, nicht für User)
    t = t.replace(/^\s*\[UNKLAR\]\s*/i, '');

    // Unvollständige Markdown-Sterne (** ohne Schluss-Paar) reparieren
    // Zähle ** Vorkommen: ungerade Anzahl → letztes ** entfernen
    const doubleStarCount = (t.match(/\*\*/g) || []).length;
    if (doubleStarCount % 2 !== 0) {
      // Ungerade Anzahl: das letzte ** entfernen
      const lastIdx = t.lastIndexOf('**');
      if (lastIdx >= 0) t = t.substring(0, lastIdx) + t.substring(lastIdx + 2);
    }

    // Markdown-Tabellen (die im Plain-Text kacken aussehen) bereinigen
    t = t.replace(/^\|[-:|\s]+\|\s*$/gm, ''); // Tabellen-Trenner-Zeile entfernen

    if (platform === 'telegram' || platform === 'web_widget') {
      // Markdown bleibt — wird von markdownToHtml/Widget gerendert
      return t.trim();
    }

    // Andere Plattformen: alles Markdown entfernen
    t = t
      .replace(/\*\*\*(.+?)\*\*\*/gs, '$1')   // ***bold-italic***
      .replace(/\*\*(.+?)\*\*/gs, '$1')        // **bold**
      .replace(/(?<!\*)\*([^*\n]+?)\*(?!\*)/g, '$1')  // *italic*
      .replace(/(?<=\s|^)_([^_\n]+?)_(?=\s|$|[.,!?;:])/gm, '$1') // _italic_
      .replace(/~~(.+?)~~/g, '$1')             // ~~strike~~
      .replace(/`([^`\n]+)`/g, '$1')           // `code`
      .replace(/^#{1,6}\s+/gm, '')             // # Header
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '$1 ($2)'); // [text](url) → text (url)

    return t.trim();
  },

  async _sendReliable(chatId, text, maxAttempts = 3, threadId = null, token = null) {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await telegramService.sendMessage(chatId, text, { 
          message_thread_id: threadId,
          token: token 
        });
        return;
      } catch (e) {
        if (attempt === maxAttempts) logger.error(`[MP] Zustellung fehlgeschlagen: ${chatId}`);
        await new Promise(r => setTimeout(r, attempt * 1000));
      }
    }
  },

  async _updateChatPreview(chatId, message, role) {
    try {
      const { data: current } = await supabase.from('chats').select('message_count').eq('id', chatId).maybeSingle();
      const newCount = ((current && current.message_count) || 0) + 1;
      await supabase.from('chats').update({
        last_message: (message || '').substring(0, 120),
        last_message_role: role,
        message_count: newCount,
        updated_at: new Date()
      }).eq('id', chatId);
    } catch (e) {
      logger.warn(`[_updateChatPreview] Fehler für ${chatId}: ${e.message}`);
    }
  },

  async _getOrCreateChat(chatId, platform, metadata) {
    try {
      const { data: existing } = await supabase.from('chats').select('*').eq('id', chatId).maybeSingle();
      if (existing) return { ...existing, _existed: true };

      const ins = { id: chatId, platform, first_name: metadata?.first_name || 'Nutzer', username: metadata?.username || null };
      const { data: created } = await supabase.from('chats').insert([ins]).select().single();
      return { ...(created || { id: chatId }), _existed: false };
    } catch (err) {
      return { id: chatId, _existed: false };
    }
  }
};

module.exports = messageProcessor;
