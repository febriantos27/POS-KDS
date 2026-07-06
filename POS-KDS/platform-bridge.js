/**
 * PLATFORM BRIDGE — Netlify Serverless Function
 * -----------------------------------------------
 * All outbound calls to GrabFood, GoFood, ShopeeFood go through here.
 * This keeps platform credentials server-side and handles token refresh.
 *
 * Actions supported:
 *   accept_order     → calls platform accept + sends prep time (driver dispatch)
 *   reject_order     → calls platform cancel/reject
 *   mark_ready       → notifies platform food is ready for pickup
 *   update_availability → syncs stock-out status to platform menu
 *
 * API References:
 *   GrabFood  : https://developer.grab.com/docs/grabfood/api/v1-1-3/
 *   GoFood    : https://app.gobiz.com/files/static/cpp/docs/ (OAuth2, client_credentials)
 *   ShopeeFood: https://open.shopee.com (HMAC-SHA256 signed requests)
 */

const crypto = require('crypto');

// ─── CREDENTIALS (from Netlify env vars) ─────────────────────────────────────
const SUPABASE_URL        = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY= process.env.SUPABASE_SERVICE_KEY; // service_role — server only

const GRAB_CLIENT_ID      = process.env.GRAB_CLIENT_ID;
const GRAB_CLIENT_SECRET  = process.env.GRAB_CLIENT_SECRET;
const GRAB_MERCHANT_ID    = process.env.GRAB_MERCHANT_ID;    // GrabFood merchantID from merchant portal — needed for batch menu update
// SDK confirmed base: https://partner-api.grab.com/grabfood (production)
// All /partner/v1/... paths are relative to this base
const GRAB_BASE           = 'https://partner-api.grab.com/grabfood';
const GRAB_AUTH           = 'https://partner-api.grab.com/grabid/v1/oauth2/token';

const GOFOOD_CLIENT_ID    = process.env.GOFOOD_CLIENT_ID;
const GOFOOD_CLIENT_SECRET= process.env.GOFOOD_CLIENT_SECRET;
const GOFOOD_OUTLET_ID    = process.env.GOFOOD_OUTLET_ID;   // Your GoFood outlet ID from GoBiz Dev Portal
const GOFOOD_AUTH         = 'https://accounts.go-jek.com/oauth2/token';
const GOFOOD_BASE         = 'https://api.gobiz.co.id';
// GoFood scopes: order accept/reject + catalog availability
const GOFOOD_SCOPE        = 'gofood:order:read gofood:order:write gofood:catalog:read gofood:catalog:write';

const SHOPEE_PARTNER_ID   = process.env.SHOPEE_PARTNER_ID;
const SHOPEE_PARTNER_KEY  = process.env.SHOPEE_PARTNER_KEY;
const SHOPEE_BASE         = 'https://open.shopee.com';

// ─── MAIN HANDLER ─────────────────────────────────────────────────────────────
exports.handler = async (event) => {
  // Handle CORS preflight
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, body: '' };
  }
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: 'Method Not Allowed' };
  }

  let body;
  try {
    body = JSON.parse(event.body);
  } catch {
    return { statusCode: 400, body: JSON.stringify({ error: 'Invalid JSON body' }) };
  }

  const { action, platform, ...params } = body;

  if (!action || !platform) {
    return { statusCode: 400, body: JSON.stringify({ error: 'Missing action or platform' }) };
  }

  console.log(`[Platform Bridge] action=${action} platform=${platform}`);

  try {
    let result;
    const p = platform.toUpperCase();

    switch (action) {
      case 'accept_order':
        result = await dispatchAccept(p, params.platformOrderId, params.prepMinutes || 15, params.orderType);
        break;
      case 'reject_order':
        result = await dispatchReject(p, params.platformOrderId, params.reason, params.orderType);
        break;
      case 'mark_ready':
        result = await dispatchMarkReady(p, params.platformOrderId, params.orderType);
        break;
      case 'update_availability':
        // items: [{ platformItemId: '...', available: true/false }]
        result = await dispatchAvailability(p, params.items || []);
        break;
      default:
        return { statusCode: 400, body: JSON.stringify({ error: `Unknown action: ${action}` }) };
    }

    return {
      statusCode: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ success: true, data: result })
    };

  } catch (err) {
    console.error(`[Platform Bridge] ERROR [${action}/${platform}]:`, err.message);
    // IMPORTANT: Return fallbackToLocal=true so the browser can still update
    // Supabase internally even if the platform call failed.
    // This prevents our system and the platform from being permanently out of sync.
    return {
      statusCode: 500,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        success: false,
        error: err.message,
        fallbackToLocal: true
      })
    };
  }
};

// ─── DISPATCH ROUTERS ────────────────────────────────────────────────────────

async function dispatchAccept(platform, platformOrderId, prepMinutes, orderType) {
  switch (platform) {
    // GrabFood v1.1.3 accept endpoint does not accept prepTime — removed per SDK spec
    case 'GRAB':   return await grabAccept(platformOrderId);
    case 'GOFOOD': return await gofoodAccept(platformOrderId, prepMinutes, orderType);
    case 'SHOPEE': return await shopeeAccept(platformOrderId, prepMinutes);
    default: throw new Error(`Unknown platform: ${platform}`);
  }
}

async function dispatchReject(platform, platformOrderId, reason, orderType) {
  switch (platform) {
    // GrabFood cancel uses numeric cancelCode 1001-1004, not a string reason
    case 'GRAB':   return await grabReject(platformOrderId);
    case 'GOFOOD': return await gofoodReject(platformOrderId, reason, orderType);
    case 'SHOPEE': return await shopeeReject(platformOrderId, reason);
    default: throw new Error(`Unknown platform: ${platform}`);
  }
}

async function dispatchMarkReady(platform, platformOrderId, orderType) {
  switch (platform) {
    case 'GRAB':   return await grabMarkReady(platformOrderId);
    case 'GOFOOD': return await gofoodMarkReady(platformOrderId, orderType);
    case 'SHOPEE': return await shopeeMarkReady(platformOrderId);
    default: throw new Error(`Unknown platform: ${platform}`);
  }
}

async function dispatchAvailability(platform, items) {
  switch (platform) {
    case 'GRAB':   return await grabUpdateAvailability(items);
    case 'GOFOOD': return await gofoodUpdateAvailability(items);
    case 'SHOPEE': return await shopeeUpdateAvailability(items);
    default: throw new Error(`Unknown platform: ${platform}`);
  }
}

// ─── GRAB FOOD ───────────────────────────────────────────────────────────────
// OAuth2 client_credentials, token expires in 3600s, cached in Supabase

async function getGrabToken() {
  const cached = await dbGetToken('GRAB');
  if (cached) return cached;

  const resp = await fetch(GRAB_AUTH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type:    'client_credentials',
      client_id:     GRAB_CLIENT_ID,
      client_secret: GRAB_CLIENT_SECRET,
      scope:         'grabfood.order.write grabfood.menu.write'
    })
  });
  const data = await resp.json();
  if (!data.access_token) throw new Error('GrabFood token failed: ' + JSON.stringify(data));
  await dbSaveToken('GRAB', data.access_token, data.expires_in);
  return data.access_token;
}

async function grabRequest(method, path, body) {
  const token = await getGrabToken();
  const resp  = await fetch(`${GRAB_BASE}${path}`, {
    method,
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type':  'application/json'
    },
    body: body ? JSON.stringify(body) : undefined
  });
  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`GrabFood ${path} → ${resp.status}: ${text}`);
  }
  return resp.status === 204 ? {} : await resp.json();
}

// ── GrabFood API v1.1.3 — endpoints confirmed from official Java SDK + OpenAPI spec ──
//
// Accept/Reject: POST /partner/v1/order/prepare
//   { orderID, toState: "Accepted" | "Rejected" }
//   Note: GrabFood v1.1.3 does NOT support prepTime in the accept payload.
//   Driver dispatch timing is managed by GrabFood automatically.
//
// Cancel: PUT /partner/v1/order/cancel
//   { orderID, merchantID, cancelCode: 1001-1004 }
//   cancelCode: 1001=items unavailable, 1002=too many orders,
//               1003=shop closed, 1004=shop closing soon
//
// Mark Ready: POST /partner/v1/orders/mark
//   { orderID, markStatus: 1 }
//   markStatus 1 = ready for pickup/delivery, 2 = completed (dine-in only)
//
// Batch Update Menu: PUT /partner/v1/batch/menu
//   { merchantID, field: "ITEM", menuEntities: [{id, availableStatus, maxStock}] }
//   id = partner item ID (= platform_item_id_grab)
//   availableStatus: "AVAILABLE" | "UNAVAILABLE"
//   maxStock must be set to 0 when UNAVAILABLE (SDK requirement)

async function grabAccept(orderId) {
  return await grabRequest('POST', '/partner/v1/order/prepare', {
    orderID:  orderId,
    toState:  'Accepted'
  });
}

async function grabReject(orderId) {
  return await grabRequest('PUT', '/partner/v1/order/cancel', {
    orderID:    orderId,
    cancelCode: 1001   // items unavailable — most common reason for merchant rejection
  });
}

async function grabMarkReady(orderId) {
  return await grabRequest('POST', '/partner/v1/orders/mark', {
    orderID:    orderId,
    markStatus: 1      // 1 = ready for pickup/delivery
  });
}

// Batch availability update — confirmed from SDK:
//   field: "ITEM", menuEntities[].id = partner item ID, availableStatus, maxStock
//   maxStock MUST be 0 when UNAVAILABLE (GrabFood ignores availableStatus alone)
async function grabUpdateAvailability(items) {
  if (!items.length) return {};
  return await grabRequest('PUT', '/partner/v1/batch/menu', {
    merchantID:   GRAB_MERCHANT_ID,
    field:        'ITEM',
    menuEntities: items.map(i => ({
      id:              i.platformItemId,        // partner item ID = platform_item_id_grab
      availableStatus: i.available ? 'AVAILABLE' : 'UNAVAILABLE',
      maxStock:        i.available ? null : 0  // required: 0 when UNAVAILABLE
    }))
  });
}

// ─── GO FOOD (GOBIZ) ─────────────────────────────────────────────────────────
// OAuth2 client_credentials, token expires in 3600s
// Auth: HTTP Basic Auth header (client_id:client_secret base64)
// All endpoints: POST /integrations/gofood/outlets/{outlet_id}/v1/...
//
// order_type param: 'delivery' (gofood) or 'pickup' (gofood_pickup)
// This comes from the service_type stored on the order when it was received.
// Defaults to 'delivery' — the vast majority of GoFood orders.

async function getGofoodToken() {
  const cached = await dbGetToken('GOFOOD');
  if (cached) return cached;

  // FIX: Authorization must be inside headers:{} object, not at fetch options root.
  // The original code had `authorization:` as a top-level key which fetch ignores entirely.
  const credentials = Buffer.from(`${GOFOOD_CLIENT_ID}:${GOFOOD_CLIENT_SECRET}`).toString('base64');

  const resp = await fetch(GOFOOD_AUTH, {
    method: 'POST',
    headers: {
      'Content-Type':  'application/x-www-form-urlencoded',
      'Authorization': `Basic ${credentials}`   // ← FIXED: now correctly inside headers
    },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      scope:      GOFOOD_SCOPE
    })
  });
  const data = await resp.json();
  if (!data.access_token) throw new Error('GoFood token failed: ' + JSON.stringify(data));
  await dbSaveToken('GOFOOD', data.access_token, data.expires_in);
  return data.access_token;
}

async function gofoodRequest(method, path, body) {
  const token = await getGofoodToken();
  const resp  = await fetch(`${GOFOOD_BASE}${path}`, {
    method,
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type':  'application/json'
    },
    body: body ? JSON.stringify(body) : undefined
  });
  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`GoFood ${path} → ${resp.status}: ${text}`);
  }
  return resp.status === 204 ? {} : await resp.json();
}

// FIX: All GoFood order endpoints require:
//   /integrations/gofood/outlets/{outlet_id}/v1/orders/{order_type}/{order_number}/...
// order_type: 'delivery' for gofood, 'pickup' for gofood_pickup

async function gofoodAccept(orderNumber, prepMinutes, orderType = 'delivery') {
  // GoFood prep time is in seconds (× 60)
  return await gofoodRequest(
    'POST',
    `/integrations/gofood/outlets/${GOFOOD_OUTLET_ID}/v1/orders/${orderType}/${orderNumber}/accept`,
    { preparationDuration: prepMinutes * 60 }
  );
}

async function gofoodReject(orderNumber, reason, orderType = 'delivery') {
  return await gofoodRequest(
    'POST',
    `/integrations/gofood/outlets/${GOFOOD_OUTLET_ID}/v1/orders/${orderType}/${orderNumber}/reject`,
    { reason: reason || 'OUT_OF_ITEM' }
  );
}

async function gofoodMarkReady(orderNumber, orderType = 'delivery') {
  // FIX: GoFood uses PUT (not POST) and endpoint is /food-prepared (not /ready)
  // Docs: PUT /integrations/gofood/outlets/:outlet_id/v1/orders/:order_type/:order_number/food-prepared
  return await gofoodRequest(
    'PUT',
    `/integrations/gofood/outlets/${GOFOOD_OUTLET_ID}/v1/orders/${orderType}/${orderNumber}/food-prepared`,
    { country_code: 'ID' }
  );
}

// FIX: GoFood availability uses external_id (your ID from catalog sync), NOT GoFood's internal item ID.
// Endpoint: PATCH /integrations/gofood/outlets/{outlet_id}/v2/menu_item_stocks
// Payload:  [{external_id: "your-id", in_stock: true/false}]  (array, not single object)
async function gofoodUpdateAvailability(items) {
  if (!items.length) return { updated: 0, failed: 0 };

  // GoFood accepts a batch array — send all items in one request
  try {
    await gofoodRequest(
      'PATCH',
      `/integrations/gofood/outlets/${GOFOOD_OUTLET_ID}/v2/menu_item_stocks`,
      items.map(i => ({
        external_id: i.platformItemId,   // ← this is your external_id, not GoFood's internal ID
        in_stock:    i.available
      }))
    );
    return { updated: items.length, failed: 0 };
  } catch (e) {
    console.error(`GoFood availability batch update failed:`, e.message);
    return { updated: 0, failed: items.length };
  }
}

// ─── SHOPEE FOOD ─────────────────────────────────────────────────────────────
// HMAC-SHA256 signed requests (no OAuth token needed, key stays in env var)
// Sign: HMAC-SHA256(partner_id + path + timestamp + body_string, partner_key)

function shopeeSign(path, bodyStr) {
  const timestamp  = Math.floor(Date.now() / 1000);
  const baseString = `${SHOPEE_PARTNER_ID}${path}${timestamp}${bodyStr}`;
  const sign       = crypto.createHmac('sha256', SHOPEE_PARTNER_KEY)
                           .update(baseString)
                           .digest('hex');
  return { timestamp, sign };
}

async function shopeeRequest(path, body) {
  const bodyStr         = JSON.stringify(body);
  const { timestamp, sign } = shopeeSign(path, bodyStr);
  const url = `${SHOPEE_BASE}${path}?partner_id=${SHOPEE_PARTNER_ID}&timestamp=${timestamp}&sign=${sign}`;

  const resp = await fetch(url, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body:    bodyStr
  });
  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`ShopeeFood ${path} → ${resp.status}: ${text}`);
  }
  return await resp.json();
}

async function shopeeAccept(orderId, prepMinutes) {
  return await shopeeRequest('/api/v2/ams/order/accept_order', {
    order_id:       orderId,
    estimated_time: prepMinutes
  });
}

async function shopeeReject(orderId, reason) {
  return await shopeeRequest('/api/v2/ams/order/cancel_order', {
    order_id:      orderId,
    cancel_reason: reason || 'STOCK_RAN_OUT'
  });
}

async function shopeeMarkReady(orderId) {
  return await shopeeRequest('/api/v2/ams/order/mark_order_ready', {
    order_id: orderId
  });
}

async function shopeeUpdateAvailability(items) {
  return await shopeeRequest('/api/v2/ams/update_item_status', {
    item_list: items.map(i => ({
      item_id: i.platformItemId,
      status:  i.available ? 'online' : 'offline'
    }))
  });
}

// ─── SUPABASE TOKEN CACHE HELPERS ─────────────────────────────────────────────
// Uses REST API directly — no SDK needed in serverless function

async function dbGetToken(platform) {
  const resp = await fetch(
    `${SUPABASE_URL}/rest/v1/platform_tokens?platform=eq.${platform}&select=access_token,expires_at`,
    {
      headers: {
        'apikey':        SUPABASE_SERVICE_KEY,
        'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}`
      }
    }
  );
  const rows = await resp.json();
  if (!rows || rows.length === 0) return null;
  const row = rows[0];
  // Return null if expiring within 5 minutes so we refresh proactively
  const expiresAt = new Date(row.expires_at);
  if (expiresAt < new Date(Date.now() + 5 * 60 * 1000)) return null;
  return row.access_token;
}

async function dbSaveToken(platform, token, expiresIn) {
  const expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();
  await fetch(`${SUPABASE_URL}/rest/v1/platform_tokens`, {
    method:  'POST',
    headers: {
      'apikey':        SUPABASE_SERVICE_KEY,
      'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}`,
      'Content-Type':  'application/json',
      'Prefer':        'resolution=merge-duplicates'
    },
    body: JSON.stringify({ platform, access_token: token, expires_at: expiresAt, updated_at: new Date().toISOString() })
  });
}
