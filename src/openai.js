import OpenAI from "openai";
import { config } from "./config.js";

let client = null;

function getClient() {
  if (!config.openaiApiKey) return null;
  if (!client) {
    client = new OpenAI({ apiKey: config.openaiApiKey });
  }
  return client;
}

export function isOpenAiConfigured() {
  return Boolean(config.openaiApiKey);
}

/**
 * Uses OpenAI to interpret free-text WhatsApp messages into structured actions
 * (reply + cart updates + order type + customer name/address + intent).
 * Always stays grounded in the real DB menu items.
 */
export async function analyzeCustomerMessage({ text, menuItems, session, recentMessages }) {
  const openai = getClient();
  if (!openai) return null;

  const menuText = menuItems
    .map(m => `- id: "${m.id}" | ${m.name} | ${config.currencySymbol}${m.price} | ${m.category} | ${m.description}`)
    .join("\n");

  const systemPrompt = `You are the friendly, crisp WhatsApp Ordering Assistant for "${config.businessName}".
Always reply concisely (1-3 short lines, WhatsApp style). Support English and Roman Urdu naturally based on the user's language.
ONLY use menu items from this exact menu:
${menuText}

Current session state:
- stage: ${session.stage}
- cart: ${JSON.stringify(session.cart)}
- orderType: ${session.orderType || "not selected"}
- customerName: ${session.customerName || "unknown"}
- address: ${session.address || "unknown"}

Return ONLY valid JSON with this exact shape:
{
  "intent": "greet" | "view_menu" | "add_items" | "remove_item" | "clear_cart" | "checkout" | "set_order_type" | "provide_details" | "confirm_order" | "cancel" | "general_question",
  "reply": "Short friendly message to send back to customer",
  "itemsToAdd": [{ "id": "menu_item_id", "qty": 1 }],
  "itemsToRemove": ["menu_item_id"],
  "orderType": "Delivery" | "Pickup" | null,
  "customerName": string | null,
  "address": string | null,
  "notes": string | null
}

Rules:
- Only use valid menu item ids from the menu above.
- If the user says they want to confirm/place the order and cart + orderType + customerName (and address if Delivery) are ready, set intent="confirm_order".
- If the user gives their name and address during awaiting_details, set intent="provide_details" and extract customerName and address.
- Never invent prices or fake order IDs — the server calculates totals and creates order IDs.`;

  const history = (recentMessages || []).slice(-8).map(m => ({
    role: m.role === "assistant" ? "assistant" : "user",
    content: m.content
  }));

  try {
    const completion = await openai.chat.completions.create({
      model: config.openaiModel,
      response_format: { type: "json_object" },
      temperature: 0.2,
      max_tokens: 400,
      messages: [
        { role: "system", content: systemPrompt },
        ...history,
        { role: "user", content: text }
      ]
    });

    const raw = completion.choices?.[0]?.message?.content;
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return {
      intent: parsed.intent || "general_question",
      reply: typeof parsed.reply === "string" ? parsed.reply : "",
      itemsToAdd: Array.isArray(parsed.itemsToAdd) ? parsed.itemsToAdd : [],
      itemsToRemove: Array.isArray(parsed.itemsToRemove) ? parsed.itemsToRemove : [],
      orderType: parsed.orderType === "Delivery" || parsed.orderType === "Pickup" ? parsed.orderType : null,
      customerName: typeof parsed.customerName === "string" && parsed.customerName.trim() ? parsed.customerName.trim() : null,
      address: typeof parsed.address === "string" && parsed.address.trim() ? parsed.address.trim() : null,
      notes: typeof parsed.notes === "string" && parsed.notes.trim() ? parsed.notes.trim() : null
    };
  } catch (err) {
    console.error("[OpenAI] error:", err?.message || err);
    return null;
  }
}
