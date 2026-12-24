import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { onAuthStateChanged, type User } from "firebase/auth";
import {
  Activity,
  AlertTriangle,
  BookOpen,
  ExternalLink,
  LogIn,
  LogOut,
  MessageSquare,
  Moon,
  Package,
  Send,
  Sparkles,
  Sun,
  Wrench,
} from "lucide-react";
import { auth, getStandaloneUrl, normalizeLocalhost, signInWithGoogle, signOutUser } from "./firebase";
import { MessageItem } from "./components/MessageItem";
import { KnowledgeBaseView } from "./components/KnowledgeBaseView";
import { EscalationsView } from "./components/EscalationsView";
import type {
  ChatMessage,
  KnowledgeArticle,
  OrderRecord,
  QuickPrompt,
  RagSource,
  SupportTicket,
  ToolTraceItem,
} from "./types";

type TabId = "chat" | "kb" | "escalations";
type ConnectionState = "connecting" | "live" | "offline";

/** Keeps an anonymous visitor's demo data apart from everyone else's. */
function loadVisitorId(): string {
  const fresh = crypto.randomUUID();
  try {
    const saved = localStorage.getItem("supportpilot-visitor");
    if (saved) return saved;
    localStorage.setItem("supportpilot-visitor", fresh);
  } catch {
    // Storage is blocked: the demo data lasts until the page is reloaded.
  }
  return fresh;
}

const VISITOR_ID = loadVisitorId();
const CONVERSATION_ID = `conv-${Math.random().toString(36).slice(2, 10)}`;

export function App() {
  const [theme, setTheme] = useState<"dark" | "light">("dark");
  const [activeTab, setActiveTab] = useState<TabId>("chat");
  const [user, setUser] = useState<User | null>(null);
  const [authBanner, setAuthBanner] = useState<{ message: string; showLink: boolean } | null>(null);

  const [connState, setConnState] = useState<ConnectionState>("connecting");
  const [quickPrompts, setQuickPrompts] = useState<QuickPrompt[]>([]);
  const [articles, setArticles] = useState<KnowledgeArticle[]>([]);
  const [orders, setOrders] = useState<OrderRecord[]>([]);
  const [tickets, setTickets] = useState<SupportTicket[]>([]);

  const [messages, setMessages] = useState<ChatMessage[]>([
    {
      id: "welcome-1",
      role: "assistant",
      content:
        "Welcome to **SupportPilot**. Ask about shipping, returns, warranties, billing, or include an order ID like `NC-1042`, `NC-1088`, `NC-1104`, or `NC-1120` to run a live multi-step check.\n\nIf an issue needs special authority (like a duplicate charge or post-shipment intercept), I'll prepare a full handoff brief in the **Escalations** tab.",
      createdAt: new Date().toISOString(),
    },
  ]);
  const [input, setInput] = useState("");
  const [thinkingStatus, setThinkingStatus] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

  const [liveTrace, setLiveTrace] = useState<ToolTraceItem[]>([]);
  const [liveSources, setLiveSources] = useState<RagSource[]>([]);
  const [inspectedMsgId, setInspectedMsgId] = useState<string | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const streamingMsgIdRef = useRef<string | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    normalizeLocalhost();
    if (!auth) return;
    return onAuthStateChanged(auth, (current) => {
      setUser(current);
      if (current) setAuthBanner(null);
    });
  }, []);

  const authHeaders = useCallback(async (): Promise<Record<string, string>> => {
    if (!user) return { "Content-Type": "application/json", "X-Visitor-Id": VISITOR_ID };
    const token = await user.getIdToken();
    return {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    };
  }, [user]);

  const authHeadersRef = useRef(authHeaders);

  // Tells the server whose live updates this tab should receive.
  const joinSession = useCallback(async () => {
    const idToken = await user?.getIdToken();
    if (wsRef.current?.readyState !== WebSocket.OPEN) return;
    wsRef.current.send(
      JSON.stringify({ type: "join", conversationId: CONVERSATION_ID, visitorId: VISITOR_ID, idToken })
    );
  }, [user]);
  const joinSessionRef = useRef(joinSession);

  useEffect(() => {
    authHeadersRef.current = authHeaders;
    joinSessionRef.current = joinSession;
    void joinSession();
  }, [authHeaders, joinSession]);

  const loadWorkspaceData = useCallback(async () => {
    const headers = await authHeaders();
    const [cfgRes, kbRes, ordRes, tktRes] = await Promise.all([
      fetch("/api/config"),
      fetch("/api/kb", { headers }),
      fetch("/api/orders", { headers }),
      fetch("/api/tickets", { headers }),
    ]);

    if (cfgRes.ok) {
      const cfg = await cfgRes.json();
      setQuickPrompts(cfg.quickPrompts || []);
    }
    if (kbRes.ok) {
      const kbData = await kbRes.json();
      setArticles(kbData.articles || []);
    }
    if (ordRes.ok) {
      const ordData = await ordRes.json();
      setOrders(ordData.orders || []);
    }
    if (tktRes.ok) {
      const tktData = await tktRes.json();
      setTickets(tktData.tickets || []);
    }
  }, [authHeaders]);

  useEffect(() => {
    void loadWorkspaceData();
  }, [loadWorkspaceData]);

  // WebSocket setup with automatic reconnect
  useEffect(() => {
    let closedByUnmount = false;

    const connect = () => {
      if (closedByUnmount) return;
      setConnState("connecting");
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const ws = new WebSocket(`${proto}//${window.location.host}/ws`);
      wsRef.current = ws;

      ws.onopen = () => {
        setConnState("live");
        void joinSessionRef.current();
      };

      ws.onmessage = (event) => {
        let data;
        try {
          data = JSON.parse(event.data);
        } catch {
          return;
        }

        switch (data.type) {
          case "agent.thinking":
            setThinkingStatus(data.status || "Thinking...");
            break;

          case "tool.result":
            setLiveTrace((prev) => {
              const next = [...prev.filter((x) => x.callId !== data.callId), {
                callId: data.callId,
                name: data.name,
                args: data.args || {},
                ok: Boolean(data.ok),
                durationMs: Number(data.durationMs || 0),
                summary: String(data.summary || "Completed"),
              }];
              return next;
            });
            break;

          case "rag.sources":
            setLiveSources(data.sources || []);
            break;

          case "token":
            setThinkingStatus(null);
            if (!streamingMsgIdRef.current) break;
            setMessages((prev) =>
              prev.map((m) =>
                m.id === streamingMsgIdRef.current ? { ...m, content: m.content + String(data.text || "") } : m
              )
            );
            break;

          case "escalation.created":
          case "ticket.created":
            if (data.ticket) {
              setTickets((prev) =>
                prev.some((t) => t.id === data.ticket.id) ? prev : [data.ticket, ...prev]
              );
            }
            break;

          case "ticket.updated":
            if (data.ticket) {
              setTickets((prev) => prev.map((t) => (t.id === data.ticket.id ? data.ticket : t)));
            }
            break;

          case "agent.reply":
            if (data.reply) {
              setMessages((prev) => [
                ...prev,
                {
                  id: `human-${data.reply.id}`,
                  role: "human",
                  author: data.reply.author || "Support Specialist",
                  content: `**[Ticket ${data.ticketId}]** ${data.reply.body}`,
                  createdAt: data.reply.createdAt,
                },
              ]);
            }
            break;

          case "message.complete": {
            const finalMsg = data.message as ChatMessage;
            const targetId = streamingMsgIdRef.current;
            setMessages((prev) =>
              prev.map((m) =>
                m.id === targetId ? { ...finalMsg, id: targetId, streaming: false } : m
              )
            );
            setInspectedMsgId(targetId);
            streamingMsgIdRef.current = null;
            setSending(false);
            setThinkingStatus(null);
            // Refresh orders in case an address update mutated an order
            authHeadersRef
              .current()
              .then((headers) => fetch("/api/orders", { headers }))
              .then((r) => (r.ok ? r.json() : null))
              .then((d) => d?.orders && setOrders(d.orders))
              .catch(() => {});
            break;
          }

          case "error":
            setSending(false);
            setThinkingStatus(null);
            if (streamingMsgIdRef.current) {
              const targetId = streamingMsgIdRef.current;
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === targetId
                    ? { ...m, content: data.error || "Unable to complete request.", streaming: false }
                    : m
                )
              );
              streamingMsgIdRef.current = null;
            }
            break;
        }
      };

      ws.onclose = () => {
        setConnState("offline");
        if (!closedByUnmount) {
          reconnectTimerRef.current = window.setTimeout(connect, 2500);
        }
      };
    };

    connect();
    return () => {
      closedByUnmount = true;
      if (reconnectTimerRef.current) window.clearTimeout(reconnectTimerRef.current);
      wsRef.current?.close();
    };
  }, []);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, thinkingStatus]);

  const sendMessage = useCallback(
    async (rawText: string) => {
      const text = rawText.trim();
      if (!text || sending) return;

      setActiveTab("chat");
      setInput("");
      setSending(true);
      setLiveTrace([]);
      setLiveSources([]);
      setThinkingStatus("Connecting to agent...");

      const userMsg: ChatMessage = {
        id: `usr-${Date.now()}`,
        role: "user",
        content: text,
        createdAt: new Date().toISOString(),
      };
      const placeholderId = `ast-${Date.now() + 1}`;
      const placeholder: ChatMessage = {
        id: placeholderId,
        role: "assistant",
        content: "",
        createdAt: new Date().toISOString(),
        streaming: true,
      };

      streamingMsgIdRef.current = placeholderId;
      setInspectedMsgId(placeholderId);
      setMessages((prev) => [...prev, userMsg, placeholder]);

      const idToken = user ? await user.getIdToken() : undefined;

      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
        wsRef.current.send(
          JSON.stringify({
            type: "chat.send",
            conversationId: CONVERSATION_ID,
            message: text,
            visitorId: VISITOR_ID,
            idToken,
          })
        );
        return;
      }

      // Clean REST fallback if WebSocket is reconnecting
      try {
        const headers = await authHeaders();
        const res = await fetch("/api/chat", {
          method: "POST",
          headers,
          body: JSON.stringify({ message: text, conversationId: CONVERSATION_ID }),
        });
        if (!res.ok) throw new Error("Request failed");
        const data = await res.json();
        const finalMsg = data.message as ChatMessage;
        setLiveTrace(finalMsg.toolTrace || []);
        setLiveSources(finalMsg.sources || []);
        setMessages((prev) =>
          prev.map((m) => (m.id === placeholderId ? { ...finalMsg, id: placeholderId, streaming: false } : m))
        );
        if (finalMsg.ticket) {
          setTickets((prev) =>
            prev.some((t) => t.id === finalMsg.ticket!.id) ? prev : [finalMsg.ticket!, ...prev]
          );
        }
      } catch {
        setMessages((prev) =>
          prev.map((m) =>
            m.id === placeholderId
              ? { ...m, content: "Connection interrupted. Please try again.", streaming: false }
              : m
          )
        );
      } finally {
        streamingMsgIdRef.current = null;
        setSending(false);
        setThinkingStatus(null);
      }
    },
    [authHeaders, sending, user]
  );

  const handleSignIn = async () => {
    const res = await signInWithGoogle();
    if (res.needsStandaloneTab) {
      setAuthBanner({ message: res.error || "Open in browser to sign in.", showLink: true });
    } else if (res.error) {
      setAuthBanner({ message: res.error, showLink: false });
    }
  };

  const handleCreateArticle = async (payload: {
    title: string;
    category: KnowledgeArticle["category"];
    summary: string;
    content: string;
    tags: string[];
  }) => {
    const headers = await authHeaders();
    const res = await fetch("/api/kb", {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || "Could not create article.");
    }
    const { article } = await res.json();
    setArticles((prev) => [article, ...prev]);
  };

  const handleDeleteArticle = async (id: string) => {
    const headers = await authHeaders();
    const res = await fetch(`/api/kb/${id}`, { method: "DELETE", headers });
    if (res.ok) {
      setArticles((prev) => prev.filter((a) => a.id !== id));
    }
  };

  const handleUpdateTicketStatus = async (ticketId: string, status: SupportTicket["status"]) => {
    const headers = await authHeaders();
    const res = await fetch(`/api/tickets/${ticketId}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ status }),
    });
    if (res.ok) {
      const { ticket } = await res.json();
      setTickets((prev) => prev.map((t) => (t.id === ticket.id ? ticket : t)));
    }
  };

  const handleSendTicketReply = async (ticketId: string, body: string) => {
    const headers = await authHeaders();
    const res = await fetch(`/api/tickets/${ticketId}/reply`, {
      method: "POST",
      headers,
      body: JSON.stringify({ body }),
    });
    if (res.ok) {
      const { ticket } = await res.json();
      setTickets((prev) => prev.map((t) => (t.id === ticket.id ? ticket : t)));
    }
  };

  const openTicketCount = useMemo(
    () => tickets.filter((t) => t.status !== "resolved").length,
    [tickets]
  );

  const inspectedMessage = messages.find((m) => m.id === inspectedMsgId) || null;
  const shownTrace = inspectedMessage?.toolTrace?.length ? inspectedMessage.toolTrace : liveTrace;
  const shownSources = inspectedMessage?.sources?.length ? inspectedMessage.sources : liveSources;

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none">
              <path
                d="M12 3L20 7.5V16.5L12 21L4 16.5V7.5L12 3Z"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinejoin="round"
              />
              <circle cx="12" cy="12" r="3" fill="currentColor" />
            </svg>
          </div>
          <div>
            <h1>SupportPilot</h1>
            <span className="brand-sub">Customer Support Agent</span>
          </div>
        </div>

        <nav className="main-nav" aria-label="Workspace sections">
          <button
            type="button"
            className={`nav-btn ${activeTab === "chat" ? "active" : ""}`}
            onClick={() => setActiveTab("chat")}
          >
            <MessageSquare size={15} />
            <span>Chat</span>
          </button>
          <button
            type="button"
            className={`nav-btn ${activeTab === "kb" ? "active" : ""}`}
            onClick={() => setActiveTab("kb")}
          >
            <BookOpen size={15} />
            <span>Knowledge Base</span>
            <span className="nav-count">{articles.length}</span>
          </button>
          <button
            type="button"
            className={`nav-btn ${activeTab === "escalations" ? "active" : ""}`}
            onClick={() => setActiveTab("escalations")}
          >
            <AlertTriangle size={15} />
            <span>Escalations</span>
            {openTicketCount > 0 && <span className="nav-count alert">{openTicketCount}</span>}
          </button>
        </nav>

        <div className="topbar-actions">
          <span className={`conn-pill ${connState}`} title="Real-time connection status">
            <span className="conn-dot" />
            {connState === "live" ? "Live" : connState === "connecting" ? "Connecting" : "Offline"}
          </span>

          <button
            type="button"
            className="icon-btn"
            onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
            aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} theme`}
          >
            {theme === "dark" ? <Sun size={16} /> : <Moon size={16} />}
          </button>

          {user ? (
            <button type="button" className="btn-ghost" onClick={signOutUser}>
              <LogOut size={15} />
              <span className="hide-sm">{user.displayName?.split(" ")[0] || "Sign out"}</span>
            </button>
          ) : (
            <button type="button" className="btn-secondary" onClick={handleSignIn}>
              <LogIn size={15} />
              <span className="hide-sm">Sign in</span>
            </button>
          )}
        </div>
      </header>

      {authBanner && (
        <div className="alert-bar" role="alert">
          <span>{authBanner.message}</span>
          {authBanner.showLink && (
            <a href={getStandaloneUrl()} target="_blank" rel="noopener noreferrer" className="alert-link">
              Open in Browser to Sign In <ExternalLink size={13} />
            </a>
          )}
        </div>
      )}

      <main className="workspace-main">
        {activeTab === "chat" && (
          <div className="chat-layout">
            {/* Left sidebar: quick prompts + sample orders */}
            <aside className="sidebar-left">
              <div className="side-section">
                <div className="side-title">
                  <Sparkles size={13} /> Try Scenarios
                </div>
                <div className="prompt-list">
                  {quickPrompts.map((qp) => (
                    <button
                      key={qp.label}
                      type="button"
                      className="prompt-card"
                      onClick={() => sendMessage(qp.prompt)}
                      disabled={sending}
                    >
                      <span className="prompt-tag">{qp.category}</span>
                      <span className="prompt-label">{qp.label}</span>
                    </button>
                  ))}
                </div>
              </div>

              <div className="side-section">
                <div className="side-title">
                  <Package size={13} /> Sample Orders
                </div>
                <div className="order-list">
                  {orders.map((order) => (
                    <button
                      key={order.id}
                      type="button"
                      className="order-card"
                      onClick={() => setInput(`Check status and policy details for order ${order.id}`)}
                    >
                      <div className="order-top">
                        <span className="mono-id">{order.id}</span>
                        <span
                          className={`status-dot-label ${
                            order.status === "delivered"
                              ? "delivered"
                              : order.status === "shipped"
                                ? "shipped"
                                : "processing"
                          }`}
                        >
                          {order.status}
                        </span>
                      </div>
                      <span className="order-meta">
                        {order.items[0]?.name} · ${order.total.toFixed(0)}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            </aside>

            {/* Center: streaming chat thread */}
            <section className="chat-panel" aria-label="Support conversation">
              <div className="chat-stream">
                {messages.map((msg) => (
                  <MessageItem
                    key={msg.id}
                    message={msg}
                    isSelected={inspectedMsgId === msg.id}
                    onInspect={(m) => setInspectedMsgId(m.id)}
                    onOpenEscalations={() => setActiveTab("escalations")}
                  />
                ))}
                {thinkingStatus && (
                  <div className="thinking-bar">
                    <Activity size={13} className="spin-soft" />
                    <span>{thinkingStatus}</span>
                  </div>
                )}
                <div ref={endRef} />
              </div>

              <form
                className="chat-composer"
                onSubmit={(e) => {
                  e.preventDefault();
                  void sendMessage(input);
                }}
              >
                <input
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  placeholder="Ask a question, lookup an order (e.g. NC-1042), or request a specialist..."
                  aria-label="Message SupportPilot"
                  maxLength={2000}
                />
                <button type="submit" className="btn-primary send-btn" disabled={sending || !input.trim()}>
                  <Send size={15} />
                  <span>Send</span>
                </button>
              </form>
            </section>

            {/* Right sidebar: live tool trace & retrieved sources */}
            <aside className="sidebar-right" aria-label="Execution inspector">
              <div className="side-section">
                <div className="side-title">
                  <Wrench size={13} /> Tool Execution Trace
                </div>
                {shownTrace.length === 0 ? (
                  <p className="inspector-empty">
                    Multi-step tool calls and order checks appear here in real time.
                  </p>
                ) : (
                  <div className="trace-list">
                    {shownTrace.map((step) => (
                      <div key={step.callId} className={`trace-card ${step.ok ? "ok" : "warn"}`}>
                        <div className="trace-head">
                          <span className="mono-id">{step.name}</span>
                          <span className="msg-time">{step.durationMs}ms</span>
                        </div>
                        <p className="trace-summary">{step.summary}</p>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="side-section">
                <div className="side-title">
                  <BookOpen size={13} /> Retrieved Sources
                </div>
                {shownSources.length === 0 ? (
                  <p className="inspector-empty">
                    Cited documentation excerpts from the knowledge base appear here.
                  </p>
                ) : (
                  <div className="source-list">
                    {shownSources.map((src, i) => (
                      <div key={`${src.title}-${i}`} className="source-card">
                        <div className="trace-head">
                          <span className="citation-pill">{i + 1}</span>
                          <span className="score-pill">{Math.round(src.score * 100)}%</span>
                        </div>
                        <strong>{src.title}</strong>
                        <span className="muted-text">{src.section}</span>
                        {src.excerpt && <p className="source-excerpt">{src.excerpt}</p>}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </aside>
          </div>
        )}

        {activeTab === "kb" && (
          <KnowledgeBaseView
            articles={articles}
            onCreateArticle={handleCreateArticle}
            onDeleteArticle={handleDeleteArticle}
            isSignedIn={Boolean(user)}
          />
        )}

        {activeTab === "escalations" && (
          <EscalationsView
            tickets={tickets}
            onUpdateStatus={handleUpdateTicketStatus}
            onSendReply={handleSendTicketReply}
          />
        )}
      </main>
    </div>
  );
}
export default App;
