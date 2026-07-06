import requests
import json

# ==========================================
# CONFIGURATION
# ==========================================
WEBHOOK_URL = "https://zjjpliikccxyvdlvsueu.supabase.co/functions/v1/hello-world"

def get_items():
    """Helper to add items"""
    items = []
    print("\n--- Adding Items (Type 'done' to finish) ---")
    while True:
        name = input("Menu Name: ")
        if name.lower() == 'done':
            break
        
        try:
            qty = int(input("Quantity: "))
            price = int(input("Price: "))
            note = input("Item Note (optional): ")
            
            item = {"name": name, "quantity": qty, "price": price}
            if note.strip(): item["note"] = note
            items.append(item)
            print(f"-> Added: {qty}x {name}")
        except ValueError:
            print("⚠️  Invalid number. Skipping.")
    return items

# ==========================================
# MAIN LOOP
# ==========================================
print("🚀 Sidoarjo Order Simulator (GoFood + Grab)")
print(f"Sending to: {WEBHOOK_URL}")
print("-------------------------------------------")

while True:
    print("\n🆕 New Order Setup")
    
    # 1. Select Source
    print("Select Platform Source:")
    print("1. GoFood (Green)")
    print("2. GrabFood (Blue)")
    print("3. ShopeeFood (Orange)")
    print("4. Walk-in (Grey)")
    
    source_choice = input("Enter choice (1-4): ").strip()
    source_map = {
        "1": "GOFOOD",
        "2": "GRAB",
        "3": "SHOPEE",
        "4": "WALKIN"
    }
    source = source_map.get(source_choice, "GOFOOD")

    # 2. Get Order ID
    order_id = input("Order ID (e.g., GRAB-001): ").strip()
    if not order_id:
        print("❌ Order ID required.")
        continue

    # 3. Get Items
    items = get_items()
    if len(items) == 0:
        print("⚠️  No items. Cancelling.")
        continue

    # 4. Get Note
    general_note = input("General Customer Note (optional): ").strip()

    # 5. Calculate Total
    total_amount = sum(item['price'] * item['quantity'] for item in items)

    # 6. Construct Payload
    payload = {
        "order_id": order_id,
        "source": source,      # <--- NEW: Includes the source
        "items": items,
        "total_amount": total_amount,
        "notes": general_note
    }

    # 7. Send
    print(f"\n⏳ Sending Order {order_id} ({source})...")
    print(f"   Total: Rp {total_amount:,}")
    
    try:
        response = requests.post(WEBHOOK_URL, json=payload)
        if response.status_code == 200:
            print(f"✅ SUCCESS! Order sent to kitchen.")
        else:
            print(f"❌ FAILED! Status: {response.status_code}")
            print(f"   Response: {response.text}")
    except Exception as e:
        print(f"❌ ERROR: {e}")

    # 8. Loop
    another = input("\n➕ Add another order? (y/n): ").strip().lower()
    if another != 'y':
        print("Exiting. Goodbye!")
        break