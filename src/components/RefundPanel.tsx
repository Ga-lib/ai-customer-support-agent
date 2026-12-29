import React, { useRef, useState } from "react";
import { BadgeDollarSign, Check, X } from "lucide-react";
import type { RefundDecision, RefundEvent, RefundRequest, RefundTicket } from "../types";

const STATUS: Record<RefundRequest["status"], { label: string; badge: string }> = {
  pending_approval: { label: "Refund pending", badge: "badge-amber" },
  issued: { label: "Refund issued", badge: "badge-emerald" },
  rejected: { label: "Refund rejected", badge: "badge-rose" },
};

const EVENT: Record<RefundEvent["action"], string> = {
  requested: "Requested",
  amount_changed: "Amount changed",
  approved: "Approved",
  issued: "Marked as issued",
  rejected: "Rejected",
};

const money = (amount: number) => `$${amount.toFixed(2)}`;
const dateTime = (iso: string) => new Date(iso).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });

export const RefundBadge: React.FC<{ status: RefundRequest["status"] }> = ({ status }) => (
  <span className={`badge refund-badge ${STATUS[status].badge}`}>{STATUS[status].label}</span>
);

const RefundHistory: React.FC<{ history: RefundEvent[] }> = ({ history }) => (
  <ol className="refund-history">
    {history.map((event, i) => (
      <li key={`${event.action}-${i}`}>
        <strong>{EVENT[event.action]}</strong>
        {event.amount !== undefined && ` · ${money(event.amount)}`} · {event.by}
        <time dateTime={event.at}>{dateTime(event.at)}</time>
        {event.reason && <p>{event.reason}</p>}
      </li>
    ))}
  </ol>
);

/** What the customer sees under the chat answer. It changes live when somebody decides. */
export const RefundStatus: React.FC<{ ticket: RefundTicket; onOpen: () => void }> = ({ ticket, onOpen }) => {
  const { refund } = ticket;
  return (
    <section className="refund-card" aria-label={`Refund for ${refund.orderId}`}>
      <div className="refund-head" role="status">
        <RefundBadge status={refund.status} />
        <strong>
          {money(refund.amount)} · {refund.orderId}
        </strong>
      </div>
      <RefundHistory history={refund.history} />
      <button type="button" className="btn-secondary" onClick={onOpen}>
        Open the request
      </button>
    </section>
  );
};

/** One refund request. The buttons show only to somebody who may decide it. */
export const RefundPanel: React.FC<{
  refund: RefundRequest;
  /** Why this person cannot decide the request, or null when they can. */
  blockedNote: string | null;
  onDecide: (decision: RefundDecision) => Promise<void>;
}> = ({ refund, blockedNote, onDecide }) => {
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false); // set at once, so the second tap of a double tap is ignored

  const decide = async (decision: RefundDecision) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      await onDecide(decision);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  return (
    <section className="refund-card" aria-label="Refund approval">
      <div className="refund-head">
        <BadgeDollarSign size={16} aria-hidden="true" />
        <strong>Refund for {refund.orderId}</strong>
        <RefundBadge status={refund.status} />
      </div>

      <dl className="refund-figures">
        <div>
          <dt>Order total</dt>
          <dd>{money(refund.orderTotal)}</dd>
        </div>
        <div>
          <dt>Return fee</dt>
          <dd>{money(refund.fee)}</dd>
        </div>
        <div>
          <dt>Refund amount</dt>
          <dd className="refund-amount">{money(refund.amount)}</dd>
        </div>
      </dl>
      <p className="refund-policy">{refund.policyReason}</p>

      {refund.status === "pending_approval" && blockedNote && <p className="refund-policy">{blockedNote}</p>}

      {refund.status === "pending_approval" &&
        !blockedNote &&
        (rejecting ? (
          <form
            className="form-stack"
            onSubmit={(e) => {
              e.preventDefault();
              void decide({ decision: "reject", reason: reason.trim() });
            }}
          >
            <label>
              Reason for rejecting (the customer will see it)
              <textarea
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                rows={3}
                maxLength={500}
                autoFocus
              />
            </label>
            <div className="refund-actions">
              <button type="submit" className="btn-primary btn-danger" disabled={busy || reason.trim().length < 3}>
                Reject refund
              </button>
              <button type="button" className="btn-secondary" onClick={() => setRejecting(false)} disabled={busy}>
                Back
              </button>
            </div>
          </form>
        ) : (
          <div className="refund-actions">
            <button
              type="button"
              className="btn-primary"
              onClick={() => void decide({ decision: "approve" })}
              disabled={busy}
            >
              <Check size={15} /> Approve {money(refund.amount)}
            </button>
            <button type="button" className="btn-secondary" onClick={() => setRejecting(true)} disabled={busy}>
              <X size={15} /> Reject
            </button>
          </div>
        ))}

      <RefundHistory history={refund.history} />
      <p className="muted-text">Demo only: no real money moves.</p>
    </section>
  );
};
