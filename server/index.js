import http from "node:http";
import path from "node:path";
import fs from "node:fs";
import express from "express";
import { WebSocketServer, WebSocket } from "ws";
import { z } from "zod";
import { SupportStore } from "./store.js";
import { HybridRAGIndex } from "./rag.js";
import { runSupportAgent } from "./agent.js";
import { resolveLLMConfig } from "./llm.js";
import { QUICK_PROMPTS } from "./seed.js";

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.K_SERVICE ? "0.0.0.0" : "127.0.0.1";

const store = new SupportStore();
const ragIndex = new HybridRAGIndex(store.seedArticles);

const app = express();
app.disable("x-powered-by");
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
function rateLimit(maxPerMinute = 45) {
  return (req, res, next) => {
    const key = `${req.ip || "local"}:${req.path}`;
    const now = Date.now();
    const bucket = rateBuckets.get(key) || { count: 0, resetAt: now + 60_000 };
    if (now > bucket.resetAt) {
      bucket.count = 0;
      bucket.resetAt = now + 60_000;
    }
    bucket.count += 1;
    rateBuckets.set(key, bucket);
    if (bucket.count > maxPerMinute) {
      return res.status(429).json({ error: "Too many requests. Please slow down briefly." });
    }
    return next();
  };
}

// Schemas
const ArticleSchema = z.object({
  title: z.string().trim().min(3).max(180),
  category: z.enum(["Shipping", "Returns", "Billing", "Account", "Technical", "Security"]),
  summary: z.string().trim().max(400).optional(),
  content: z.string().trim().min(10).max(12000),
  tags: z.array(z.string().trim().min(1).max(32)).max(15).optional(),
});

const ChatSchema = z.object({
  message: z.string().trim().min(1).max(2000),
  conversationId: z.string().trim().max(120).optional(),
});

const TicketPatchSchema = z.object({
  status: z.enum(["open", "in_progress", "resolved"]).optional(),
  priority: z.enum(["normal", "high", "urgent"]).optional(),
});

const TicketReplySchema = z.object({
  body: z.string().trim().min(1).max(2000),
  author: z.string().trim().min(1).max(80).optional(),
});

// WebSocket connection registry per conversationId
const wsClients = new Map();

function registerWsClient(conversationId, ws) {
  if (!wsClients.has(conversationId)) wsClients.set(conversationId, new Set());
  wsClients.get(conversationId).add(ws);
}

function unregisterWsClient(ws) {
  for (const [convId, set] of wsClients.entries()) {
    set.delete(ws);
    if (set.size === 0) wsClients.delete(convId);
  }
}

function broadcastToConversation(conversationId, payload) {
  const encoded = JSON.stringify(payload);
  const targets = wsClients.get(conversationId);
  if (targets) {
    for (const client of targets) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(encoded);
      }
    }
  }
}

function broadcastGlobal(payload) {
  const encoded = JSON.stringify(payload);
  for (const set of wsClients.values()) {
    for (const client of set) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(encoded);
      }
    }
  }
}

async function resolveOptionalUser(req) {
  return store.verifyToken(req.headers.authorization);
}

async function refreshRagIndex(ownerId = null) {
  const articles = await store.listArticles({ ownerId });
  ragIndex.rebuild(articles);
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
  const user = await resolveOptionalUser(req);
  const category = typeof req.query.category === "string" ? req.query.category : null;
  const query = typeof req.query.q === "string" ? req.query.q : "";
  const articles = await store.listArticles({ ownerId: user?.uid || null, category, query });
  res.json({ articles });
});

app.get("/api/kb/search", async (req, res) => {
  const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
  const category = typeof req.query.category === "string" ? req.query.category : null;
  if (!q) return res.json({ results: [] });
  const results = ragIndex.search(q, { category, topK: 6 });
  return res.json({ query: q, results });
});

app.post("/api/kb", rateLimit(20), async (req, res) => {
  const parsed = ArticleSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid article fields", details: parsed.error.flatten() });
  }
  const user = await resolveOptionalUser(req);
  const article = await store.createArticle(parsed.data, user?.uid || null);
  await refreshRagIndex(user?.uid || null);
  return res.status(201).json({ article });
});

app.delete("/api/kb/:id", rateLimit(20), async (req, res) => {
  const user = await resolveOptionalUser(req);
  const deleted = await store.deleteArticle(req.params.id, user?.uid || null);
  if (!deleted) {
    return res.status(404).json({ error: "Article not found or cannot be deleted." });
  }
  await refreshRagIndex(user?.uid || null);
  return res.json({ ok: true });
});

app.get("/api/orders", (_req, res) => {
  res.json({ orders: store.listOrders() });
});

app.get("/api/tickets", async (req, res) => {
  const user = await resolveOptionalUser(req);
  const tickets = await store.listTickets({ ownerId: user?.uid || null });
  res.json({ tickets });
});

app.patch("/api/tickets/:id", rateLimit(30), async (req, res) => {
  const parsed = TicketPatchSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid ticket update" });
  }
  const user = await resolveOptionalUser(req);
  const updated = await store.updateTicket(req.params.id, parsed.data, user?.uid || null);
  if (!updated) return res.status(404).json({ error: "Ticket not found." });
  broadcastGlobal({ type: "ticket.updated", ticket: updated });
  return res.json({ ticket: updated });
});

app.post("/api/tickets/:id/reply", rateLimit(30), async (req, res) => {
  const parsed = TicketReplySchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Reply message cannot be empty." });
  }
  const user = await resolveOptionalUser(req);
  const author = parsed.data.author || user?.name || user?.email?.split("@")[0] || "Support Specialist";
  const result = await store.addTicketReply(
    req.params.id,
    { author, body: parsed.data.body },
    user?.uid || null
  );
  if (!result) return res.status(404).json({ error: "Ticket not found." });

  broadcastGlobal({ type: "ticket.updated", ticket: result.ticket });
  broadcastToConversation(result.ticket.conversationId, {
    type: "agent.reply",
    ticketId: result.ticket.id,
    reply: result.reply,
  });

  return res.status(201).json(result);
});

app.post("/api/chat", rateLimit(35), async (req, res) => {
  const parsed = ChatSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Please enter a valid message (1–2000 chars)." });
  }
  const user = await resolveOptionalUser(req);
  const conversationId = parsed.data.conversationId || "conv-rest";
  const responseMsg = await runSupportAgent({
    message: parsed.data.message,
    conversationId,
    ownerId: user?.uid || null,
    store,
    ragIndex,
    streamDelayMs: 0,
  });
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

// Create HTTP + WebSocket server
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });

wss.on("connection", (ws, req) => {
  let activeConversationId = "conv-default";
  try {
    const url = new URL(req.url || "/ws", "http://localhost");
    const paramConv = url.searchParams.get("conversationId");
    if (paramConv && /^[a-zA-Z0-9_-]{3,80}$/.test(paramConv)) {
      activeConversationId = paramConv;
    }
  } catch {
    // Use default conversation ID
  }

  registerWsClient(activeConversationId, ws);
  ws.send(
    JSON.stringify({
      type: "session.ready",
      conversationId: activeConversationId,
      llmEnabled: Boolean(process.env.LLM_API_KEY?.trim()),
    })
  );

  ws.on("message", async (raw) => {
    let payload;
    try {
      payload = JSON.parse(String(raw));
    } catch {
      ws.send(JSON.stringify({ type: "error", error: "Invalid JSON payload." }));
      return;
    }

    if (payload.type === "ping") {
      ws.send(JSON.stringify({ type: "pong" }));
      return;
    }

    if (payload.type === "join" && typeof payload.conversationId === "string") {
      unregisterWsClient(ws);
      activeConversationId = payload.conversationId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80) || "conv-default";
      registerWsClient(activeConversationId, ws);
      ws.send(JSON.stringify({ type: "session.joined", conversationId: activeConversationId }));
      return;
    }

    if (payload.type === "chat.send") {
      const text = typeof payload.message === "string" ? payload.message.trim() : "";
      if (!text || text.length > 2000) {
        ws.send(JSON.stringify({ type: "error", error: "Message must be between 1 and 2000 characters." }));
        return;
      }

      const convId =
        typeof payload.conversationId === "string" && /^[a-zA-Z0-9_-]{3,80}$/.test(payload.conversationId)
          ? payload.conversationId
          : activeConversationId;

      if (convId !== activeConversationId) {
        unregisterWsClient(ws);
        activeConversationId = convId;
        registerWsClient(activeConversationId, ws);
      }

      let ownerId = null;
      if (typeof payload.idToken === "string" && payload.idToken.trim()) {
        const decoded = await store.verifyToken(`Bearer ${payload.idToken.trim()}`);
        ownerId = decoded?.uid || null;
      }

      try {
        const result = await runSupportAgent({
          message: text,
          conversationId: activeConversationId,
          ownerId,
          store,
          ragIndex,
          streamDelayMs: 12,
          emit: (event) => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify(event));
            }
            if (event.type === "escalation.created") {
              broadcastGlobal({ type: "ticket.created", ticket: event.ticket });
            }
          },
        });
        if (result.ticket) {
          broadcastGlobal({ type: "ticket.created", ticket: result.ticket });
        }
      } catch (err) {
        console.error("Agent error:", err);
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "error", error: "Unable to process message right now." }));
        }
      }
    }
  });

  ws.on("close", () => unregisterWsClient(ws));
});

server.listen(PORT, HOST, () => {
  console.log(`SupportPilot listening at http://localhost:${PORT}`);
});
