/**
 * NIGHTLY SUMMARY — netlify/functions/nightly-summary.js
 * ─────────────────────────────────────────────────────────
 * Scheduled function: fires daily at 23:00 WIB (16:00 UTC).
 * Reads recipient email from system_config table.
 * Sends summary via Resend API (resend.com — free tier: 100/day).
 *
 * Required Netlify env vars:
 *   SUPABASE_URL           — your Supabase project URL
 *   SUPABASE_SERVICE_KEY   — service_role key (bypasses RLS)
 *   RESEND_API_KEY         — from resend.com dashboard
 *   RESEND_FROM_EMAIL      — verified sender (e.g. noreply@yourdomain.com)
 *
 * Schedule is set in netlify.toml:
 *   [functions."nightly-summary"]
 *   schedule = "0 16 * * *"    ← 16:00 UTC = 23:00 WIB
 */

const SUPABASE_URL         = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;
const RESEND_API_KEY       = process.env.RESEND_API_KEY;
const RESEND_FROM_EMAIL    = process.env.RESEND_FROM_EMAIL || 'onboarding@resend.dev';

exports.handler = async () => {
    const today = new Date();
    // Use WIB (UTC+7) date for "today"
    const wibDate  = new Date(today.getTime() + 7 * 3600 * 1000);
    const dateStr  = wibDate.toISOString().split('T')[0]; // YYYY-MM-DD

    try {
        // ── Read config ──────────────────────────────────────────────────────
        const cfg = await getSystemConfig();
        if (cfg.notification_email_enabled !== 'true') {
            console.log('[NightlySummary] Email disabled in system_config. Skipping.');
            return { statusCode: 200, body: 'disabled' };
        }
        const recipientEmail = cfg.notification_email;
        if (!recipientEmail) {
            console.warn('[NightlySummary] No recipient email configured. Skipping.');
            return { statusCode: 200, body: 'no_recipient' };
        }
        const businessName = cfg.business_name || 'Restaurant';

        // ── Fetch today's orders ─────────────────────────────────────────────
        const orders = await fetchOrders(dateStr);
        const completed = orders.filter(o => o.status !== 'CANCELLED');
        const cancelled = orders.filter(o => o.status === 'CANCELLED');

        // ── Fetch platform configs for commission rates ───────────────────────
        const platformCfg = await fetchPlatformConfig();

        // ── Compute summary numbers ──────────────────────────────────────────
        const grossRevenue  = completed.reduce((s, o) => s + (o.total_amount || 0), 0);
        const totalCOGS     = completed.reduce((s, o) => s + (o.cogs_amount  || 0), 0);
        const avgOrderValue = completed.length ? grossRevenue / completed.length : 0;

        // Per-platform breakdown
        const byPlatform = {};
        completed.forEach(o => {
            if (!byPlatform[o.source]) byPlatform[o.source] = { orders:0, gross:0, net:0 };
            byPlatform[o.source].orders++;
            byPlatform[o.source].gross += o.total_amount || 0;
        });
        let totalCommission = 0;
        Object.entries(byPlatform).forEach(([platform, row]) => {
            const rate = parseFloat(platformCfg[platform]?.commission_rate || 0);
            row.commission = Math.round(row.gross * rate);
            row.net        = Math.round(row.gross - row.commission);
            row.rate       = Math.round(rate * 100);
            totalCommission += row.commission;
        });
        const totalNet    = Math.round(grossRevenue - totalCommission);
        const grossProfit = Math.round(totalNet - totalCOGS);

        // Top 5 items
        const itemCount = {};
        completed.forEach(o => {
            let items = [];
            try { items = typeof o.items === 'string' ? JSON.parse(o.items) : (o.items || []); } catch {}
            items.forEach(i => { itemCount[i.name] = (itemCount[i.name] || 0) + (i.quantity || 1); });
        });
        const top5 = Object.entries(itemCount).sort((a,b) => b[1] - a[1]).slice(0, 5);

        // Stock-out items (items that hit SOLD_OUT today)
        const soldOutItems  = await fetchSoldOutMenuItems();
        const lowStockItems = await fetchLowStockMaterials();

        // Acceptance rate
        const totalOrders  = orders.length;
        const acceptRate   = totalOrders ? Math.round(completed.length / totalOrders * 100) : 100;

        // ── Build email HTML ──────────────────────────────────────────────────
        const html = buildEmailHTML({
            businessName, dateStr, completed, cancelled,
            grossRevenue, totalCommission, totalNet, totalCOGS, grossProfit,
            avgOrderValue, byPlatform, top5, soldOutItems, lowStockItems, acceptRate, totalOrders
        });

        // ── Send via Resend ───────────────────────────────────────────────────
        const formattedDate = new Date(dateStr).toLocaleDateString('id-ID', {
            weekday:'long', day:'numeric', month:'long', year:'numeric'
        });

        const sendResp = await fetch('https://api.resend.com/emails', {
            method:  'POST',
            headers: {
                'Authorization': `Bearer ${RESEND_API_KEY}`,
                'Content-Type':  'application/json'
            },
            body: JSON.stringify({
                from:    RESEND_FROM_EMAIL,
                to:      [recipientEmail],
                subject: `📊 ${businessName} — Daily Summary ${formattedDate}`,
                html
            })
        });

        const sendData = await sendResp.json();
        if (!sendResp.ok) throw new Error(`Resend error: ${JSON.stringify(sendData)}`);

        console.log(`[NightlySummary] Email sent to ${recipientEmail}. ID: ${sendData.id}`);
        return { statusCode: 200, body: JSON.stringify({ sent: true, id: sendData.id }) };

    } catch (err) {
        console.error('[NightlySummary] FAILED:', err.message);
        return { statusCode: 500, body: err.message };
    }
};

// ─── SUPABASE HELPERS ─────────────────────────────────────────────────────────

async function sbGet(path) {
    const resp = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
        headers: {
            'apikey':        SUPABASE_SERVICE_KEY,
            'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}`
        }
    });
    if (!resp.ok) throw new Error(`Supabase error ${resp.status}: ${await resp.text()}`);
    return resp.json();
}

async function getSystemConfig() {
    const data = await sbGet('system_config?select=key,value');
    return Object.fromEntries((data || []).map(r => [r.key, r.value]));
}

async function fetchOrders(dateStr) {
    const start = `${dateStr}T00:00:00`;
    const end   = `${dateStr}T23:59:59`;
    return sbGet(`orders?created_at=gte.${start}&created_at=lte.${end}&select=*`);
}

async function fetchPlatformConfig() {
    const data = await sbGet('platform_config?select=platform,commission_rate,settlement_days');
    return Object.fromEntries((data || []).map(r => [r.platform, r]));
}

async function fetchSoldOutMenuItems() {
    const data = await sbGet("master_menu?stock_status=eq.SOLD_OUT&select=name");
    return (data || []).map(r => r.name);
}

async function fetchLowStockMaterials() {
    // Returns materials where stock_qty > 0 but below min_stock threshold
    // (stock_qty = 0 items are already covered by sold-out menu items)
    const data = await sbGet("raw_materials?stock_qty=gt.0&select=name,stock_qty,min_stock,unit");
    return (data || [])
        .filter(r => r.stock_qty < r.min_stock)
        .map(r => ({ name: r.name, stock: r.stock_qty, min: r.min_stock, unit: r.unit }));
}

// ─── EMAIL HTML BUILDER ───────────────────────────────────────────────────────

function fmt(n) { return Math.round(n || 0).toLocaleString('id-ID'); }

function buildEmailHTML(d) {
    const marginPct = d.totalNet > 0 ? Math.round(d.grossProfit / d.totalNet * 100) : 0;
    const marginColor = marginPct >= 40 ? '#198754' : marginPct >= 20 ? '#fd7e14' : '#dc3545';

    const platformRows = Object.entries(d.byPlatform).map(([platform, row]) => {
        const colors = { GOFOOD:'#00B14F', GRAB:'#00AED6', SHOPEE:'#EE4D2D', WALKIN:'#6c757d' };
        const c = colors[platform] || '#999';
        return `
        <tr>
            <td style="padding:8px 12px;">
                <span style="background:${c};color:white;padding:2px 8px;border-radius:4px;font-size:12px;">
                    ${platform}
                </span>
            </td>
            <td style="padding:8px 12px;text-align:right;">${row.orders}</td>
            <td style="padding:8px 12px;text-align:right;">Rp ${fmt(row.gross)}</td>
            <td style="padding:8px 12px;text-align:right;color:#dc3545;">
                ${row.rate > 0 ? `−Rp ${fmt(row.commission)} (${row.rate}%)` : '—'}
            </td>
            <td style="padding:8px 12px;text-align:right;color:#198754;font-weight:600;">
                Rp ${fmt(row.net)}
            </td>
        </tr>`;
    }).join('');

    const topItemsRows = d.top5.map(([name, qty], i) => `
        <tr>
            <td style="padding:6px 12px;color:#6c757d;">#${i+1}</td>
            <td style="padding:6px 12px;">${name}</td>
            <td style="padding:6px 12px;text-align:right;font-weight:600;">${qty}×</td>
        </tr>`).join('');

    const stockAlert = d.soldOutItems.length > 0
        ? `<div style="background:#fff3cd;border:1px solid #ffc107;border-radius:8px;padding:12px 16px;margin-bottom:16px;">
            <strong>⚠️ Items currently SOLD OUT:</strong><br>
            <span style="color:#856404;">${d.soldOutItems.join(', ')}</span>
           </div>` : '';

    const lowStockRows = (d.lowStockItems || []).map(item =>
        `<tr>
            <td style="padding:6px 12px;">${item.name}</td>
            <td style="padding:6px 12px;text-align:right;color:#dc3545;font-weight:600;">
                ${item.stock} ${item.unit}
            </td>
            <td style="padding:6px 12px;text-align:right;color:#6c757d;">
                min: ${item.min} ${item.unit}
            </td>
        </tr>`
    ).join('');

    const lowStockAlert = lowStockRows
        ? `<div style="background:white;border-top:1px solid #eee;padding:16px;">
            <h3 style="margin:0 0 12px;font-size:1rem;color:#dc3545;">⚠️ Low Stock — Restock Before Tomorrow</h3>
            <table style="width:100%;border-collapse:collapse;font-size:13px;">
                <thead>
                    <tr style="background:#fff5f5;">
                        <th style="padding:6px 12px;text-align:left;">Material</th>
                        <th style="padding:6px 12px;text-align:right;">Current</th>
                        <th style="padding:6px 12px;text-align:right;">Threshold</th>
                    </tr>
                </thead>
                <tbody>${lowStockRows}</tbody>
            </table>
           </div>` : '';

    const formattedDate = new Date(d.dateStr).toLocaleDateString('id-ID', {
        weekday:'long', day:'numeric', month:'long', year:'numeric'
    });

    return `
<!DOCTYPE html>
<html>
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#f8f9fa;margin:0;padding:20px;">
<div style="max-width:600px;margin:0 auto;">

    <!-- Header -->
    <div style="background:linear-gradient(135deg,#1a1a2e,#0f3460);color:white;border-radius:12px 12px 0 0;padding:24px;text-align:center;">
        <div style="font-size:2rem;">🍽️</div>
        <h1 style="margin:8px 0 4px;font-size:1.3rem;">${d.businessName}</h1>
        <p style="margin:0;opacity:0.8;font-size:0.9rem;">Daily Summary — ${formattedDate}</p>
    </div>

    <!-- KPI Cards -->
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:0;background:white;">
        <div style="padding:16px;border-bottom:1px solid #eee;border-right:1px solid #eee;text-align:center;">
            <div style="font-size:1.5rem;font-weight:700;color:#0d6efd;">Rp ${fmt(d.grossRevenue)}</div>
            <div style="font-size:11px;color:#6c757d;margin-top:2px;">Gross Revenue</div>
        </div>
        <div style="padding:16px;border-bottom:1px solid #eee;text-align:center;">
            <div style="font-size:1.5rem;font-weight:700;color:#198754;">Rp ${fmt(d.totalNet)}</div>
            <div style="font-size:11px;color:#6c757d;margin-top:2px;">Net Receivable</div>
        </div>
        <div style="padding:16px;border-right:1px solid #eee;text-align:center;">
            <div style="font-size:1.5rem;font-weight:700;color:${marginColor};">Rp ${fmt(d.grossProfit)}</div>
            <div style="font-size:11px;color:#6c757d;margin-top:2px;">Est. Gross Profit (${marginPct}% margin)</div>
        </div>
        <div style="padding:16px;text-align:center;">
            <div style="font-size:1.5rem;font-weight:700;color:#6f42c1;">${d.completed.length}</div>
            <div style="font-size:11px;color:#6c757d;margin-top:2px;">
                Completed Orders
                ${d.cancelled.length > 0 ? `<br><span style="color:#dc3545;">${d.cancelled.length} cancelled</span>` : ''}
            </div>
        </div>
    </div>

    <!-- Platform Breakdown -->
    <div style="background:white;border-top:1px solid #eee;padding:16px;">
        <h3 style="margin:0 0 12px;font-size:1rem;color:#333;">Platform Breakdown</h3>
        <table style="width:100%;border-collapse:collapse;font-size:13px;">
            <thead>
                <tr style="background:#f8f9fa;">
                    <th style="padding:8px 12px;text-align:left;">Platform</th>
                    <th style="padding:8px 12px;text-align:right;">Orders</th>
                    <th style="padding:8px 12px;text-align:right;">Gross</th>
                    <th style="padding:8px 12px;text-align:right;">Commission</th>
                    <th style="padding:8px 12px;text-align:right;">Net</th>
                </tr>
            </thead>
            <tbody>${platformRows || '<tr><td colspan="5" style="text-align:center;padding:12px;color:#6c757d;">No orders today</td></tr>'}</tbody>
        </table>
    </div>

    <!-- Top Items -->
    ${d.top5.length > 0 ? `
    <div style="background:white;border-top:1px solid #eee;padding:16px;">
        <h3 style="margin:0 0 12px;font-size:1rem;color:#333;">🏆 Top Items Today</h3>
        <table style="width:100%;border-collapse:collapse;font-size:13px;">
            <tbody>${topItemsRows}</tbody>
        </table>
    </div>` : ''}

    <!-- Alerts: sold out -->
    ${stockAlert ? `<div style="background:white;border-top:1px solid #eee;padding:16px;">${stockAlert}</div>` : ''}

    <!-- Alerts: low stock -->
    ${lowStockAlert}

    <!-- Quick Stats -->
    <div style="background:white;border-top:1px solid #eee;padding:16px;display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px;text-align:center;font-size:12px;">
        <div>
            <div style="font-weight:700;">Rp ${fmt(d.avgOrderValue)}</div>
            <div style="color:#6c757d;">Avg Order Value</div>
        </div>
        <div>
            <div style="font-weight:700;">${d.acceptRate}%</div>
            <div style="color:#6c757d;">Acceptance Rate</div>
        </div>
        <div>
            <div style="font-weight:700;">${d.totalOrders}</div>
            <div style="color:#6c757d;">Total Orders</div>
        </div>
    </div>

    <!-- Footer -->
    <div style="background:#f8f9fa;border-radius:0 0 12px 12px;padding:12px 16px;text-align:center;font-size:11px;color:#6c757d;">
        Auto-generated by your POS system at 23:00 WIB.
        Commission rates from <code>platform_config</code> table. COGS based on recipe unit costs.
        <br>To change recipient email or disable this report, go to ⚙️ Settings in your POS.
    </div>

</div>
</body>
</html>`;
}
