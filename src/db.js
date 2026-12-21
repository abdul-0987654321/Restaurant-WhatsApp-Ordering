import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import initSqlJs from "sql.js";
import { config } from "./config.js";

const { Pool } = pg;

const DEFAULT_MENU = [
  { id: "burger", name: "Classic Smash Burger", description: "Double patty, aged cheddar, house sauce", price: 12, category: "Burgers", available: true },
  { id: "wrap", name: "Crispy Chicken Wrap", description: "Crunchy fillet, slaw, smoky mayo", price: 10, category: "Wraps", available: true },
  { id: "fries", name: "Loaded Fries", description: "Melted cheese, chives, garlic aioli", price: 7, category: "Sides", available: true },
  { id: "matcha", name: "Iced Matcha Latte", description: "Ceremonial matcha, cold oat milk", price: 5, category: "Drinks", available: true }
];

const DEMO_ORDERS = [
  { id: "#ORD-101", seq: 101, customer_name: "Sarah Khan", customer_jid: "", address: "8 Camden High St", items_text: "1× Classic Smash Burger, 1× Loaded Fries", items_json: JSON.stringify([{ id: "burger", name: "Classic Smash Burger", qty: 1, price: 12 }, { id: "fries", name: "Loaded Fries", qty: 1, price: 7 }]), order_type: "Delivery", total: 19, status: "Delivered", minutesAgo: 18 },
  { id: "#ORD-102", seq: 102, customer_name: "Daniel Brooks", customer_jid: "", address: "Counter pickup", items_text: "2× Crispy Chicken Wrap, 1× Iced Matcha Latte", items_json: JSON.stringify([{ id: "wrap", name: "Crispy Chicken Wrap", qty: 2, price: 10 }, { id: "matcha", name: "Iced Matcha Latte", qty: 1, price: 5 }]), order_type: "Pickup", total: 25, status: "Preparing", minutesAgo: 11 },
  { id: "#ORD-103", seq: 103, customer_name: "Maya Al-Mansoor", customer_jid: "", address: "22 Canary Wharf", items_text: "1× Classic Smash Burger, 2× Iced Matcha Latte", items_json: JSON.stringify([{ id: "burger", name: "Classic Smash Burger", qty: 1, price: 12 }, { id: "matcha", name: "Iced Matcha Latte", qty: 2, price: 5 }]), order_type: "Delivery", total: 22, status: "New", minutesAgo: 4 }
];

let mode = "sqlite"; // 'postgres' | 'sqlite'
let pgPool = null;
let sqlDb = null;
let sqliteFilePath = "";
let sqliteSaveTimer = null;

function persistSqliteImmediate() {
  if (mode !== "sqlite" || !sqlDb) return;
  const dir = path.dirname(sqliteFilePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const data = sqlDb.export();
  const tmpPath = `${sqliteFilePath}.tmp`;
  fs.writeFileSync(tmpPath, Buffer.from(data));
  fs.renameSync(tmpPath, sqliteFilePath);
}

function persistSqlite() {
  if (mode !== "sqlite" || !sqlDb) return;
  if (sqliteSaveTimer) clearTimeout(sqliteSaveTimer);
  sqliteSaveTimer = setTimeout(() => {
    sqliteSaveTimer = null;
    persistSqliteImmediate();
  }, 60);
}

function sqliteAll(query, params = []) {
  const stmt = sqlDb.prepare(query);
  stmt.bind(params);
  const rows = [];
  while (stmt.step()) rows.push(stmt.getAsObject());
  stmt.free();
  return rows;
}

function sqliteGet(query, params = []) {
  return sqliteAll(query, params)[0] || null;
}

function sqliteRun(query, params = []) {
  sqlDb.run(query, params);
  persistSqlite();
}

function normalizeOrderRow(row) {
  if (!row) return null;
  let items = [];
  try {
    items = typeof row.items_json === "string" ? JSON.parse(row.items_json) : (row.items_json || []);
  } catch {
    items = [];
  }
  return {
    id: row.id,
    seq: Number(row.seq),
    customerName: row.customer_name,
    customerJid: row.customer_jid || "",
    address: row.address || "",
    itemsText: row.items_text,
    items,
    orderType: row.order_type,
    total: Number(row.total),
    status: row.status,
    notes: row.notes || "",
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at)
  };
}

function normalizeMenuRow(row) {
  return {
    id: row.id,
    name: row.name,
    description: row.description || "",
    price: Number(row.price),
    category: row.category || "Main",
    available: Boolean(row.available)
  };
}

export async function initDb() {
  if (config.databaseUrl) {
    let parsedHost = "";
    try {
      const u = new URL(config.databaseUrl);
      parsedHost = u.hostname;
      if (!["postgres:", "postgresql:"].includes(u.protocol)) {
        throw new Error(`Unsupported DATABASE_URL protocol "${u.protocol}" (expected postgresql://)`);
      }
    } catch (err) {
      throw new Error(
        `Invalid DATABASE_URL (${err.message}). Paste the exact PostgreSQL URI from Render/Supabase/Neon. If your DB password contains special characters like @, #, :, /, or ?, URL-encode them (e.g. @ -> %40).`
      );
    }

    mode = "postgres";
    const needsSsl = !parsedHost.includes("localhost") && !parsedHost.includes("127.0.0.1");
    pgPool = new Pool({
      connectionString: config.databaseUrl,
      ssl: needsSsl ? { rejectUnauthorized: false } : false,
      max: 10,
      min: 1,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 8000,
      keepAlive: true
    });

    try {
      await pgPool.query("SELECT 1");
    } catch (err) {
      const hint = err?.code === "ENOTFOUND"
        ? `DNS lookup failed for hostname "${err.hostname || parsedHost}". Common fix: if your DATABASE_URL password contains "@" (for example "...@base..."), replace "@" in the password with "%40" — or verify the full DATABASE_URL copied from Render/Supabase/Neon (or leave DATABASE_URL blank to use SQLite).`
        : err.message;
      throw new Error(`PostgreSQL connection failed: ${hint}`);
    }

    await pgPool.query(`
      CREATE TABLE IF NOT EXISTS menu_items (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT DEFAULT '',
        price NUMERIC(10, 2) NOT NULL,
        category TEXT DEFAULT 'Main',
        available BOOLEAN DEFAULT TRUE,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY,
        seq SERIAL UNIQUE,
        customer_name TEXT NOT NULL,
        customer_jid TEXT DEFAULT '',
        address TEXT DEFAULT '',
        items_text TEXT NOT NULL,
        items_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        order_type TEXT NOT NULL DEFAULT 'Delivery',
        total NUMERIC(10, 2) NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'New',
        notes TEXT DEFAULT '',
        created_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS chat_sessions (
        jid TEXT PRIMARY KEY,
        state_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS chat_messages (
        id SERIAL PRIMARY KEY,
        jid TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS wa_auth_state (
        auth_key TEXT PRIMARY KEY,
        auth_value TEXT NOT NULL,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
  } else {
    mode = "sqlite";
    sqliteFilePath = path.resolve(config.sqlitePath);
    const SQL = await initSqlJs();
    if (fs.existsSync(sqliteFilePath)) {
      const fileBuffer = fs.readFileSync(sqliteFilePath);
      sqlDb = new SQL.Database(fileBuffer);
    } else {
      sqlDb = new SQL.Database();
    }

    sqlDb.run(`
      CREATE TABLE IF NOT EXISTS menu_items (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT DEFAULT '',
        price REAL NOT NULL,
        category TEXT DEFAULT 'Main',
        available INTEGER DEFAULT 1,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY,
        seq INTEGER UNIQUE,
        customer_name TEXT NOT NULL,
        customer_jid TEXT DEFAULT '',
        address TEXT DEFAULT '',
        items_text TEXT NOT NULL,
        items_json TEXT NOT NULL DEFAULT '[]',
        order_type TEXT NOT NULL DEFAULT 'Delivery',
        total REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'New',
        notes TEXT DEFAULT '',
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS chat_sessions (
        jid TEXT PRIMARY KEY,
        state_json TEXT NOT NULL DEFAULT '{}',
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS chat_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        jid TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS wa_auth_state (
        auth_key TEXT PRIMARY KEY,
        auth_value TEXT NOT NULL,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
    `);
    persistSqlite();
  }

  await seedIfEmpty();
  return getDbInfo();
}

async function seedIfEmpty() {
  const existingMenu = await listMenuItems({ includeUnavailable: true });
  if (existingMenu.length === 0) {
    for (const item of DEFAULT_MENU) {
      await saveMenuItem(item);
    }
  }

  if (config.seedDemoData) {
    const existingOrders = await listOrders(1);
    if (existingOrders.length === 0) {
      for (const o of DEMO_ORDERS) {
        const createdAt = new Date(Date.now() - o.minutesAgo * 60_000).toISOString();
        if (mode === "postgres") {
          await pgPool.query(
            `INSERT INTO orders (id, seq, customer_name, customer_jid, address, items_text, items_json, order_type, total, status, notes, created_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,'',$11)
             ON CONFLICT (id) DO NOTHING`,
            [o.id, o.seq, o.customer_name, o.customer_jid, o.address, o.items_text, o.items_json, o.order_type, o.total, o.status, createdAt]
          );
        } else {
          sqliteRun(
            `INSERT OR IGNORE INTO orders (id, seq, customer_name, customer_jid, address, items_text, items_json, order_type, total, status, notes, created_at)
             VALUES (?,?,?,?,?,?,?,?,?,?,'',?)`,
            [o.id, o.seq, o.customer_name, o.customer_jid, o.address, o.items_text, o.items_json, o.order_type, o.total, o.status, createdAt]
          );
        }
      }
    }
  }
}

export function getDbInfo() {
  return {
    type: mode,
    persistentAcrossRedeploys: mode === "postgres"
  };
}

/* -------------------- Menu -------------------- */
export async function listMenuItems({ includeUnavailable = false } = {}) {
  if (mode === "postgres") {
    const q = includeUnavailable
      ? "SELECT * FROM menu_items ORDER BY category, name"
      : "SELECT * FROM menu_items WHERE available = TRUE ORDER BY category, name";
    const { rows } = await pgPool.query(q);
    return rows.map(normalizeMenuRow);
  }
  const q = includeUnavailable
    ? "SELECT * FROM menu_items ORDER BY category, name"
    : "SELECT * FROM menu_items WHERE available = 1 ORDER BY category, name";
  return sqliteAll(q).map(normalizeMenuRow);
}

export async function saveMenuItem(item) {
  const id = String(item.id || item.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, ""));
  const price = Number(item.price);
  const available = item.available !== false;
  const category = item.category || "Main";
  const description = item.description || "";

  if (mode === "postgres") {
    const { rows } = await pgPool.query(
      `INSERT INTO menu_items (id, name, description, price, category, available)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name,
         description = EXCLUDED.description,
         price = EXCLUDED.price,
         category = EXCLUDED.category,
         available = EXCLUDED.available
       RETURNING *`,
      [id, item.name, description, price, category, available]
    );
    return normalizeMenuRow(rows[0]);
  }

  sqliteRun(
    `INSERT INTO menu_items (id, name, description, price, category, available)
     VALUES (?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name,
       description = excluded.description,
       price = excluded.price,
       category = excluded.category,
       available = excluded.available`,
    [id, item.name, description, price, category, available ? 1 : 0]
  );
  return normalizeMenuRow(sqliteGet("SELECT * FROM menu_items WHERE id = ?", [id]));
}

export async function deleteMenuItem(id) {
  if (mode === "postgres") {
    await pgPool.query("DELETE FROM menu_items WHERE id = $1", [id]);
    return;
  }
  sqliteRun("DELETE FROM menu_items WHERE id = ?", [id]);
}

/* -------------------- Orders -------------------- */
export async function listOrders(limit = 100) {
  if (mode === "postgres") {
    const { rows } = await pgPool.query(
      "SELECT * FROM orders ORDER BY created_at DESC, seq DESC LIMIT $1",
      [limit]
    );
    return rows.map(normalizeOrderRow);
  }
  return sqliteAll(
    "SELECT * FROM orders ORDER BY datetime(created_at) DESC, seq DESC LIMIT ?",
    [limit]
  ).map(normalizeOrderRow);
}

async function getNextOrderSeq() {
  if (mode === "postgres") {
    const { rows } = await pgPool.query("SELECT COALESCE(MAX(seq), 100) AS max_seq FROM orders");
    return Math.max(100, Number(rows[0].max_seq)) + 1;
  }
  const row = sqliteGet("SELECT COALESCE(MAX(seq), 100) AS max_seq FROM orders");
  return Math.max(100, Number(row?.max_seq || 100)) + 1;
}

export async function createOrder({ customerName, customerJid = "", address = "", items = [], orderType = "Delivery", total = 0, notes = "" }) {
  const seq = await getNextOrderSeq();
  const id = `#ORD-${seq}`;
  const itemsText = items.map(i => `${i.qty}× ${i.name}`).join(", ");
  const itemsJson = JSON.stringify(items);
  const createdAt = new Date().toISOString();

  if (mode === "postgres") {
    const { rows } = await pgPool.query(
      `INSERT INTO orders (id, seq, customer_name, customer_jid, address, items_text, items_json, order_type, total, status, notes, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,'New',$10,$11)
       RETURNING *`,
      [id, seq, customerName, customerJid, address, itemsText, itemsJson, orderType, Number(total), notes, createdAt]
    );
    return normalizeOrderRow(rows[0]);
  }

  sqliteRun(
    `INSERT INTO orders (id, seq, customer_name, customer_jid, address, items_text, items_json, order_type, total, status, notes, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,'New',?,?)`,
    [id, seq, customerName, customerJid, address, itemsText, itemsJson, orderType, Number(total), notes, createdAt]
  );
  return normalizeOrderRow(sqliteGet("SELECT * FROM orders WHERE id = ?", [id]));
}

export async function updateOrderStatus(orderId, status) {
  const valid = ["New", "Preparing", "Delivered"];
  if (!valid.includes(status)) throw new Error(`Invalid status: ${status}`);

  if (mode === "postgres") {
    const { rows } = await pgPool.query(
      "UPDATE orders SET status = $1 WHERE id = $2 RETURNING *",
      [status, orderId]
    );
    return normalizeOrderRow(rows[0]);
  }
  sqliteRun("UPDATE orders SET status = ? WHERE id = ?", [status, orderId]);
  return normalizeOrderRow(sqliteGet("SELECT * FROM orders WHERE id = ?", [orderId]));
}

export async function deleteOrder(orderId) {
  if (mode === "postgres") {
    await pgPool.query("DELETE FROM orders WHERE id = $1", [orderId]);
    return;
  }
  sqliteRun("DELETE FROM orders WHERE id = ?", [orderId]);
}

export async function getStats() {
  const orders = await listOrders(500);
  const totalOrders = orders.length;
  const totalRevenue = orders.reduce((sum, o) => sum + Number(o.total || 0), 0);
  const pendingOrders = orders.filter(o => o.status !== "Delivered").length;
  const deliveredOrders = orders.filter(o => o.status === "Delivered").length;
  return {
    totalOrders,
    totalRevenue: Number(totalRevenue.toFixed(2)),
    pendingOrders,
    deliveredOrders
  };
}

/* -------------------- Sessions & Messages -------------------- */
export async function getSession(jid) {
  if (mode === "postgres") {
    const { rows } = await pgPool.query("SELECT state_json FROM chat_sessions WHERE jid = $1", [jid]);
    return rows[0]?.state_json || null;
  }
  const row = sqliteGet("SELECT state_json FROM chat_sessions WHERE jid = ?", [jid]);
  if (!row) return null;
  try {
    return JSON.parse(row.state_json);
  } catch {
    return null;
  }
}

export async function saveSession(jid, session) {
  const json = JSON.stringify(session);
  const now = new Date().toISOString();
  if (mode === "postgres") {
    await pgPool.query(
      `INSERT INTO chat_sessions (jid, state_json, updated_at)
       VALUES ($1,$2::jsonb,$3)
       ON CONFLICT (jid) DO UPDATE SET state_json = EXCLUDED.state_json, updated_at = EXCLUDED.updated_at`,
      [jid, json, now]
    );
    return;
  }
  sqliteRun(
    `INSERT INTO chat_sessions (jid, state_json, updated_at)
     VALUES (?,?,?)
     ON CONFLICT(jid) DO UPDATE SET state_json = excluded.state_json, updated_at = excluded.updated_at`,
    [jid, json, now]
  );
}

export async function appendMessage(jid, role, content) {
  const now = new Date().toISOString();
  if (mode === "postgres") {
    await pgPool.query(
      "INSERT INTO chat_messages (jid, role, content, created_at) VALUES ($1,$2,$3,$4)",
      [jid, role, content, now]
    );
    return;
  }
  sqliteRun(
    "INSERT INTO chat_messages (jid, role, content, created_at) VALUES (?,?,?,?)",
    [jid, role, content, now]
  );
}

export async function getRecentMessages(jid, limit = 12) {
  if (mode === "postgres") {
    const { rows } = await pgPool.query(
      "SELECT role, content, created_at FROM chat_messages WHERE jid = $1 ORDER BY id DESC LIMIT $2",
      [jid, limit]
    );
    return rows.reverse();
  }
  return sqliteAll(
    "SELECT role, content, created_at FROM chat_messages WHERE jid = ? ORDER BY id DESC LIMIT ?",
    [jid, limit]
  ).reverse();
}

/* -------------------- Persistent Baileys Auth State -------------------- */
export async function getAuthEntry(key) {
  if (mode === "postgres") {
    const { rows } = await pgPool.query("SELECT auth_value FROM wa_auth_state WHERE auth_key = $1", [key]);
    return rows[0]?.auth_value || null;
  }
  const row = sqliteGet("SELECT auth_value FROM wa_auth_state WHERE auth_key = ?", [key]);
  return row?.auth_value || null;
}

export async function setAuthEntry(key, value) {
  const now = new Date().toISOString();
  if (mode === "postgres") {
    await pgPool.query(
      `INSERT INTO wa_auth_state (auth_key, auth_value, updated_at)
       VALUES ($1,$2,$3)
       ON CONFLICT (auth_key) DO UPDATE SET auth_value = EXCLUDED.auth_value, updated_at = EXCLUDED.updated_at`,
      [key, value, now]
    );
    return;
  }
  sqliteRun(
    `INSERT INTO wa_auth_state (auth_key, auth_value, updated_at)
     VALUES (?,?,?)
     ON CONFLICT(auth_key) DO UPDATE SET auth_value = excluded.auth_value, updated_at = excluded.updated_at`,
    [key, value, now]
  );
}

export async function deleteAuthEntry(key) {
  if (mode === "postgres") {
    await pgPool.query("DELETE FROM wa_auth_state WHERE auth_key = $1", [key]);
    return;
  }
  sqliteRun("DELETE FROM wa_auth_state WHERE auth_key = ?", [key]);
}

export async function clearAuthState() {
  if (mode === "postgres") {
    await pgPool.query("DELETE FROM wa_auth_state");
    return;
  }
  sqliteRun("DELETE FROM wa_auth_state");
}

export async function closeDb() {
  if (sqliteSaveTimer) {
    clearTimeout(sqliteSaveTimer);
    sqliteSaveTimer = null;
  }
  if (pgPool) await pgPool.end();
  if (sqlDb) {
    persistSqliteImmediate();
    sqlDb.close();
  }
}
