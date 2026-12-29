import { evaluateRefund } from "./refunds.js";
import { PublicError } from "./store.js";

export const TOOL_DEFINITIONS = [
  {
    name: "search_knowledge_base",
    description: "Search company documentation and policy articles using hybrid RAG retrieval.",
    parameters: { query: "string", category: "string (optional)" },
  },
  {
    name: "lookup_order",
    description: "Retrieve live status, items, carrier, tracking number, and dates for an order ID (e.g. NC-1042).",
    parameters: { orderId: "string" },
  },
  {
    name: "check_refund_eligibility",
    description: "Evaluate refund eligibility against the 30-day standard, 45-day Plus, and 90-day defective windows.",
    parameters: { orderId: "string", isDefective: "boolean (optional)" },
  },
  {
    name: "request_refund",
    description: "Create a refund request that waits for a human decision. It never issues a refund.",
    parameters: { orderId: "string", isDefective: "boolean (optional)" },
  },
  {
    name: "calculate_shipping_eta",
    description: "Calculate estimated delivery window and shipping cost for a destination region and tier.",
    parameters: { destinationRegion: "Domestic | APAC | Europe", shippingTier: "Standard | Express | Overnight", orderTotal: "number (optional)" },
  },
  {
    name: "update_shipping_address",
    description: "Update the delivery address on an order ONLY if its current status is processing.",
    parameters: { orderId: "string", newAddress: "string" },
  },
  {
    name: "create_support_ticket",
    description: "Create a tracked support ticket persisted to the workspace.",
    parameters: { subject: "string", priority: "normal | high | urgent", category: "string", summary: "string", orderId: "string (optional)" },
  },
  {
    name: "escalate_to_human",
    description: "Escalate a complex, sensitive, or unresolved request to the human agent queue with full context.",
    parameters: { reason: "string", urgency: "normal | high | urgent", summary: "string", orderId: "string (optional)" },
  },
];

function normalizeOrderId(raw) {
  const match = String(raw || "").toUpperCase().match(/\b(NC-\d{4})\b/);
  return match ? match[1] : String(raw || "").trim().toUpperCase();
}

export async function executeTool(toolName, args, context) {
  const { store, ragIndex, ownerId, conversationId, now = new Date() } = context;

  switch (toolName) {
    case "search_knowledge_base": {
      const query = String(args.query || "").trim();
      const category = args.category || null;
      const results = ragIndex.search(query, { category, topK: 4 });
      return {
        ok: true,
        query,
        count: results.length,
        sources: results,
      };
    }

    case "lookup_order": {
      const orderId = normalizeOrderId(args.orderId);
      const order = store.getOrder(orderId, ownerId);
      if (!order) {
        return {
          ok: false,
          orderId,
          error: `No order found matching ${orderId}. Sample order IDs: NC-1042, NC-1088, NC-0915, NC-1104, NC-1120.`,
        };
      }
      return {
        ok: true,
        order,
      };
    }

    case "check_refund_eligibility": {
      const orderId = normalizeOrderId(args.orderId);
      const order = store.getOrder(orderId, ownerId);
      if (!order) {
        return { ok: false, orderId, error: `Order ${orderId} could not be found.` };
      }

      // The answer still works while requests cannot be read. Creating one then fails safely.
      const existingRequest = await store.findRefund(orderId, ownerId).catch(() => null);
      return { ok: true, ...evaluateRefund(order, { isDefective: args.isDefective, now }), existingRequest };
    }

    case "request_refund": {
      const orderId = normalizeOrderId(args.orderId);
      const order = store.getOrder(orderId, ownerId);
      if (!order) return { ok: false, orderId, error: `Order ${orderId} could not be found.` };
      const check = evaluateRefund(order, { isDefective: args.isDefective, now });
      if (!check.eligible) return { ok: false, orderId, error: `No refund request was created. ${check.reason}` };
      try {
        const { ticket, created } = await store.requestRefund(
          check,
          {
            conversationId: conversationId || "default",
            summary: String(args.summary || `Customer asked for a refund on ${orderId}.`).slice(0, 2000),
            sources: Array.isArray(args.sources) ? args.sources.slice(0, 8) : [],
          },
          ownerId,
          now
        );
        return { ok: true, orderId, created, ticket };
      } catch (err) {
        if (!(err instanceof PublicError)) throw err;
        return { ok: false, orderId, error: err.message };
      }
    }

    case "calculate_shipping_eta": {
      const region = String(args.destinationRegion || "Domestic");
      const tier = String(args.shippingTier || "Standard");
      const orderTotal = Number(args.orderTotal || 0);
      const plusMember = Boolean(args.plusMember);

      if (region === "APAC" || region === "Europe") {
        const express = tier.toLowerCase() === "express";
        return {
          ok: true,
          destinationRegion: region,
          shippingTier: express ? "Express International" : "Standard International",
          eta: express ? "3–5 business days" : "7–12 business days",
          cost: express ? 34.99 : orderTotal >= 120 ? 0 : 19.99,
          note: "Local customs duties and VAT may apply upon arrival.",
        };
      }

      if (tier.toLowerCase() === "overnight") {
        return {
          ok: true,
          destinationRegion: "Domestic",
          shippingTier: "Overnight Priority",
          eta: "1 business day (ordered before 2:00 PM warehouse time)",
          cost: 29.99,
        };
      }
      if (tier.toLowerCase() === "express") {
        return {
          ok: true,
          destinationRegion: "Domestic",
          shippingTier: "Express",
          eta: "2–3 business days",
          cost: plusMember ? 7.99 : 14.99,
        };
      }
      return {
        ok: true,
        destinationRegion: "Domestic",
        shippingTier: "Standard",
        eta: "4–6 business days",
        cost: plusMember || orderTotal >= 75 ? 0 : 5.99,
      };
    }

    case "update_shipping_address": {
      const orderId = normalizeOrderId(args.orderId);
      const newAddress = String(args.newAddress || "").trim();
      if (!newAddress || newAddress.length < 8) {
        return { ok: false, orderId, error: "Please provide a complete shipping address (street, city, postal code)." };
      }
      const order = store.getOrder(orderId, ownerId);
      if (!order) {
        return { ok: false, orderId, error: `Order ${orderId} not found.` };
      }
      if (order.status !== "processing") {
        return {
          ok: false,
          orderId,
          status: order.status,
          requiresEscalation: true,
          error: `Order ${orderId} is already "${order.status}" and its label cannot be modified automatically. Escalation to a specialist is needed for a carrier intercept.`,
        };
      }
      const updated = store.updateOrderAddress(orderId, newAddress, ownerId);
      return {
        ok: true,
        orderId,
        previousAddress: order.shippingAddress,
        newAddress: updated.shippingAddress,
        status: updated.status,
        fee: 0,
      };
    }

    case "create_support_ticket":
    case "escalate_to_human": {
      const priority = ["normal", "high", "urgent"].includes(args.priority || args.urgency)
        ? (args.priority || args.urgency)
        : "high";
      const ticket = await store.createTicket(
        {
          conversationId: conversationId || "default",
          orderId: args.orderId ? normalizeOrderId(args.orderId) : "",
          subject: String(args.subject || args.reason || "Customer escalation").slice(0, 180),
          category: String(args.category || "General").slice(0, 60),
          priority,
          status: "open",
          reason: String(args.reason || args.subject || "Complex issue requires specialist review.").slice(0, 400),
          summary: String(args.summary || "Escalated from customer support chat.").slice(0, 2000),
          recommendedAction: String(
            args.recommendedAction || "Review order history, verify customer identity, and follow up within SLA target."
          ).slice(0, 600),
          sources: Array.isArray(args.sources) ? args.sources.slice(0, 8) : [],
        },
        ownerId
      );
      return {
        ok: true,
        ticket,
      };
    }

    default:
      return { ok: false, error: `Unknown tool: ${toolName}` };
  }
}
