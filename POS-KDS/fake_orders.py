"""
Fake Order Simulator — Updated for Tier 1 & 2 Features
Adds: platform_order_id, customer_name, customer_phone,
      estimated_prep_minutes, station in items JSON
"""
import time
import random
import json
from supabase import create_client

# ─── CONFIG ───────────────────────────────────────────────────────────────────
SUPABASE_URL = 'https://zjjpliikccxyvdlvsueu.supabase.co'
SUPABASE_KEY = 'sb_publishable_lxgWfwHvgPlnGd4s5zZd1A_T8GvSzh8'

client = create_client(SUPABASE_URL, SUPABASE_KEY)

# Simulated customer pool for repeat customer detection testing
CUSTOMER_POOL = [
    {"name": "Budi Santoso",   "phone": "+6281234567001"},
    {"name": "Siti Rahayu",    "phone": "+6281234567002"},
    {"name": "Ahmad Fauzi",    "phone": "+6281234567003"},
    {"name": "Dewi Lestari",   "phone": "+6281234567004"},
    {"name": "Rudi Hartono",   "phone": "+6281234567005"},
    # Repeat these to simulate returning customers during testing
    {"name": "Budi Santoso",   "phone": "+6281234567001"},
    {"name": "Siti Rahayu",    "phone": "+6281234567002"},
]

# ─── HELPERS ──────────────────────────────────────────────────────────────────

def calc_prep_time(items):
    """
    Mirrors the JS calcPrepTime() in app.html.
    Uses prep_time_minutes from master_menu (fetched per item).
    """
    if not items:
        return 15
    prep_times = [i.get('prep_time_minutes', 10) for i in items]
    total_qty  = sum(i.get('quantity', 1) for i in items)
    max_prep   = max(prep_times)
    return max_prep + (total_qty // 4) * 2


def get_random_menu_items(count=2):
    """Fetches active items from master_menu, returns formatted items + total."""
    resp  = client.table('master_menu').select('*').eq('stock_status', 'ACTIVE').execute()
    items = resp.data

    if not items:
        print("❌ No active items in master_menu. Add some first.")
        return [], 0

    selected = random.sample(items, min(count, len(items)))
    formatted = []
    total = 0

    for item in selected:
        qty = random.randint(1, 3)
        total += item['base_price'] * qty
        formatted.append({
            "name":              item['name'],
            "price":             item['base_price'],
            "quantity":          qty,
            "station":           item.get('station', 'General'),       # NEW: for station grouping on KDS
            "prep_time_minutes": item.get('prep_time_minutes', 10)     # NEW: used to calc estimated_prep_minutes
        })

    return formatted, total


def create_order(source, items, total, customer=None):
    """Inserts a simulated order with all new schema fields."""
    internal_id      = f"{source}-{random.randint(1000, 9999)}"
    # platform_order_id simulates the ID that GrabFood/GoFood/Shopee would send in the webhook
    platform_order_id = f"{source.lower()}-real-{random.randint(100000, 999999)}"

    status = 'PREPARING' if source == 'WALKIN' else 'PENDING'
    prep_mins = calc_prep_time(items) if source != 'WALKIN' else calc_prep_time(items)

    print(f"\n⏳ Creating Order {internal_id}...")
    print(f"   Source        : {source}")
    print(f"   Platform Ref  : {platform_order_id}")
    print(f"   Customer      : {customer['name'] if customer else 'Walk-in'}")
    print(f"   Items         : {len(items)} item(s) | Qty: {sum(i['quantity'] for i in items)}")
    print(f"   Est. Prep     : {prep_mins} min")
    print(f"   Total         : Rp {total:,}")

    # Strip prep_time_minutes from items before saving (it's not in the order schema, just used locally)
    items_for_db = [{k: v for k, v in i.items() if k != 'prep_time_minutes'} for i in items]

    data = {
        "id":                     internal_id,
        "source":                 source,
        "items":                  items_for_db,
        "total_amount":           total,
        "status":                 status,
        "notes":                  f"Simulated order @ {time.strftime('%H:%M:%S')}",
        "estimated_prep_minutes": prep_mins,            # NEW: powers KDS prep bar
        "platform_order_id":      platform_order_id,    # NEW: needed to call platform accept/reject APIs
        "customer_name":          customer['name']  if customer else None,  # NEW: shown on KDS card
        "customer_phone":         customer['phone'] if customer else None,  # NEW: repeat customer detection
        "service_type":           "delivery",                               # required by schema_v5
    }

    if source == 'WALKIN':
        data['accepted_at'] = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())

    try:
        client.table('orders').insert(data).execute()
        print(f"✅ SUCCESS → Order {internal_id} live in system.")
        print(f"   📟 KDS should display this card now.")
        if source != 'WALKIN':
            print(f"   💬 POS should show the acceptance modal with 90s timer.")
        return internal_id
    except Exception as e:
        print(f"❌ FAILED: {e}")
        return None


# ─── SIMULATION MODES ─────────────────────────────────────────────────────────

def simulate_walkin():
    print("\n" + "═"*45)
    print("🚶 MODE: Walk-in Customer")
    print("═"*45)
    items, total = get_random_menu_items(random.randint(1, 3))
    if items:
        create_order('WALKIN', items, total, customer=None)
        print("   ↳ Goes straight to PREPARING on KDS.")

def simulate_platform(platform_name):
    print("\n" + "═"*45)
    print(f"📱 MODE: {platform_name}")
    print("═"*45)
    items, total = get_random_menu_items(random.randint(1, 4))
    customer     = random.choice(CUSTOMER_POOL)
    if items:
        create_order(platform_name, items, total, customer=customer)
        print(f"   ↳ POS should pop the Accept modal (90s timer starts).")
        print(f"   ↳ KDS shows PENDING card until accepted.")

def simulate_repeat_customer():
    """Sends 3 orders from the same customer to test the repeat badge on KDS."""
    print("\n" + "═"*45)
    print("🔄 MODE: Repeat Customer Test (3 orders, same phone)")
    print("═"*45)
    customer = {"name": "Budi Santoso", "phone": "+6281234567001"}
    for i in range(3):
        items, total = get_random_menu_items(1)
        platform     = random.choice(['GRAB', 'GOFOOD', 'SHOPEE'])
        print(f"\n[Order {i+1}/3]")
        create_order(platform, items, total, customer=customer)
        if i < 2:
            print("   Waiting 2s before next order...")
            time.sleep(2)

# ─── MAIN ─────────────────────────────────────────────────────────────────────

if __name__ == "__main__":
    print("🚀 Fake Order Simulator — Tier 1 & 2 Feature Test")
    print("   Tests: prep time bar, station badges, repeat customer, acceptance timer")

    while True:
        print("\n┌─────────────────────────────────┐")
        print("│  1. Walk-in Customer             │")
        print("│  2. GrabFood Order               │")
        print("│  3. GoFood Order                 │")
        print("│  4. ShopeeFood Order             │")
        print("│  5. Test Repeat Customer (KDS)   │")
        print("│  6. Exit                         │")
        print("└─────────────────────────────────┘")

        choice = input("Choice (1-6): ").strip()

        if   choice == '1': simulate_walkin()
        elif choice == '2': simulate_platform('GRAB')
        elif choice == '3': simulate_platform('GOFOOD')
        elif choice == '4': simulate_platform('SHOPEE')
        elif choice == '5': simulate_repeat_customer()
        elif choice == '6': print("Goodbye."); break
        else:               print("Invalid choice.")

        input("\nPress Enter to continue...")
