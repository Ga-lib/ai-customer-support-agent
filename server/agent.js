import { executeTool } from "./tools.js";
import { synthesizeWithLLM } from "./llm.js";
import { money } from "./refunds.js";

function extractOrderId(text) {
  const match = String(text || "").toUpperCase().match(/\b(NC-\d{4})\b/);
  return match ? match[1] : null;
}

function extractNewAddress(text) {
  const match = String(text || "").match(
    /(?:to|address(?:\s+is)?|update(?:\s+it)?\s+to)\s+([0-9A-Za-z][^?!\n]{8,140})/i
  );
  if (!match) return null;
  return match[1].replace(/[.,;]+$/, "").trim();
}

function detectIntent(message) {
  const lower = String(message || "").toLowerCase();
  const orderId = extractOrderId(message);

  const wantsHuman =
    /\b(human|real person|live agent|specialist|speak to someone|manager|supervisor|escalate|connect me)\b/.test(
      lower
    );
  const isSecurityEmergency =
    /\b(hacked|compromised|unauthorized|stolen|fraud|account takeover|unknown login|phishing)\b/.test(
      lower
    );
  const isBillingDispute =
    /\b(charged twice|double charge|duplicate charge|both charges settled|chargeback|dispute|legal|lawyer|sue)\b/.test(
      lower
    );
  const isAngry =
    /\b(furious|unacceptable|ridiculous|scam|terrible|worst|angry|frustrated|fed up)\b/.test(lower);
  const isDefective =
    /\b(defective|broken|damaged|stopped working|stopped focusing|faulty|dead on arrival|missing parts|warranty)\b/.test(
      lower
    );
  const wantsRefund =
    /\b(refund|return|money back|send back|eligible|eligibility|cancel)\b/.test(lower);
  // Checking eligibility is always safe. A request is created only when the person asks for the refund.
  const refusesRefund =
    /\b(don'?t|do not|didn'?t|not|never|without)\b[^.?!]{0,24}\b(refund|return|cancel|money back)/.test(lower);
  const asksRefundStatus =
    /\b(status of|where is|where's|update on|what happened to|track)\b[^.?!]{0,24}\brefund\b|\brefund status\b/.test(lower);
  const wantsRefundRequest =
    !refusesRefund &&
    !asksRefundStatus &&
    (/\b(refund|return|money back|send back|cancel)\b/.test(lower) || (isDefective && wantsRefund));
  const wantsAddressUpdate =
    /\b(update|change|modify|redirect|wrong)\b/.test(lower) &&
    /\b(address|delivery|shipping|destination)\b/.test(lower);
  // "How long" alone is not about delivery: refunds, warranties and saved articles use it too.
  const asksDeliveryTime =
    /\bhow long\b/.test(lower) &&
    /\b(ship\w*|deliver\w*|arriv\w*|package|parcel|order)\b/.test(lower) &&
    !/\b(refund\w*|return\w*|warranty|cancel\w*|money back)\b/.test(lower);
  const wantsShippingEta =
    asksDeliveryTime ||
    /\b(shipping cost|shipping fee|delivery time|eta|overnight|express|international shipping|when will.*arrive)\b/.test(
      lower
    );
  const wantsOrderStatus = Boolean(orderId) || /\b(my order|order status|track|where is my package)\b/.test(lower);

  return {
    orderId,
    wantsHuman,
    isSecurityEmergency,
    isBillingDispute,
    isAngry,
    isDefective,
    wantsRefund,
    wantsRefundRequest,
    asksRefundStatus,
    wantsAddressUpdate,
    wantsShippingEta,
    wantsOrderStatus,
  };
}

function pickCategoryHint(message) {
  const lower = String(message || "").toLowerCase();
  // Whole words only: "membership" is not shipping, and "private" is not VAT.
  if (/\b(memberships?|subscriptions?|novacart plus)\b/.test(lower)) return "Billing";
  if (/\b(refund\w*|return\w*|warrant\w*|defective|broken|damaged)\b/.test(lower)) return "Returns";
  if (/\b(email address|account email|order history)\b/.test(lower)) return "Account";
  if (/\b(ship\w*|deliver\w*|eta|track\w*|address|redirect\w*|cancel\w*)\b/.test(lower)) return "Shipping";
  if (/\b(bill\w*|invoice\w*|vat|charge[ds]?|payment\w*)\b/.test(lower)) return "Billing";
  if (/\b(api|webhooks?|hmac|rate limits?|signatures?)\b/.test(lower)) return "Technical";
  if (/\b(hack\w*|2fa|mfa|passwords?|security|compromised|unauthorized)\b/.test(lower)) return "Security";
  return null;
}

function formatSourcesFooter(sources) {
  if (!sources.length) return "";
  const lines = sources.map(
    (s, i) => `[${i + 1}] ${s.title} — ${s.section} (${Math.round(s.score * 100)}% match)`
  );
  return `\n\n**Sources:**\n${lines.join("\n")}`;
}

/** What the customer is told about a refund request. */
function describeRefundRequest({ id, refund }) {
  const last = refund.history.at(-1);
  if (refund.status === "issued") {
    const approval = refund.history.find((h) => h.action === "approved");
    return `**Refund status:** Issued — **${money(refund.amount)}** for **${refund.orderId}**, approved by ${approval.by} on ${approval.at.slice(0, 10)} (request **${id}**). This is a demo, so no real money moves.`;
  }
  if (refund.status === "rejected") {
    return `**Refund status:** Not approved — decided by ${last.by} on ${last.at.slice(0, 10)} (request **${id}**).\n- **Reason:** ${last.reason}\n- To discuss it, ask me to connect you with a human specialist.`;
  }
  return `**Refund status:** Waiting for approval — request **${id}** for **${money(refund.amount)}**. A person must approve it first, so nothing has been refunded yet.`;
}

function buildGroundedReply({
  message,
  sources,
  orderResult,
  refundResult,
  refundTicket,
  refundRequestError,
  addressResult,
  shippingResult,
  escalationTicket,
  intent,
}) {
  const parts = [];

  if (orderResult?.ok) {
    const o = orderResult.order;
    const itemSummary = o.items.map((it) => `${it.name} (×${it.qty})`).join(", ");
    parts.push(
      `I looked up order **${o.id}** — status is **${o.status.toUpperCase()}** ($${o.total.toFixed(2)} for ${itemSummary}).`
    );
    if (o.deliveredDate) {
      parts.push(`It was delivered on **${o.deliveredDate}** via ${o.carrier} (tracking: \`${o.trackingNumber}\`).`);
    } else if (o.shippedDate) {
      parts.push(`It shipped on **${o.shippedDate}** via ${o.carrier} (tracking: \`${o.trackingNumber}\`).`);
    } else {
      parts.push(`It has not shipped yet, so eligible pre-shipment changes carry zero fee.`);
    }
  } else if (orderResult && !orderResult.ok) {
    parts.push(orderResult.error);
  }

  if (addressResult) {
    if (addressResult.ok) {
      parts.push(
        `Done — I updated the shipping address for **${addressResult.orderId}** to:\n> ${addressResult.newAddress}\n\nNo modification fee was charged because the order is still in \`processing\` status.`
      );
    } else if (addressResult.requiresEscalation) {
      parts.push(
        `I cannot update **${addressResult.orderId}** automatically because it is already **${addressResult.status}**. Once handed to the carrier, a specialist must request a package intercept.`
      );
    } else {
      parts.push(addressResult.error);
    }
  }

  // A decided request is final, so its status replaces the eligibility answer.
  const refundDecided = refundTicket && refundTicket.refund.status !== "pending_approval";
  if (refundResult?.ok && !refundDecided) {
    if (refundResult.eligible) {
      const feeLine =
        refundResult.returnFee > 0
          ? `A flat **$${refundResult.returnFee.toFixed(2)}** return label fee applies (waived for NovaCart Plus members and defective claims).`
          : `Return label fee: **$0.00**.`;
      parts.push(
        `**Refund eligibility:** Yes — ${refundResult.reason}\n- Estimated refundable amount: **$${refundResult.refundableAmount.toFixed(2)}**\n- ${feeLine}\n- Payout timing: ${refundResult.payoutTimeline}.`
      );
    } else {
      parts.push(
        `**Refund eligibility:** Not automatically eligible — ${refundResult.reason}`
      );
    }
  }

  if (refundTicket) {
    parts.push(describeRefundRequest(refundTicket));
  } else if (refundRequestError) {
    parts.push(`**Refund request not created:** ${refundRequestError}`);
  } else if (intent.asksRefundStatus && refundResult?.ok) {
    parts.push(`There is no refund request for **${refundResult.orderId}** yet.`);
  }

  if (shippingResult?.ok) {
    const costText = shippingResult.cost === 0 ? "**Free**" : `**$${shippingResult.cost.toFixed(2)}**`;
    parts.push(
      `**${shippingResult.shippingTier} (${shippingResult.destinationRegion}):** arrives in **${shippingResult.eta}** — estimated cost ${costText}.${
        shippingResult.note ? ` ${shippingResult.note}` : ""
      }`
    );
  }

  if (parts.length === 0 && sources.length > 0) {
    const top = sources[0];
    const cleanExcerpt = top.excerpt.replace(/\n{2,}/g, "\n").trim();
    parts.push(`Based on **${top.title} (${top.section})** [1]:\n\n${cleanExcerpt}`);
    if (sources.length > 1) {
      const follow = sources[1];
      const snippet = follow.excerpt.split("\n").slice(0, 2).join(" ").trim();
      if (snippet.length > 20) {
        parts.push(`Related detail from **${follow.title}** [2]: ${snippet}`);
      }
    }
  } else if (parts.length > 0 && sources.length > 0 && !escalationTicket) {
    parts.push(`Policy basis: **${sources[0].title}** — ${sources[0].section} [1].`);
  }

  if (parts.length === 0) {
    parts.push(
      `I couldn't find a verified policy covering *"${message.trim()}"* in the current knowledge base, so I don't want to guess.`
    );
  }

  if (escalationTicket) {
    const sla =
      escalationTicket.priority === "urgent"
        ? "under 30 minutes"
        : escalationTicket.priority === "high"
          ? "under 2 hours"
          : "under 1 business day";
    parts.push(
      `---\n**Escalated to a human specialist** (Ticket **${escalationTicket.id}** · Priority: **${escalationTicket.priority.toUpperCase()}**)\n- **Reason:** ${escalationTicket.reason}\n- **Target response:** ${sla}\n- A full brief with your context and matched policy notes is now waiting in the **Escalations** tab.`
    );
  } else if (intent.wantsRefund && refundResult && !refundResult.eligible && !refundTicket) {
    parts.push(`If you'd like an exception review, ask me to escalate this order to a human specialist.`);
  }

  return parts.join("\n\n") + formatSourcesFooter(sources);
}

export async function runSupportAgent({
  message,
  conversationId,
  ownerId = null,
  store,
  ragIndex,
  emit = () => {},
  streamDelayMs = 14,
}) {
  const startedAt = Date.now();
  const intent = detectIntent(message);
  const trace = [];
  const toolResults = {};
  let sources = [];
  let escalationTicket = null;

  const runToolStep = async (name, args) => {
    const callId = `${name}-${trace.length + 1}`;
    emit({ type: "tool.call", callId, name, args });
    const t0 = Date.now();
    const result = await executeTool(name, args, {
      store,
      ragIndex,
      ownerId,
      conversationId,
    });
    const durationMs = Date.now() - t0;
    const entry = { callId, name, args, ok: result.ok, durationMs, summary: summarizeToolResult(name, result) };
    trace.push(entry);
    emit({ type: "tool.result", ...entry, result });
    toolResults[name] = result;
    return result;
  };

  emit({ type: "agent.thinking", status: "Planning steps and checking policies..." });

  // Step 1: Always search documentation for grounded policy citations
  const categoryHint = pickCategoryHint(message);
  const kbRes = await runToolStep("search_knowledge_base", {
    query: message,
    ...(categoryHint ? { category: categoryHint } : {}),
  });
  sources = kbRes.sources || [];
  if (sources.length === 0 && categoryHint) {
    // Broaden search across all categories if hint was too narrow
    const broadRes = await runToolStep("search_knowledge_base", { query: message });
    sources = broadRes.sources || [];
  }
  emit({ type: "rag.sources", sources });

  // Step 2: Order lookup if referenced
  let orderResult = null;
  if (intent.orderId) {
    orderResult = await runToolStep("lookup_order", { orderId: intent.orderId });
  }

  // Step 3: Specific multi-step tool executions
  let refundResult = null;
  if (intent.wantsRefund && intent.orderId) {
    refundResult = await runToolStep("check_refund_eligibility", {
      orderId: intent.orderId,
      isDefective: intent.isDefective,
    });
  }

  // An eligible refund waits for a person. Nothing here can issue it.
  let refundTicket = refundResult?.existingRequest || null;
  let refundRequestError = null;
  if (refundResult?.eligible && !refundTicket && intent.wantsRefundRequest) {
    const request = await runToolStep("request_refund", {
      orderId: intent.orderId,
      isDefective: intent.isDefective,
      summary: `Customer asked: "${message.trim().slice(0, 300)}"`,
      sources: sources.map((s) => ({ title: s.title, section: s.section, score: s.score })),
    });
    if (request.ok) {
      refundTicket = request.ticket;
      if (request.created) emit({ type: "ticket.created", ticket: refundTicket });
    } else {
      refundRequestError = request.error;
    }
  }

  let addressResult = null;
  if (intent.wantsAddressUpdate && intent.orderId) {
    const newAddr = extractNewAddress(message);
    if (newAddr) {
      addressResult = await runToolStep("update_shipping_address", {
        orderId: intent.orderId,
        newAddress: newAddr,
      });
    }
  }

  let shippingResult = null;
  if (intent.wantsShippingEta) {
    const lower = message.toLowerCase();
    const region =
      lower.includes("apac") || lower.includes("bangladesh") || lower.includes("india") || lower.includes("asia")
        ? "APAC"
        : lower.includes("europe") || lower.includes("uk")
          ? "Europe"
          : "Domestic";
    const tier = lower.includes("overnight")
      ? "Overnight"
      : lower.includes("express")
        ? "Express"
        : "Standard";
    shippingResult = await runToolStep("calculate_shipping_eta", {
      destinationRegion: region,
      shippingTier: tier,
      orderTotal: orderResult?.ok ? orderResult.order.total : 0,
      plusMember: orderResult?.ok ? orderResult.order.plusMember : false,
    });
  }

  // Step 4: Escalation evaluation
  const needsEscalation =
    intent.isSecurityEmergency ||
    intent.isBillingDispute ||
    intent.wantsHuman ||
    intent.isAngry ||
    Boolean(addressResult?.requiresEscalation) ||
    // With a refund request, the case is already waiting for a person.
    (intent.isDefective && refundResult?.eligible && !refundTicket) ||
    (sources.length === 0 && !orderResult && !shippingResult);

  if (needsEscalation) {
    let urgency = "normal";
    let category = categoryHint || "General";
    let reason = "Customer requested human specialist assistance.";
    let recommendedAction = "Review the conversation brief and reply directly from the Escalations queue.";

    if (intent.isSecurityEmergency) {
      urgency = "urgent";
      category = "Security";
      reason = "Possible unauthorized account access or fraud detected.";
      recommendedAction = "Verify customer identity immediately and initiate a temporary account freeze if confirmed.";
    } else if (intent.isBillingDispute) {
      urgency = "urgent";
      category = "Billing";
      reason = "Settled duplicate charge or billing dispute requires financial reversal authority.";
      recommendedAction = "Audit payment processor settlements, reverse duplicate capture if posted, and confirm receipt.";
    } else if (addressResult?.requiresEscalation) {
      urgency = "high";
      category = "Shipping";
      reason = `Order ${intent.orderId} already shipped; specialist needed to submit carrier intercept.`;
      recommendedAction = `Contact ${orderResult?.order?.carrier || "carrier"} for tracking ${
        orderResult?.order?.trackingNumber || "N/A"
      } to intercept or reroute package.`;
    } else if (intent.isDefective && refundResult?.eligible) {
      urgency = "high";
      category = "Returns";
      reason = `Defective item claim on ${intent.orderId} eligible under 90-day coverage.`;
      recommendedAction = "Request fault photo, generate prepaid return label, and approve replacement or refund.";
    } else if (intent.isAngry) {
      urgency = "high";
      reason = "Elevated customer frustration detected; prioritizing warm specialist takeover.";
    } else if (sources.length === 0) {
      urgency = "normal";
      reason = "Question fell outside verified company documentation; routed to avoid guessing.";
      recommendedAction = "Answer directly and consider publishing a new Knowledge Base article for this topic.";
    }

    const summary = [
      `Customer asked: "${message.trim().slice(0, 300)}"`,
      orderResult?.ok ? `Order ${orderResult.order.id}: ${orderResult.order.status}, $${orderResult.order.total.toFixed(2)}.` : "",
      refundResult?.ok ? `Refund check: eligible=${refundResult.eligible}, refundable=$${refundResult.refundableAmount.toFixed(2)}.` : "",
      sources.length ? `Top policy source: ${sources[0].title} (${sources[0].section}).` : "No strong KB match found.",
    ]
      .filter(Boolean)
      .join(" ");

    const escRes = await runToolStep("escalate_to_human", {
      subject: `${category}: ${reason.slice(0, 88)}`,
      reason,
      urgency,
      category,
      orderId: intent.orderId || undefined,
      summary,
      recommendedAction,
      sources: sources.map((s) => ({ title: s.title, section: s.section, score: s.score })),
    });
    if (escRes.ok) {
      escalationTicket = escRes.ticket;
      emit({ type: "escalation.created", ticket: escalationTicket });
    }
  }

  // Step 5: Optional external LLM synthesis, falling back to deterministic grounded reply
  let reply = await synthesizeWithLLM({
    question: message,
    sources,
    toolResults,
    escalated: Boolean(escalationTicket),
  });
  const mode = reply ? "llm" : "grounded-local";

  if (!reply) {
    reply = buildGroundedReply({
      message,
      sources,
      orderResult,
      refundResult,
      refundTicket,
      refundRequestError,
      addressResult,
      shippingResult,
      escalationTicket,
      intent,
    });
  }

  if (escalationTicket && store.isUnsaved(escalationTicket.id, ownerId)) {
    reply +=
      "\n\n**Note:** this ticket could not be saved to your account yet, so it may be lost if the server restarts.";
  }

  // Step 6: Stream tokens smoothly over WebSocket
  const tokens = reply.match(/\S+\s*/g) || [reply];
  for (const chunk of tokens) {
    emit({ type: "token", text: chunk });
    if (streamDelayMs > 0) {
      await new Promise((r) => setTimeout(r, streamDelayMs));
    }
  }

  const latencyMs = Date.now() - startedAt;
  const resultPayload = {
    id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    role: "assistant",
    content: reply,
    sources,
    toolTrace: trace,
    ticket: escalationTicket,
    refundTicket,
    mode,
    latencyMs,
    createdAt: new Date().toISOString(),
  };

  emit({ type: "message.complete", message: resultPayload });
  return resultPayload;
}

function summarizeToolResult(name, result) {
  if (!result.ok) return result.error || "Action blocked by policy";
  switch (name) {
    case "search_knowledge_base":
      return `Matched ${result.count} policy passage${result.count === 1 ? "" : "s"}`;
    case "lookup_order":
      return `Order ${result.order.id} (${result.order.status}, $${result.order.total.toFixed(2)})`;
    case "check_refund_eligibility":
      return result.eligible
        ? `Eligible ($${result.refundableAmount.toFixed(2)} refundable)`
        : `Outside ${result.windowDays}-day window`;
    case "request_refund":
      return `${result.created ? "Waiting for approval" : "Request already exists"} (${money(result.ticket.refund.amount)})`;
    case "calculate_shipping_eta":
      return `${result.shippingTier}: ${result.eta}`;
    case "update_shipping_address":
      return `Updated ${result.orderId} address ($0 fee)`;
    case "escalate_to_human":
    case "create_support_ticket":
      return `Ticket ${result.ticket.id} (${result.ticket.priority})`;
    default:
      return "Completed";
  }
}
