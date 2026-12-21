import makeWASocket, {
  BufferJSON,
  DisconnectReason,
  fetchLatestBaileysVersion,
  generateWAMessageFromContent,
  initAuthCreds,
  jidNormalizedUser,
  proto
} from "@itsukichan/baileys";
import pino from "pino";
import QRCode from "qrcode";
import { config } from "./config.js";
import { getAuthEntry, setAuthEntry, deleteAuthEntry, clearAuthState } from "./db.js";
import { handleIncomingWhatsAppMessage } from "./bot.js";

const logger = pino({ level: "error" });

let sock = null;
let reconnectTimer = null;
let state = {
  status: "disconnected", // disconnected | connecting | qr | connected
  qrDataUrl: null,
  user: null,
  lastError: null
};
let listeners = {
  onStatus: () => {},
  onOrderCreated: async () => {}
};

function emitStatus(patch) {
  state = { ...state, ...patch };
  listeners.onStatus(getWhatsAppStatus());
}

export function getWhatsAppStatus() {
  return {
    status: state.status,
    qrDataUrl: state.qrDataUrl,
    user: state.user,
    lastError: state.lastError,
    interactiveMode: config.waInteractiveMode
  };
}

/**
 * Custom Baileys auth store backed by PostgreSQL or SQLite (`wa_auth_state` table)
 * WITH an in-memory write-through cache so Signal key reads take 0ms instead of
 * hitting remote Postgres 10-20x per WhatsApp message.
 */
async function useDatabaseAuthState() {
  const memCache = new Map(); // key -> parsed object | null (miss sentinel = not in map)

  const readData = async (key) => {
    if (memCache.has(key)) return memCache.get(key);
    const raw = await getAuthEntry(key);
    if (!raw) {
      memCache.set(key, null);
      return null;
    }
    try {
      const parsed = JSON.parse(raw, BufferJSON.reviver);
      memCache.set(key, parsed);
      return parsed;
    } catch {
      memCache.set(key, null);
      return null;
    }
  };

  const writeData = async (key, data) => {
    memCache.set(key, data);
    const raw = JSON.stringify(data, BufferJSON.replacer);
    await setAuthEntry(key, raw);
  };

  const removeData = async (key) => {
    memCache.set(key, null);
    await deleteAuthEntry(key);
  };

  const creds = (await readData("creds")) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          const missing = [];
          for (const id of ids) {
            const key = `${type}-${id}`;
            if (memCache.has(key)) {
              const cached = memCache.get(key);
              if (cached !== null) data[id] = cached;
            } else {
              missing.push(id);
            }
          }
          if (missing.length > 0) {
            await Promise.all(
              missing.map(async (id) => {
                const value = await readData(`${type}-${id}`);
                data[id] = value || undefined;
              })
            );
          }
          return data;
        },
        set: async (data) => {
          const tasks = [];
          for (const category of Object.keys(data)) {
            for (const id of Object.keys(data[category] || {})) {
              const value = data[category][id];
              const key = `${category}-${id}`;
              if (value) {
                memCache.set(key, value);
                // Persist asynchronously without stalling Signal message throughput
                tasks.push(setAuthEntry(key, JSON.stringify(value, BufferJSON.replacer)));
              } else {
                memCache.set(key, null);
                tasks.push(deleteAuthEntry(key));
              }
            }
          }
          // Flush DB writes in background — memCache already has latest state for instant reads
          Promise.all(tasks).catch(err => console.warn("[WhatsApp] auth persist warn:", err?.message || err));
        }
      }
    },
    saveCreds: async () => writeData("creds", creds)
  };
}

function unwrapMessage(message) {
  let m = message;
  while (m) {
    if (m.ephemeralMessage?.message) m = m.ephemeralMessage.message;
    else if (m.viewOnceMessage?.message) m = m.viewOnceMessage.message;
    else if (m.viewOnceMessageV2?.message) m = m.viewOnceMessageV2.message;
    else break;
  }
  return m;
}

function extractIncoming(msg) {
  const m = unwrapMessage(msg.message);
  if (!m) return { text: "", actionId: null };

  // @itsukichan/baileys interactiveButtons responses (single_select / native flow)
  if (m.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson) {
    try {
      const parsed = JSON.parse(m.interactiveResponseMessage.nativeFlowResponseMessage.paramsJson);
      return {
        actionId: typeof parsed?.id === "string" ? parsed.id : null,
        text: m.interactiveResponseMessage.body?.text || parsed?.title || ""
      };
    } catch {
      return {
        actionId: null,
        text: m.interactiveResponseMessage.body?.text || ""
      };
    }
  }

  // Quick reply / template button response
  if (m.templateButtonReplyMessage) {
    return {
      actionId: m.templateButtonReplyMessage.selectedId || null,
      text: m.templateButtonReplyMessage.selectedDisplayText || ""
    };
  }

  // Classic buttons response
  if (m.buttonsResponseMessage) {
    return {
      actionId: m.buttonsResponseMessage.selectedButtonId || null,
      text: m.buttonsResponseMessage.selectedDisplayText || ""
    };
  }

  // Classic list response
  if (m.listResponseMessage) {
    return {
      actionId: m.listResponseMessage.singleSelectReply?.selectedRowId || null,
      text: m.listResponseMessage.title || ""
    };
  }

  const text =
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    "";

  return { text: String(text).trim(), actionId: null };
}

function buildBizInteractiveNodes(flowName = "mixed") {
  return [
    {
      tag: "biz",
      attrs: {},
      content: [
        {
          tag: "interactive",
          attrs: { type: "native_flow", v: "1" },
          content: [
            {
              tag: "native_flow",
              attrs: { v: "9", name: flowName }
            }
          ]
        }
      ]
    }
  ];
}

async function sendInteractivePayload(targetJid, { header, body, footer, buttons }) {
  if (!sock) throw new Error("WhatsApp socket is not connected");

  const interactiveMsg = proto.Message.InteractiveMessage.create({
    header: header
      ? proto.Message.InteractiveMessage.Header.create({
          title: header,
          hasMediaAttachment: false
        })
      : undefined,
    body: proto.Message.InteractiveMessage.Body.create({
      text: body
    }),
    footer: footer
      ? proto.Message.InteractiveMessage.Footer.create({
          text: footer
        })
      : undefined,
    nativeFlowMessage: proto.Message.InteractiveMessage.NativeFlowMessage.create({
      buttons: buttons.map(b => ({
        name: b.name,
        buttonParamsJson: b.buttonParamsJson
      })),
      messageParamsJson: "",
      messageVersion: 1
    })
  });

  // Send interactiveMessage directly (no viewOnceMessage wrapper) so it renders
  // reliably on BOTH mobile apps AND WhatsApp Web / Desktop on laptop.
  const messageContent = proto.Message.fromObject({
    messageContextInfo: {
      deviceListMetadata: {},
      deviceListMetadataVersion: 2
    },
    interactiveMessage: interactiveMsg
  });

  const waMsg = generateWAMessageFromContent(targetJid, messageContent, {
    userJid: jidNormalizedUser(sock.user?.id || "")
  });

  await sock.relayMessage(targetJid, waMsg.message, {
    messageId: waMsg.key.id,
    additionalNodes: buildBizInteractiveNodes("mixed")
  });

  console.log(`[WhatsApp] Sent interactive (${buttons.map(b => b.name).join(", ")}) -> ${targetJid}`);
  return waMsg;
}

export async function startWhatsApp({ onStatus, onOrderCreated } = {}) {
  if (onStatus) listeners.onStatus = onStatus;
  if (onOrderCreated) listeners.onOrderCreated = onOrderCreated;

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  if (sock) {
    try { sock.end(undefined); } catch {}
    sock = null;
  }

  emitStatus({ status: "connecting", qrDataUrl: null, lastError: null });

  try {
    const { state: authState, saveCreds } = await useDatabaseAuthState();
    let version;
    try {
      const latest = await fetchLatestBaileysVersion();
      version = latest.version;
    } catch {
      version = undefined;
    }

    sock = makeWASocket({
      version,
      auth: authState,
      logger,
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => false,
      browser: ["Abdul Dev Ordering Bot", "Chrome", "1.0.0"]
    });

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        try {
          const qrDataUrl = await QRCode.toDataURL(qr, { width: 320, margin: 2 });
          emitStatus({ status: "qr", qrDataUrl, user: null, lastError: null });
          console.log("[WhatsApp] QR code ready — scan from Owner Dashboard -> WhatsApp QR.");
        } catch (err) {
          emitStatus({ status: "qr", qrDataUrl: null, lastError: "Failed to render QR code" });
        }
      }

      if (connection === "open") {
        emitStatus({
          status: "connected",
          qrDataUrl: null,
          user: { id: sock?.user?.id || "", name: sock?.user?.name || "Connected Bot" },
          lastError: null
        });
        console.log(`[WhatsApp] Connected as ${sock?.user?.name || sock?.user?.id}`);
      }

      if (connection === "close") {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const loggedOut = statusCode === DisconnectReason.loggedOut;
        console.log(`[WhatsApp] Connection closed (code: ${statusCode}, loggedOut: ${loggedOut})`);

        if (loggedOut) {
          await clearAuthState();
          emitStatus({
            status: "disconnected",
            qrDataUrl: null,
            user: null,
            lastError: "Logged out from phone. Click Reconnect / New QR to link again."
          });
        } else {
          emitStatus({
            status: "connecting",
            qrDataUrl: null,
            lastError: `Reconnecting after disconnect (code ${statusCode || "unknown"})...`
          });
          reconnectTimer = setTimeout(() => {
            startWhatsApp().catch(err => console.error("[WhatsApp] reconnect failed:", err));
          }, 3500);
        }
      }
    });

    sock.ev.on("messages.upsert", async ({ messages, type }) => {
      if (type !== "notify") return;

      for (const msg of messages) {
        try {
          if (!msg.message || msg.key.fromMe) continue;
          const jid = msg.key.remoteJid;
          if (!jid || jid.endsWith("@g.us") || jid === "status@broadcast" || jid.endsWith("@newsletter")) {
            continue;
          }

          const { text, actionId } = extractIncoming(msg);
          if (!text && !actionId) continue;

          console.log(`[WhatsApp] Incoming from ${jid}: ${actionId ? `btn=${actionId}` : text.slice(0, 60)}`);

          // Non-blocking blue ticks & typing indicator so reply starts immediately
          sock.readMessages([msg.key]).catch(() => {});
          sock.sendPresenceUpdate("composing", jid).catch(() => {});

          await handleIncomingWhatsAppMessage({
            jid,
            text,
            actionId,
            pushName: msg.pushName || "",
            sendMessage: (targetJid, content) => sock.sendMessage(targetJid, content),
            sendInteractive: (targetJid, payload) => sendInteractivePayload(targetJid, payload),
            onOrderCreated: async (order) => {
              await listeners.onOrderCreated(order);

              // Optional instant WhatsApp alert to Owner
              if (config.ownerWhatsappJid && sock) {
                const ownerMsg = [
                  `🔔 *New Order ${order.id}*`,
                  `Customer: ${order.customerName}`,
                  `Type: ${order.orderType}`,
                  order.orderType === "Delivery" ? `Address: ${order.address}` : "",
                  `Items: ${order.itemsText}`,
                  `Total: ${config.currencySymbol}${order.total}`
                ].filter(Boolean).join("\n");
                sock.sendMessage(config.ownerWhatsappJid, { text: ownerMsg }).catch(() => {});
              }
            }
          });

          sock.sendPresenceUpdate("paused", jid).catch(() => {});
        } catch (err) {
          console.error("[WhatsApp] message handler error:", err?.message || err);
        }
      }
    });
  } catch (err) {
    console.error("[WhatsApp] start error:", err?.message || err);
    emitStatus({
      status: "disconnected",
      qrDataUrl: null,
      user: null,
      lastError: err?.message || "Failed to initialize Baileys"
    });
  }
}

export async function logoutWhatsApp() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (sock) {
    try { await sock.logout(); } catch {}
    try { sock.end(undefined); } catch {}
    sock = null;
  }
  await clearAuthState();
  emitStatus({ status: "disconnected", qrDataUrl: null, user: null, lastError: null });
  // Immediately start a fresh session so a new QR appears in dashboard
  await startWhatsApp();
}

export function stopWhatsApp() {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  if (sock) {
    try { sock.end(undefined); } catch {}
    sock = null;
  }
}
