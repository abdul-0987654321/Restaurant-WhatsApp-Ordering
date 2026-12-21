import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { config } from "./src/config.js";
import {
  initDb,
  getDbInfo,
  listOrders,
  getStats,
  updateOrderStatus,
  deleteOrder,
  listMenuItems,
  saveMenuItem,
  deleteMenuItem,
  closeDb
} from "./src/db.js";
import { isOpenAiConfigured } from "./src/openai.js";
import { invalidateMenuCache } from "./src/bot.js";
import {
  startWhatsApp,
  getWhatsAppStatus,
  logoutWhatsApp,
  stopWhatsApp
} from "./src/whatsapp.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use(express.json({ limit: "1mb" }));

/* -------------------- Optional Dashboard Auth -------------------- */
const activeTokens = new Set();

function requireAuth(req, res, next) {
  if (!config.dashboardPassword) return next();
  const header = req.headers.authorization || "";
  const bearer = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  const queryToken = typeof req.query.token === "string" ? req.query.token : "";
  const token = bearer || queryToken;
  if (token && activeTokens.has(token)) return next();
  return res.status(401).json({ error: "Authentication required" });
}

app.post("/api/auth/login", (req, res) => {
  if (!config.dashboardPassword) return res.json({ token: "" });
  const supplied = String(req.body?.password || "");
  if (supplied !== config.dashboardPassword) {
    return res.status(401).json({ error: "Invalid dashboard password" });
  }
  const token = crypto.randomBytes(24).toString("hex");
  activeTokens.add(token);
  return res.json({ token });
});

/* -------------------- SSE Live Broadcast -------------------- */
const sseClients = new Set();

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try { res.write(payload); } catch { sseClients.delete(res); }
  }
}

/* -------------------- Health (Public for Render) -------------------- */
app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    db: getDbInfo().type,
    whatsapp: getWhatsAppStatus().status,
    openaiConfigured: isOpenAiConfigured()
  });
});

/* -------------------- Protected API Routes -------------------- */
app.get("/api/config", requireAuth, (_req, res) => {
  res.json({
    businessName: config.businessName,
    currency: config.currency,
    currencySymbol: config.currencySymbol,
    estimatedTime: config.estimatedTime,
    interactiveMode: config.waInteractiveMode,
    openaiConfigured: isOpenAiConfigured(),
    openaiModel: config.openaiModel,
    db: getDbInfo(),
    authRequired: Boolean(config.dashboardPassword)
  });
});

app.get("/api/events", requireAuth, (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();
  res.write(": connected\n\n");
  sseClients.add(res);

  const heartbeat = setInterval(() => {
    try { res.write(": ping\n\n"); } catch {}
  }, 25000);

  req.on("close", () => {
    clearInterval(heartbeat);
    sseClients.delete(res);
  });
});

/* Orders */
app.get("/api/orders", requireAuth, async (_req, res) => {
  const [orders, stats] = await Promise.all([listOrders(200), getStats()]);
  res.json({ orders, stats });
});

app.patch("/api/orders/:id/status", requireAuth, async (req, res) => {
  try {
    const orderId = decodeURIComponent(req.params.id);
    const { status } = req.body || {};
    const updated = await updateOrderStatus(orderId, status);
    if (!updated) return res.status(404).json({ error: "Order not found" });
    const stats = await getStats();
    broadcast("order:updated", { order: updated, stats });
    return res.json({ order: updated, stats });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

app.delete("/api/orders/:id", requireAuth, async (req, res) => {
  const orderId = decodeURIComponent(req.params.id);
  await deleteOrder(orderId);
  const stats = await getStats();
  broadcast("order:deleted", { orderId, stats });
  res.json({ ok: true, stats });
});

/* Menu */
app.get("/api/menu", requireAuth, async (req, res) => {
  const includeUnavailable = req.query.all === "true";
  const items = await listMenuItems({ includeUnavailable });
  res.json({ items });
});

app.post("/api/menu", requireAuth, async (req, res) => {
  try {
    const { id, name, description, price, category, available } = req.body || {};
    if (!name || Number.isNaN(Number(price)) || Number(price) <= 0) {
      return res.status(400).json({ error: "Valid name and positive price required" });
    }
    const saved = await saveMenuItem({ id, name, description, price, category, available });
    invalidateMenuCache();
    return res.json({ item: saved });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

app.delete("/api/menu/:id", requireAuth, async (req, res) => {
  await deleteMenuItem(req.params.id);
  invalidateMenuCache();
  res.json({ ok: true });
});

/* WhatsApp (Baileys) Controls */
app.get("/api/whatsapp/status", requireAuth, (_req, res) => {
  res.json(getWhatsAppStatus());
});

app.post("/api/whatsapp/reconnect", requireAuth, async (_req, res) => {
  startWhatsApp({
    onStatus: (waStatus) => broadcast("whatsapp:status", waStatus),
    onOrderCreated: async (order) => {
      const stats = await getStats();
      broadcast("order:created", { order, stats });
    }
  }).catch(() => {});
  res.json({ ok: true });
});

app.post("/api/whatsapp/logout", requireAuth, async (_req, res) => {
  await logoutWhatsApp();
  res.json({ ok: true });
});

/* Static Frontend */
app.use(express.static(path.join(__dirname, "public")));
app.get(/.*/, (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

/* -------------------- Boot -------------------- */
async function main() {
  const dbInfo = await initDb();
  console.log(`[DB] Connected (${dbInfo.type}${dbInfo.persistentAcrossRedeploys ? ", persistent" : ", local file"})`);
  console.log(`[OpenAI] ${isOpenAiConfigured() ? `Configured (${config.openaiModel})` : "Not configured — set OPENAI_API_KEY in .env"}`);

  app.listen(config.port, () => {
    console.log(`[Server] Listening on http://localhost:${config.port}`);
  });

  if (config.waAutoConnect) {
    startWhatsApp({
      onStatus: (waStatus) => broadcast("whatsapp:status", waStatus),
      onOrderCreated: async (order) => {
        const stats = await getStats();
        broadcast("order:created", { order, stats });
      }
    }).catch(err => console.error("[WhatsApp] boot error:", err));
  }
}

process.on("SIGINT", async () => {
  stopWhatsApp();
  await closeDb();
  process.exit(0);
});

process.on("SIGTERM", async () => {
  stopWhatsApp();
  await closeDb();
  process.exit(0);
});

main().catch(err => {
  console.error("[Fatal] Server failed to start:", err);
  process.exit(1);
});
