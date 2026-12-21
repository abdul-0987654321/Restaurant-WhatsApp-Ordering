import dotenv from "dotenv";

dotenv.config();

function parseBool(value, defaultValue = false) {
  if (value === undefined || value === null || value === "") return defaultValue;
  return ["1", "true", "yes", "on"].includes(String(value).trim().toLowerCase());
}

function normalizeWhatsappJid(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  if (raw.includes("@")) return raw;
  const digits = raw.replace(/\D/g, "");
  return digits ? `${digits}@s.whatsapp.net` : "";
}

export const config = {
  port: Number(process.env.PORT) || 3000,
  nodeEnv: process.env.NODE_ENV || "development",
  businessName: process.env.BUSINESS_NAME || "Harbor Grill • London",
  currency: process.env.BUSINESS_CURRENCY || "USD",
  currencySymbol: process.env.CURRENCY_SYMBOL || "$",
  estimatedTime: process.env.ESTIMATED_TIME || "25–30 mins",

  openaiApiKey: (process.env.OPENAI_API_KEY || "").trim(),
  openaiModel: (process.env.OPENAI_MODEL || "gpt-4o-mini").trim(),

  databaseUrl: (process.env.DATABASE_URL || "").trim(),
  sqlitePath: (process.env.SQLITE_PATH || "./data/ordering.sqlite").trim(),

  waAutoConnect: parseBool(process.env.WA_AUTO_CONNECT, true),
  waInteractiveMode: parseBool(process.env.WA_INTERACTIVE_MODE, true),
  ownerWhatsappJid: normalizeWhatsappJid(process.env.OWNER_WHATSAPP_NUMBER || process.env.OWNER_WHATSAPP_JID),

  dashboardPassword: (process.env.OWNER_DASHBOARD_PASSWORD || "").trim(),
  seedDemoData: parseBool(process.env.SEED_DEMO_DATA, false)
};
