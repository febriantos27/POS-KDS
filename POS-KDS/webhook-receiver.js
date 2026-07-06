/**
 * WEBHOOK RECEIVER — netlify/functions/webhook-receiver.js
 * ──────────────────────────────────────────────────────────
 * Receives inbound order webhooks from GrabFood, GoFood, ShopeeFood.
 * Verifies signature, normalises payload, inserts to Supabase.
 * The Supabase INSERT triggers realtime → POS modal + KDS card.
 *
 * Endpoint: POST /.netlify/functions/webhook-receiver
 * Each platform is identified by the `?source=` query param:
 *   /.netlify/functions/webhook-receiver?source=GRAB
 *   /.netlify/functions/webhook-receiver?source=GOFOOD
 *   /.netlify/functions/webhook-receiver?source=SHOPEE
 *
 * Register these URLs in each platform's developer portal as the
 * webhook / callback URL.
 *
 * CRITICAL CONTRACT WITH PLATFORMS:
 *   • Must return HTTP 200 within 5 seconds or they retry.
 *   • Must be idempotent — same order_id arriving twice must not
 *     create a duplicate row (handled via webhook_log UNIQUE constraint).
 *   • Signature verification must happen BEFORE any DB writes.
 */

const crypto = require('crypto');

// ─── ENV VARS (set in Netlify Dashboard → Environment Variables) ─────────────
const SUPABASE_URL         = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY; // service_role key
const GRAB_WEBHOOK_SECRET  = process.env.GRAB_WEBHOOK_SECRET;  // from GrabFood merchant portal
const GOFOOD_CLIENT_SECRET = process.env.GOFOOD_CLIENT_SECRET; // same secret as OAuth
const SHOPEE_PARTNER_KEY   = process.env.SHOPEE_PARTNER_KEY;   // same key as API signing

// ─── GOFOOD EVENT FILTER ──────────────────────────────────────────────────────
// GoFood sends webhooks for EVERY order state change.
// We only want to CREATE a new order row for the initial placement event.
// All other events (driver assigned, driver arrived, completed, cancelled)
// must be acknowledged with 200 but NOT inserted as new orders.
const GOFOOD_NEW_ORDER_EVENT = 'gofood.order.awaiting_merchant_acceptance';

// ─── MAIN HANDLER ─────────────────────────────────────────────────────────────
exports.handler = async (event) => {
    // All platforms send POST
    if (event.httpMethod !== 'POST') {
        return respond(405, { error: 'Method Not Allowed' });
    }

    const source = (event.queryStringParameters?.source || '').toUpperCase();
    if (!['GRAB', 'GOFOOD', 'SHOPEE'].includes(source)) {
        return respond(400, { error: 'Missing or invalid ?source= parameter' });
    }

    const rawBody = event.body || '';

    // ── STEP 1: Verify signature FIRST ──────────────────────────────────────
    // Never process payload before verifying it came from the real platform.
    const sigValid = verifySignature(source, event.headers, rawBody);
    if (!sigValid) {
        console.error(`[Webhook] ${source}: SIGNATURE MISMATCH — possible spoofed request`);
        // Return 200 anyway to prevent platform from logging errors,
        // but do not process the payload.
        return respond(200, { received: true, processed: false, reason: 'sig_mismatch' });
    }

    let payload;
    try {
        payload = JSON.parse(rawBody);
    } catch {
        return respond(400, { error: 'Invalid JSON body' });
    }

    // ── STEP 1b: GoFood event type filter ───────────────────────────────────
    // GoFood delivers webhooks for every order lifecycle event.
    // We only create an order row for the initial awaiting_merchant_acceptance event.
    // All other events (driver_otw_pickup, driver_arrived, completed, cancelled)
    // are acknowledged with 200 so GoFood stops retrying, but we don't insert anything.
    if (source === 'GOFOOD') {
        const eventName = payload?.header?.event_name || payload?.header?.event_type || '';
        if (eventName && eventName !== GOFOOD_NEW_ORDER_EVENT) {
            console.log(`[Webhook] GOFOOD: skipping non-order event: ${eventName}`);
            return respond(200, { received: true, processed: false, reason: `event_ignored:${eventName}` });
        }
        // If event_name is missing entirely, continue — might be a test/malformed payload
        // and we'd rather attempt processing than silently drop it.
    }

    // ── STEP 2: Extract platform event ID for idempotency check ─────────────
    const platformEventId = extractEventId(source, payload);
    if (!platformEventId) {
        console.error(`[Webhook] ${source}: could not extract event ID from payload`);
        return respond(400, { error: 'Cannot identify event ID' });
    }

    // ── STEP 3: Idempotency — check webhook_log for duplicate ───────────────
    const isDuplicate = await checkDuplicate(source, platformEventId);
    if (isDuplicate) {
        console.log(`[Webhook] ${source}: DUPLICATE ignored — ${platformEventId}`);
        return respond(200, { received: true, processed: false, reason: 'duplicate' });
    }

    // ── STEP 4: Log receipt immediately (before processing) ─────────────────
    // This ensures even if processing fails, we have a record.
    await logWebhook(source, platformEventId, payload, 'processing');

    // ── STEP 5: Normalise platform payload → our order schema ───────────────
    let order;
    try {
        order = normalisePayload(source, payload);
    } catch (e) {
        await updateWebhookLog(source, platformEventId, 'error', e.message);
        console.error(`[Webhook] ${source}: normalise error —`, e.message);
        // Return 200 so platform stops retrying a fundamentally malformed payload
        return respond(200, { received: true, processed: false, reason: 'parse_error' });
    }

    // ── STEP 6: Calculate COGS via Supabase RPC ──────────────────────────────
    try {
        const cogsResp = await supabaseRpc('calculate_order_cogs', {
            order_items: JSON.stringify(order.items)
        });
        order.cogs_amount = cogsResp?.data ?? 0;
    } catch (e) {
        // Non-fatal — proceed without COGS rather than failing the order
        console.warn(`[Webhook] ${source}: COGS calculation failed —`, e.message);
        order.cogs_amount = 0;
    }

    // ── STEP 7: Insert order into Supabase ────────────────────────────────────
    // upsert with onConflict=id prevents duplicates if webhook_log check
    // had a race condition (belt-and-suspenders).
    try {
        await supabaseUpsert('orders', order);
        await updateWebhookLog(source, platformEventId, 'processed');
        console.log(`[Webhook] ${source}: ORDER CREATED — ${order.id}`);
        return respond(200, { received: true, processed: true, orderId: order.id });
    } catch (e) {
        await updateWebhookLog(source, platformEventId, 'error', e.message);
        console.error(`[Webhook] ${source}: DB insert error —`, e.message);
        // Return 500 so platform retries (the error may be transient)
        return respond(500, { error: 'DB insert failed', detail: e.message });
    }
};

// ─── SIGNATURE VERIFICATION ───────────────────────────────────────────────────

function verifySignature(source, headers, rawBody) {
    // In development/test mode skip verification if secret not configured
    // REMOVE THIS IN PRODUCTION
    if (process.env.WEBHOOK_SKIP_VERIFY === 'true') {
        console.warn('[Webhook] Signature verification SKIPPED — dev mode only');
        return true;
    }

    try {
        switch (source) {
            case 'GRAB':
                // GrabFood sends: X-Grab-Signature: sha256=<hmac>
                // Secret: GRAB_WEBHOOK_SECRET from GrabMerchant portal
                return verifyHmac(
                    rawBody,
                    GRAB_WEBHOOK_SECRET,
                    (headers['x-grab-signature'] || '').replace('sha256=', '')
                );

            case 'GOFOOD':
                // GoFood sends: X-Go-Signature: <hmac-sha256-hex>
                // FIX: Header is X-Go-Signature, NOT X-Partner-Signature.
                // Confirmed from GoBiz docs troubleshooting section sample:
                //   "X-Go-Signature": "1158ebcb7e821406f0b4993a504d6d56..."
                // Uses same client_secret as OAuth credential, no prefix.
                return verifyHmac(
                    rawBody,
                    GOFOOD_CLIENT_SECRET,
                    headers['x-go-signature'] || ''
                );

            case 'SHOPEE':
                // ShopeeFood signs: partner_id + path + timestamp + body
                // Timestamp comes from query string or header
                const timestamp = headers['x-shopee-timestamp'] || '';
                const path      = '/netlify/functions/webhook-receiver';
                const toSign    = `${process.env.SHOPEE_PARTNER_ID}${path}${timestamp}${rawBody}`;
                const expected  = crypto.createHmac('sha256', SHOPEE_PARTNER_KEY)
                                        .update(toSign).digest('hex');
                return timingSafeCompare(expected, headers['x-shopee-signature'] || '');

            default:
                return false;
        }
    } catch (e) {
        console.error('[Webhook] Signature verification threw:', e.message);
        return false;
    }
}

function verifyHmac(body, secret, receivedSig) {
    if (!secret || !receivedSig) return false;
    const expected = crypto.createHmac('sha256', secret).update(body).digest('hex');
    return timingSafeCompare(expected, receivedSig);
}

// Prevent timing attacks — always compare in constant time
function timingSafeCompare(a, b) {
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

// ─── EVENT ID EXTRACTION ──────────────────────────────────────────────────────

function extractEventId(source, payload) {
    switch (source) {
        case 'GRAB':
            return payload.orderID || payload.order?.orderID || null;

        case 'GOFOOD':
            // FIX: GoFood payload structure is {header:{event_id, event_name}, body:{...}}
            // Use header.event_id (UUID) as the unique idempotency key.
            // Fallback to order_number if event_id absent (shouldn't happen in production).
            return payload.header?.event_id
                || payload.body?.order?.order_number
                || null;

        case 'SHOPEE':
            return payload.order_sn || payload.data?.order_sn || null;

        default:
            return null;
    }
}

// ─── PAYLOAD NORMALISATION ────────────────────────────────────────────────────
// Each platform has a completely different JSON structure.
// We normalise everything to our internal `orders` schema here
// so the rest of the system (POS, KDS, reconciliation) never
// needs to know which platform an order came from.

function normalisePayload(source, payload) {
    switch (source) {
        case 'GRAB':   return normaliseGrab(payload);
        case 'GOFOOD': return normaliseGofood(payload);
        case 'SHOPEE': return normaliseShopee(payload);
        default:       throw new Error(`Unknown source: ${source}`);
    }
}

function normaliseGrab(p) {
    // GrabFood webhook schema (v1.1.3)
    // https://developer.grab.com/docs/grabfood/api/v1-1-3/
    const order  = p.order || p;  // some events nest under "order"
    const items  = (order.orderItems || []).map(i => ({
        name:             i.name,
        quantity:         i.quantity,
        price:            (i.price?.amount || 0) / 100,  // GrabFood sends cents
        note:             i.comments || '',
        // GrabFood webhook item ID — stored as itemID or entityID depending on API version.
        // Maps to master_menu.platform_item_id_grab for inventory deduction.
        platform_item_id: i.itemID || i.entityID || null
    }));
    const totalCents = order.totalPrice?.amount || order.orderValue?.amount || 0;

    return {
        id:                     `GRAB-${order.orderID}`,
        platform_order_id:      order.orderID,
        source:                 'GRAB',
        status:                 'PENDING',
        items,
        total_amount:           totalCents / 100,
        customer_name:          order.buyer?.name || null,
        customer_phone:         order.buyer?.phone || null,
        notes:                  order.specialInstructions || order.comments || null,
        service_type:           'delivery',
        estimated_prep_minutes: null,  // set when merchant accepts
    };
}

function normaliseGofood(p) {
    // GoFood (GoBiz) actual webhook payload structure:
    // {
    //   "header": {
    //     "version": 1,
    //     "timestamp": "...",
    //     "event_name": "gofood.order.awaiting_merchant_acceptance",
    //     "event_id": "ca5c865a-0a36-3c39-9b88-..."
    //   },
    //   "body": {
    //     "service_type": "gofood",          ← "gofood" = delivery, "gofood_pickup" = self-pickup
    //     "outlet": { "id": "M008272", "external_outlet_id": "1" },
    //     "customer": { "id": "...", "name": "Jane Doe" },
    //     "order": {
    //       "status": "AWAITING_MERCHANT_ACCEPTANCE",
    //       "pin": "8832",
    //       "order_total": 200000,            ← price already in IDR (not cents)
    //       "order_number": "F-175674194",    ← this is the order identifier
    //       "order_items": [{
    //         "quantity": 1,
    //         "price": 20000,                 ← IDR per item, NOT cents
    //         "notes": "",
    //         "name": "Iced Coffee Jelly Float",
    //         "id": "fe6178cb-...",            ← GoFood internal item ID
    //         "external_id": "123",           ← YOUR external_id from catalog sync
    //         "variants": [...]
    //       }],
    //       "currency": "IDR",
    //       "created_at": "..."
    //     },
    //     "driver": { "name": "John Doe" }
    //   }
    // }

    const header      = p.header || {};
    const body        = p.body || p;         // fallback to root if header/body absent (test payloads)
    const orderData   = body.order || body;
    const customer    = body.customer || {};

    // service_type: "gofood" = delivery, "gofood_pickup" = self-pickup
    // Needed because GoFood order API endpoints differ by order type
    const serviceType = body.service_type || 'gofood';
    const isPickup    = serviceType === 'gofood_pickup';

    const items = (orderData.order_items || []).map(i => ({
        name:             i.name,
        quantity:         i.quantity,
        price:            i.price || 0,           // already IDR, not cents
        note:             i.notes || '',
        // external_id is the partner-side ID set during catalog sync.
        // It equals master_menu.platform_item_id_gofood — used for inventory deduction.
        platform_item_id: i.external_id || null
    }));

    // order_number is like "F-175674194" — used in all subsequent API calls
    const orderNumber = orderData.order_number || orderData.order_id || header.event_id;

    return {
        id:                     `GOFOOD-${orderNumber}`,
        platform_order_id:      orderNumber,
        source:                 'GOFOOD',
        status:                 'PENDING',
        items,
        total_amount:           orderData.order_total || 0,
        customer_name:          customer.name || null,
        customer_phone:         customer.phone || null,
        notes:                  orderData.order_note || null,
        service_type:           isPickup ? 'pickup' : 'delivery',
        estimated_prep_minutes: null,
    };
}

function normaliseShopee(p) {
    // ShopeeFood webhook schema
    // https://open.shopee.com/developer-guide
    const data  = p.data || p;
    const items = (data.item_list || []).map(i => ({
        name:             i.item_name,
        quantity:         i.item_count,
        price:            i.item_price || 0,
        note:             i.buyer_remark || '',
        // item_id is ShopeeFood's platform item ID.
        // Maps to master_menu.platform_item_id_shopee for inventory deduction.
        platform_item_id: i.item_id ? String(i.item_id) : null
    }));

    return {
        id:                     `SHOPEE-${data.order_sn}`,
        platform_order_id:      data.order_sn,
        source:                 'SHOPEE',
        status:                 'PENDING',
        items,
        total_amount:           data.total_amount || data.order_total || 0,
        customer_name:          data.buyer_username || null,
        customer_phone:         null,  // ShopeeFood doesn't expose phone in webhook
        notes:                  data.message_to_seller || null,
        service_type:           'delivery',
        estimated_prep_minutes: null,
    };
}

// ─── SUPABASE HELPERS (raw REST — no SDK in serverless) ───────────────────────

async function supabaseUpsert(table, row) {
    const resp = await fetch(`${SUPABASE_URL}/rest/v1/${table}`, {
        method:  'POST',
        headers: {
            'apikey':        SUPABASE_SERVICE_KEY,
            'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}`,
            'Content-Type':  'application/json',
            'Prefer':        'resolution=ignore-duplicates'  // idempotent upsert
        },
        body: JSON.stringify(row)
    });
    if (!resp.ok) {
        const text = await resp.text();
        throw new Error(`Supabase ${table} insert: ${resp.status} — ${text}`);
    }
}

async function supabaseRpc(fn, params) {
    const resp = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, {
        method:  'POST',
        headers: {
            'apikey':        SUPABASE_SERVICE_KEY,
            'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}`,
            'Content-Type':  'application/json'
        },
        body: JSON.stringify(params)
    });
    if (!resp.ok) return null;
    return await resp.json();
}

async function checkDuplicate(platform, eventId) {
    const resp = await fetch(
        `${SUPABASE_URL}/rest/v1/webhook_log?platform=eq.${platform}&platform_event_id=eq.${encodeURIComponent(eventId)}&select=id`,
        {
            headers: {
                'apikey':        SUPABASE_SERVICE_KEY,
                'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}`
            }
        }
    );
    const rows = await resp.json();
    return Array.isArray(rows) && rows.length > 0;
}

async function logWebhook(platform, eventId, payload, status) {
    await fetch(`${SUPABASE_URL}/rest/v1/webhook_log`, {
        method:  'POST',
        headers: {
            'apikey':        SUPABASE_SERVICE_KEY,
            'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}`,
            'Content-Type':  'application/json',
            'Prefer':        'resolution=ignore-duplicates'
        },
        body: JSON.stringify({
            platform,
            platform_event_id: eventId,
            payload,
            status
        })
    });
}

async function updateWebhookLog(platform, eventId, status, errorMsg = null) {
    const body = { status };
    if (errorMsg) body.error_message = errorMsg;
    await fetch(
        `${SUPABASE_URL}/rest/v1/webhook_log?platform=eq.${platform}&platform_event_id=eq.${encodeURIComponent(eventId)}`,
        {
            method:  'PATCH',
            headers: {
                'apikey':        SUPABASE_SERVICE_KEY,
                'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}`,
                'Content-Type':  'application/json'
            },
            body: JSON.stringify(body)
        }
    );
}

// ─── RESPONSE HELPER ─────────────────────────────────────────────────────────
function respond(statusCode, body) {
    return {
        statusCode,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    };
}
