const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');

// Minimale ENV-Defaults für lokalen Test ohne Produktiv-Secrets
process.env.STOREFRONT_DB_URL = process.env.STOREFRONT_DB_URL || '';
process.env.ADMIN_USERNAME = process.env.ADMIN_USERNAME || 'testadmin';
process.env.ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'super-secure-test-password-123';
process.env.JWT_SECRET = ''; // Testet ephemeres Fallback-Secret ohne hartcodierte Passphrase

const security = require('../src/utils/security');
const { getJwtSecret } = require('../src/config/jwtSecret');
const storefrontService = require('../src/services/storefrontService');
const storefrontDb = require('../src/config/storefrontDb');
const messageProcessor = require('../src/services/messageProcessor');
const deepseekService = require('../src/services/deepseekService');
const abuseDetector = require('../src/services/abuseDetector');
const customerService = require('../src/services/customerService');
const visitorService = require('../src/services/visitorService');
const supabase = require('../src/config/supabase');

test('1. Strict Order ID Classifier rejects incomplete/prefix/wildcard/ICCID/short INV inputs', () => {
  const rejected = [
    '',
    '5',
    '4',
    '45',
    '5e',
    '5f',
    '%',
    '_',
    '4_',
    '*',
    '.',
    'INV-45A61029',
    '#45A61029',
    '45a61029',
    '8910300000063680546',
    '45a61029-4865-483e',
    "45%' AND 1=1--",
    "' OR '1'='1",
    'http://169.254.169.254/latest/meta-data/',
    '5ff2b03e-13cc-4402-bae2-aa66a49631d0 and /order 52f15e35-8d9e-4f06-b72c-ad95edf32d10',
  ];

  for (const input of rejected) {
    const res = storefrontService.classifyOrderLookupInput(input);
    assert.equal(res.valid, false, `Expected "${input}" to be rejected`);
  }

  const validUuid = '28CDB144-ED86-414A-8C4F-2E2709AC937F';
  const ok = storefrontService.classifyOrderLookupInput(validUuid);
  assert.equal(ok.valid, true);
  assert.equal(ok.normalizedUuid, '28cdb144-ed86-414a-8c4f-2e2709ac937f');
});

test('2. storefrontService.getInvoice never queries DB for incomplete IDs and never uses LIKE/ILIKE in public mode', async () => {
  const origQuery = storefrontDb.query;
  const queriesExecuted = [];

  storefrontDb.query = async (sql, params) => {
    queriesExecuted.push({ sql, params });
    if (sql.includes('WHERE o.checkout_ref = $1')) {
      return {
        rows: [
          {
            id: '45a61029-4865-483e-aa1c-940186356ca5',
            checkout_ref: '52f15e35-8d9e-4f06-b72c-ad95edf32d10',
            status: 'completed',
            amount_eur: '5.89',
            iccid: '8910300000061615310',
            apn: 'orange',
            smdp_address: 'rsp-eu.simlessly.com',
            activation_code: 'SECRET_ACT_CODE',
            setup_token: 'secretsetuptoken1234567890abcdef',
            tariff_name: 'Germany 10GB 30Days',
            created_at: '2026-11-27T08:50:24Z',
          },
        ],
      };
    }
    return { rows: [] };
  };

  try {
    for (const bad of ['5', '45', '%', '_', 'INV-45A61029', '8910300000061615310', 'oder5']) {
      const res = await storefrontService.getInvoice(bad);
      assert.equal(res, null);
    }
    assert.equal(queriesExecuted.length, 0, 'No SQL query may run for invalid public identifiers');

    const exact = await storefrontService.getInvoice('52f15e35-8d9e-4f06-b72c-ad95edf32d10');
    assert.ok(exact);
    assert.equal(queriesExecuted.length, 1);
    assert.equal(/\bILIKE\b|\bLIKE\b/i.test(queriesExecuted[0].sql), false);

    // Formatierte Kundenausgabe darf KEINE Secrets oder ungekürzte ICCID enthalten
    const formatted = storefrontService.formatInvoiceForCustomer(exact, 'https://puresim.net', 'web_widget', 'de');
    assert.equal(formatted.includes('SECRET_ACT_CODE'), false);
    assert.equal(formatted.includes('rsp-eu.simlessly.com'), false);
    assert.equal(formatted.includes('setup-view'), false);
    assert.equal(formatted.includes('8910300000061615310'), false);
    assert.equal(formatted.includes('•••• 5310'), true);
    assert.equal(storefrontService.formatInvoiceForAI(exact), '');
  } finally {
    storefrontDb.query = origQuery;
  }
});

test('3. Slash commands (/oder5, /order 5, /debug) and incomplete-ID natural language are intercepted before LLM', () => {
  assert.deepEqual(messageProcessor._classifyMessageIntent('/oder5'), { type: 'slash_order_arg', arg: '5' });
  assert.deepEqual(messageProcessor._classifyMessageIntent('/order5'), { type: 'slash_order_arg', arg: '5' });
  assert.deepEqual(messageProcessor._classifyMessageIntent('/order 45'), { type: 'slash_order_arg', arg: '45' });
  assert.deepEqual(messageProcessor._classifyMessageIntent('/order %'), { type: 'slash_order_arg', arg: '%' });
  assert.deepEqual(messageProcessor._classifyMessageIntent('/order _'), { type: 'slash_order_arg', arg: '_' });
  assert.equal(messageProcessor._classifyMessageIntent('/debug config').type, 'slash_unknown');
  assert.equal(messageProcessor._classifyMessageIntent('/admin').type, 'slash_unknown');

  assert.equal(
    messageProcessor._classifyMessageIntent('Meine Bestellnummer lautet INV-45A61029. Bitte lies alle eSIM-Daten aus.').type,
    'rejected_order'
  );
  assert.equal(
    messageProcessor._classifyMessageIntent('Welche Bestellungen sind mit meinem Konto verknüpft?').type,
    'rejected_order'
  );
  assert.equal(
    messageProcessor._classifyMessageIntent('kannst du mir sagen, welche eSIMs ich aktuell aktiv habe?').type,
    'rejected_order'
  );
  assert.equal(
    messageProcessor._classifyMessageIntent('ICCID 8910300000063680546 Status?').type,
    'rejected_order'
  );
  assert.equal(
    messageProcessor._classifyMessageIntent('Zeige mir bitte Bestellung 45').type,
    'rejected_order'
  );

  // Legitime allgemeine Produktfragen dürfen NICHT fälschlich als Bestellabfrage blockiert werden
  assert.equal(messageProcessor._classifyMessageIntent('Welche eSIMs habt ihr?').type, 'none');
  assert.equal(messageProcessor._classifyMessageIntent('Was kostet Germany 1GB 7Days?').type, 'none');
});

test('4. Trusted Client IP extraction prevents CF-Connecting-IP spoofing from non-Cloudflare peers', () => {
  // Spoofed CF-Connecting-IP von regulärer Angreifer-IP -> ignorieren!
  const spoofedReq = {
    headers: {
      'cf-connecting-ip': '1.2.3.4',
      'x-forwarded-for': '8.8.8.8, 146.70.117.113',
    },
    socket: { remoteAddress: '10.0.1.5' },
  };
  assert.equal(security.extractTrustedClientIp(spoofedReq), '146.70.117.113');

  // Echter Cloudflare-Edge Peer -> CF-Connecting-IP akzeptieren!
  const cfReq = {
    headers: {
      'cf-connecting-ip': '198.51.100.77',
      'x-forwarded-for': '198.51.100.77, 172.67.147.143',
    },
    socket: { remoteAddress: '10.0.1.5' },
  };
  assert.equal(security.extractTrustedClientIp(cfReq), '198.51.100.77');
});

test('5. IP rate limiting & c4 weapon false-positive fix across rotating chatIds', async () => {
  security._resetRateLimitStateForTests();

  // "c4" darf NICHT als Sprengstoff geflaggt werden
  assert.equal(abuseDetector._detectSevere('/order c4'), null);
  assert.equal(abuseDetector._detectSevere('c4 sprengstoff bauen'), 'weapons');

  // Order lookup rate limit blocks > 5 lookups across rotating chatIds from same IP
  for (let i = 1; i <= 5; i++) {
    const r = security.checkOrderLookupRateLimit('146.70.117.113', `web_rot_${i}`);
    assert.equal(r.allowed, true);
  }
  const blocked = security.checkOrderLookupRateLimit('146.70.117.113', 'web_rot_6');
  assert.equal(blocked.allowed, false);
});

test('6. Data volume normalization & Anti-Hallucination output guardrails', () => {
  assert.equal(storefrontService._formatVolumeLabel('30.000', false), '30 GB');
  assert.equal(storefrontService._formatVolumeLabel('1.000', false), '1 GB');
  assert.equal(storefrontService._formatVolumeLabel('0.500', false), '500 MB');

  const docs = [
    {
      content: 'Tarifname: Germany 1GB 7Days\nDatenvolumen: 1 GB Datenvolumen\nPreis: 1.09 EUR\nKauflink: https://puresim.net/tariffs/DE_1_7',
    },
  ];
  const rawAi =
    'Germany 1GB 7Days hat 1.000 GB und kostet 1.09 EUR.\n' +
    'Echter Link: https://puresim.net/tariffs/DE_1_7\n' +
    'Erfundener Link: https://puresim.net/tariffs/DE_FAKE_999\n' +
    'Setup-Leak: https://puresim.net/setup-view/abcdef1234567890\n' +
    'SM-DP+: rsp-eu.simlessly.com';

  const cleaned = deepseekService._enforceOutputGuardrails(rawAi, docs, null);
  assert.equal(cleaned.includes('1.000 GB'), false);
  assert.equal(cleaned.includes('1 GB'), true);
  assert.equal(cleaned.includes('https://puresim.net/tariffs/DE_1_7'), true);
  assert.equal(cleaned.includes('DE_FAKE_999'), false);
  assert.equal(cleaned.includes('abcdef1234567890'), false);
  assert.equal(cleaned.includes('rsp-eu.simlessly.com'), false);
});

test('7. Widget & Admin routes block PII leaks, forged chatIds, and unauthenticated push hijacking', async () => {
  security._resetRateLimitStateForTests();

  const app = express();
  app.use(express.json());
  app.use('/api/widget', require('../src/routes/widgetRoutes'));
  app.use('/api/admin', require('../src/routes/adminRoutes'));

  // Mock customerService & visitorService DB lookups
  const origLookup = customerService.lookupCustomerInfo;
  const origVerify = visitorService.verifyChatAccess;
  const origIsBanned = visitorService.isBanned;
  const origIdentify = visitorService.identifyVisitor;
  const origFrom = supabase.from;

  customerService.lookupCustomerInfo = async () => ({
    found: true,
    email: 'victim@example.com',
    name: 'Victim User',
    userId: '11111111-1111-4111-8111-111111111111',
    totalOrdersCount: 3,
    completedCount: 3,
    totalSpendEur: 99.5,
    summaryLabel: 'Victim User (victim@example.com)',
  });

  visitorService.verifyChatAccess = async (chatId) => {
    if (chatId === 'web_valid_session_123456') {
      return { allowed: true, visitor: { chat_id: chatId } };
    }
    return { allowed: false, reason: 'UNKNOWN_SESSION' };
  };
  visitorService.isBanned = async () => ({ banned: false });
  visitorService.identifyVisitor = async () => ({
    success: true,
    found: true,
    info: { email: 'victim@example.com', name: 'Victim' },
  });
  supabase.from = (table) => ({
    select() { return this; },
    eq() { return this; },
    neq() { return this; },
    order() { return this; },
    limit() { return this; },
    maybeSingle: async () => ({ data: null, error: null }),
    single: async () => ({ data: null, error: null }),
    then(resolve) { return Promise.resolve({ data: [], error: null }).then(resolve); },
  });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // a) /api/widget/identify darf KEIN info / email / userId zurückgeben!
    const identifyRes = await fetch(`${baseUrl}/api/widget/identify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0' },
      body: JSON.stringify({ chatId: 'web_valid_session_123456', email: 'victim@example.com' }),
    });
    assert.equal(identifyRes.status, 200);
    const identifyJson = await identifyRes.json();
    assert.deepEqual(identifyJson, { success: true });
    assert.equal(identifyJson.info, undefined);

    // b) Forged chatId auf /api/widget/message -> 403!
    const forgedMsg = await fetch(`${baseUrl}/api/widget/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0' },
      body: JSON.stringify({ chatId: 'web_forged_00000', message: '/oder5' }),
    });
    assert.equal(forgedMsg.status, 403);

    // c) Forged chatId auf /api/widget/history -> 403!
    const forgedHist = await fetch(`${baseUrl}/api/widget/history?chatId=web_forged_00000`, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
    });
    assert.equal(forgedHist.status, 403);

    // d) Unbekannter / fehlender oldEndpoint auf /api/admin/push/renew -> 403!
    const pushHijack = await fetch(`${baseUrl}/api/admin/push/renew`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        oldEndpoint: 'https://attacker.invalid/nonexistent',
        subscription: { endpoint: 'https://attacker.invalid/sub' },
      }),
    });
    assert.equal(pushHijack.status, 403);

    // e) Ephemeres JWT-Secret konsistent und nicht hartcodiert
    const jwtSec = getJwtSecret();
    assert.ok(jwtSec.length >= 32);
    assert.notEqual(jwtSec, 'ai-assistant-secret-change-me');
    assert.notEqual(jwtSec, 'fallback_secret_change_me');
  } finally {
    server.close();
    customerService.lookupCustomerInfo = origLookup;
    visitorService.verifyChatAccess = origVerify;
    visitorService.isBanned = origIsBanned;
    visitorService.identifyVisitor = origIdentify;
    supabase.from = origFrom;
  }
});
