# Restaurant WhatsApp Ordering Bot (Baileys + OpenAI + Live Dashboard)

A full-stack WhatsApp Ordering Bot built by **Abdul Dev** ([abduldev.tech](https://abduldev.tech)) using:
- **Baileys (`@whiskeysockets/baileys` v7)** with **interactive `nativeFlow` buttons** (`quick_reply` + `single_select` menu list) and automatic text fallback for older WhatsApp clients.
- **OpenAI API** (`OPENAI_API_KEY`) for natural-language ordering in English & Roman Urdu.
- **PostgreSQL (`DATABASE_URL`)** for persistent production storage on Render / Neon / Supabase — with **automatic SQLite (`sql.js`) fallback** locally when `DATABASE_URL` is blank.
- **Persistent WhatsApp Auth State** stored directly inside the database (`wa_auth_state` table) so Render redeploys keep WhatsApp paired!
- **Full-Width Owner Orders Dashboard** (`public/index.html`) with live Server-Sent Events (SSE), KPI cards, status cycling (`New` → `Preparing` → `Delivered`), WhatsApp QR scanner modal, and live Menu Manager.

---

## Local Setup
1. Install dependencies:
   ```bash
   npm install
   ```
2. Copy `.env.example` to `.env` and add your `OPENAI_API_KEY` (leave `DATABASE_URL` blank to auto-use local SQLite):
   ```bash
   cp .env.example .env
   ```
3. Start the server:
   ```bash
   npm start
   ```
4. Open `http://localhost:3000`, click **WhatsApp QR**, scan the QR from **WhatsApp → Linked Devices → Link a Device**, then send `hi` or `menu` to your paired WhatsApp number!

---

## Deploy on Render (Web Service)
1. Push this repo to GitHub (never commit `.env`).
2. Create a **Render PostgreSQL** database (optional, strongly recommended so orders & WhatsApp login survive redeploys) and copy its **Internal/External Database URL**.
3. On Render, choose **New → Web Service** (Node runtime):
   - **Repository:** `abdul-0987654321/Restaurant-WhatsApp-Ordering`
   - **Branch:** `main`
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
4. Add Environment Variables (see `.env.example`):
   - `OPENAI_API_KEY` = your real OpenAI key
   - `OPENAI_MODEL` = `gpt-4o-mini`
   - `DATABASE_URL` = your Render PostgreSQL URL
   - `BUSINESS_NAME` = `Harbor Grill • London`
   - `OWNER_DASHBOARD_PASSWORD` = *(optional password to lock dashboard)*
   - `OWNER_WHATSAPP_NUMBER` = *(optional — simple owner number with country code, e.g. `447700900123`; auto-converted to `@s.whatsapp.net` for instant order alerts)*
5. Open your Render URL → click **WhatsApp QR** → scan once!

---

## Environment Variables
All keys and settings live cleanly in environment variables — see [`.env.example`](.env.example).

## Author
**Abdul Dev** — [abduldev.tech](https://abduldev.tech)
