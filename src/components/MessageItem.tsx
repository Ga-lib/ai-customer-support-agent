import React from "react";
import { AlertTriangle, Bot, CheckCircle2, Clock, User, UserCheck, Wrench } from "lucide-react";
import type { ChatMessage, RefundTicket } from "../types";
import { MarkdownText } from "./MarkdownText";
import { RefundStatus } from "./RefundPanel";

interface MessageItemProps {
  message: ChatMessage;
  onInspect: (message: ChatMessage) => void;
  /** The refund request in this answer, as it is now. */
  refundTicket?: RefundTicket | null;
  onOpenEscalations: (ticketId: string) => void;
  isSelected: boolean;
}

export const MessageItem: React.FC<MessageItemProps> = ({
  message,
  refundTicket,
  onInspect,
  onOpenEscalations,
  isSelected,
}) => {
  const isUser = message.role === "user";
  const isHuman = message.role === "human";
  const timeLabel = new Date(message.createdAt).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });

  return (
    <article
      className={`msg-row ${isUser ? "msg-user" : "msg-agent"} ${isHuman ? "msg-human" : ""} ${
        isSelected ? "msg-selected" : ""
      }`}
    >
      <div className="msg-avatar" aria-hidden="true">
        {isUser ? <User size={16} /> : isHuman ? <UserCheck size={16} /> : <Bot size={16} />}
      </div>

      <div className="msg-content">
        <div className="msg-meta">
          <span className="msg-author">
            {isUser ? "You" : isHuman ? message.author || "Support Specialist" : "SupportPilot"}
          </span>
          {isHuman && <span className="badge badge-emerald">Human Reply</span>}
          <span className="msg-time">{timeLabel}</span>
          {!isUser && message.latencyMs !== undefined && !message.streaming && (
            <span className="msg-latency">
              <Clock size={11} /> {message.latencyMs}ms
            </span>
          )}
        </div>

        <div className="msg-bubble">
          {message.content ? (
            <MarkdownText text={message.content} />
          ) : (
            <div className="typing-dots" aria-label="Preparing response">
              <span />
              <span />
              <span />
            </div>
          )}
          {message.streaming && message.content && <span className="stream-cursor" aria-hidden="true" />}
        </div>

        {refundTicket && !message.streaming && (
          <RefundStatus ticket={refundTicket} onOpen={() => onOpenEscalations(refundTicket.id)} />
        )}

        {!isUser && !isHuman && ((message.toolTrace && message.toolTrace.length > 0) || message.ticket) && (
          <div className="msg-footer">
            {message.toolTrace && message.toolTrace.length > 0 && (
              <button type="button" className="trace-chip" onClick={() => onInspect(message)}>
                <Wrench size={12} />
                <span>
                  {message.toolTrace.length} step{message.toolTrace.length === 1 ? "" : "s"}
                </span>
                {message.sources && message.sources.length > 0 && (
                  <>
                    <span className="dot-sep">·</span>
                    <span>
                      {message.sources.length} source{message.sources.length === 1 ? "" : "s"}
                    </span>
                  </>
                )}
              </button>
            )}

            {message.ticket && (
              <button type="button" className="escalation-chip" onClick={() => onOpenEscalations(message.ticket!.id)}>
                <AlertTriangle size={12} />
                <span>Ticket {message.ticket.id}</span>
                <span className="dot-sep">·</span>
                <span>{message.ticket.priority.toUpperCase()}</span>
              </button>
            )}

            {!message.streaming && !message.ticket && (
              <span className="resolved-chip">
                <CheckCircle2 size={12} /> Grounded
              </span>
            )}
          </div>
        )}
      </div>
    </article>
  );
};
