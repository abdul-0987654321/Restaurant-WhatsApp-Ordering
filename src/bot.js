import { config } from "./config.js";
import {
  listMenuItems,
  getSession,
  saveSession,
  appendMessage,
  getRecentMessages,
  createOrder
} from "./db.js";
import { analyzeCustomerMessage } from "./openai.js";

/* -------------------- In-Memory Caches for Sub-Second Replies -------------------- */
const MENU_TTL_MS = 60_000;
let menuCache = { items: null, expiresAt: 0 };
const sessionCache = new Map(); // jid -> session
const historyCache = new Map(); // jid -> [{ role, content }]

export function invalidateMenuCache() {
  menuCache = { items: null, expiresAt: 0 };
}

async function getCachedMenu() {
  if (menuCache.items && Date.now() < menuCache.expiresAt) {
    return menuCache.items;
  }
  const items = await listMenuItems({ includeUnavailable: false });
  menuCache = { items, expiresAt: Date.now() + MENU_TTL_MS };
  return items;
}

async function getCachedSession(jid) {
  if (sessionCache.has(jid)) return sessionCache.get(jid);
  const loaded = (await getSession(jid)) || defaultSession();
  sessionCache.set(jid, loaded);
  return loaded;
}

function persistSessionAsync(jid, session) {
  sessionCache.set(jid, session);
  saveSession(jid, session).catch(err => console.warn("[Bot] session persist warn:", err?.message || err));
}

function logMessageAsync(jid, role, content) {
  const list = historyCache.get(jid) || [];
  list.push({ role, content });
  if (list.length > 12) list.splice(0, list.length - 12);
  historyCache.set(jid, list);
  appendMessage(jid, role, content).catch(err => console.warn("[Bot] msg log warn:", err?.message || err));
}

async function getCachedHistory(jid, limit = 10) {
  if (historyCache.has(jid)) return historyCache.get(jid).slice(-limit);
  const rows = await getRecentMessages(jid, limit);
  historyCache.set(jid, rows);
  return rows;
}

function defaultSession() {
  return {
    stage: "welcome", // welcome | menu | awaiting_type | awaiting_details | awaiting_confirm
    cart: {}, // itemId -> qty
    orderType: null,
    customerName: "",
    address: "",
    notes: ""
  };
}

function money(val) {
  const n = Number(val || 0);
  return `${config.currencySymbol}${Number.isInteger(n) ? n : n.toFixed(2)}`;
}

function computeCart(cartObj, menuItems) {
  const items = [];
  let total = 0;
  let count = 0;
  for (const m of menuItems) {
    const qty = Number(cartObj?.[m.id] || 0);
    if (qty > 0) {
      const subtotal = qty * Number(m.price);
      items.push({ id: m.id, name: m.name, qty, price: Number(m.price), subtotal });
      total += subtotal;
      count += qty;
    }
  }
  return { items, total: Number(total.toFixed(2)), count };
}

function formatCartText(cartSummary) {
  if (cartSummary.items.length === 0) return "Your cart is currently empty.";
  const lines = cartSummary.items.map(
    i => `• ${i.qty}× ${i.name} — ${money(i.subtotal)}`
  );
  lines.push(`\n*Total:* ${money(cartSummary.total)}`);
  return lines.join("\n");
}

function groupMenuByCategory(menuItems) {
  const map = new Map();
  for (const item of menuItems) {
    const cat = item.category || "Menu";
    if (!map.has(cat)) map.set(cat, []);
    map.get(cat).push(item);
  }
  return Array.from(map.entries()).map(([title, rows]) => ({
    title: title.slice(0, 24),
    rows: rows.map(r => ({
      id: `add_${r.id}`,
      title: r.name.slice(0, 24),
      description: `${money(r.price)} • ${r.description || "Tap to add"}`.slice(0, 72)
    }))
  }));
}

/* -------------------- Safe Interactive Senders (relayMessage + nativeFlow biz nodes) -------------------- */
async function sendInteractiveButtons(sendMessage, sendInteractive, jid, { header, body, footer, buttons }) {
  if (!config.waInteractiveMode || typeof sendInteractive !== "function") {
    const fallback = `${body}\n\n` + buttons.map((b, i) => `${i + 1}. ${b.text}`).join("\n");
    return sendMessage(jid, { text: fallback });
  }
  try {
    return await sendInteractive(jid, {
      header: header || undefined,
      body,
      footer: footer || `${config.businessName} • Automated Ordering`,
      buttons: buttons.slice(0, 10).map(b => ({
        name: "quick_reply",
        buttonParamsJson: JSON.stringify({
          display_text: b.text,
          id: b.id
        })
      }))
    });
  } catch (err) {
    console.warn("[Bot] interactive relayMessage failed, falling back to text:", err?.message || err);
    const fallback = `${body}\n\n` + buttons.map((b, i) => `${i + 1}. ${b.text}`).join("\n");
    return sendMessage(jid, { text: fallback });
  }
}

async function sendMenuList(sendMessage, sendInteractive, jid, menuItems, introText) {
  const numberedMenu = menuItems
    .map((m, i) => `*${i + 1}.* ${m.name} — *${money(m.price)}*\n    _${m.description || ""}_`)
    .join("\n");
  const fullBody = `${introText}\n\n${numberedMenu}\n\n_On phone: tap *Browse Menu* below. On laptop/web: reply a number (e.g. *1* or *1, 3*)._`;

  if (!config.waInteractiveMode || typeof sendInteractive !== "function") {
    return sendMessage(jid, { text: fullBody });
  }

  try {
    return await sendInteractive(jid, {
      header: `${config.businessName} Menu`,
      body: fullBody,
      footer: `Prices in ${config.currency} • Reply 0 for Cart`,
      buttons: [
        {
          name: "single_select",
          buttonParamsJson: JSON.stringify({
            title: "Browse Menu",
            sections: groupMenuByCategory(menuItems)
          })
        }
      ]
    });
  } catch (err) {
    console.warn("[Bot] menu list relayMessage failed, falling back to text:", err?.message || err);
    return sendMessage(jid, { text: fullBody });
  }
}

async function sendWelcome(sendMessage, sendInteractive, jid, pushName) {
  const greet = pushName ? `Hi ${pushName}!` : "Hi there!";
  return sendInteractiveButtons(sendMessage, sendInteractive, jid, {
    header: config.businessName,
    body: `${greet} Welcome to *${config.businessName}*.\nOrder fresh food right here on WhatsApp in seconds!\n\n*1.* View Menu\n*2.* View Cart`,
    buttons: [
      { id: "action_view_menu", text: "View Menu" },
      { id: "action_view_cart", text: "View Cart" }
    ]
  });
}

async function sendCartSummary(sendMessage, sendInteractive, jid, cartSummary) {
  if (cartSummary.items.length === 0) {
    return sendInteractiveButtons(sendMessage, sendInteractive, jid, {
      body: "Your cart is empty right now.\n\n*1.* View Menu",
      buttons: [{ id: "action_view_menu", text: "View Menu" }]
    });
  }
  return sendInteractiveButtons(sendMessage, sendInteractive, jid, {
    header: "Your Cart",
    body: `${formatCartText(cartSummary)}\n\n*1.* Checkout  •  *2.* Add More  •  *3.* Clear Cart`,
    buttons: [
      { id: "action_checkout", text: "Checkout" },
      { id: "action_view_menu", text: "Add More" },
      { id: "action_clear_cart", text: "Clear Cart" }
    ]
  });
}

async function sendOrderTypePrompt(sendMessage, sendInteractive, jid, cartSummary) {
  return sendInteractiveButtons(sendMessage, sendInteractive, jid, {
    header: "Delivery or Pickup?",
    body: `Your total is *${money(cartSummary.total)}* (${cartSummary.count} ${cartSummary.count === 1 ? "item" : "items"}).\nHow would you like to receive your order?\n\n*1.* Delivery\n*2.* Pickup`,
    buttons: [
      { id: "type_delivery", text: "Delivery" },
      { id: "type_pickup", text: "Pickup" },
      { id: "action_view_menu", text: "Add More" }
    ]
  });
}

async function sendConfirmPrompt(sendMessage, sendInteractive, jid, session, cartSummary) {
  const details = [
    `*Customer:* ${session.customerName}`,
    `*Type:* ${session.orderType}`,
    `*Address:* ${session.address}`,
    `\n${formatCartText(cartSummary)}`,
    `\n*1.* Confirm Order  •  *2.* Edit Details  •  *3.* Cancel`
  ].join("\n");

  return sendInteractiveButtons(sendMessage, sendInteractive, jid, {
    header: "Confirm Your Order",
    body: details,
    footer: `Est. time: ${config.estimatedTime}`,
    buttons: [
      { id: "action_confirm_order", text: "Confirm Order" },
      { id: "action_edit_details", text: "Edit Details" },
      { id: "action_cancel", text: "Cancel" }
    ]
  });
}

function parseNameAndAddress(text) {
  const cleaned = String(text || "").trim();
  if (!cleaned) return { name: "", address: "" };
  // Support comma OR newline separation: "Abdul, 14 Baker St" or "Abdul\n14 Baker St"
  const byLine = cleaned.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  if (byLine.length >= 2) {
    return { name: byLine[0], address: byLine.slice(1).join(", ") };
  }
  if (cleaned.includes(",")) {
    const parts = cleaned.split(",").map(s => s.trim()).filter(Boolean);
    if (parts.length >= 2) {
      return { name: parts[0], address: parts.slice(1).join(", ") };
    }
  }
  return { name: "", address: "" };
}

function detailsPromptText(session) {
  const isDelivery = session.orderType === "Delivery";
  if (!session.customerName) {
    return isDelivery
      ? "Great! Please send your *Name* and *Delivery Address* (example: _Abdul, 14 Baker St_).\nYou can also send just your *Name* first."
      : "Perfect! Please send your *Name* and *Address* (example: _Abdul, 14 Baker St_).\nYou can also send just your *Name* first.";
  }
  return isDelivery
    ? `Thanks *${session.customerName}*! Now please send your *Delivery Address* (example: _14 Baker St_).`
    : `Thanks *${session.customerName}*! Now please send your *Address* (example: _14 Baker St_).`;
}

/* -------------------- Main Incoming Handler -------------------- */
export async function handleIncomingWhatsAppMessage({
  jid,
  text,
  actionId,
  pushName,
  sendMessage,
  sendInteractive,
  onOrderCreated
}) {
  const [menuItems, loadedSession] = await Promise.all([
    getCachedMenu(),
    getCachedSession(jid)
  ]);
  let session = loadedSession;
  const userContent = actionId ? `[button:${actionId}] ${text || ""}`.trim() : (text || "").trim();
  if (!userContent) return;

  // Log incoming message in background (0ms reply blocking)
  logMessageAsync(jid, "user", userContent);

  const finalizeOrder = async () => {
    const cartSummary = computeCart(session.cart, menuItems);
    if (cartSummary.items.length === 0) {
      await sendInteractiveButtons(sendMessage, sendInteractive, jid, {
        body: "Your cart is empty! Let's add something tasty first.",
        buttons: [{ id: "action_view_menu", text: "View Menu" }]
      });
      return;
    }

    const order = await createOrder({
      customerName: session.customerName || pushName || "WhatsApp Customer",
      customerJid: jid,
      address: session.address || (session.orderType === "Pickup" ? "Counter pickup" : "Address provided on chat"),
      items: cartSummary.items,
      orderType: session.orderType || "Delivery",
      total: cartSummary.total,
      notes: session.notes || ""
    });

    session = defaultSession();
    persistSessionAsync(jid, session);

    const confirmText = [
      `✅ *Order confirmed! ${order.id}*`,
      ``,
      `*Items:* ${order.itemsText}`,
      `*Type:* ${order.orderType}`,
      order.orderType === "Delivery" ? `*Address:* ${order.address}` : `*Pickup at:* ${config.businessName}`,
      `*Total:* ${money(order.total)}`,
      `*Est. time:* ${config.estimatedTime}`,
      ``,
      `Thank you for ordering with *${config.businessName}*! We're preparing your order now.`
    ].join("\n");

    await sendInteractiveButtons(sendMessage, sendInteractive, jid, {
      header: `Order ${order.id} Confirmed`,
      body: confirmText,
      buttons: [{ id: "action_view_menu", text: "Order Again" }]
    });
    logMessageAsync(jid, "assistant", confirmText);

    if (onOrderCreated) await onOrderCreated(order);
  };

  /* ---- 1. Deterministic interactive button / list replies (instant!) ---- */
  if (actionId) {
    if (actionId === "action_view_menu") {
      session.stage = "menu";
      persistSessionAsync(jid, session);
      await sendMenuList(sendMessage, sendInteractive, jid, menuItems, "Tap *Browse Menu* below to add items, or just tell me what you'd like!");
      logMessageAsync(jid, "assistant", "Sent interactive menu list.");
      return;
    }

    if (actionId.startsWith("add_")) {
      const itemId = actionId.slice(4);
      const item = menuItems.find(m => m.id === itemId);
      if (item) {
        session.cart[item.id] = (session.cart[item.id] || 0) + 1;
        session.stage = "menu";
        persistSessionAsync(jid, session);
        const cartSummary = computeCart(session.cart, menuItems);
        await sendInteractiveButtons(sendMessage, sendInteractive, jid, {
          header: `Added ${item.name}`,
          body: `Added *1× ${item.name}* (${money(item.price)}).\n\n${formatCartText(cartSummary)}\n\n*1.* Checkout  •  *2.* Add More  •  *3.* Clear Cart`,
          buttons: [
            { id: "action_checkout", text: "Checkout" },
            { id: "action_view_menu", text: "Add More" },
            { id: "action_clear_cart", text: "Clear Cart" }
          ]
        });
        logMessageAsync(jid, "assistant", `Added ${item.name} to cart.`);
        return;
      }
    }

    if (actionId === "action_view_cart") {
      const cartSummary = computeCart(session.cart, menuItems);
      await sendCartSummary(sendMessage, sendInteractive, jid, cartSummary);
      return;
    }

    if (actionId === "action_clear_cart" || actionId === "action_cancel") {
      session = defaultSession();
      persistSessionAsync(jid, session);
      await sendInteractiveButtons(sendMessage, sendInteractive, jid, {
        body: actionId === "action_cancel" ? "Order cancelled. No worries — tap below whenever you're ready!" : "Cart cleared! Tap *View Menu* to start fresh.",
        buttons: [{ id: "action_view_menu", text: "View Menu" }]
      });
      return;
    }

    if (actionId === "action_checkout") {
      const cartSummary = computeCart(session.cart, menuItems);
      if (cartSummary.items.length === 0) {
        await sendCartSummary(sendMessage, sendInteractive, jid, cartSummary);
        return;
      }
      session.stage = "awaiting_type";
      persistSessionAsync(jid, session);
      await sendOrderTypePrompt(sendMessage, sendInteractive, jid, cartSummary);
      return;
    }

    if (actionId === "type_delivery" || actionId === "type_pickup") {
      session.orderType = actionId === "type_delivery" ? "Delivery" : "Pickup";
      session.customerName = "";
      session.address = "";
      session.stage = "awaiting_details";
      persistSessionAsync(jid, session);
      const prompt = detailsPromptText(session);
      await sendMessage(jid, { text: prompt });
      logMessageAsync(jid, "assistant", prompt);
      return;
    }

    if (actionId === "action_edit_details") {
      session.customerName = "";
      session.address = "";
      session.stage = "awaiting_details";
      persistSessionAsync(jid, session);
      const prompt = detailsPromptText(session);
      await sendMessage(jid, { text: prompt });
      logMessageAsync(jid, "assistant", prompt);
      return;
    }

    if (actionId === "action_confirm_order") {
      await finalizeOrder();
      return;
    }
  }

  /* ---- 2. Quick keyword shortcuts (instant, bypasses OpenAI) ---- */
  const lower = (text || "").trim().toLowerCase();
  if (["hi", "hello", "hey", "start", "salam", "assalam o alaikum", "aoa"].includes(lower)) {
    session = defaultSession();
    persistSessionAsync(jid, session);
    await sendWelcome(sendMessage, sendInteractive, jid, pushName);
    logMessageAsync(jid, "assistant", "Sent welcome message with View Menu button.");
    return;
  }

  if (["menu", "view menu", "show menu"].includes(lower)) {
    session.stage = "menu";
    persistSessionAsync(jid, session);
    await sendMenuList(sendMessage, sendInteractive, jid, menuItems, "Here's today's fresh menu! Tap *Browse Menu* or reply with item names.");
    logMessageAsync(jid, "assistant", "Sent interactive menu list.");
    return;
  }

  if (lower === "cart") {
    await sendCartSummary(sendMessage, sendInteractive, jid, computeCart(session.cart, menuItems));
    return;
  }

  if (lower === "reset" || lower === "cancel") {
    session = defaultSession();
    persistSessionAsync(jid, session);
    await sendWelcome(sendMessage, sendInteractive, jid, pushName);
    return;
  }

  /* ---- 2b. Deterministic numeric & checkout stage handlers (ZERO loops, works on laptop/web too!) ---- */
  if (session.stage === "welcome") {
    if (lower === "1") {
      session.stage = "menu";
      persistSessionAsync(jid, session);
      await sendMenuList(sendMessage, sendInteractive, jid, menuItems, "Here's today's fresh menu!");
      return;
    }
    if (lower === "2") {
      await sendCartSummary(sendMessage, sendInteractive, jid, computeCart(session.cart, menuItems));
      return;
    }
  }

  if (session.stage === "menu") {
    if (lower === "0") {
      await sendCartSummary(sendMessage, sendInteractive, jid, computeCart(session.cart, menuItems));
      return;
    }
    if (lower === "checkout") {
      const cartSummary = computeCart(session.cart, menuItems);
      if (cartSummary.items.length > 0) {
        session.stage = "awaiting_type";
        persistSessionAsync(jid, session);
        await sendOrderTypePrompt(sendMessage, sendInteractive, jid, cartSummary);
        return;
      }
    }
    if (lower === "clear" || lower === "clear cart") {
      session = defaultSession();
      persistSessionAsync(jid, session);
      await sendWelcome(sendMessage, sendInteractive, jid, pushName);
      return;
    }
    // Support laptop/web replies like "1" or "1, 3" or "1 2"
    if (/^\d+(?:[\s,]+\d+)*$/.test(lower)) {
      const nums = lower.split(/[\s,]+/).map(Number);
      const validAdds = nums.map(n => menuItems[n - 1]).filter(Boolean);
      if (validAdds.length > 0) {
        for (const item of validAdds) {
          session.cart[item.id] = (session.cart[item.id] || 0) + 1;
        }
        persistSessionAsync(jid, session);
        const cartSummary = computeCart(session.cart, menuItems);
        const addedNames = validAdds.map(i => i.name).join(", ");
        await sendInteractiveButtons(sendMessage, sendInteractive, jid, {
          header: "Cart Updated",
          body: `Added *${addedNames}*.\n\n${formatCartText(cartSummary)}\n\nReply *checkout* to order, or send more item numbers to add!`,
          buttons: [
            { id: "action_checkout", text: "Checkout" },
            { id: "action_view_menu", text: "Add More" },
            { id: "action_clear_cart", text: "Clear Cart" }
          ]
        });
        logMessageAsync(jid, "assistant", `Added ${addedNames} via number reply.`);
        return;
      }
    }
  }

  if (session.stage === "awaiting_type") {
    if (lower === "1" || lower === "delivery" || lower === "2" || lower === "pickup" || lower === "pick up") {
      session.orderType = (lower === "1" || lower === "delivery") ? "Delivery" : "Pickup";
      session.customerName = "";
      session.address = "";
      session.stage = "awaiting_details";
      persistSessionAsync(jid, session);
      const prompt = detailsPromptText(session);
      await sendMessage(jid, { text: prompt });
      logMessageAsync(jid, "assistant", prompt);
      return;
    }
    await sendOrderTypePrompt(sendMessage, sendInteractive, jid, computeCart(session.cart, menuItems));
    return;
  }

  if (session.stage === "awaiting_details") {
    const cleaned = (text || "").trim();
    const parsed = parseNameAndAddress(cleaned);

    if (parsed.name && parsed.address) {
      session.customerName = parsed.name;
      session.address = parsed.address;
      session.stage = "awaiting_confirm";
      persistSessionAsync(jid, session);
      await sendConfirmPrompt(sendMessage, sendInteractive, jid, session, computeCart(session.cart, menuItems));
      logMessageAsync(jid, "assistant", "Sent order confirmation prompt.");
      return;
    }

    // Only one value provided: save Name first, then ask for Address (never loop to Checkout/Menu!)
    if (!session.customerName) {
      session.customerName = cleaned;
      persistSessionAsync(jid, session);
      const askAddr = detailsPromptText(session);
      await sendMessage(jid, { text: askAddr });
      logMessageAsync(jid, "assistant", askAddr);
      return;
    }

    // Name already saved, so this message is the Address -> proceed straight to Confirm Order!
    session.address = cleaned;
    session.stage = "awaiting_confirm";
    persistSessionAsync(jid, session);
    await sendConfirmPrompt(sendMessage, sendInteractive, jid, session, computeCart(session.cart, menuItems));
    logMessageAsync(jid, "assistant", "Sent order confirmation prompt.");
    return;
  }

  if (session.stage === "awaiting_confirm") {
    if (["1", "confirm", "confirm order", "yes", "ok", "done", "place order", "haan", "han", "g"].includes(lower)) {
      await finalizeOrder();
      return;
    }
    if (["2", "edit", "edit details", "change", "no"].includes(lower)) {
      session.customerName = "";
      session.address = "";
      session.stage = "awaiting_details";
      persistSessionAsync(jid, session);
      const prompt = detailsPromptText(session);
      await sendMessage(jid, { text: prompt });
      logMessageAsync(jid, "assistant", prompt);
      return;
    }
    if (lower === "3") {
      session = defaultSession();
      persistSessionAsync(jid, session);
      await sendWelcome(sendMessage, sendInteractive, jid, pushName);
      return;
    }
    await sendConfirmPrompt(sendMessage, sendInteractive, jid, session, computeCart(session.cart, menuItems));
    return;
  }

  /* ---- 4. OpenAI Natural Language Processing (cached history, low latency) ---- */
  const recentMessages = await getCachedHistory(jid, 8);
  const ai = await analyzeCustomerMessage({ text, menuItems, session, recentMessages });

  if (ai) {
    let cartChanged = false;
    for (const add of ai.itemsToAdd) {
      const validItem = menuItems.find(m => m.id === add.id);
      if (validItem) {
        const qty = Math.max(1, Math.min(20, Math.round(Number(add.qty) || 1)));
        session.cart[validItem.id] = (session.cart[validItem.id] || 0) + qty;
        cartChanged = true;
      }
    }
    for (const remId of ai.itemsToRemove) {
      if (session.cart[remId]) {
        delete session.cart[remId];
        cartChanged = true;
      }
    }
    if (ai.intent === "clear_cart") {
      session.cart = {};
      cartChanged = true;
    }
    if (ai.orderType) session.orderType = ai.orderType;
    if (ai.customerName) session.customerName = ai.customerName;
    if (ai.address) session.address = ai.address;
    if (ai.notes) session.notes = ai.notes;

    if (ai.intent === "cancel") {
      session = defaultSession();
      persistSessionAsync(jid, session);
      await sendInteractiveButtons(sendMessage, sendInteractive, jid, {
        body: ai.reply || "Order cancelled. Tap below to start a new order.",
        buttons: [{ id: "action_view_menu", text: "View Menu" }]
      });
      logMessageAsync(jid, "assistant", ai.reply || "Order cancelled.");
      return;
    }

    const cartSummary = computeCart(session.cart, menuItems);

    if (ai.intent === "confirm_order" && cartSummary.items.length > 0 && session.orderType && session.customerName && (session.orderType === "Pickup" || session.address)) {
      persistSessionAsync(jid, session);
      await finalizeOrder();
      return;
    }

    if (ai.intent === "view_menu") {
      session.stage = "menu";
      persistSessionAsync(jid, session);
      await sendMenuList(sendMessage, sendInteractive, jid, menuItems, ai.reply || "Here's today's menu!");
      logMessageAsync(jid, "assistant", ai.reply || "Sent menu.");
      return;
    }

    if (cartChanged) {
      session.stage = "menu";
      persistSessionAsync(jid, session);
      if (cartSummary.items.length > 0) {
        await sendInteractiveButtons(sendMessage, sendInteractive, jid, {
          header: "Cart Updated",
          body: `${ai.reply ? `${ai.reply}\n\n` : ""}${formatCartText(cartSummary)}`,
          buttons: [
            { id: "action_checkout", text: "Checkout" },
            { id: "action_view_menu", text: "Add More" },
            { id: "action_clear_cart", text: "Clear Cart" }
          ]
        });
      } else {
        await sendInteractiveButtons(sendMessage, sendInteractive, jid, {
          body: ai.reply || "Your cart is now empty.",
          buttons: [{ id: "action_view_menu", text: "View Menu" }]
        });
      }
      logMessageAsync(jid, "assistant", ai.reply || "Cart updated.");
      return;
    }

    if (ai.intent === "checkout" && cartSummary.items.length > 0) {
      session.stage = "awaiting_type";
      persistSessionAsync(jid, session);
      await sendOrderTypePrompt(sendMessage, sendInteractive, jid, cartSummary);
      return;
    }

    if (session.orderType && session.customerName && (session.orderType === "Pickup" || session.address) && cartSummary.items.length > 0) {
      session.stage = "awaiting_confirm";
      persistSessionAsync(jid, session);
      await sendConfirmPrompt(sendMessage, sendInteractive, jid, session, cartSummary);
      return;
    }

    persistSessionAsync(jid, session);
    const body = ai.reply || "Tap *View Menu* to browse our dishes and place your order!";
    await sendInteractiveButtons(sendMessage, sendInteractive, jid, {
      body,
      buttons: cartSummary.items.length > 0
        ? [{ id: "action_checkout", text: "Checkout" }, { id: "action_view_menu", text: "View Menu" }]
        : [{ id: "action_view_menu", text: "View Menu" }]
    });
    logMessageAsync(jid, "assistant", body);
    return;
  }

  /* ---- 5. Graceful fallback when OPENAI_API_KEY is missing ---- */
  persistSessionAsync(jid, session);
  await sendWelcome(sendMessage, sendInteractive, jid, pushName);
}
