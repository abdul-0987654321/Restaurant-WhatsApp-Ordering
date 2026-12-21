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
      title: `${r.name} — ${money(r.price)}`.slice(0, 24),
      description: (r.description || `${money(r.price)}`).slice(0, 72)
    }))
  }));
}

/* -------------------- Safe Interactive Senders -------------------- */
async function sendInteractiveButtons(sendMessage, jid, { header, body, footer, buttons }) {
  if (!config.waInteractiveMode) {
    const fallback = `${body}\n\n` + buttons.map((b, i) => `${i + 1}. ${b.text}`).join("\n");
    return sendMessage(jid, { text: fallback });
  }
  try {
    return await sendMessage(jid, {
      interactive: {
        header: header ? { title: header } : undefined,
        body,
        footer: footer || `${config.businessName} • Automated Ordering`,
        nativeFlow: {
          buttons: buttons.slice(0, 10).map(b => ({
            type: "quick_reply",
            id: b.id,
            text: b.text
          }))
        }
      }
    });
  } catch (err) {
    console.warn("[Bot] Interactive buttons failed, falling back to text:", err?.message || err);
    const fallback = `${body}\n\n` + buttons.map((b, i) => `${i + 1}. ${b.text}`).join("\n");
    return sendMessage(jid, { text: fallback });
  }
}

async function sendMenuList(sendMessage, jid, menuItems, introText) {
  if (!config.waInteractiveMode) {
    const lines = menuItems.map((m, i) => `${i + 1}. *${m.name}* — ${money(m.price)}\n   _${m.description || ""}_`);
    return sendMessage(jid, {
      text: `${introText}\n\n${lines.join("\n")}\n\nReply with item names or numbers (e.g. "2 Smash Burgers and 1 Fries").`
    });
  }

  try {
    return await sendMessage(jid, {
      interactive: {
        header: { title: `${config.businessName} Menu` },
        body: introText,
        footer: `Prices in ${config.currency} • Or type your order directly`,
        nativeFlow: {
          buttons: [
            {
              type: "single_select",
              title: "Browse Menu",
              sections: groupMenuByCategory(menuItems)
            }
          ]
        }
      }
    });
  } catch (err) {
    console.warn("[Bot] Interactive menu list failed, falling back to text:", err?.message || err);
    const lines = menuItems.map((m, i) => `${i + 1}. *${m.name}* — ${money(m.price)}`);
    return sendMessage(jid, {
      text: `${introText}\n\n${lines.join("\n")}\n\nReply with the item names you'd like to add.`
    });
  }
}

async function sendWelcome(sendMessage, jid, pushName) {
  const greet = pushName ? `Hi ${pushName}!` : "Hi there!";
  return sendInteractiveButtons(sendMessage, jid, {
    header: config.businessName,
    body: `${greet} Welcome to *${config.businessName}*.\nOrder fresh food right here on WhatsApp in seconds — just tap *View Menu* or type what you're craving!`,
    buttons: [
      { id: "action_view_menu", text: "View Menu" },
      { id: "action_view_cart", text: "View Cart" }
    ]
  });
}

async function sendCartSummary(sendMessage, jid, cartSummary) {
  if (cartSummary.items.length === 0) {
    return sendInteractiveButtons(sendMessage, jid, {
      body: "Your cart is empty right now. Tap *View Menu* to browse our dishes!",
      buttons: [{ id: "action_view_menu", text: "View Menu" }]
    });
  }
  return sendInteractiveButtons(sendMessage, jid, {
    header: "Your Cart",
    body: formatCartText(cartSummary),
    buttons: [
      { id: "action_checkout", text: "Checkout" },
      { id: "action_view_menu", text: "Add More" },
      { id: "action_clear_cart", text: "Clear Cart" }
    ]
  });
}

async function sendOrderTypePrompt(sendMessage, jid, cartSummary) {
  return sendInteractiveButtons(sendMessage, jid, {
    header: "Delivery or Pickup?",
    body: `Your total is *${money(cartSummary.total)}* (${cartSummary.count} ${cartSummary.count === 1 ? "item" : "items"}).\nHow would you like to receive your order?`,
    buttons: [
      { id: "type_delivery", text: "Delivery" },
      { id: "type_pickup", text: "Pickup" },
      { id: "action_view_menu", text: "Add More" }
    ]
  });
}

async function sendConfirmPrompt(sendMessage, jid, session, cartSummary) {
  const details = [
    `*Customer:* ${session.customerName}`,
    `*Type:* ${session.orderType}`,
    session.orderType === "Delivery" ? `*Address:* ${session.address}` : `*Pickup:* ${config.businessName}`,
    `\n${formatCartText(cartSummary)}`
  ].join("\n");

  return sendInteractiveButtons(sendMessage, jid, {
    header: "Confirm Your Order",
    body: details,
    footer: `Est. time: ${config.estimatedTime}`,
    buttons: [
      { id: "action_confirm_order", text: "Confirm Order" },
      { id: "action_view_menu", text: "Edit Items" },
      { id: "action_cancel", text: "Cancel" }
    ]
  });
}

function parseNameAndAddress(text, orderType) {
  const cleaned = text.trim();
  if (cleaned.includes(",")) {
    const parts = cleaned.split(",").map(s => s.trim()).filter(Boolean);
    return {
      name: parts[0] || "",
      address: parts.slice(1).join(", ")
    };
  }
  if (orderType === "Pickup") {
    return { name: cleaned, address: "Counter pickup" };
  }
  return { name: "", address: "" };
}

/* -------------------- Main Incoming Handler -------------------- */
export async function handleIncomingWhatsAppMessage({
  jid,
  text,
  actionId,
  pushName,
  sendMessage,
  onOrderCreated
}) {
  const menuItems = await listMenuItems({ includeUnavailable: false });
  let session = (await getSession(jid)) || defaultSession();
  const userContent = actionId ? `[button:${actionId}] ${text || ""}`.trim() : (text || "").trim();
  if (!userContent) return;

  await appendMessage(jid, "user", userContent);

  const finalizeOrder = async () => {
    const cartSummary = computeCart(session.cart, menuItems);
    if (cartSummary.items.length === 0) {
      await sendInteractiveButtons(sendMessage, jid, {
        body: "Your cart is empty! Let's add something tasty first.",
        buttons: [{ id: "action_view_menu", text: "View Menu" }]
      });
      return;
    }

    const order = await createOrder({
      customerName: session.customerName || pushName || "WhatsApp Customer",
      customerJid: jid,
      address: session.orderType === "Pickup" ? "Counter pickup" : (session.address || "Address provided on chat"),
      items: cartSummary.items,
      orderType: session.orderType || "Delivery",
      total: cartSummary.total,
      notes: session.notes || ""
    });

    session = defaultSession();
    await saveSession(jid, session);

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

    await sendInteractiveButtons(sendMessage, jid, {
      header: `Order ${order.id} Confirmed`,
      body: confirmText,
      buttons: [{ id: "action_view_menu", text: "Order Again" }]
    });
    await appendMessage(jid, "assistant", confirmText);

    if (onOrderCreated) await onOrderCreated(order);
  };

  /* ---- 1. Deterministic interactive button / list replies ---- */
  if (actionId) {
    if (actionId === "action_view_menu") {
      session.stage = "menu";
      await saveSession(jid, session);
      await sendMenuList(sendMessage, jid, menuItems, "Tap *Browse Menu* below to add items, or just tell me what you'd like!");
      await appendMessage(jid, "assistant", "Sent interactive menu list.");
      return;
    }

    if (actionId.startsWith("add_")) {
      const itemId = actionId.slice(4);
      const item = menuItems.find(m => m.id === itemId);
      if (item) {
        session.cart[item.id] = (session.cart[item.id] || 0) + 1;
        session.stage = "menu";
        await saveSession(jid, session);
        const cartSummary = computeCart(session.cart, menuItems);
        await sendInteractiveButtons(sendMessage, jid, {
          header: `Added ${item.name}`,
          body: `Added *1× ${item.name}* (${money(item.price)}).\n\n${formatCartText(cartSummary)}`,
          buttons: [
            { id: "action_checkout", text: "Checkout" },
            { id: "action_view_menu", text: "Add More" },
            { id: "action_clear_cart", text: "Clear Cart" }
          ]
        });
        await appendMessage(jid, "assistant", `Added ${item.name} to cart.`);
        return;
      }
    }

    if (actionId === "action_view_cart") {
      const cartSummary = computeCart(session.cart, menuItems);
      await sendCartSummary(sendMessage, jid, cartSummary);
      return;
    }

    if (actionId === "action_clear_cart" || actionId === "action_cancel") {
      session = defaultSession();
      await saveSession(jid, session);
      await sendInteractiveButtons(sendMessage, jid, {
        body: actionId === "action_cancel" ? "Order cancelled. No worries — tap below whenever you're ready!" : "Cart cleared! Tap *View Menu* to start fresh.",
        buttons: [{ id: "action_view_menu", text: "View Menu" }]
      });
      return;
    }

    if (actionId === "action_checkout") {
      const cartSummary = computeCart(session.cart, menuItems);
      if (cartSummary.items.length === 0) {
        await sendCartSummary(sendMessage, jid, cartSummary);
        return;
      }
      session.stage = "awaiting_type";
      await saveSession(jid, session);
      await sendOrderTypePrompt(sendMessage, jid, cartSummary);
      return;
    }

    if (actionId === "type_delivery" || actionId === "type_pickup") {
      session.orderType = actionId === "type_delivery" ? "Delivery" : "Pickup";
      if (actionId === "type_pickup") {
        session.address = "Counter pickup";
      }
      session.stage = "awaiting_details";
      await saveSession(jid, session);
      const prompt = session.orderType === "Delivery"
        ? "Great! Please reply with your *Name, Delivery Address* (example: _Oliver Smith, 14 Baker St_)."
        : `Perfect! Please reply with your *Name* for counter pickup (example: _${pushName || "Oliver Smith"}_).`;
      await sendMessage(jid, { text: prompt });
      await appendMessage(jid, "assistant", prompt);
      return;
    }

    if (actionId === "action_confirm_order") {
      await finalizeOrder();
      return;
    }
  }

  /* ---- 2. Quick keyword shortcuts (works even without OpenAI) ---- */
  const lower = (text || "").trim().toLowerCase();
  if (["hi", "hello", "hey", "start", "salam", "assalam o alaikum", "aoa"].includes(lower)) {
    await saveSession(jid, session);
    await sendWelcome(sendMessage, jid, pushName);
    await appendMessage(jid, "assistant", "Sent welcome message with View Menu button.");
    return;
  }

  if (["menu", "view menu", "show menu"].includes(lower)) {
    session.stage = "menu";
    await saveSession(jid, session);
    await sendMenuList(sendMessage, jid, menuItems, "Here's today's fresh menu! Tap *Browse Menu* or reply with item names.");
    await appendMessage(jid, "assistant", "Sent interactive menu list.");
    return;
  }

  if (lower === "cart") {
    await sendCartSummary(sendMessage, jid, computeCart(session.cart, menuItems));
    return;
  }

  if (lower === "reset" || lower === "cancel") {
    session = defaultSession();
    await saveSession(jid, session);
    await sendWelcome(sendMessage, jid, pushName);
    return;
  }

  /* ---- 3. Direct name/address capture during awaiting_details ---- */
  if (session.stage === "awaiting_details" && !lower.includes("menu") && !lower.includes("add")) {
    const parsed = parseNameAndAddress(text, session.orderType);
    if (parsed.name && (session.orderType === "Pickup" || parsed.address)) {
      session.customerName = parsed.name;
      session.address = session.orderType === "Pickup" ? "Counter pickup" : parsed.address;
      session.stage = "awaiting_confirm";
      await saveSession(jid, session);
      await sendConfirmPrompt(sendMessage, jid, session, computeCart(session.cart, menuItems));
      return;
    }
  }

  /* ---- 4. OpenAI Natural Language Processing ---- */
  const recentMessages = await getRecentMessages(jid, 10);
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
      await saveSession(jid, session);
      await sendInteractiveButtons(sendMessage, jid, {
        body: ai.reply || "Order cancelled. Tap below to start a new order.",
        buttons: [{ id: "action_view_menu", text: "View Menu" }]
      });
      await appendMessage(jid, "assistant", ai.reply || "Order cancelled.");
      return;
    }

    const cartSummary = computeCart(session.cart, menuItems);

    if (ai.intent === "confirm_order" && cartSummary.items.length > 0 && session.orderType && session.customerName && (session.orderType === "Pickup" || session.address)) {
      await saveSession(jid, session);
      await finalizeOrder();
      return;
    }

    if (ai.intent === "view_menu") {
      session.stage = "menu";
      await saveSession(jid, session);
      await sendMenuList(sendMessage, jid, menuItems, ai.reply || "Here's today's menu!");
      await appendMessage(jid, "assistant", ai.reply || "Sent menu.");
      return;
    }

    if (cartChanged) {
      session.stage = "menu";
      await saveSession(jid, session);
      if (cartSummary.items.length > 0) {
        await sendInteractiveButtons(sendMessage, jid, {
          header: "Cart Updated",
          body: `${ai.reply ? `${ai.reply}\n\n` : ""}${formatCartText(cartSummary)}`,
          buttons: [
            { id: "action_checkout", text: "Checkout" },
            { id: "action_view_menu", text: "Add More" },
            { id: "action_clear_cart", text: "Clear Cart" }
          ]
        });
      } else {
        await sendInteractiveButtons(sendMessage, jid, {
          body: ai.reply || "Your cart is now empty.",
          buttons: [{ id: "action_view_menu", text: "View Menu" }]
        });
      }
      await appendMessage(jid, "assistant", ai.reply || "Cart updated.");
      return;
    }

    if (ai.intent === "checkout" && cartSummary.items.length > 0) {
      session.stage = "awaiting_type";
      await saveSession(jid, session);
      await sendOrderTypePrompt(sendMessage, jid, cartSummary);
      return;
    }

    if (session.orderType && session.customerName && (session.orderType === "Pickup" || session.address) && cartSummary.items.length > 0) {
      session.stage = "awaiting_confirm";
      await saveSession(jid, session);
      await sendConfirmPrompt(sendMessage, jid, session, cartSummary);
      return;
    }

    await saveSession(jid, session);
    const body = ai.reply || "Tap *View Menu* to browse our dishes and place your order!";
    await sendInteractiveButtons(sendMessage, jid, {
      body,
      buttons: cartSummary.items.length > 0
        ? [{ id: "action_checkout", text: "Checkout" }, { id: "action_view_menu", text: "View Menu" }]
        : [{ id: "action_view_menu", text: "View Menu" }]
    });
    await appendMessage(jid, "assistant", body);
    return;
  }

  /* ---- 5. Graceful fallback when OPENAI_API_KEY is missing ---- */
  await saveSession(jid, session);
  await sendWelcome(sendMessage, jid, pushName);
}
