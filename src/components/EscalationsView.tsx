import React, { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, Clock, Send, ShieldAlert } from "lucide-react";
import type { RefundDecision, RefundTicket, Role, SupportTicket } from "../types";
import { RefundBadge, RefundPanel } from "./RefundPanel";

/** Why this person cannot change a refund request, or null when they can. */
function refundBlock(ticket: SupportTicket, role: Role | null, demoView: "customer" | "reviewer"): string | null {
  if (!ticket.refund || ticket.forReview) return null;
  if (role === "demo") return demoView === "reviewer" ? null : "Waiting for a reviewer. Switch to Reviewer above to decide it.";
  if (role === "reviewer") return "This is your own request, so another reviewer must decide it.";
  return "A reviewer will read this request and decide. The answer shows here and in the chat.";
}

interface EscalationsViewProps {
  /** Null until the server has said who this is. */
  role: Role | null;
  demoView: "customer" | "reviewer";
  onDemoView: (view: "customer" | "reviewer") => void;
  tickets: SupportTicket[];
  /** The ticket opened from the chat, if any. */
  openTicketId: string | null;
  onUpdateStatus: (ticketId: string, status: SupportTicket["status"]) => Promise<void>;
  onSendReply: (ticketId: string, body: string) => Promise<boolean>;
  onDecideRefund: (ticket: RefundTicket, decision: RefundDecision) => Promise<void>;
}

export const EscalationsView: React.FC<EscalationsViewProps> = ({
  role,
  demoView,
  onDemoView,
  tickets,
  openTicketId,
  onUpdateStatus,
  onSendReply,
  onDecideRefund,
}) => {
  const [filter, setFilter] = useState<"all" | SupportTicket["status"]>("all");
  const [selectedId, setSelectedId] = useState<string | null>(openTicketId || tickets[0]?.id || null);
  const detailRef = useRef<HTMLDivElement | null>(null);
  const [replyText, setReplyText] = useState("");
  const [sending, setSending] = useState(false);

  const filtered = useMemo(
    () => (filter === "all" ? tickets : tickets.filter((t) => t.status === filter)),
    [tickets, filter]
  );

  const active = filtered.find((t) => t.id === selectedId) || filtered[0] || null;
  const blockedNote = active && refundBlock(active, role, demoView);

  // On a phone the list sits above the ticket, so bring the opened one into view.
  useEffect(() => {
    if (openTicketId) detailRef.current?.scrollIntoView({ block: "start" });
  }, [openTicketId]);

  const handleReply = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!active || !replyText.trim()) return;
    setSending(true);
    try {
      if (await onSendReply(active.id, replyText.trim())) setReplyText("");
    } finally {
      setSending(false);
    }
  };

  const priorityClass = (p: SupportTicket["priority"]) =>
    p === "urgent" ? "badge-rose" : p === "high" ? "badge-amber" : "badge-sky";

  const statusLabel = (s: SupportTicket["status"]) =>
    s === "in_progress" ? "In Progress" : s === "resolved" ? "Resolved" : "Open";

  return (
    <section className="panel-shell esc-shell">
      <div className="view-header">
        <div>
          <h2>Human Escalation Queue</h2>
          <p className="muted-text">
            {role === "reviewer"
              ? "You are a reviewer: refund requests from signed-in customers, and your own tickets."
              : "Refunds waiting for approval, and complex, urgent, or policy-exception tickets for a specialist."}
          </p>
          {role === "demo" && (
            <div className="pill-row demo-view" role="group" aria-label="Demo view">
              <span className="muted-text">View the demo as</span>
              {(["customer", "reviewer"] as const).map((view) => (
                <button
                  key={view}
                  type="button"
                  className={`filter-pill ${demoView === view ? "active" : ""}`}
                  aria-pressed={demoView === view}
                  onClick={() => onDemoView(view)}
                >
                  {view === "customer" ? "Customer" : "Reviewer"}
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="pill-row">
          {(["all", "open", "in_progress", "resolved"] as const).map((status) => (
            <button
              key={status}
              type="button"
              className={`filter-pill ${filter === status ? "active" : ""}`}
              onClick={() => setFilter(status)}
            >
              {status === "all" ? "All" : statusLabel(status)}
            </button>
          ))}
        </div>
      </div>

      <div className="esc-grid">
        <div className="esc-list">
          {filtered.length === 0 ? (
            <div className="empty-card">
              <CheckCircle2 size={22} />
              <p>No tickets in this queue.</p>
            </div>
          ) : (
            filtered.map((t) => (
              <button
                key={t.id}
                type="button"
                className={`esc-card ${active?.id === t.id ? "active" : ""}`}
                onClick={() => setSelectedId(t.id)}
              >
                <div className="kb-card-top">
                  <span className="mono-id">{t.id}</span>
                  <span className={`badge ${priorityClass(t.priority)}`}>{t.priority}</span>
                  {t.refund ? (
                    <RefundBadge status={t.refund.status} />
                  ) : (
                    <span className="badge badge-neutral">{statusLabel(t.status)}</span>
                  )}
                </div>
                <h3>{t.subject}</h3>
                <p>{t.reason}</p>
              </button>
            ))
          )}
        </div>

        <div className="esc-detail" ref={detailRef}>
          {active ? (
            <>
              <div className="esc-detail-head">
                <div>
                  <div className="kb-card-top">
                    <span className="mono-id">{active.id}</span>
                    <span className={`badge ${priorityClass(active.priority)}`}>{active.priority}</span>
                    <span className="badge badge-sky">{active.category}</span>
                    {active.orderId && <span className="badge badge-neutral">{active.orderId}</span>}
                  </div>
                  <h3>{active.subject}</h3>
                  <span className="msg-time">
                    <Clock size={12} /> Created {new Date(active.createdAt).toLocaleString()}
                  </span>
                </div>

                <select
                  aria-label="Update ticket status"
                  className="status-select"
                  value={active.status}
                  disabled={Boolean(blockedNote)}
                  onChange={(e) => onUpdateStatus(active.id, e.target.value as SupportTicket["status"])}
                >
                  <option value="open">Open</option>
                  <option value="in_progress">In Progress</option>
                  <option value="resolved" disabled={active.refund?.status === "pending_approval"}>
                    Resolved
                  </option>
                </select>
              </div>

              {active.refund && (
                <RefundPanel
                  key={active.id}
                  refund={active.refund}
                  blockedNote={blockedNote}
                  onDecide={async (decision) => {
                    setFilter("all"); // a decided ticket is resolved: keep it on the screen
                    setSelectedId(active.id);
                    await onDecideRefund(active as RefundTicket, decision);
                  }}
                />
              )}

              <div className="brief-card">
                <div className="brief-row">
                  <ShieldAlert size={15} />
                  <div>
                    <strong>Escalation Reason</strong>
                    <p>{active.reason}</p>
                  </div>
                </div>
                <div className="brief-row">
                  <AlertTriangle size={15} />
                  <div>
                    <strong>Handoff Summary</strong>
                    <p>{active.summary}</p>
                  </div>
                </div>
                <div className="brief-row recommended">
                  <CheckCircle2 size={15} />
                  <div>
                    <strong>Recommended Next Step</strong>
                    <p>{active.recommendedAction}</p>
                  </div>
                </div>
              </div>

              {active.sources && active.sources.length > 0 && (
                <div className="esc-sources">
                  <h4>Matched Policy Passages</h4>
                  {active.sources.map((s, idx) => (
                    <div key={`${s.title}-${idx}`} className="source-mini">
                      <span>{s.title}</span>
                      <span className="muted-text">{s.section}</span>
                    </div>
                  ))}
                </div>
              )}

              <div className="reply-thread">
                <h4>Specialist Responses ({active.replies.length})</h4>
                {active.replies.length === 0 ? (
                  <p className="muted-text">No specialist replies yet. Replies push live to the customer chat.</p>
                ) : (
                  active.replies.map((r) => (
                    <div key={r.id} className="reply-card">
                      <div className="msg-meta">
                        <span className="msg-author">{r.author}</span>
                        <span className="msg-time">{new Date(r.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>
                      </div>
                      <p>{r.body}</p>
                    </div>
                  ))
                )}
              </div>

              {!blockedNote && (
                <form onSubmit={handleReply} className="reply-composer">
                  <input
                    value={replyText}
                    onChange={(e) => setReplyText(e.target.value)}
                    placeholder="Write a specialist reply (streams directly to customer chat)..."
                    maxLength={2000}
                  />
                  <button type="submit" className="btn-primary" disabled={sending || !replyText.trim()}>
                    <Send size={14} /> Send
                  </button>
                </form>
              )}
            </>
          ) : (
            <div className="empty-card">Select a ticket to inspect its handoff brief.</div>
          )}
        </div>
      </div>
    </section>
  );
};
