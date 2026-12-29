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
import {
  auth,
  getSignInToken,
  getStandaloneUrl,
  normalizeLocalhost,
  signInWithGoogle,
  signOutUser,
} from "./firebase";
import { MessageItem } from "./components/MessageItem";
import { KnowledgeBaseView } from "./components/KnowledgeBaseView";
import { EscalationsView } from "./components/EscalationsView";
import { RefundBadge } from "./components/RefundPanel";
import type {
  ChatMessage,
  KnowledgeArticle,
  OrderRecord,
  QuickPrompt,
  RagSource,
  RefundDecision,
  RefundTicket,
  Role,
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

const WELCOME: ChatMessage = {
  id: "welcome-1",
  role: "assistant",
  content:
    "Welcome to **SupportPilot**. Ask about shipping, returns, warranties, billing, or include an order ID like `NC-1042`, `NC-1088`, `NC-1104`, or `NC-1120` to run a live multi-step check.\n\nIf an issue needs special authority (like a duplicate charge or post-shipment intercept), I'll prepare a full handoff brief in the **Escalations** tab.",
  createdAt: new Date().toISOString(),
};

/** Adds new tickets at the top. Tickets already in the list keep their place and newer state. */
function addTickets(list: SupportTicket[], ...added: (SupportTicket | null | undefined)[]): SupportTicket[] {
  const fresh = added.filter((a): a is SupportTicket => Boolean(a) && !list.some((t) => t.id === a?.id));
  return fresh.length ? [...fresh, ...list] : list;
}

/** Calls the API as the signed-in account or this visitor. Throws an Error with a readable message. */
async function api<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const send = async (forceRefresh: boolean) => {
    const token = await getSignInToken(forceRefresh);
    return fetch(`/api${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : { "X-Visitor-Id": VISITOR_ID }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }).catch(() => {
      throw new Error("Could not reach the server. Check your connection and try again.");
    });
  };
  let res = await send(false);
  if (res.status === 401) res = await send(true);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Something went wrong. Please try again.");
  return data as T;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : "Something went wrong. Please try again.");

export function App() {
  const [theme, setTheme] = useState<"dark" | "light">("dark");
  const [activeTab, setActiveTab] = useState<TabId>("chat");
  const [user, setUser] = useState<User | null | undefined>(auth ? undefined : null); // undefined: not known yet
  const [authBanner, setAuthBanner] = useState<{ message: string; showLink: boolean } | null>(null);

  const [connState, setConnState] = useState<ConnectionState>("connecting");
  const [quickPrompts, setQuickPrompts] = useState<QuickPrompt[]>([]);
  const [articles, setArticles] = useState<KnowledgeArticle[]>([]);
  const [orders, setOrders] = useState<OrderRecord[]>([]);
  const [tickets, setTickets] = useState<SupportTicket[]>([]);
  const [role, setRole] = useState<Role | null>(null);
  const [demoView, setDemoView] = useState<"customer" | "reviewer">("reviewer");
  const [openTicketId, setOpenTicketId] = useState<string | null>(null);

  const [messages, setMessages] = useState<ChatMessage[]>([WELCOME]);
  const [input, setInput] = useState("");
  const [thinkingStatus, setThinkingStatus] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

  const [liveTrace, setLiveTrace] = useState<ToolTraceItem[]>([]);
  const [liveSources, setLiveSources] = useState<RagSource[]>([]);
  const [inspectedMsgId, setInspectedMsgId] = useState<string | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const streamingMsgIdRef = useRef<string | null>(null);
  const answeringSocketRef = useRef<WebSocket | null>(null);
  const accountRef = useRef<string | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    normalizeLocalhost();
    if (!auth) return;
    return onAuthStateChanged(auth, (current) => {
      const previous = accountRef.current;
      accountRef.current = current?.uid || null;
      if (previous && previous !== accountRef.current) {
        // Someone signed out: leave nothing of theirs on the screen.
        streamingMsgIdRef.current = null;
        answeringSocketRef.current = null;
        setMessages([WELCOME]);
        setLiveTrace([]);
        setLiveSources([]);
        setInspectedMsgId(null);
        setThinkingStatus(null);
        setSending(false);
        setArticles([]);
        setOrders([]);
        setTickets([]);
        setRole(null);
      }
      setUser(current);
      if (current) setAuthBanner(null);
    });
  }, []);

  const showError = useCallback((err: unknown) => {
    setAuthBanner({ message: errorText(err), showLink: false });
  }, []);

  // Tells the server whose live updates this tab should receive.
  const joinSession = useCallback(async () => {
    const idToken = await getSignInToken().catch(() => undefined);
    if (wsRef.current?.readyState !== WebSocket.OPEN) return;
    wsRef.current.send(
      JSON.stringify({ type: "join", conversationId: CONVERSATION_ID, visitorId: VISITOR_ID, idToken })
    );
  }, []);

  useEffect(() => {
    if (user === undefined) return;
    void joinSession();
    let stale = false; // the account changed while loading, so these answers are someone else's
    const load = <T,>(path: string, show: (data: T) => void) =>
      api<T>(path)
        .then((data) => {
          if (!stale) show(data);
        })
        .catch((err) => {
          if (!stale) showError(err);
        });
    void load<{ quickPrompts: QuickPrompt[] }>("/config", (d) => setQuickPrompts(d.quickPrompts));
    void load<{ articles: KnowledgeArticle[] }>("/kb", (d) => setArticles(d.articles));
    void load<{ orders: OrderRecord[] }>("/orders", (d) => setOrders(d.orders));
    void load<{ tickets: SupportTicket[]; role: Role }>("/tickets", (d) => {
      setTickets(d.tickets);
      setRole(d.role);
    });
    return () => {
      stale = true;
    };
  }, [user, joinSession, showError]);

  // An address change in chat also changes the order list.
  const refreshOrders = useCallback(() => {
    const account = accountRef.current;
    api<{ orders: OrderRecord[] }>("/orders")
      .then((d) => {
        if (accountRef.current === account) setOrders(d.orders);
      })
      .catch(() => {});
  }, []);

  /** Ends the answer in progress with an error, so the message box works again. */
  const failAnswer = useCallback((text: string) => {
    const targetId = streamingMsgIdRef.current;
    streamingMsgIdRef.current = null;
    answeringSocketRef.current = null;
    setSending(false);
    setThinkingStatus(null);
    if (!targetId) return;
    setMessages((prev) => prev.map((m) => (m.id === targetId ? { ...m, content: text, streaming: false } : m)));
  }, []);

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
        void joinSession();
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

          case "token": {
            setThinkingStatus(null);
            const targetId = streamingMsgIdRef.current;
            if (!targetId) break;
            setMessages((prev) =>
              prev.map((m) => (m.id === targetId ? { ...m, content: m.content + String(data.text || "") } : m))
            );
            break;
          }

          case "escalation.created":
          case "ticket.created":
            setTickets((prev) => addTickets(prev, data.ticket));
            break;

          case "ticket.updated":
            if (data.ticket) {
              setTickets((prev) => prev.map((t) => (t.id === data.ticket.id ? data.ticket : t)));
            }
            break;

          case "review.updated": {
            const changed = data.ticket as SupportTicket;
            setTickets((prev) =>
              prev.some((t) => t.id === changed.id)
                ? prev.map((t) => (t.id === changed.id ? changed : t))
                : [changed, ...prev]
            );
            break;
          }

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
            answeringSocketRef.current = null;
            setTickets((prev) => addTickets(prev, finalMsg.refundTicket));
            if (!targetId) break;
            setMessages((prev) =>
              prev.map((m) =>
                m.id === targetId ? { ...finalMsg, id: targetId, streaming: false } : m
              )
            );
            setInspectedMsgId(targetId);
            streamingMsgIdRef.current = null;
            setSending(false);
            setThinkingStatus(null);
            refreshOrders();
            break;
          }

          case "error":
            if (streamingMsgIdRef.current) failAnswer(data.error || "Unable to complete request.");
            else showError(new Error(data.error));
            break;
        }
      };

      ws.onclose = () => {
        setConnState("offline");
        if (answeringSocketRef.current === ws) failAnswer("Connection interrupted. Please try again.");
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
  }, [failAnswer, joinSession, refreshOrders, showError]);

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

      try {
        const idToken = await getSignInToken();
        if (streamingMsgIdRef.current !== placeholderId) return; // signed out meanwhile

        if (wsRef.current?.readyState === WebSocket.OPEN) {
          answeringSocketRef.current = wsRef.current;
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

        // Plain request while the WebSocket is reconnecting
        const { message: finalMsg } = await api<{ message: ChatMessage }>("/chat", "POST", {
          message: text,
          conversationId: CONVERSATION_ID,
        });
        if (streamingMsgIdRef.current !== placeholderId) return;
        streamingMsgIdRef.current = null;
        setLiveTrace(finalMsg.toolTrace || []);
        setLiveSources(finalMsg.sources || []);
        setMessages((prev) =>
          prev.map((m) => (m.id === placeholderId ? { ...finalMsg, id: placeholderId, streaming: false } : m))
        );
        setTickets((prev) => addTickets(prev, finalMsg.ticket, finalMsg.refundTicket));
        setSending(false);
        setThinkingStatus(null);
        refreshOrders();
      } catch (err) {
        if (streamingMsgIdRef.current === placeholderId) failAnswer(errorText(err));
      }
    },
    [failAnswer, refreshOrders, sending]
  );

  const handleSignIn = async () => {
    setAuthBanner(null);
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
    const { article } = await api<{ article: KnowledgeArticle }>("/kb", "POST", payload);
    setArticles((prev) => [article, ...prev]);
  };

  const handleDeleteArticle = async (id: string) => {
    try {
      await api(`/kb/${id}`, "DELETE");
      setArticles((prev) => prev.filter((a) => a.id !== id));
    } catch (err) {
      showError(err);
    }
  };

  const showTicket = (ticket: SupportTicket) =>
    setTickets((prev) => prev.map((t) => (t.id === ticket.id ? ticket : t)));

  const handleUpdateTicketStatus = async (ticketId: string, status: SupportTicket["status"]) => {
    try {
      showTicket((await api<{ ticket: SupportTicket }>(`/tickets/${ticketId}`, "PATCH", { status })).ticket);
    } catch (err) {
      showError(err);
    }
  };

  /** Returns false when the reply was not sent, so the text stays in the box. */
  const handleSendTicketReply = async (ticketId: string, body: string) => {
    try {
      showTicket((await api<{ ticket: SupportTicket }>(`/tickets/${ticketId}/reply`, "POST", { body })).ticket);
      return true;
    } catch (err) {
      showError(err);
      return false;
    }
  };

  /** Sends no amount: the server works it out again from the order. */
  const handleDecideRefund = async (ticket: RefundTicket, decision: RefundDecision) => {
    try {
      const body = { ...decision, revision: ticket.refund.revision };
      showTicket((await api<{ ticket: SupportTicket }>(`/tickets/${ticket.id}/refund`, "POST", body)).ticket);
    } catch (err) {
      showError(err);
      // Refused: somebody decided first, or the amount changed. Show the request as it is now.
      const account = accountRef.current;
      await api<{ tickets: SupportTicket[] }>("/tickets")
        .then((d) => {
          if (accountRef.current === account) setTickets(d.tickets);
        })
        .catch(() => {});
    }
  };

  const openTicket = (ticketId: string | null) => {
    setOpenTicketId(ticketId);
    setActiveTab("escalations");
  };

  // This person's own refunds: a reviewer's list also holds other people's.
  const refundTickets = useMemo(
    () => tickets.filter((t): t is RefundTicket => Boolean(t.refund) && !t.forReview),
    [tickets]
  );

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
            onClick={() => openTicket(null)}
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
            <button type="button" className="btn-ghost" onClick={signOutUser} aria-label="Sign out">
              <LogOut size={15} />
              <span className="hide-sm">{user.displayName?.split(" ")[0] || "Sign out"}</span>
            </button>
          ) : (
            <button type="button" className="btn-secondary" onClick={handleSignIn} aria-label="Sign in with Google">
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
          <button type="button" className="btn-ghost" onClick={() => setAuthBanner(null)}>
            Dismiss
          </button>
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
                  {orders.map((order) => {
                    const refund = refundTickets.find((t) => t.orderId === order.id)?.refund;
                    return (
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
                        {refund && <RefundBadge status={refund.status} />}
                      </button>
                    );
                  })}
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
                    refundTicket={
                      msg.refundTicket && (refundTickets.find((t) => t.id === msg.refundTicket?.id) || msg.refundTicket)
                    }
                    onOpenEscalations={openTicket}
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
            role={role}
            demoView={demoView}
            onDemoView={setDemoView}
            tickets={tickets}
            openTicketId={openTicketId}
            onUpdateStatus={handleUpdateTicketStatus}
            onSendReply={handleSendTicketReply}
            onDecideRefund={handleDecideRefund}
          />
        )}
      </main>
    </div>
  );
}
export default App;
