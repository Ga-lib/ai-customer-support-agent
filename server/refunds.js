import crypto from "node:crypto";

const DAY_MS = 24 * 60 * 60 * 1000;
const RETURN_FEE = 6.5;

export function daysBetween(isoDate, nowDate = new Date()) {
  const parsed = new Date(isoDate);
  if (Number.isNaN(parsed.getTime())) return null;
  return Math.max(0, Math.floor((nowDate.getTime() - parsed.getTime()) / DAY_MS));
}

/**
 * The refund policy. The chat answer, the request and the recheck at approval all use this,
 * so the amount always comes from the order and never from a browser.
 */
export function evaluateRefund(order, { isDefective = false, now = new Date() } = {}) {
  const defective = Boolean(isDefective || order.isDefectiveReported);
  const standardWindow = order.plusMember ? 45 : 30;
  const effectiveWindow = defective ? 90 : standardWindow;
  const base = { orderId: order.id, status: order.status, isDefectiveClaim: defective, orderTotal: order.total };

  if (!order.deliveredDate) {
    const processing = order.status === "processing";
    return {
      ...base,
      eligible: processing,
      windowDays: effectiveWindow,
      daysSinceDelivery: null,
      returnFee: 0,
      refundableAmount: processing ? order.total : 0,
      payoutTimeline: "5–7 business days (cards) or 1–2 business days (wallets)",
      reason: processing
        ? "Order has not shipped yet and can be canceled for a full refund with zero fee."
        : "Order is currently in transit. A carrier intercept or delivery refusal is required before refunding.",
    };
  }

  const days = daysBetween(order.deliveredDate, now);
  const eligible = days !== null && days <= effectiveWindow;
  const returnFee = !eligible || defective || order.plusMember ? 0 : RETURN_FEE;

  return {
    ...base,
    plusMember: order.plusMember,
    deliveredDate: order.deliveredDate,
    daysSinceDelivery: days,
    windowDays: effectiveWindow,
    eligible,
    returnFee,
    refundableAmount: eligible ? Number(Math.max(0, order.total - returnFee).toFixed(2)) : 0,
    payoutTimeline: "5–7 business days (cards) or 1–2 business days (wallets) after inspection",
    reason: eligible
      ? defective
        ? `Eligible under the 90-day defective item coverage (${days} days since delivery) with a prepaid return label.`
        : `Eligible within the ${standardWindow}-day return window (${days} days since delivery).`
      : `Outside the ${effectiveWindow}-day return window (${days} days since delivery). Human review required for exceptions.`,
  };
}

export const money = (amount) => `$${Number(amount).toFixed(2)}`;

/** Always the same for one owner and order, so asking twice cannot create two refunds. */
export function refundTicketId(orderId, ownerId) {
  const hash = crypto.createHash("sha256").update(`${ownerId || "local"}:${orderId}`).digest("hex");
  return `RFD-${orderId.replace(/^NC-/, "")}-${hash.slice(0, 12).toUpperCase()}`;
}

/** The figures a reviewer sees, taken from one evaluation. */
function figures(check) {
  return {
    amount: check.refundableAmount,
    fee: check.returnFee,
    orderTotal: check.orderTotal,
    policyReason: check.reason,
  };
}

export function newRefund(check, at) {
  return {
    status: "pending_approval",
    orderId: check.orderId,
    isDefectiveClaim: check.isDefectiveClaim,
    ...figures(check),
    revision: 1,
    history: [{ action: "requested", by: "Customer", at, amount: check.refundableAmount }],
  };
}

/**
 * Applies a reviewer's decision. Returns { refund } to store and, when nothing was decided,
 * an { error } to show. `order` is the server's own copy, read at the moment of the decision.
 */
export function decide(refund, { decision, reason = "", revision, by }, order, now) {
  if (refund.status !== "pending_approval") {
    const done = refund.status === "issued" ? "approved" : "rejected";
    return { error: `This refund was already ${done}. Nothing was changed.` };
  }
  // The reviewer must decide on the figures now stored, not on an older screen.
  if (revision !== refund.revision) {
    return { error: "This request changed. Check the new amount and decide again." };
  }

  const at = now.toISOString();
  const add = (...entries) => [...refund.history, ...entries];
  if (decision === "reject") {
    return {
      refund: {
        ...refund,
        status: "rejected",
        revision: refund.revision + 1,
        history: add({ action: "rejected", by, at, reason }),
      },
    };
  }

  const check = order && evaluateRefund(order, { isDefective: refund.isDefectiveClaim, now });
  if (!check?.eligible) {
    return {
      error: `This order is no longer eligible, so nothing was refunded. ${check ? check.reason : "The order was not found."}`,
    };
  }
  if (check.refundableAmount !== refund.amount || check.returnFee !== refund.fee) {
    return {
      refund: {
        ...refund,
        ...figures(check),
        revision: refund.revision + 1,
        history: add({ action: "amount_changed", by: "SupportPilot", at, amount: check.refundableAmount }),
      },
      error: `The amount changed from ${money(refund.amount)} to ${money(check.refundableAmount)}, so nothing was refunded. Check it and approve again.`,
    };
  }
  return {
    refund: {
      ...refund,
      ...figures(check),
      status: "issued",
      revision: refund.revision + 1,
      history: add(
        { action: "approved", by, at, amount: check.refundableAmount },
        { action: "issued", by: "SupportPilot", at, amount: check.refundableAmount }
      ),
    },
  };
}
