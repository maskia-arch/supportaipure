/**
 * storefrontService.js
 *
 * Synchronisiert eSIM-Tarife direkt aus der gehosteten PostgreSQL-Datenbank
 * in die RAG-Wissensdatenbank und ermöglicht lokale Bestellungsabfragen.
 */

const supabase = require('../config/supabase');
const storefrontDb = require('../config/storefrontDb');
const knowledgeEnricher = require('./knowledgeEnricher');
const deepseekService = require('./deepseekService');
const syncJobManager = require('./syncJobManager');
const logger = require('../utils/logger');
const {
  isStrictUuid,
  SHORT_INV_REGEX,
  ICCID_REGEX,
  SETUP_TOKEN_REGEX,
} = require('../utils/security');

const storeUtils = {
  formatVolumeLabel(dataGb, isUnlimited = false) {
    const gb = parseFloat(dataGb);
    if (isUnlimited && (!Number.isFinite(gb) || gb <= 0)) {
      return 'Unlimited';
    }
    if (Number.isFinite(gb) && gb > 0 && gb < 1) {
      return `${Math.round(gb * 1000)} MB`;
    }
    if (Number.isFinite(gb) && gb > 0) {
      const cleanGb = Number.isInteger(gb) ? gb : parseFloat(gb.toFixed(2));
      return `${cleanGb} GB`;
    }
    return isUnlimited ? 'Unlimited' : '0 GB';
  },

  normalizeVolumeText(text) {
    if (!text || typeof text !== 'string') return text;
    let out = text.replace(/\b0\.50{1,2}\s*GB\b/gi, '500 MB');
    out = out.replace(/\b(\d+)\.0+\s*GB\b/gi, '$1 GB');
    out = out.replace(/\b(\d+\.\d*[1-9])0+\s*GB\b/gi, '$1 GB');
    return out;
  },

  formatPriceEur(price) {
    const n = Number(price);
    return Number.isFinite(n) ? n.toFixed(2) : String(price ?? '');
  },

  maskIccid(iccid) {
    if (!iccid) return null;
    const digits = String(iccid).trim();
    if (digits.length <= 4) return '••••';
    return `•••• ${digits.slice(-4)}`;
  },
};

const storefrontService = {

  /**
   * Prüft die DB-Verbindung und zählt aktive Tarife.
   */
  async testConnection() {
    try {
      const { count, error } = await storefrontDb
        .from('tariffs')
        .select('*', { count: 'exact', head: true });

      if (error) {
        return { ok: false, error: error.message };
      }
      return { ok: true, count: count || 0 };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  },

  /**
   * Holt alle aktiven Tarife aus der Storefront-DB.
   */
  async getAllTariffs() {
    // Hole alle aktiven Tarife, geordnet nach Land
    const { data, error } = await storefrontDb
      .from('tariffs')
      .select('*')
      .eq('is_active', true)
      .order('country_name', { ascending: true });

    if (error) {
      throw error;
    }
    return data || [];
  },

  /**
   * Formatiert Datenvolumen ohne Postgres-Typ-Artefakte wie "30.000 GB" oder "1.000 GB".
   */
  _formatDataVolume(dataGb, isUnlimited = false) {
    return storeUtils.formatVolumeLabel(dataGb, isUnlimited);
  },

  /**
   * Baut den Informationstext für einen Tarif.
   */
  _buildTariffText(tariff, shopUrl) {
    const isUnlimited = tariff.tariff_type?.startsWith('unlimited');
    const volLabel = storeUtils.formatVolumeLabel(tariff.data_gb, isUnlimited);
    const dataVolume = isUnlimited
      ? 'Unbegrenztes Datenvolumen (Highspeed-Volumen inklusive)'
      : `${volLabel} Datenvolumen`;

    const speedNote = tariff.speed_kbps
      ? `\nGeschwindigkeit Drosselung: Nach Highspeed-Verbrauch gedrosselt auf ${tariff.speed_kbps} kbps`
      : '';

    const tariffTypeLabel = tariff.tariff_type === 'unlimited_pro'
      ? 'Unlimited Pro'
      : tariff.tariff_type === 'unlimited_eco'
      ? 'Unlimited Eco'
      : 'Travel eSIM';

    const cleanShopUrl = (shopUrl || '').trim().replace(/\/$/, '');
    const productUrl = cleanShopUrl
      ? `${cleanShopUrl}/tariffs/${tariff.slug}`
      : '';
    const formattedPrice = storeUtils.formatPriceEur(tariff.sale_price_eur);

    let text = `Tarifname: ${tariff.name}
Kategorie: ${tariffTypeLabel}
Reiseziel: ${tariff.country_name} (${tariff.country_code})
Region: ${tariff.region || 'Einzelnes Land'}
Laufzeit: ${tariff.validity_days} Tage
Datenvolumen: ${dataVolume}${speedNote}
Preis: ${formattedPrice} EUR
`;

    if (productUrl) {
      text += `Kauflink: ${productUrl}\n`;
    }
    if (tariff.description) {
      const cleanDesc = tariff.description.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
      if (cleanDesc.length > 5) {
        text += `Zusatzinfo: ${cleanDesc}\n`;
      }
    }

    // Suchanfragen-Hinweise für RAG
    text += `\nSuchbegriffe: "${tariff.country_name} eSIM", "${tariff.country_name} ${tariff.validity_days} Tage", "${tariff.package_code}"`;
    if (productUrl) {
      text += `\nEmpfehlung: Klicke hier um diesen Tarif zu buchen: ${productUrl}`;
    }

    return text.trim();
  },

  /**
   * Schnelle Preis-Synchronisation: Aktualisiert nur Preis-/URL-Felder in der
   * Wissensdatenbank – kein KI-Aufruf, kein Embedding-Rebuild.
   *
   * Wird aufgerufen wenn ai_sync_flag = 'update' (reine Preisänderung).
   * Sucht den KB-Eintrag per product_id und ersetzt den Preiswert direkt im Text.
   */
  async syncPriceChanges(flaggedTariffs, shopUrl, jobId) {
    const progress = (pct, step) => {
      if (jobId) syncJobManager.updateProgress(jobId, pct, step);
      logger.info(`[Price Sync] ${pct}% – ${step}`);
    };

    const results = { saved: 0, skipped: 0, errors: 0 };
    const cleanShopUrl = (shopUrl || '').trim().replace(/\/$/, '');

    progress(10, `${flaggedTariffs.length} Preis-Updates werden verarbeitet...`);

    // Lade alle relevanten KB-Einträge auf einmal (effizienter als N einzelne Abfragen)
    const productIds = flaggedTariffs.map(t => t.id).filter(Boolean);
    let existingKbRows = [];
    try {
      const { data } = await supabase
        .from('knowledge_base')
        .select('id, content, metadata')
        .eq('source_type', 'db_sync');
      existingKbRows = (data || []).filter(row => {
        const meta = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata;
        return productIds.includes(meta?.product_id);
      });
    } catch (err) {
      logger.warn(`[Price Sync] Konnte KB nicht laden: ${err.message}`);
    }

    // Index: product_id → KB-Zeile
    const kbByProductId = new Map();
    for (const row of existingKbRows) {
      const meta = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata;
      if (meta?.product_id) kbByProductId.set(meta.product_id, { row, meta });
    }

    let idx = 0;
    for (const tariff of flaggedTariffs) {
      idx++;
      const pct = Math.round(10 + (idx / flaggedTariffs.length) * 85);
      progress(pct, `Preis-Update: ${tariff.name}`);

      const entry = kbByProductId.get(tariff.id);

      if (!entry) {
        // Kein vorhandener KB-Eintrag → als fehlend markieren für vollen Sync
        logger.info(`[Price Sync] Kein KB-Eintrag für ${tariff.name} (ID=${tariff.id}) – wird übersprungen (braucht Full-Sync)`);
        results.skipped++;
        // Flag NICHT löschen – bleibt für nächsten Full-Sync
        continue;
      }

      try {
        // Neuen Content mit aktuellem Preis und Slug generieren + Titel synchronisieren
        const newContent = this._buildTariffText(tariff, cleanShopUrl);
        const isUnlimited = tariff.tariff_type?.startsWith('unlimited');
        const volLabel = storeUtils.formatVolumeLabel(tariff.data_gb, isUnlimited);
        const priceStr = storeUtils.formatPriceEur(tariff.sale_price_eur);
        const newTitle = `${tariff.name} (${volLabel}, ${tariff.validity_days} Tage, ${priceStr} EUR)`.substring(0, 80);
        const newMeta = {
          ...entry.meta,
          price: tariff.sale_price_eur,
          slug:  tariff.slug
        };

        await supabase
          .from('knowledge_base')
          .update({ title: newTitle, content: newContent, metadata: newMeta })
          .eq('id', entry.row.id);

        // Sync-Flag in Storefront DB löschen
        await storefrontDb.from('tariffs').update({ ai_sync_flag: null }).eq('id', tariff.id);

        results.saved++;
        logger.info(`[Price Sync] ✓ ${tariff.name}: Preis=${tariff.sale_price_eur} EUR aktualisiert`);
      } catch (err) {
        results.errors++;
        logger.warn(`[Price Sync] Fehler bei ${tariff.name}: ${err.message}`);
      }
    }

    progress(100, `Fertig: ${results.saved} Preise aktualisiert, ${results.skipped} übersprungen, ${results.errors} Fehler`);
    return results;
  },

  /**
   * Führt die vollständige RAG-Synchronisation aus.
   * Erkennt Preisunterschiede automatisch durch Direktvergleich mit der Wissensdatenbank
   * und aktualisiert diese schnell ohne KI.
   */
  async syncToKnowledgeBase(shopUrl, jobId) {
    const progress = (pct, step) => {
      if (jobId) syncJobManager.updateProgress(jobId, pct, step);
      logger.info(`[Storefront Sync] ${pct}% – ${step}`);
    };

    const results = { saved: 0, deleted: 0, skipped: 0, errors: 0 };

    progress(5, 'Kategorien vorbereiten...');
    await knowledgeEnricher.ensureEsimCategories();

    // ── Schritt 1: Bestehende KB-Einträge laden ───────────────────────────────
    progress(10, 'Lade bestehende AI Wissensdatenbank...');
    let existingKb = [];
    try {
      const { data } = await supabase
        .from('knowledge_base')
        .select('id, content, metadata')
        .eq('source_type', 'db_sync');
      existingKb = data || [];
    } catch (err) {
      logger.warn(`[Storefront Sync] Konnte KB nicht laden: ${err.message}`);
    }

    // Map: product_id → KB row + parsed meta
    const kbByProductId = new Map();
    for (const row of existingKb) {
      try {
        const meta = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata;
        if (meta?.product_id) {
          kbByProductId.set(meta.product_id, { row, meta });
        }
      } catch (e) {
        logger.warn(`[Storefront Sync] Fehler beim Parsen der Metadaten von KB-Eintrag ${row.id}: ${e.message}`);
      }
    }

    // ── Schritt 2: Tarife aus der Storefront-DB laden ─────────────────────────
    progress(15, 'Lade Tarife aus Storefront-DB...');
    let allTariffs = [];
    let flaggedTariffs = [];

    try {
      // 1. Alle aktiven Tarife
      const { data: activeData, error: activeErr } = await storefrontDb
        .from('tariffs')
        .select('*')
        .eq('is_active', true);
      if (activeErr) throw activeErr;
      allTariffs = activeData || [];

      // 2. Alle inaktiven, aber geflaggten Tarife (z. B. flag = 'delete' oder 'update')
      const { data: flaggedData, error: flagErr } = await storefrontDb
        .from('tariffs')
        .select('*')
        .not('ai_sync_flag', 'is', null);
      if (flagErr) throw flagErr;
      flaggedTariffs = flaggedData || [];
    } catch (err) {
      logger.error(`[Storefront Sync] Fehler beim Laden der Tarife: ${err.message}`);
      throw new Error(`Konnte Tarife nicht aus DB lesen: ${err.message}`);
    }

    // Merge zu einer eindeutigen Liste aller zu prüfenden Tarife (ID -> Tarif)
    const tariffMap = new Map();
    allTariffs.forEach(t => tariffMap.set(t.id, t));
    flaggedTariffs.forEach(t => tariffMap.set(t.id, t));
    const tariffs = Array.from(tariffMap.values());

    // ── Schritt 3: Kategorisieren nach Update-Typ ─────────────────────────────
    let updatePriceTariffs = [];
    let fullSyncTariffs = [];
    let deleteTariffs = [];

    for (const tariff of tariffs) {
      const kbEntry = kbByProductId.get(tariff.id);
      const hasFlag = !!tariff.ai_sync_flag;
      const isMissing = !kbEntry;

      // Falls der Tarif gelöscht werden soll (Flag 'delete' oder inaktiv und im KB vorhanden)
      if (tariff.ai_sync_flag === 'delete' || (!tariff.is_active && kbEntry)) {
        deleteTariffs.push(tariff);
        continue;
      }

      // Wenn inaktiv und nicht im KB, einfach Flagge löschen falls vorhanden
      if (!tariff.is_active) {
        if (hasFlag) {
          try { await storefrontDb.from('tariffs').update({ ai_sync_flag: null }).eq('id', tariff.id); } catch (_) {}
        }
        continue;
      }

      // Falls noch gar kein KB-Eintrag existiert → Full Sync
      if (isMissing) {
        fullSyncTariffs.push(tariff);
        continue;
      }

      // Preisvergleich: Hat sich der Preis im Storefront-Tarif im Vergleich zur KB geändert?
      const storedPrice = kbEntry.meta?.price;
      const currentPrice = tariff.sale_price_eur;
      
      const isPriceDifferent = storedPrice !== undefined && Number(storedPrice) !== Number(currentPrice);
      const isUrlDifferent = kbEntry.meta?.slug !== undefined && kbEntry.meta?.slug !== tariff.slug;

      // Wenn Flag 'update' ist ODER sich Preis/URL unterscheidet
      if (tariff.ai_sync_flag === 'update' || isPriceDifferent || isUrlDifferent) {
        updatePriceTariffs.push(tariff);
        if (isPriceDifferent) {
          logger.info(`[Storefront Sync] Preisunterschied erkannt bei ${tariff.name}: KB=${storedPrice} EUR vs. DB=${currentPrice} EUR. Stoße numerischen Preissync an.`);
        } else if (isUrlDifferent) {
          logger.info(`[Storefront Sync] URL-Unterschied erkannt bei ${tariff.name}: KB=${kbEntry.meta?.slug} vs. DB=${tariff.slug}.`);
        }
        continue;
      }

      // Wenn Flag 'new' ist oder sonstige Flags
      if (tariff.ai_sync_flag === 'new') {
        fullSyncTariffs.push(tariff);
        continue;
      }

      // Ansonsten: Keine Änderungen
      results.skipped++;
      if (hasFlag) {
        // Bereinige ungenutztes Flag
        try { await storefrontDb.from('tariffs').update({ ai_sync_flag: null }).eq('id', tariff.id); } catch (_) {}
      }
    }

    logger.info(`[Storefront Sync] Aufteilung: ${updatePriceTariffs.length} Preis-Updates, ${fullSyncTariffs.length} Full-Syncs, ${deleteTariffs.length} Deletionen`);

    // ── Schritt 4: Deletionen verarbeiten ─────────────────────────────────────
    if (deleteTariffs.length > 0) {
      progress(20, `Lösche ${deleteTariffs.length} inaktive/entfernte Tarife aus Wissensdatenbank...`);
      for (const tariff of deleteTariffs) {
        const kbEntry = kbByProductId.get(tariff.id);
        if (kbEntry) {
          try {
            await supabase.from('knowledge_base').delete().eq('id', kbEntry.row.id);
            results.deleted++;
            logger.info(`[Storefront Sync] Gelöscht aus KB: ${tariff.name}`);
          } catch (err) {
            logger.warn(`[Storefront Sync] Fehler beim Löschen von ${tariff.name}: ${err.message}`);
          }
        }
        // Flagge zurücksetzen
        try { await storefrontDb.from('tariffs').update({ ai_sync_flag: null }).eq('id', tariff.id); } catch (_) {}
      }
    }

    // ── Schritt 5: Schnelle Preis-Updates (numerisch, ohne KI) ────────────────
    if (updatePriceTariffs.length > 0) {
      progress(30, `Aktualisiere ${updatePriceTariffs.length} Preise direkt in Wissensdatenbank...`);
      const priceResults = await this.syncPriceChanges(updatePriceTariffs, shopUrl, null);
      results.saved += priceResults.saved;
      results.errors += priceResults.errors;
    }

    // ── Schritt 6: Vollständige RAG-Synchronisationen (mit KI & Embeddings) ─────
    if (fullSyncTariffs.length > 0) {
      progress(50, `Synchronisiere ${fullSyncTariffs.length} neue/fehlende Tarife mit KI...`);
      const cats = await knowledgeEnricher._getCategories();
      let index = 0;

      for (const tariff of fullSyncTariffs) {
        index++;
        const pct = Math.round(50 + ((index / fullSyncTariffs.length) * 45));
        progress(pct, `Vollständiger Sync: ${tariff.name} (${tariff.country_name})`);

        // Sicherstellen, dass kein alter KB-Eintrag existiert
        const kbEntry = kbByProductId.get(tariff.id);
        if (kbEntry) {
          try {
            await supabase.from('knowledge_base').delete().eq('id', kbEntry.row.id);
          } catch (err) {
            logger.warn(`[Storefront Sync] Fehler beim Löschen alter KB-Eintrag vor Full-Sync: ${err.message}`);
          }
        }

        const tType = tariff.tariff_type || 'travel';
        let simplifiedType = 'travel';
        if (tType === 'unlimited_eco') simplifiedType = 'eco';
        else if (tType === 'unlimited_pro') simplifiedType = 'pro';

        const catId = await knowledgeEnricher._getCategoryIdForTariff(simplifiedType, cats);
        const content = this._buildTariffText(tariff, shopUrl);

        try {
          const saved = await knowledgeEnricher.enrichAndStore(content, 'db_sync', catId, {
            product_id:   tariff.id,
            package_code: tariff.package_code,
            slug:         tariff.slug,
            tariff_type:  tariff.tariff_type,
            price:        tariff.sale_price_eur
          });
          results.saved += saved.length;

          // Flagge löschen
          try { await storefrontDb.from('tariffs').update({ ai_sync_flag: null }).eq('id', tariff.id); } catch (_) {}
        } catch (err) {
          results.errors++;
          logger.warn(`[Storefront Sync] RAG-Fehler bei ${tariff.name}: ${err.message}`);
        }

        await new Promise(resolve => setTimeout(resolve, 150));
      }
    }

    progress(100, `Fertig: ${results.saved} gespeichert, ${results.deleted} gelöscht, ${results.skipped} übersprungen, ${results.errors} Fehler`);
    return results;
  },

  /**
   * Repariert bestehende Wissensdatenbank-Einträge:
   * - Entfernt ".000 GB" / ".500 GB" Tippfehler aus Postgres NUMERIC(10,3)
   * - Synchronisiert veraltete Titel-Preise in db_sync-Einträgen auf den echten Content-Preis
   */
  async repairKnowledgeBaseFormatting() {
    let repaired = 0;
    try {
      const { data: rows, error } = await supabase
        .from('knowledge_base')
        .select('id, title, content, source_type');

      if (error || !Array.isArray(rows)) {
        return { repaired: 0, error: error?.message || null };
      }

      for (const row of rows) {
        const origTitle = row.title || '';
        const origContent = row.content || '';
        const newContent = storeUtils.normalizeVolumeText(origContent);
        let newTitle = storeUtils.normalizeVolumeText(origTitle);

        // Für db_sync: Prüfe ob Titel einen veralteten Preis (z. B. 17.39 EUR vs. Content 17.69 EUR) enthält
        if (row.source_type === 'db_sync' && newContent) {
          const priceMatch = newContent.match(/^Preis:\s*([0-9]+(?:[.,][0-9]+)?)\s*EUR/im);
          const nameMatch = newContent.match(/^Tarifname:\s*(.+)$/im);
          const daysMatch = newContent.match(/^Laufzeit:\s*(\d+)\s*Tage/im);
          const volMatch = newContent.match(/^Datenvolumen:\s*(.+)$/im);
          if (priceMatch && nameMatch) {
            const cleanPrice = storeUtils.formatPriceEur(priceMatch[1].replace(',', '.'));
            let volShort = '';
            if (volMatch) {
              if (/unbegrenzt/i.test(volMatch[1])) volShort = 'Unlimited';
              else volShort = storeUtils.normalizeVolumeText(volMatch[1].replace(/\s*Datenvolumen.*/i, '').trim());
            }
            const parts = [volShort, daysMatch ? `${daysMatch[1]} Tage` : null, `${cleanPrice} EUR`].filter(Boolean);
            const expectedTitle = `${nameMatch[1].trim()} (${parts.join(', ')})`.substring(0, 80);
            if (newTitle && newTitle !== expectedTitle) {
              // Nur korrigieren wenn Preis im Titel abweicht oder .000/.500 enthielt
              const titlePriceMatch = origTitle.match(/([0-9]+(?:[.,][0-9]+)?)\s*EUR/i);
              const normalizedTitlePrice = titlePriceMatch ? storeUtils.formatPriceEur(titlePriceMatch[1].replace(',', '.')) : null;
              if (normalizedTitlePrice !== cleanPrice || origTitle !== newTitle) {
                newTitle = expectedTitle;
              }
            }
          }
        }

        if (newContent !== origContent || newTitle !== origTitle) {
          const { error: updErr } = await supabase
            .from('knowledge_base')
            .update({ title: newTitle, content: newContent })
            .eq('id', row.id);
          if (!updErr) repaired++;
        }
      }

      if (repaired > 0) {
        logger.info(`[KB Repair] ✅ ${repaired} Wissenseinträge (.000 GB / Titelpreise) bereinigt.`);
      }
      return { repaired };
    } catch (err) {
      logger.warn(`[KB Repair] Fehler: ${err.message}`);
      return { repaired, error: err.message };
    }
  },

  /**
   * Klassifiziert Bestell-Kennungen strikt BEFORE SQL ausgeführt wird.
   * Akzeptiert öffentlich AUSSCHLIESSLICH vollständige 36-stellige UUIDs.
   */
  classifyOrderLookupInput(rawInput) {
    if (!rawInput || typeof rawInput !== 'string') {
      return { valid: false, reason: 'INCOMPLETE_OR_INVALID_ID', cleaned: '' };
    }

    let cleaned = rawInput.trim().replace(/^["'`]+|["'`]+$/g, '').trim();
    if (!cleaned || cleaned.length > 64) {
      return { valid: false, reason: 'INCOMPLETE_OR_INVALID_ID', cleaned };
    }

    // Führendes '#' oder 'INV-' nur bereinigen, um zwischen Kurz-ID und ungültigem Input zu unterscheiden
    const strippedInv = cleaned.replace(/^#+/, '').replace(/^INV[-_:\s]*/i, '').trim();

    // Multi-IDs, Wildcards, SQL-Metazeichen, Slashes oder Leerzeichen sofort blockieren
    if (/[\s%_*'";/\\()=<>\n\r]/.test(strippedInv)) {
      return { valid: false, reason: 'INCOMPLETE_OR_INVALID_ID', cleaned: strippedInv };
    }

    if (isStrictUuid(strippedInv)) {
      return { valid: true, normalizedUuid: strippedInv.toLowerCase(), cleaned: strippedInv.toLowerCase() };
    }

    if (ICCID_REGEX.test(strippedInv)) {
      return { valid: false, reason: 'ICCID_NOT_ALLOWED', cleaned: strippedInv };
    }

    if (SHORT_INV_REGEX.test(cleaned)) {
      return { valid: false, reason: 'SHORT_INV_ID', cleaned: strippedInv.toUpperCase() };
    }

    return { valid: false, reason: 'INCOMPLETE_OR_INVALID_ID', cleaned: strippedInv };
  },

  /**
   * Holt Bestellungen manipulationssicher aus der DB.
   * - Öffentlicher Modus (adminMode = false): NUR exakte 36-stellige UUID, KEIN LIKE/ILIKE,
   *   KEINE Präfix-Suche, KEINE ICCID-Suche, KEINE 8-Hex Kurz-ID, KEIN Cross-Customer Grouping.
   * - Admin-Modus (adminMode = true, nur nach JWT-Auth): unterstützt zusätzlich exakte setup_token,
   *   exakte ICCID oder exakte 8-Hex INV-ID (einzelner Treffer), weiterhin OHNE Wildcards.
   */
  async getInvoice(invoiceId, options = {}) {
    const adminMode = Boolean(options && options.adminMode);
    if (!invoiceId || typeof invoiceId !== 'string') return null;

    if (!adminMode) {
      const check = this.classifyOrderLookupInput(invoiceId);
      if (!check.valid || !check.normalizedUuid) {
        return null;
      }
      const exactUuid = check.normalizedUuid;

      if (storefrontDb.query) {
        try {
          // 1. Exakter Treffer auf checkout_ref (gruppiert ausschließlich eSIMs derselben Bestellung)
          const byRef = await storefrontDb.query(
            `SELECT o.id, o.tariff_id, o.status, o.amount_eur, o.iccid, o.apn, o.checkout_ref, o.created_at,
                    t.name as tariff_name, t.country_name, t.country_code, t.flag_emoji, t.data_gb, t.validity_days
             FROM orders o
             LEFT JOIN tariffs t ON t.id = o.tariff_id
             WHERE o.checkout_ref = $1
             ORDER BY o.created_at ASC
             LIMIT 20`,
            [exactUuid]
          );
          if (byRef.rows && byRef.rows.length > 0) {
            const primary = { ...byRef.rows[0] };
            primary.items = byRef.rows;
            primary.matchedBy = 'checkout_ref';
            primary.queriedUuid = exactUuid;
            return primary;
          }

          // 2. Exakter Treffer auf orders.id (nur genau diese eine Bestellung)
          const byId = await storefrontDb.query(
            `SELECT o.id, o.tariff_id, o.status, o.amount_eur, o.iccid, o.apn, o.checkout_ref, o.created_at,
                    t.name as tariff_name, t.country_name, t.country_code, t.flag_emoji, t.data_gb, t.validity_days
             FROM orders o
             LEFT JOIN tariffs t ON t.id = o.tariff_id
             WHERE o.id = $1::uuid
             LIMIT 1`,
            [exactUuid]
          );
          if (byId.rows && byId.rows.length > 0) {
            const primary = { ...byId.rows[0] };
            primary.items = [byId.rows[0]];
            primary.matchedBy = 'order_id';
            primary.queriedUuid = exactUuid;
            return primary;
          }

          // 3. Exakter Treffer auf crypto_sessions.id
          const sessRes = await storefrontDb.query(
            `SELECT id, order_ids FROM crypto_sessions WHERE id = $1::uuid LIMIT 1`,
            [exactUuid]
          );
          if (sessRes.rows && sessRes.rows.length > 0 && Array.isArray(sessRes.rows[0].order_ids)) {
            const validIds = sessRes.rows[0].order_ids.filter(isStrictUuid);
            if (validIds.length > 0) {
              const bySession = await storefrontDb.query(
                `SELECT o.id, o.tariff_id, o.status, o.amount_eur, o.iccid, o.apn, o.checkout_ref, o.created_at,
                        t.name as tariff_name, t.country_name, t.country_code, t.flag_emoji, t.data_gb, t.validity_days
                 FROM orders o
                 LEFT JOIN tariffs t ON t.id = o.tariff_id
                 WHERE o.id = ANY($1::uuid[])
                 ORDER BY o.created_at ASC
                 LIMIT 20`,
                [validIds]
              );
              if (bySession.rows && bySession.rows.length > 0) {
                const primary = { ...bySession.rows[0] };
                primary.items = bySession.rows;
                primary.matchedBy = 'crypto_session';
                primary.queriedUuid = exactUuid;
                return primary;
              }
            }
          }
          return null;
        } catch (err) {
          logger.error(`[Storefront Invoice] Postgres Fehler: ${err.message}`);
          return null;
        }
      }

      // QueryBuilder Fallback (ebenfalls strikt nur exakte UUID-Gleichheit)
      let { data: rows } = await storefrontDb
        .from('orders')
        .select('id, tariff_id, status, amount_eur, iccid, apn, checkout_ref, created_at')
        .eq('checkout_ref', exactUuid);

      let matchedBy = 'checkout_ref';
      if (!rows || rows.length === 0) {
        const resById = await storefrontDb
          .from('orders')
          .select('id, tariff_id, status, amount_eur, iccid, apn, checkout_ref, created_at')
          .eq('id', exactUuid);
        rows = resById.data || [];
        matchedBy = 'order_id';
      }
      if (!rows || rows.length === 0) return null;

      const primary = { ...rows[0], matchedBy, queriedUuid: exactUuid, items: rows };
      if (primary.tariff_id) {
        try {
          const { data: tariff } = await storefrontDb
            .from('tariffs')
            .select('name')
            .eq('id', primary.tariff_id)
            .maybeSingle();
          if (tariff?.name) primary.tariff_name = tariff.name;
        } catch (_) {}
      }
      return primary;
    }

    // ── Authentifizierter Admin-Modus (JWT-geschützt) ────────────────────────
    let cleanAdminId = String(invoiceId).trim().replace(/^#+/, '').replace(/^INV[-_:\s]*/i, '').trim();
    if (!cleanAdminId || cleanAdminId.length > 64 || /[\s%_*'";/\\()=<>]/.test(cleanAdminId)) {
      return null;
    }

    if (storefrontDb.query) {
      try {
        if (isStrictUuid(cleanAdminId)) {
          const r = await storefrontDb.query(
            `SELECT o.*, t.name as tariff_name, t.country_name, t.country_code, t.flag_emoji, t.data_gb, t.validity_days
             FROM orders o LEFT JOIN tariffs t ON t.id = o.tariff_id
             WHERE o.id = $1::uuid OR o.checkout_ref = $1
             ORDER BY o.created_at ASC LIMIT 20`,
            [cleanAdminId.toLowerCase()]
          );
          if (r.rows?.length) {
            const p = { ...r.rows[0] };
            p.items = r.rows;
            return p;
          }
        } else if (SETUP_TOKEN_REGEX.test(cleanAdminId)) {
          const r = await storefrontDb.query(
            `SELECT o.*, t.name as tariff_name, t.country_name, t.country_code, t.flag_emoji, t.data_gb, t.validity_days
             FROM orders o LEFT JOIN tariffs t ON t.id = o.tariff_id
             WHERE o.setup_token = $1 LIMIT 1`,
            [cleanAdminId]
          );
          if (r.rows?.length) {
            const p = { ...r.rows[0] };
            p.items = [r.rows[0]];
            return p;
          }
        } else if (ICCID_REGEX.test(cleanAdminId)) {
          const r = await storefrontDb.query(
            `SELECT o.*, t.name as tariff_name, t.country_name, t.country_code, t.flag_emoji, t.data_gb, t.validity_days
             FROM orders o LEFT JOIN tariffs t ON t.id = o.tariff_id
             WHERE o.iccid = $1 OR o.top_up_iccid = $1
             ORDER BY o.created_at DESC LIMIT 1`,
            [cleanAdminId]
          );
          if (r.rows?.length) {
            const p = { ...r.rows[0] };
            p.items = [r.rows[0]];
            return p;
          }
        } else if (/^[0-9a-f]{8}$/i.test(cleanAdminId)) {
          const r = await storefrontDb.query(
            `SELECT o.*, t.name as tariff_name, t.country_name, t.country_code, t.flag_emoji, t.data_gb, t.validity_days
             FROM orders o LEFT JOIN tariffs t ON t.id = o.tariff_id
             WHERE SUBSTRING(o.id::text, 1, 8) = LOWER($1)
             ORDER BY o.created_at DESC LIMIT 1`,
            [cleanAdminId.toLowerCase()]
          );
          if (r.rows?.length) {
            const p = { ...r.rows[0] };
            p.items = [r.rows[0]];
            return p;
          }
        }
      } catch (err) {
        logger.error(`[Storefront Admin Invoice] Postgres Fehler: ${err.message}`);
      }
    }

    return null;
  },

  /**
   * Sicherheits-Deaktivierung: Sensible Bestelldaten dürfen NIEMALS in den LLM-Prompt gelangen
   * (verhindert Prompt-Injection-Extraktion von internen Feldern).
   */
  formatInvoiceForAI() {
    return '';
  },

  /**
   * Formatiert Bestellungsinformationen datensparsam & manipulationssicher für den Kunden.
   * Gibt NIEMALS Aktivierungscodes, SM-DP+, Setup-Tokens/QR-Links, volle ICCIDs,
   * E-Mail-Adressen oder interne Fehlertexte aus.
   */
  formatInvoiceForCustomer(order, shopUrl, platform = 'web_widget', lang = 'de') {
    const isEn = String(lang || 'de').toLowerCase().startsWith('en');
    if (!order) {
      return isEn
        ? 'No order was found for this full 36-character order UUID. Please double-check your order reference or contact support via the Shop Ticket System.'
        : 'Es wurde keine Bestellung zu dieser vollständigen 36-stelligen Bestell-UUID gefunden. Bitte prüfe deine Bestell-Referenz oder erstelle ein Ticket über das Shop Ticket System.';
    }

    const isTelegram = (platform === 'telegram');
    const cleanShopUrl = (shopUrl || 'https://puresim.net').trim().replace(/\/$/, '');
    const shortId = order.id ? String(order.id).slice(0, 8).toUpperCase() : 'BESTELLUNG';

    const statusMapDe = {
      completed:        { text: 'Aktiv / Bereit zur Installation', emoji: '✅' },
      paid:             { text: 'Bezahlt (wird eingerichtet)', emoji: '💳' },
      provisioning:     { text: 'Wird eingerichtet (dauert 1–3 Min.)', emoji: '🔄' },
      processing:       { text: 'In Bearbeitung', emoji: '🔄' },
      pending:          { text: 'Ausstehend / Noch nicht bezahlt', emoji: '⏳' },
      awaiting_payment: { text: 'Zahlung ausstehend', emoji: '⏳' },
      review:           { text: 'In Prüfung', emoji: '🔍' },
      failed:           { text: 'Fehlgeschlagen', emoji: '❌' },
      refunded:         { text: 'Erstattet', emoji: '↩️' },
      expired:          { text: 'Abgelaufen', emoji: '⌛' },
      cancelled:        { text: 'Storniert', emoji: '🚫' }
    };
    const statusMapEn = {
      completed:        { text: 'Active / Ready for installation', emoji: '✅' },
      paid:             { text: 'Paid (provisioning)', emoji: '💳' },
      provisioning:     { text: 'Provisioning (takes 1–3 min.)', emoji: '🔄' },
      processing:       { text: 'Processing', emoji: '🔄' },
      pending:          { text: 'Pending / Awaiting payment', emoji: '⏳' },
      awaiting_payment: { text: 'Awaiting payment', emoji: '⏳' },
      review:           { text: 'Under review', emoji: '🔍' },
      failed:           { text: 'Failed', emoji: '❌' },
      refunded:         { text: 'Refunded', emoji: '↩️' },
      expired:          { text: 'Expired', emoji: '⌛' },
      cancelled:        { text: 'Cancelled', emoji: '🚫' }
    };

    const statusMap = isEn ? statusMapEn : statusMapDe;
    const status = statusMap[order.status] || { text: isEn ? 'Status available' : 'Status hinterlegt', emoji: 'ℹ️' };
    const dateStr = order.created_at
      ? new Date(order.created_at).toLocaleString(isEn ? 'en-GB' : 'de-DE', { timeZone: 'Europe/Berlin' })
      : (isEn ? 'Unknown' : 'Unbekannt');

    const b = (str) => isTelegram ? `<b>${str}</b>` : str;
    const code = (str) => isTelegram ? `<code>${str}</code>` : str;

    const items = Array.isArray(order.items) && order.items.length > 0 ? order.items : [order];
    const totalEur = items.reduce((acc, it) => acc + (Number(it.amount_eur) || 0), 0) || (Number(order.amount_eur) || 0);
    const countItems = items.length;
    const title = isEn
      ? (countItems > 1 ? `📋 PureSim Order Status (${countItems} eSIMs)` : '📋 PureSim Order Status')
      : (countItems > 1 ? `📋 PureSim Bestellstatus (${countItems} eSIMs)` : '📋 PureSim Bestellstatus');

    const lines = [
      b(title),
      `📄 ${isEn ? 'Order ID' : 'Bestellnummer'}: ${code('INV-' + shortId)}`,
      `📅 ${isEn ? 'Date' : 'Datum'}: ${dateStr}`,
      `📦 ${isEn ? 'Product' : 'Produkt'}: ${b(order.tariff_name || 'eSIM')}`,
      totalEur > 0 ? `💰 ${isEn ? 'Total' : 'Betrag'}: ${totalEur.toFixed(2)} EUR` : null,
      `🚦 Status: ${status.emoji} ${b(status.text)}`,
    ].filter(Boolean);

    const maskedPrimaryIccid = storeUtils.maskIccid(order.iccid);
    if (maskedPrimaryIccid) {
      lines.push(`🔑 ICCID: ${code(maskedPrimaryIccid)}`);
    }

    if (items.length > 1) {
      lines.push('');
      lines.push(b(isEn ? '📦 Included eSIMs:' : '📦 Enthaltene eSIMs:'));
      items.forEach((it, i) => {
        const itStatus = statusMap[it.status]?.text || (isEn ? 'Processing' : 'In Bearbeitung');
        const maskedItIccid = storeUtils.maskIccid(it.iccid);
        const suffix = maskedItIccid ? ` (ICCID ${maskedItIccid})` : '';
        lines.push(`${i + 1}. ${b(it.tariff_name || 'eSIM')} — ${itStatus}${suffix}`);
      });
    }

    if (order.status === 'completed') {
      lines.push('');
      lines.push(`• APN: ${code(order.apn || 'internet')}`);
    } else if (order.status === 'pending' && order.matchedBy === 'checkout_ref' && order.queriedUuid) {
      lines.push('');
      lines.push(isEn
        ? '⚠️ Payment for this order is still pending. You can complete it here:'
        : '⚠️ Die Zahlung für diese Bestellung ist noch ausstehend. Hier kannst du die Bestellung abschließen:');
      lines.push(`${cleanShopUrl}/order?ref=${order.queriedUuid}`);
    }

    lines.push('');
    lines.push(isEn
      ? '🔒 For your security, activation codes, SM-DP+ addresses, QR setup links, and full ICCIDs are never shown in public chat. Please use the personal installation link in your confirmation email, your PureSim customer account, or open a ticket in the Shop Ticket System.'
      : '🔒 Aus Sicherheitsgründen werden Aktivierungscodes, SM-DP+ Adressen, QR-Einrichtungslinks und vollständige ICCIDs niemals im öffentlichen Chat angezeigt. Nutze dafür bitte deinen persönlichen Link aus der Bestätigungs-E-Mail, dein PureSim-Kundenkonto oder das Shop Ticket System.');

    return lines.join('\n');
  }
};

storefrontService._formatVolumeLabel = storeUtils.formatVolumeLabel;
storefrontService._normalizeVolumeText = storeUtils.normalizeVolumeText;

module.exports = storefrontService;
