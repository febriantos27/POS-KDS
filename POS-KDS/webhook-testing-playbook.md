# Platform Menu Structure & Webhook Testing Playbook

---

## Part 1 — Menu Structure: What Each Platform Actually Needs

### The Most Important Thing to Understand First

The three platforms have fundamentally different ID philosophies:

| Platform | platform_item_id column | What ID is it? | Who defines it? |
|----------|------------------------|----------------|-----------------|
| **GrabFood** | `platform_item_id_grab` | GrabFood's own `entityID` | GrabFood assigns it |
| **GoFood** | `platform_item_id_gofood` | YOUR `external_id` from catalog sync | **You define it** |
| **ShopeeFood** | `platform_item_id_shopee` | ShopeeFood's own `item_id` | ShopeeFood assigns it |

**GoFood is the odd one out.** You define your own IDs when you sync the catalog. Everything else reads IDs from the platform's portal.

---

## Part 2 — Per-Platform Menu Setup

### GoFood (GoBiz)

**Step 1 — Get credentials**
1. Go to https://developer.gobiz.com (log in with owner account)
2. Click "Create a new API integration"
3. Generate App ID (client_id) and Secret (client_secret)
4. Note down your **Partner ID** and **Outlet ID** from the same page

**Step 2 — Sync your catalog (REQUIRED before receiving orders)**

GoFood requires you to push your entire menu via API before any orders can arrive.  
Once you do this, **never edit the menu from the GoBiz app again** — it breaks the external_id mapping and orders become unrecognizable.

Call this endpoint:
```
PUT https://api.gobiz.co.id/integrations/gofood/outlets/{outlet_id}/v1/catalog
Authorization: Bearer {access_token}
```

Payload structure:
```json
{
  "request_id": "any-unique-uuid",
  "menus": [
    {
      "name": "Minuman",
      "menu_items": [
        {
          "external_id": "mm_001",           ← USE YOUR master_menu id HERE
          "name": "Es Teh Manis",
          "internal_name": "Es Teh Manis",
          "description": "Teh manis dingin segar",
          "in_stock": true,
          "price": 8000,                     ← price inclusive of tax, in IDR (integer)
          "image": "https://your-cdn.com/images/es-teh.jpg",
          "operational_hours": {
            "monday":    [{"start": "08:00", "end": "22:00"}],
            "tuesday":   [{"start": "08:00", "end": "22:00"}],
            "wednesday": [{"start": "08:00", "end": "22:00"}],
            "thursday":  [{"start": "08:00", "end": "22:00"}],
            "friday":    [{"start": "08:00", "end": "22:00"}],
            "saturday":  [{"start": "08:00", "end": "22:00"}],
            "sunday":    [{"start": "08:00", "end": "22:00"}]
          },
          "variant_category_external_ids": []
        }
      ]
    }
  ],
  "variant_categories": []
}
```

**Step 3 — Set platform_item_id_gofood in your system**

After syncing, set `platform_item_id_gofood` = the same value as `external_id` you used in the sync.

Recommendation: just use your `master_menu.id` value as the external_id. This makes them identical and eliminates any mapping complexity.

Example:
```
master_menu row: id = "mm_001", name = "Es Teh Manis"
GoFood sync:     external_id = "mm_001"
platform_item_id_gofood = "mm_001"
```

**Step 4 — Register webhook subscription**
```
POST https://api.gobiz.co.id/integrations/partner/v1/notification-subscriptions
Authorization: Bearer {access_token}

{
  "event": "gofood.order.awaiting_merchant_acceptance",
  "url": "https://poskdsh15.netlify.app/.netlify/functions/webhook-receiver?source=GOFOOD",
  "active": true
}
```

Register only this one event. Our system handles auto-rejection internally (90s timer). You do not need to subscribe to driver events for the POS to work.

**Required env vars to add to Netlify:**
- `GOFOOD_CLIENT_ID` — App ID from GoBiz Dev Portal
- `GOFOOD_CLIENT_SECRET` — Secret from GoBiz Dev Portal
- `GOFOOD_OUTLET_ID` — Outlet ID from GoBiz Dev Portal

---

### GrabFood

**Finding your platform_item_id_grab:**

GrabFood assigns their own entityIDs to your menu items. You cannot define these yourself.

1. Log in to GrabMerchant portal (merchant.grab.com)
2. Go to Menu Management → select an item
3. The item's ID appears in the URL or item details panel
   Example URL: `...menuItems/entityID/abc123xyz` → `platform_item_id_grab = "abc123xyz"`

**Notes:**
- GrabFood sends prices in **cents** (× 100), not IDR directly. Our webhook receiver handles this correctly.
- Availability updates use their entityID (what you stored in `platform_item_id_grab`)
- GrabFood does NOT require a catalog sync API call — their menu is managed in their portal

**Required env vars:**
- `GRAB_CLIENT_ID`
- `GRAB_CLIENT_SECRET`
- `GRAB_WEBHOOK_SECRET` — from GrabFood merchant portal under webhook settings

---

### ShopeeFood

**Finding your platform_item_id_shopee:**

1. Log in to Shopee Food Merchant portal
2. Go to Menu → select a food item
3. The item ID is visible in the URL or item detail page
   Example: `item_id = 987654321`

**Notes:**
- ShopeeFood availability uses `status: 'online' | 'offline'` (string, not boolean)
- ShopeeFood does not expose customer phone number in webhook payloads
- Commission is 22% (highest of the three platforms)

**Required env vars:**
- `SHOPEE_PARTNER_ID`
- `SHOPEE_PARTNER_KEY`

---

## Part 3 — What "Correct" Menu Data Looks Like in Supabase

Before testing webhooks, verify these are filled in for at least 2-3 menu items:

```sql
-- Run this in Supabase SQL editor to check your current state
SELECT 
  id,
  name,
  price,
  status,
  platform_item_id_gofood,
  platform_item_id_grab,
  platform_item_id_shopee,
  CASE WHEN platform_item_id_gofood IS NULL THEN '⚠ MISSING' ELSE '✓' END AS gofood_status,
  CASE WHEN platform_item_id_grab   IS NULL THEN '⚠ MISSING' ELSE '✓' END AS grab_status,
  CASE WHEN platform_item_id_shopee IS NULL THEN '⚠ MISSING' ELSE '✓' END AS shopee_status
FROM master_menu
ORDER BY name;
```

**Critical rule for GoFood:** `platform_item_id_gofood` must match exactly the `external_id` you used in your catalog sync. Any mismatch = orders arrive but items can't be mapped → GoFood will send webhook errors and your COGS calculation will be Rp 0.

---

## Part 4 — Webhook Testing: Step-by-Step

### Pre-flight checklist (do these before testing)

- [ ] `schema_v5.sql` has been run in Supabase
- [ ] `webhook-receiver.js` (fixed version) deployed to Netlify
- [ ] `platform-bridge.js` (fixed version) deployed to Netlify
- [ ] `WEBHOOK_SKIP_VERIFY` is still `true` in Netlify (dev mode — fine for testing)
- [ ] `GOFOOD_OUTLET_ID` added to Netlify env vars
- [ ] At least 2 menu items have data in all three platform_item_id columns

---

### GoFood Testing (has built-in simulator — easiest)

GoFood is the only platform with an official API order simulator. Do this first.

**Step 1 — Set up sandbox**
1. Go to https://developer.gobiz.com → your integration → "Sandbox Test Account"
2. Click "Start here" → wait for test account creation (can take a few minutes, refresh periodically)
3. Once complete, click "Copy Menu" to pull your real menu into the sandbox
4. Note down your **sandbox Outlet ID** (different from production)

**Step 2 — Get sandbox token**

Use Postman or curl:
```bash
curl -X POST https://integration-goauth.gojekapi.com/oauth2/token \
  -H "Content-Type: application/x-www-form-urlencoded" \
  -u "YOUR_APP_ID:YOUR_SECRET" \
  --data-urlencode "grant_type=client_credentials" \
  --data-urlencode "scope=gofood:catalog:write gofood:order:write gofood:order:read"
```

**Step 3 — Register webhook on sandbox**
```bash
curl -X POST https://api.partner-sandbox.gobiz.co.id/integrations/partner/v1/notification-subscriptions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer {sandbox_token}" \
  -d '{
    "event": "gofood.order.awaiting_merchant_acceptance",
    "url": "https://poskdsh15.netlify.app/.netlify/functions/webhook-receiver?source=GOFOOD",
    "active": true
  }'
```

**Step 4 — Use the GoFood API Simulator**
1. On the GoBiz Dev Portal sandbox page, fill in: App ID, Partner ID, Sandbox Outlet ID
2. Select a menu item and quantity
3. Choose service type: GoFood (delivery)
4. Select subscription: `gofood.order.awaiting_merchant_acceptance`
5. Click "Create Order"

**Step 5 — Verify the order arrived**

Check Supabase immediately after:
```sql
-- Should show a new row with status = 'PENDING' and source = 'GOFOOD'
SELECT id, platform_order_id, source, status, customer_name, total_amount, service_type, created_at
FROM orders
ORDER BY created_at DESC
LIMIT 5;
```

Also check webhook_log:
```sql
-- Should show status = 'processed'
SELECT platform, platform_event_id, status, error_message, created_at
FROM webhook_log
ORDER BY created_at DESC
LIMIT 5;
```

**If webhook_log shows status = 'error':**  
Read `error_message`. Common issues:
- `"Cannot identify event ID"` → payload structure mismatch (check GoFood simulator output vs our parser)
- `"Supabase orders insert: 400"` → likely `service_type` column doesn't exist yet (run schema_v5.sql)
- `"DB insert failed"` → check the full error, often a NOT NULL column missing

**Step 6 — Verify the order appears on POS**

Open https://poskdsh15.netlify.app/app.html and log in as Owner. The order should appear in the pending queue within 2 seconds via Supabase realtime.

---

### GoFood — Debugging Failed Webhooks

If orders arrive at the webhook but something goes wrong, GoFood has a debugging API:

```bash
# Replace F-123456789 with the actual order number from the simulator response
curl -X GET "https://api.partner-sandbox.gobiz.co.id/integrations/partner/notifications?entity_id=F-123456789" \
  -H "Authorization: Bearer {sandbox_token}"
```

Look at `delivery_status` and `history[].exception_message` in the response. Common ones:
- `"URL not found"` → your webhook URL is wrong or Netlify function isn't deployed
- `"Timeout"` → Netlify function took > 5s (database was slow)
- `"Connection refused"` → Netlify site is down

---

### GrabFood Testing

GrabFood does not provide a free order simulator in their standard merchant tools. Options:

**Option A — Use GrabFood sandbox credentials (if you have API access)**
Register a test order via their sandbox API. Contact your GrabFood partner manager for sandbox access.

**Option B — Test with a real low-value order**
Place a small real order during low-traffic hours. Monitor `webhook_log` in real time.

**Option C — Use webhook.site to capture the real payload structure**
1. Go to https://webhook.site — copy your unique URL
2. Temporarily change your GrabFood webhook URL in the merchant portal to the webhook.site URL
3. Place a real order and inspect the exact JSON payload
4. Compare with what our `normaliseGrab()` function expects
5. Restore your real webhook URL

---

### ShopeeFood Testing

ShopeeFood has a test order feature in their merchant portal:
1. Log in to ShopeeFood Merchant Centre
2. Go to Settings → API / Integration
3. Use the "Send Test Notification" feature if available
4. Otherwise, same approach as GrabFood Option C above

---

## Part 5 — Post-Testing Production Checklist

After all three platforms pass testing:

- [ ] Remove `WEBHOOK_SKIP_VERIFY` from Netlify env vars entirely
- [ ] Confirm `GRAB_WEBHOOK_SECRET` is set and correct
- [ ] Confirm `GOFOOD_CLIENT_SECRET` is set (used for signature verification)
- [ ] Confirm `SHOPEE_PARTNER_KEY` and `SHOPEE_PARTNER_ID` are set
- [ ] Register production webhook URLs in each platform's production portal (not sandbox)
- [ ] Run a final check: place one real order on each platform during soft launch day
- [ ] Monitor `webhook_log` table for the first 48 hours after going live

---

## Quick Reference: All New Env Vars Required

| Variable | Required For | Where to Find |
|----------|-------------|---------------|
| `GOFOOD_OUTLET_ID` | Platform bridge (order API calls) | GoBiz Dev Portal → Sandbox Test Account |
| `GOFOOD_CLIENT_ID` | Token auth | GoBiz Dev Portal → Credentials |
| `GOFOOD_CLIENT_SECRET` | Token auth + webhook signature | GoBiz Dev Portal → Credentials |
| `GRAB_CLIENT_ID` | Token auth | GrabMerchant portal → API settings |
| `GRAB_CLIENT_SECRET` | Token auth | GrabMerchant portal → API settings |
| `GRAB_WEBHOOK_SECRET` | Webhook signature verification | GrabMerchant portal → Webhook settings |
| `SHOPEE_PARTNER_ID` | Request signing + webhook verify | ShopeeFood partner portal |
| `SHOPEE_PARTNER_KEY` | Request signing + webhook verify | ShopeeFood partner portal |
| `SUPABASE_URL` | All database calls | Supabase project settings |
| `SUPABASE_SERVICE_KEY` | All database calls | Supabase project settings → API |
| `RESEND_API_KEY` | Nightly email | resend.com dashboard |
| `RESEND_FROM_EMAIL` | Nightly email sender | Your verified sender domain in Resend |
