// Production server for Cloud Run: serves the built SPA AND the WhatsApp API.
// In local dev the Vite middleware (vite.config.ts) handles /api/whatsapp/send;
// this file is what runs in the deployed container.
import 'dotenv/config';
import express from 'express';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertServerNotInEmulatorMode } from './lib/emulatorGuard.js';

// This server loads the REAL .env (dotenv above), so it must never be combined
// with local-emulator variables. No-op in production (they are never set there).
assertServerNotInEmulatorMode();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.resolve(__dirname, '../dist');
const PORT = process.env.PORT || 8080;
const WHATSAPP_BROKER_URL = 'https://api.whatsappbiz.com/v1/public/message/';

// ── Firestore (Admin SDK) — used to persist inbound webhook messages ──
// On Cloud Run this uses Application Default Credentials automatically (no key file).
let firestore = null;
async function getFirestore() {
  if (firestore) return firestore;
  try {
    const { initializeApp, applicationDefault, getApps, getApp } = await import('firebase-admin/app');
    const { getAdminFirestore } = await import('./lib/firestoreDatabase.js');
    // Check for the default app specifically: posAdmin/cloudinaryAdmin register their
    // own *named* apps, which must not stop the default one from being created.
    if (!getApps().some((a) => a.name === '[DEFAULT]')) {
      initializeApp({
        credential: applicationDefault(),
        // Prefer the explicit Firestore project so inbound messages land in the same
        // database the admin UI reads from, even if Cloud Run runs in a different project.
        projectId:
          process.env.WHATSAPP_FIRESTORE_PROJECT ||
          process.env.GOOGLE_CLOUD_PROJECT ||
          process.env.VITE_FIREBASE_PROJECT_ID,
      });
    }
    // FIRESTORE_DATABASE_ID selects a named database (kartacagenai: `catchy`); unset → `(default)`.
    firestore = await getAdminFirestore(getApp());
    return firestore;
  } catch (err) {
    console.error('[whatsapp] Firestore unavailable:', err?.message || err);
    return null;
  }
}

const app = express();
// Capture the raw body so we can verify the broker's HMAC signature over exact bytes.
// 12mb ceiling accommodates base64-encoded product images for the Cloudinary upload route.
app.use(express.json({ limit: '12mb', verify: (req, _res, buf) => { req.rawBody = buf; } }));

// The broker (Interakt/whatsappbiz) signs each webhook with HMAC-SHA256 over the raw
// body, keyed by your webhook secret, and sends it in the `Interakt-Signature` header.
// We also accept the raw secret in common headers (for manual tests / other providers).
function verifyWebhookSignature(req, secret) {
  const provided =
    req.get('interakt-signature') ||
    req.get('x-secret') ||
    req.get('x-webhook-secret') ||
    req.get('secret') ||
    req.query.secret ||
    '';
  if (!provided) return false;
  const norm = String(provided).replace(/^sha256=/i, '').trim();
  if (norm === secret || provided === `Bearer ${secret}`) return true; // raw-secret match
  const raw = req.rawBody && req.rawBody.length ? req.rawBody : Buffer.from(JSON.stringify(req.body || {}));
  const hex = crypto.createHmac('sha256', secret).update(raw).digest('hex');
  const b64 = crypto.createHmac('sha256', secret).update(raw).digest('base64');
  return norm.toLowerCase() === hex.toLowerCase() || norm === b64;
}

// ── Guest checkout (Admin SDK — no sign-in required) ──
app.post('/api/orders/checkout', async (req, res) => {
  const { items, delivery } = req.body || {};
  const db = await getFirestore();
  if (!db) {
    return res.status(503).json({ ok: false, code: 'UNKNOWN', message: 'Checkout is temporarily unavailable.' });
  }

  try {
    const { processGuestCheckout } = await import('./lib/checkoutOrder.js');
    const result = await processGuestCheckout(db, { items, delivery });
    res.status(result.ok ? 200 : 400).json(result);
  } catch (err) {
    console.error('[checkout] unhandled:', err?.message || err);
    res.status(500).json({ ok: false, code: 'UNKNOWN', message: 'Could not place your order. Please try again.' });
  }
});

// ── Send a text message (token stays here, never reaches the browser) ──
app.post('/api/whatsapp/send', async (req, res) => {
  const { fullPhoneNumber, message } = req.body || {};
  if (!fullPhoneNumber || !message) {
    return res.status(400).json({ result: false, message: 'fullPhoneNumber and message are required' });
  }
  const token = process.env.WHATSAPP_API_TOKEN;
  if (!token) return res.status(500).json({ result: false, message: 'WHATSAPP_API_TOKEN is not set' });

  try {
    const upstream = await fetch(WHATSAPP_BROKER_URL, {
      method: 'POST',
      headers: { Authorization: `Basic ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fullPhoneNumber: String(fullPhoneNumber),
        callbackData: 'catchy-admin',
        type: 'Text',
        data: { message: String(message) },
      }),
    });
    const text = await upstream.text();
    res.status(upstream.status).type('application/json').send(text);
  } catch (err) {
    res.status(502).json({ result: false, message: err?.message || 'Upstream send failed' });
  }
});

// ── Receive inbound messages + delivery status (broker calls this) ──
// Stores a best-effort normalized doc into Firestore `whatsapp_messages`,
// plus the raw payload so we can refine extraction once we see real traffic.
app.post('/api/whatsapp/webhook', async (req, res) => {
  const expected = process.env.WHATSAPP_WEBHOOK_SECRET;
  if (expected && !verifyWebhookSignature(req, expected)) {
    return res.status(401).json({ result: false, message: 'Invalid webhook signature' });
  }

  // Persist BEFORE responding. Cloud Run throttles CPU once the response is sent,
  // so any async work after res.send() (like a Firestore write) may never finish.
  try {
    const body = req.body || {};
    const data = body.data || {};
    const customer = data.customer || {};
    const msg = data.message || {};

    const phone =
      customer.channel_phone_number ||
      ((customer.country_code || '').replace(/\D/g, '') + (customer.phone_number || '')) ||
      body.fullPhoneNumber ||
      body.phoneNumber ||
      null;
    const text =
      (typeof msg.message === 'string' ? msg.message : null) ||
      msg.text ||
      (typeof body?.data?.message === 'string' ? body.data.message : null) ||
      body.text ||
      null;
    const name = customer?.traits?.name || customer?.name || null;

    // Only inbound customer messages become chat bubbles; everything else (status
    // updates etc.) is acknowledged but not stored as a message.
    const isInbound =
      body.type === 'message_received' || msg.chat_message_type === 'CustomerMessage';

    const db = await getFirestore();
    if (db && isInbound) {
      await db.collection('whatsapp_messages').add({
        phone: phone ? String(phone).replace(/\D/g, '') : null,
        name: name || null,
        direction: 'in',
        type: msg.message_content_type || body.type || 'Text',
        text: text ? String(text) : null,
        mediaUrl: msg.media_url || null,
        status: 'received',
        brokerId: msg.id || body.id || null,
        raw: body,
        createdAt: new Date(),
      });
    }
    console.log(`[whatsapp] webhook ${body.type || 'event'} stored=${!!(db && isInbound)}`);
  } catch (err) {
    console.error('[whatsapp] webhook persist failed:', err?.message || err);
  }

  res.status(200).json({ result: true });
});

// ── Same-origin image proxy (lets the invoice canvas draw remote product photos) ──
app.get('/api/image-proxy', async (req, res) => {
  const { proxyImage } = await import('./lib/imageProxy.js');
  await proxyImage(req.query.url, res);
});

// ── Admin product image upload → Cloudinary (secret stays server-side) ──
app.post('/api/admin/upload-image', async (req, res) => {
  const { handleImageUploadRequest } = await import('./lib/cloudinaryUpload.js');
  const result = await handleImageUploadRequest(req, req.body);
  res.status(result.status).json(result.body);
});

// ── QZ Tray print-request signing (admin only; private key stays server-side) ──
app.post('/api/admin/qz-sign', async (req, res) => {
  const { verifyAdminRequest } = await import('./lib/cloudinaryAdmin.js');
  const auth = await verifyAdminRequest(req);
  if (!auth.ok) return res.status(auth.status).json({ ok: false, message: auth.message });

  try {
    const { signQzRequest } = await import('./lib/qzSigning.js');
    const signature = signQzRequest(req.body?.request);
    res.status(200).json({ ok: true, signature });
  } catch (err) {
    res.status(500).json({ ok: false, message: err?.message || 'Signing failed.' });
  }
});

// ── POS: register session open/close + sale (admin or cashier only) ──
app.post('/api/pos/session/open', async (req, res) => {
  const { verifyPosStaffRequest } = await import('./lib/posAdmin.js');
  const auth = await verifyPosStaffRequest(req);
  if (!auth.ok) return res.status(auth.status).json({ ok: false, message: auth.message });

  const { openPosSession } = await import('./lib/posSession.js');
  const result = await openPosSession(auth.db, {
    cashierUid: auth.uid,
    cashierEmail: auth.email,
    cashierName: req.body?.cashierName || auth.name,
    openingCashFloat: req.body?.openingCashFloat,
  });
  res.status(result.ok ? 200 : 400).json(result);
});

app.post('/api/pos/session/close', async (req, res) => {
  const { verifyPosStaffRequest } = await import('./lib/posAdmin.js');
  const auth = await verifyPosStaffRequest(req);
  if (!auth.ok) return res.status(auth.status).json({ ok: false, message: auth.message });

  const { closePosSession } = await import('./lib/posSession.js');
  const result = await closePosSession(auth.db, {
    sessionId: req.body?.sessionId,
    cashierUid: auth.uid,
    role: auth.role,
    countedCashAtClose: req.body?.countedCashAtClose,
    notes: req.body?.notes,
  });
  res.status(result.ok ? 200 : 400).json(result);
});

app.post('/api/pos/sale', async (req, res) => {
  const { verifyPosStaffRequest } = await import('./lib/posAdmin.js');
  const auth = await verifyPosStaffRequest(req);
  if (!auth.ok) return res.status(auth.status).json({ ok: false, message: auth.message });

  const { processPosSale } = await import('./lib/posSale.js');
  const result = await processPosSale(auth.db, {
    cashierUid: auth.uid,
    cashierName: auth.name || auth.email,
    registerSessionId: req.body?.registerSessionId,
    items: req.body?.items,
    discount: req.body?.discount,
    payment: req.body?.payment,
    customer: req.body?.customer,
  });
  res.status(result.ok ? 200 : 400).json(result);
});

// Admin-only: correct an already-completed POS sale (items/prices/discount,
// stock delta, audit trail). verifyPosStaffRequest allows admin or cashier;
// correctPosSale itself re-checks role === 'admin' as defense-in-depth.
app.post('/api/pos/sale/correct', async (req, res) => {
  const { verifyPosStaffRequest } = await import('./lib/posAdmin.js');
  const auth = await verifyPosStaffRequest(req);
  if (!auth.ok) return res.status(auth.status).json({ ok: false, message: auth.message });

  const { correctPosSale } = await import('./lib/posSaleCorrection.js');
  const result = await correctPosSale(auth.db, {
    actorUid: auth.uid,
    actorName: auth.name || auth.email,
    actorRole: auth.role,
    orderId: req.body?.orderId,
    items: req.body?.items,
    discount: req.body?.discount,
    reason: req.body?.reason,
    idempotencyKey: req.body?.idempotencyKey,
  });
  res.status(result.ok ? 200 : result.code === 'FORBIDDEN' ? 403 : 400).json(result);
});

// Admin-only: cancel an already-completed POS sale (restores stock, marks the
// order cancelled, records who/when/why). verifyPosStaffRequest allows admin
// or cashier; cancelPosSale itself re-checks role === 'admin' as defense-in-depth.
app.post('/api/pos/sale/cancel', async (req, res) => {
  const { verifyPosStaffRequest } = await import('./lib/posAdmin.js');
  const auth = await verifyPosStaffRequest(req);
  if (!auth.ok) return res.status(auth.status).json({ ok: false, message: auth.message });

  const { cancelPosSale } = await import('./lib/posSaleCorrection.js');
  const result = await cancelPosSale(auth.db, {
    actorUid: auth.uid,
    actorName: auth.name || auth.email,
    actorRole: auth.role,
    orderId: req.body?.orderId,
    reason: req.body?.reason,
    idempotencyKey: req.body?.idempotencyKey,
  });
  res.status(result.ok ? 200 : result.code === 'FORBIDDEN' ? 403 : 400).json(result);
});

// Owner-only: cancel a web order and restore its stock in one transaction, with
// an audit entry (see server/lib/webOrderCancel.js). Uses the same owner check as
// the image-upload endpoint — not the POS staff check — so profile admins and
// cashiers cannot use it.
app.post('/api/admin/orders/cancel', async (req, res) => {
  const { verifyAdminRequest } = await import('./lib/cloudinaryAdmin.js');
  const auth = await verifyAdminRequest(req);
  if (!auth.ok) return res.status(auth.status).json({ ok: false, code: 'FORBIDDEN', message: auth.message });

  const db = await getFirestore();
  if (!db) return res.status(503).json({ ok: false, code: 'UNKNOWN', message: 'Orders are temporarily unavailable.' });

  const { cancelWebOrder } = await import('./lib/webOrderCancel.js');
  const result = await cancelWebOrder(db, {
    actorUid: auth.uid,
    actorName: auth.email || null,
    orderId: req.body?.orderId,
    reason: req.body?.reason,
    restock: req.body?.restock === true,
    idempotencyKey: req.body?.idempotencyKey,
  });
  res.status(result.ok ? 200 : 400).json(result);
});

// Owner-only: apply, change or remove an admin discount on a web order (never POS),
// recomputing the total in one transaction (see server/lib/webOrderDiscount.js).
// Same owner check as order cancel.
app.post('/api/admin/orders/discount', async (req, res) => {
  const { verifyAdminRequest } = await import('./lib/cloudinaryAdmin.js');
  const auth = await verifyAdminRequest(req);
  const { handleWebOrderDiscountRequest } = await import('./lib/webOrderDiscount.js');
  try {
    const db = auth.ok ? await getFirestore() : null;
    const result = await handleWebOrderDiscountRequest(db, auth, req.body);
    res.status(result.status).json(result.body);
  } catch (err) {
    console.error('[orders/discount] failed:', err?.message || err);
    res.status(500).json({ ok: false, code: 'UNKNOWN', message: 'Could not save the discount.' });
  }
});

// Owner-only returns shelf for web orders (see server/lib/webOrderReturn.js):
// intake into quarantine, inspection, and final disposition (restock only when
// the owner confirms the item is sellable). Same owner check as order cancel.
const RETURN_ROUTES = {
  '/api/admin/returns/create': (lib, db, auth, body) =>
    lib.createWebReturn(db, {
      actorUid: auth.uid,
      actorName: auth.email || null,
      orderId: body?.orderId,
      lines: body?.lines,
      reason: body?.reason,
      note: body?.note,
      idempotencyKey: body?.idempotencyKey,
    }),
  '/api/admin/returns/update': (lib, db, auth, body) =>
    lib.updateWebReturn(db, {
      actorUid: auth.uid,
      actorName: auth.email || null,
      returnId: body?.returnId,
      status: body?.status,
      inspectionNotes: body?.inspectionNotes,
    }),
  '/api/admin/returns/resolve': (lib, db, auth, body) =>
    lib.resolveWebReturn(db, {
      actorUid: auth.uid,
      actorName: auth.email || null,
      returnId: body?.returnId,
      disposition: body?.disposition,
      note: body?.note,
      idempotencyKey: body?.idempotencyKey,
    }),
};
for (const [route, run] of Object.entries(RETURN_ROUTES)) {
  app.post(route, async (req, res) => {
    const { verifyAdminRequest } = await import('./lib/cloudinaryAdmin.js');
    const auth = await verifyAdminRequest(req);
    if (!auth.ok) return res.status(auth.status).json({ ok: false, code: 'FORBIDDEN', message: auth.message });

    const db = await getFirestore();
    if (!db) return res.status(503).json({ ok: false, code: 'UNKNOWN', message: 'Returns are temporarily unavailable.' });

    const lib = await import('./lib/webOrderReturn.js');
    const result = await run(lib, db, auth, req.body);
    res.status(result.ok ? 200 : 400).json(result);
  });
}

// ── Visitor analytics (see server/lib/analytics.js) ──
// Public collect endpoint: anonymous page views / heartbeats, written only by this server
// (no Firestore rule allows browsers to touch the analytics collections). The live count
// and the summary are owner-only, with the same check as order cancel.
let analyticsStore = null;
async function getAnalyticsStore() {
  if (analyticsStore) return analyticsStore;
  const db = await getFirestore();
  if (!db) return null;
  const { createFirestoreAnalyticsStore } = await import('./lib/analytics.js');
  analyticsStore = await createFirestoreAnalyticsStore(db);
  return analyticsStore;
}
const clientIp = (req) => String(req.get('x-forwarded-for') || '').split(',')[0].trim() || req.socket?.remoteAddress || '';

app.post('/api/analytics/collect', async (req, res) => {
  const { handleCollect } = await import('./lib/analytics.js');
  const result = await handleCollect(getAnalyticsStore, { body: req.body, headers: req.headers, ip: clientIp(req) });
  if (result.body) res.status(result.status).json(result.body);
  else res.status(result.status).end();
});

const ANALYTICS_ADMIN_ROUTES = {
  '/api/admin/analytics/live': (lib, auth) => lib.handleLive(getAnalyticsStore, auth),
  '/api/admin/analytics/summary': (lib, auth, body) => lib.handleSummary(getAnalyticsStore, auth, body),
};
for (const [route, run] of Object.entries(ANALYTICS_ADMIN_ROUTES)) {
  app.post(route, async (req, res) => {
    const { verifyAdminRequest } = await import('./lib/cloudinaryAdmin.js');
    const lib = await import('./lib/analytics.js');
    try {
      const auth = await verifyAdminRequest(req);
      const result = await run(lib, auth, req.body);
      res.status(result.status).json(result.body);
    } catch (err) {
      console.error('[analytics] admin request failed:', err?.message || err);
      res.status(500).json({ ok: false, code: 'UNKNOWN', message: 'Analytics request failed.' });
    }
  });
}

// ── Read-only MCP server for claude.ai / ChatGPT connectors (server/lib/mcp/) ──
// Store owners sign in through OAuth (Catchy consent page); every request re-checks the
// owner. Off (503) until CATCHY_MCP_SECRET is configured.
{
  const { mountCatchyMcp } = await import('./lib/mcp/routes.js');
  const { verifyAdminRequest, isStoreAdminEmail } = await import('./lib/cloudinaryAdmin.js');
  const analyticsLib = await import('./lib/analytics.js');
  mountCatchyMcp(app, {
    getSecret: () => process.env.CATCHY_MCP_SECRET,
    baseUrl: process.env.CATCHY_MCP_BASE_URL || undefined,
    getDb: getFirestore,
    verifyOwner: verifyAdminRequest,
    isAdminEmail: isStoreAdminEmail,
    analytics: { getStore: getAnalyticsStore, handleSummary: analyticsLib.handleSummary, handleLive: analyticsLib.handleLive },
  });
}

// ── Meta product catalog feed (server/lib/metaCatalogFeed.js) ──
// Public storefront data only; Meta Commerce Manager fetches it on a schedule. Cached for
// 10 minutes so repeated fetches don't re-read every product.
{
  const { buildMetaCatalogCsv, productImageForFeed } = await import('./lib/metaCatalogFeed.js');
  // Photos stored inside older product records (base64) need a real URL for Meta.
  app.get('/feeds/product-image/:id/:index', async (req, res) => {
    try {
      const db = await getFirestore();
      if (!db) return res.status(503).end();
      const snap = await db.collection('products').doc(String(req.params.id)).get();
      const img = snap.exists ? productImageForFeed(snap.data(), Number(req.params.index)) : null;
      if (!img) return res.status(404).end();
      if (img.redirect) return res.redirect(302, img.redirect);
      res.set('Cache-Control', 'public, max-age=86400').type(img.contentType).send(img.body);
    } catch (err) {
      console.error('[meta-catalog] image failed:', err?.message || err);
      res.status(500).end();
    }
  });
  const { baseUrlOf } = await import('./lib/mcp/routes.js');
  const FEED_CACHE_MS = 10 * 60 * 1000;
  const feedCache = new Map(); // baseUrl → { at, csv }
  app.get('/feeds/meta-catalog.csv', async (req, res) => {
    const baseUrl = baseUrlOf(req, process.env.CATCHY_PUBLIC_URL);
    try {
      let hit = feedCache.get(baseUrl);
      if (!hit || Date.now() - hit.at > FEED_CACHE_MS) {
        const db = await getFirestore();
        if (!db) return res.status(503).type('text/plain').send('Catalog temporarily unavailable.');
        const { csv } = await buildMetaCatalogCsv(db, baseUrl);
        hit = { at: Date.now(), csv };
        feedCache.set(baseUrl, hit);
      }
      res.set('Cache-Control', 'public, max-age=600').type('text/csv; charset=utf-8').send(hit.csv);
    } catch (err) {
      console.error('[meta-catalog] feed failed:', err?.message || err);
      res.status(500).type('text/plain').send('Catalog feed failed.');
    }
  });
}

// ── Static SPA + client-side routing fallback ──
app.use(express.static(DIST_DIR));
app.get('*', (_req, res) => res.sendFile(path.join(DIST_DIR, 'index.html')));

app.listen(PORT, () => console.log(`Catchy server listening on :${PORT}`));
