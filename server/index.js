import http from "node:http";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";
import express from "express";
import { WebSocketServer, WebSocket } from "ws";
import { z } from "zod";
import { PublicError, SupportStore, visitorOwner } from "./store.js";
import { HybridRAGIndex } from "./rag.js";
import { runSupportAgent } from "./agent.js";
import { resolveLLMConfig } from "./llm.js";
import { QUICK_PROMPTS } from "./seed.js";

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.K_SERVICE ? "0.0.0.0" : "127.0.0.1";

const store = new SupportStore();
const publicIndex = new HybridRAGIndex(store.seedArticles);

const app = express();
app.disable("x-powered-by");
// Cloud Run adds the visitor's address as the last X-Forwarded-For entry.
if (process.env.K_SERVICE) app.set("trust proxy", 1);
app.use(express.json({ limit: "256kb" }));

// Security headers
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  next();
});

// Lightweight in-memory rate limiter for chat/mutations
const rateBuckets = new Map();
function overLimit(key, maxPerMinute) {
  const now = Date.now();
  if (rateBuckets.size > 5000) {
    for (const [k, b] of rateBuckets) if (now > b.resetAt) rateBuckets.delete(k);
  }
  const current = rateBuckets.get(key);
  const bucket = current && now <= current.resetAt ? current : { count: 0, resetAt: now + 60_000 };
  bucket.count += 1;
  rateBuckets.set(key, bucket);
  return bucket.count > maxPerMinute;
}

function rateLimit(name, maxPerMinute) {
  return (req, res, next) => {
    if (overLimit(`${name}:${req.ip}`, maxPerMinute)) {
      return res.status(429).json({ error: "Too many requests. Please slow down briefly." });
    }
    return next();
  };
}

function socketAddress(req) {
  const forwarded = process.env.K_SERVICE ? req.headers["x-forwarded-for"] : "";
  return String(forwarded || "").split(",").pop().trim() || req.socket.remoteAddress;
}

// Schemas
const ArticleSchema = z.object({
  title: z.string().trim().min(3).max(180),
  category: z.enum(["Shipping", "Returns", "Billing", "Account", "Technical", "Security"]),
  summary: z.string().trim().max(400).optional(),
  content: z.string().trim().min(10).max(12000),
  tags: z.array(z.string().trim().min(1).max(32)).max(15).optional(),
});

const CONVERSATION_ID = /^[a-zA-Z0-9_-]{3,80}$/;

const ChatSchema = z.object({
  message: z.string().trim().min(1).max(2000),
  conversationId: z.string().trim().regex(CONVERSATION_ID).optional(),
});

const TicketPatchSchema = z.object({
  status: z.enum(["open", "in_progress", "resolved"]).optional(),
  priority: z.enum(["normal", "high", "urgent"]).optional(),
});

const TicketReplySchema = z.object({
  body: z.string().trim().min(1).max(2000),
  author: z.string().trim().min(1).max(80).optional(),
});

// There is no amount here on purpose: the server works it out from the order.
const REJECT_REASON = "Give a reason of 3 to 500 characters.";
const RefundDecisionSchema = z.discriminatedUnion("decision", [
  z.object({ decision: z.literal("approve"), revision: z.number().int().positive() }),
  z.object({
    decision: z.literal("reject"),
    revision: z.number().int().positive(),
    reason: z.string(REJECT_REASON).trim().min(3, REJECT_REASON).max(500, REJECT_REASON),
  }),
]);

// Open sockets: ws -> { ownerId, conversationId }
const wsClients = new Map();

/** Sends an event to this owner's own tabs only. */
function sendToOwner(ownerId, payload, conversationId = null) {
  if (!ownerId) return;
  const encoded = JSON.stringify(payload);
  for (const [client, session] of wsClients) {
    if (session.ownerId !== ownerId) continue;
    if (conversationId && session.conversationId !== conversationId) continue;
    if (client.readyState === WebSocket.OPEN) client.send(encoded);
  }
}

/** Tells the customer's tabs, and open reviewer screens when an account's refund changed. */
function announceTicket(ownerId, type, ticket) {
  sendToOwner(ownerId, { type, ticket });
  if (!ticket.refund || !store.isSaved(ownerId)) return;
  const encoded = JSON.stringify({ type: "review.updated", ticket: forReviewer(ticket) });
  for (const [client, session] of wsClients) {
    if (session.staff && session.ownerId !== ownerId && client.readyState === WebSocket.OPEN) client.send(encoded);
  }
}

/** A refund request without the customer's account and conversation IDs. */
function forReviewer({ ownerId: _owner, conversationId: _conversation, ...ticket }) {
  return { ...ticket, forReview: true };
}

// Reviewers are named in the server's settings. The browser cannot claim the role.
const STAFF_EMAILS = new Set(
  (process.env.STAFF_EMAILS || "")
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean)
);
const isStaff = (user) => Boolean(user?.email_verified && user.email && STAFF_EMAILS.has(user.email.toLowerCase()));

/** The signed-in account, or this browser's own anonymous workspace. */
async function resolveOwner(authorization, visitorId) {
  const user = await store.verifyToken(authorization);
  return {
    user,
    staff: isStaff(user),
    // Without a visitor ID the request gets a workspace of its own that nobody can open again.
    ownerId: user?.uid || visitorOwner(visitorId) || visitorOwner(crypto.randomUUID()),
  };
}

const ownerOf = (req) => resolveOwner(req.headers.authorization, req.headers["x-visitor-id"]);

/**
 * Whose ticket this request may change, and under which name. Only a reviewer may change an
 * account's refund request, and never their own. A demo visitor plays both sides of a private copy.
 */
async function ticketActor(req) {
  const { user, staff, ownerId } = await ownerOf(req);
  if (!user) return { ownerId, name: "Demo reviewer", show: (ticket) => ticket };
  const name = user.name || user.email?.split("@")[0] || "Signed-in reviewer";
  const refundOwner = await store.refundOwner(req.params.id);
  if (!refundOwner) return { ownerId, name, show: (ticket) => ticket };
  if (refundOwner === ownerId) {
    throw new PublicError(
      403,
      staff ? "Another reviewer must decide your own request." : "Only a reviewer can change a refund request."
    );
  }
  if (!staff) throw new PublicError(404, "Ticket not found.");
  return { ownerId: refundOwner, name, reviewing: true, show: forReviewer };
}

/** Search index with the sample articles and this owner's own articles, never anyone else's. */
async function indexFor(ownerId) {
  // Chat still answers from the sample articles while Firestore is down.
  const articles = await store.listArticles({ ownerId }).catch(() => store.seedArticles);
  return articles.length === store.seedArticles.length ? publicIndex : new HybridRAGIndex(articles);
}

// REST Endpoints
app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    status: "healthy",
    uptimeSeconds: Math.floor(process.uptime()),
    ...store.getMetrics(),
  });
});

app.get("/api/config", (_req, res) => {
  const llm = resolveLLMConfig();
  res.json({
    appName: "SupportPilot",
    quickPrompts: QUICK_PROMPTS,
    llmEnabled: Boolean(llm),
    llmProvider: llm ? llm.provider : "local",
    llmModel: llm ? llm.model : "grounded-hybrid-rag",
    firebaseConfigured: Boolean(store.firebaseConfig?.apiKey && store.firebaseConfig?.projectId),
  });
});

app.get("/api/metrics", (_req, res) => {
  res.json(store.getMetrics());
});

app.get("/api/kb", async (req, res) => {
  const { ownerId } = await ownerOf(req);
  const category = typeof req.query.category === "string" ? req.query.category : null;
  const query = typeof req.query.q === "string" ? req.query.q : "";
  const articles = await store.listArticles({ ownerId, category, query });
  res.json({ articles });
});

app.get("/api/kb/search", async (req, res) => {
  const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
  const category = typeof req.query.category === "string" ? req.query.category : null;
  if (!q) return res.json({ results: [] });
  const { ownerId } = await ownerOf(req);
  const results = (await indexFor(ownerId)).search(q, { category, topK: 6 });
  return res.json({ query: q, results });
});

app.post("/api/kb", rateLimit("article-create", 20), async (req, res) => {
  const parsed = ArticleSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid article fields", details: parsed.error.flatten() });
  }
  const { ownerId } = await ownerOf(req);
  const article = await store.createArticle(parsed.data, ownerId);
  return res.status(201).json({ article });
});

app.delete("/api/kb/:id", rateLimit("article-delete", 20), async (req, res) => {
  const { ownerId } = await ownerOf(req);
  const deleted = await store.deleteArticle(req.params.id, ownerId);
  if (!deleted) {
    return res.status(404).json({ error: "Article not found or cannot be deleted." });
  }
  return res.json({ ok: true });
});

app.get("/api/orders", async (req, res) => {
  const { ownerId } = await ownerOf(req);
  res.json({ orders: store.listOrders(ownerId) });
});

app.get("/api/tickets", async (req, res) => {
  const { user, staff, ownerId } = await ownerOf(req);
  const [own, reviews] = await Promise.all([
    store.listTickets({ ownerId }),
    staff ? store.listRefundsForReview(ownerId) : [],
  ]);
  const tickets = [...reviews.map(forReviewer), ...own].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  res.json({ tickets, role: !user ? "demo" : staff ? "reviewer" : "customer" });
});

app.patch("/api/tickets/:id", rateLimit("ticket-update", 30), async (req, res) => {
  const parsed = TicketPatchSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid ticket update" });
  }
  const { ownerId, show } = await ticketActor(req);
  const updated = await store.updateTicket(req.params.id, parsed.data, ownerId);
  if (!updated) return res.status(404).json({ error: "Ticket not found." });
  announceTicket(ownerId, "ticket.updated", updated);
  return res.json({ ticket: show(updated) });
});

app.post("/api/tickets/:id/reply", rateLimit("ticket-reply", 30), async (req, res) => {
  const parsed = TicketReplySchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Reply message cannot be empty." });
  }
  const { ownerId, name, reviewing, show } = await ticketActor(req);
  const author = (!reviewing && parsed.data.author) || (name === "Demo reviewer" ? "Support Specialist" : name);
  const result = await store.addTicketReply(
    req.params.id,
    { author, body: parsed.data.body },
    ownerId
  );
  if (!result) return res.status(404).json({ error: "Ticket not found." });

  announceTicket(ownerId, "ticket.updated", result.ticket);
  sendToOwner(
    ownerId,
    { type: "agent.reply", ticketId: result.ticket.id, reply: result.reply },
    result.ticket.conversationId
  );

  return res.status(201).json({ ticket: show(result.ticket), reply: result.reply });
});

app.post("/api/tickets/:id/refund", rateLimit("refund-decision", 30), async (req, res) => {
  const parsed = RefundDecisionSchema.safeParse(req.body);
  if (!parsed.success) {
    const reason = parsed.error.issues.find((issue) => issue.path[0] === "reason");
    return res.status(400).json({ error: reason?.message || "Choose approve or reject." });
  }
  const { ownerId, name, show } = await ticketActor(req);
  const result = await store.decideRefund(req.params.id, { ...parsed.data, by: name }, ownerId);
  if (!result) return res.status(404).json({ error: "Refund request not found." });

  announceTicket(ownerId, "ticket.updated", result.ticket);
  if (result.error) return res.status(409).json({ error: result.error, ticket: show(result.ticket) });
  sendToOwner(
    ownerId,
    { type: "agent.reply", ticketId: result.ticket.id, reply: result.reply },
    result.ticket.conversationId
  );
  return res.json({ ticket: show(result.ticket) });
});

app.post("/api/chat", rateLimit("chat", 35), async (req, res) => {
  const parsed = ChatSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Please enter a valid message (1–2000 chars)." });
  }
  const { ownerId } = await ownerOf(req);
  const conversationId = parsed.data.conversationId || "conv-rest";
  const responseMsg = await runSupportAgent({
    message: parsed.data.message,
    conversationId,
    ownerId,
    store,
    ragIndex: await indexFor(ownerId),
    streamDelayMs: 0,
  });
  if (responseMsg.refundTicket) announceTicket(ownerId, "ticket.created", responseMsg.refundTicket);
  return res.json({ message: responseMsg });
});

// Serve production Vite build
const distDir = path.resolve(process.cwd(), "dist");
if (fs.existsSync(distDir)) {
  app.use(express.static(distDir, { maxAge: "1h" }));
  app.get("/{*splat}", (req, res, next) => {
    if (req.path.startsWith("/api/") || req.path.startsWith("/ws")) return next();
    return res.sendFile(path.join(distDir, "index.html"));
  });
}

// Every failed API call gets a short JSON answer, never a stack trace.
app.use("/api", (_req, res) => res.status(404).json({ error: "Not found." }));
app.use((err, _req, res, next) => {
  if (res.headersSent) return next(err);
  const status = err.status >= 400 && err.status < 600 ? err.status : 500;
  if (status === 500) console.error("Request failed:", err);
  const message = err instanceof PublicError ? err.message : status < 500 ? "Bad request." : "Something went wrong.";
  return res.status(status).json({ error: message });
});

// Create HTTP + WebSocket server
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/ws", maxPayload: 16 * 1024 });

wss.on("connection", (ws, req) => {
  const address = socketAddress(req);
  const session = { ownerId: null, staff: false, conversationId: "conv-default" };
  const send = (event) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(event));
  };
  let busy = false;
  let joins = 0;

  wsClients.set(ws, session);
  ws.on("close", () => wsClients.delete(ws));
  // Without a listener, one malformed or oversized frame would stop the whole server.
  ws.on("error", () => ws.terminate());

  send({ type: "session.ready", llmEnabled: Boolean(resolveLLMConfig()) });

  ws.on("message", async (raw) => {
    let payload;
    try {
      payload = JSON.parse(String(raw));
    } catch {
      payload = null;
    }
    if (!payload || typeof payload !== "object") {
      send({ type: "error", error: "Invalid JSON payload." });
      return;
    }

    if (payload.type === "ping") {
      send({ type: "pong" });
      return;
    }
    if (payload.type !== "join" && payload.type !== "chat.send") return;

    if (overLimit(`socket-${payload.type}:${address}`, 35)) {
      send({ type: "error", error: "Too many messages. Please wait a minute." });
      return;
    }

    const text = typeof payload.message === "string" ? payload.message.trim() : "";
    if (payload.type === "chat.send") {
      if (!text || text.length > 2000) {
        send({ type: "error", error: "Message must be between 1 and 2000 characters." });
        return;
      }
      if (busy) {
        send({ type: "error", error: "Please wait for the current answer." });
        return;
      }
      busy = true;
    }

    joins += 1;
    const join = joins;
    try {
      const { ownerId, staff } = await resolveOwner(
        typeof payload.idToken === "string" ? `Bearer ${payload.idToken.trim()}` : "",
        payload.visitorId
      );
      // Checking a token takes time: a sign-out sent meanwhile must not be undone by an older join.
      if (join === joins) Object.assign(session, { ownerId, staff });
      if (CONVERSATION_ID.test(String(payload.conversationId || ""))) {
        session.conversationId = payload.conversationId;
      }
      if (payload.type === "join") {
        send({ type: "session.joined", conversationId: session.conversationId });
        return;
      }

      const result = await runSupportAgent({
        message: text,
        conversationId: session.conversationId,
        ownerId,
        store,
        ragIndex: await indexFor(ownerId),
        streamDelayMs: 12,
        emit: send,
      });
      for (const ticket of [result.ticket, result.refundTicket]) {
        if (ticket) announceTicket(ownerId, "ticket.created", ticket);
      }
    } catch (err) {
      const known = err instanceof PublicError;
      if (!known) console.error("Agent error:", err);
      if (known && join === joins) Object.assign(session, { ownerId: null, staff: false });
      send({ type: "error", error: known ? err.message : "Unable to process message right now." });
    } finally {
      if (payload.type === "chat.send") busy = false;
    }
  });
});

export { server, store };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  server.listen(PORT, HOST, () => {
    console.log(`SupportPilot listening at http://localhost:${PORT}`);
    if (!STAFF_EMAILS.size) console.warn("STAFF_EMAILS is empty: nobody can decide a signed-in customer's refund.");
  });
}
