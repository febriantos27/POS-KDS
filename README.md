# POS + Kitchen Display System (KDS)

A lightweight, cloud-native Point of Sale (POS) and Kitchen Display System (KDS) designed for restaurants, cafés, and food businesses.

Built using vanilla HTML, JavaScript, Bootstrap, Supabase, and Netlify Functions, the system provides real-time order synchronization, kitchen workflow management, delivery platform integration, and automated business reporting.

---

## Features

### Point of Sale (POS)

- Modern touch-friendly interface
- Product catalog
- Shopping cart management
- Order creation
- Pending order queue
- Acceptance countdown timer
- PIN-based staff login
- Sales dashboard
- Daily sales statistics
- Real-time synchronization with KDS

---

### Kitchen Display System (KDS)

- Live order updates
- Kitchen order cards
- Preparation status tracking
- Preparation progress bar
- ETA indicator
- Order priority visualization
- Station assignment badges
- Customer notes
- Repeat customer indicator
- Platform-specific order coloring
- Ready / Preparing / Pending workflow

---

### Online Delivery Integration

Designed to integrate with multiple delivery platforms.

Current architecture supports:

- GoFood
- GrabFood
- ShopeeFood
- Walk-in orders

Incoming webhooks can automatically create POS/KDS orders.

---

### Real-time Database

Powered by Supabase.

Features include:

- Real-time order synchronization
- Shared POS/KDS database
- Live status updates
- Inventory-ready architecture
- Cloud storage

---

### Backend Functions

Using Netlify Functions for serverless processing.

Included functions:

- Webhook receiver
- Platform bridge
- Nightly summary generator

---

### Automated Reports

Nightly scheduled function can generate:

- Daily sales summary
- Order statistics
- Revenue report

Designed to send reports via email.

---

## Technology Stack

Frontend

- HTML5
- Vanilla JavaScript
- Bootstrap 5

Backend

- Netlify Functions
- JavaScript

Database

- Supabase

Deployment

- Netlify

---

## Project Structure

```
.
├── app.html                 # POS application
├── index.html               # Kitchen Display System
├── platform-bridge.js
├── webhook-receiver.js
├── nightly-summary.js
├── fake_orders.py
├── simulate_gofood.py
├── supabase.min.js
├── netlify.toml
└── webhook-testing-playbook.md
```

---

## Environment Variables

Configure the following variables inside Netlify.

### Supabase

```
SUPABASE_URL
SUPABASE_SERVICE_KEY
```

### Delivery Platforms

```
GRAB_CLIENT_ID
GRAB_CLIENT_SECRET
GRAB_WEBHOOK_SECRET

GOFOOD_CLIENT_ID
GOFOOD_CLIENT_SECRET

SHOPEE_PARTNER_ID
SHOPEE_PARTNER_KEY
```

### Email

```
RESEND_API_KEY
RESEND_FROM_EMAIL
```

---

## Deployment

1. Create a Supabase project.
2. Configure database tables.
3. Add all required environment variables.
4. Deploy to Netlify.
5. Configure webhook endpoints from each delivery platform.
6. Open:

```
/app.html
```

for POS

and

```
/index.html
```

for Kitchen Display System.

---

## Planned Improvements

- Inventory management
- Recipe costing
- Stock deduction
- Customer loyalty program
- QR ordering
- Multi-store support
- Employee attendance
- Kitchen analytics
- Printer integration
- Payment gateway integration
- Offline-first mode
- PWA support
- AI sales forecasting
- AI demand prediction

---

## Screens Included

- POS Interface
- Kitchen Display
- Pending Order Queue
- Sales Dashboard
- Staff Login
- Order Tracking

---

## Target Businesses

Suitable for:

- Coffee Shops
- Restaurants
- Cloud Kitchens
- Bubble Tea Stores
- Fast Food
- Bakery
- Dessert Shops
- Small Restaurant Chains

---

## License

This project is intended as a demonstration of a modern restaurant management system. Feel free to fork, customize, and extend for your own business needs.
