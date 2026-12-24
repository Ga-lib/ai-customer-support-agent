import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { initializeApp, getApps, applicationDefault } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { getAuth } from "firebase-admin/auth";
import { SEED_ARTICLES, SEED_ORDERS, SEED_TICKETS } from "./seed.js";
import { resolveLLMConfig } from "./llm.js";

function loadFirebaseConfig() {
  const cfgPath = path.resolve(process.cwd(), "firebase-applet-config.json");
  if (!fs.existsSync(cfgPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  } catch {
    return null;
  }
}

export class SupportStore {
  constructor() {
    this.seedArticles = SEED_ARTICLES.map((a) => ({ ...a }));
    this.customArticles = new Map();
    this.orders = new Map(SEED_ORDERS.map((o) => [o.id, { ...o }]));
    this.tickets = new Map(SEED_TICKETS.map((t) => [t.id, { ...t, replies: [...t.replies] }]));
    this.conversations = new Map();
    this.ticketCounter = 403;

    this.firebaseConfig = loadFirebaseConfig();
    this.db = null;
    this.adminAuth = null;
    this.persistenceMode = "memory-demo";

    if (this.firebaseConfig?.projectId) {
      try {
        const app =
          getApps().length > 0
            ? getApps()[0]
            : initializeApp({
                credential: applicationDefault(),
                projectId: this.firebaseConfig.projectId,
              });
        const dbId = process.env.FIRESTORE_DATABASE_ID || this.firebaseConfig.firestoreDatabaseId || "(default)";
        this.db = getFirestore(app, dbId);
        this.adminAuth = getAuth(app);
        this.persistenceMode = process.env.K_SERVICE ? "firestore" : "firestore-configured";
      } catch {
        this.persistenceMode = "memory-demo";
      }
    }
  }

  async verifyToken(authHeader) {
    if (!authHeader || !authHeader.startsWith("Bearer ") || !this.adminAuth) return null;
    const token = authHeader.slice(7).trim();
    if (!token) return null;
    try {
      const decoded = await this.adminAuth.verifyIdToken(token);
      return decoded;
    } catch {
      return null;
    }
  }

  async listArticles({ ownerId = null, category = null, query = "" } = {}) {
    const merged = [...this.seedArticles];
    if (this.db && ownerId) {
      try {
        const snap = await this.db
          .collection("kb_articles")
          .where("ownerId", "==", ownerId)
          .limit(100)
          .get();
        for (const doc of snap.docs) {
          merged.push({ ...doc.data(), id: doc.id, isSeed: false });
        }
      } catch {
        // Fallback to in-memory custom articles when Firestore is unreachable locally
        for (const a of this.customArticles.values()) {
          if (a.ownerId === ownerId) merged.push({ ...a });
        }
      }
    } else {
      for (const a of this.customArticles.values()) {
        if (!a.ownerId || a.ownerId === ownerId) merged.push({ ...a });
      }
    }

    const q = String(query || "").trim().toLowerCase();
    return merged.filter((a) => {
      if (category && category !== "All" && a.category.toLowerCase() !== category.toLowerCase()) {
        return false;
      }
      if (!q) return true;
      const haystack = `${a.title} ${a.summary || ""} ${a.content} ${(a.tags || []).join(" ")}`.toLowerCase();
      return haystack.includes(q);
    });
  }

  async createArticle(data, ownerId) {
    const now = new Date().toISOString();
    const id = `kb-${crypto.randomBytes(4).toString("hex")}`;
    const article = {
      id,
      ownerId: ownerId || null,
      title: data.title,
      category: data.category,
      summary: data.summary || data.content.slice(0, 140).replace(/\n/g, " "),
      content: data.content,
      tags: Array.isArray(data.tags) ? data.tags.slice(0, 15) : [],
      isSeed: false,
      createdAt: now,
      updatedAt: now,
    };

    if (this.db && ownerId) {
      try {
        await this.db.collection("kb_articles").doc(id).set(article);
        return article;
      } catch {
        // Local fallback only when offline outside Cloud Run
      }
    }
    this.customArticles.set(id, article);
    return article;
  }

  async deleteArticle(articleId, ownerId) {
    if (this.db && ownerId) {
      try {
        const ref = this.db.collection("kb_articles").doc(articleId);
        const snap = await ref.get();
        if (snap.exists && snap.data()?.ownerId === ownerId) {
          await ref.delete();
          return true;
        }
      } catch {
        // Fall through
      }
    }
    const local = this.customArticles.get(articleId);
    if (!local) return false;
    if (local.ownerId && local.ownerId !== ownerId) return false;
    return this.customArticles.delete(articleId);
  }

  listOrders() {
    return Array.from(this.orders.values());
  }

  getOrder(orderId) {
    return this.orders.get(String(orderId || "").toUpperCase()) || null;
  }

  updateOrderAddress(orderId, newAddress) {
    const key = String(orderId || "").toUpperCase();
    const order = this.orders.get(key);
    if (!order) return null;
    const updated = { ...order, shippingAddress: newAddress };
    this.orders.set(key, updated);
    return updated;
  }

  async listTickets({ ownerId = null } = {}) {
    const items = [];
    for (const t of this.tickets.values()) {
      if (t.isSeed || !t.ownerId || t.ownerId === ownerId) {
        items.push({ ...t, replies: [...(t.replies || [])] });
      }
    }
    if (this.db && ownerId) {
      try {
        const snap = await this.db
          .collection("tickets")
          .where("ownerId", "==", ownerId)
          .limit(100)
          .get();
        const existingIds = new Set(items.map((x) => x.id));
        for (const doc of snap.docs) {
          if (!existingIds.has(doc.id)) {
            items.push({ ...doc.data(), id: doc.id });
          }
        }
      } catch {
        // In-memory tickets already included
      }
    }
    items.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    return items;
  }

  async createTicket(data, ownerId = null) {
    const now = new Date().toISOString();
    const id = `TKT-${this.ticketCounter++}`;
    const ticket = {
      id,
      ownerId: ownerId || null,
      conversationId: data.conversationId || "default",
      orderId: data.orderId || "",
      subject: data.subject,
      category: data.category || "General",
      priority: data.priority || "high",
      status: "open",
      reason: data.reason || "Escalated for specialist review.",
      summary: (data.summary && String(data.summary).trim()) || "Escalated support request.",
      recommendedAction: data.recommendedAction || "",
      sources: Array.isArray(data.sources) ? data.sources : [],
      replies: [],
      isSeed: false,
      createdAt: now,
      updatedAt: now,
    };

    if (this.db && ownerId) {
      try {
        await this.db.collection("tickets").doc(id).set(ticket);
      } catch {
        // Keep in-memory copy for session continuity
      }
    }
    this.tickets.set(id, ticket);
    return ticket;
  }

  async updateTicket(ticketId, patch, ownerId = null) {
    const local = this.tickets.get(ticketId);
    if (local) {
      if (local.ownerId && ownerId && local.ownerId !== ownerId) return null;
      const updated = {
        ...local,
        ...(patch.status ? { status: patch.status } : {}),
        ...(patch.priority ? { priority: patch.priority } : {}),
        updatedAt: new Date().toISOString(),
      };
      this.tickets.set(ticketId, updated);
      if (this.db && ownerId && !local.isSeed) {
        try {
          await this.db.collection("tickets").doc(ticketId).set(updated, { merge: true });
        } catch {
          // Ignore offline write
        }
      }
      return updated;
    }
    return null;
  }

  async addTicketReply(ticketId, { author = "Support Specialist", body }, ownerId = null) {
    const local = this.tickets.get(ticketId);
    if (!local) return null;
    if (local.ownerId && ownerId && local.ownerId !== ownerId) return null;
    const reply = {
      id: `rep-${Date.now()}`,
      author,
      body,
      createdAt: new Date().toISOString(),
    };
    const updated = {
      ...local,
      status: local.status === "open" ? "in_progress" : local.status,
      replies: [...(local.replies || []), reply],
      updatedAt: reply.createdAt,
    };
    this.tickets.set(ticketId, updated);
    if (this.db && ownerId && !local.isSeed) {
      try {
        await this.db.collection("tickets").doc(ticketId).set(updated, { merge: true });
      } catch {
        // Ignore offline write
      }
    }
    return { ticket: updated, reply };
  }

  getMetrics() {
    const tickets = Array.from(this.tickets.values());
    const openTickets = tickets.filter((t) => t.status === "open").length;
    const resolvedTickets = tickets.filter((t) => t.status === "resolved").length;
    return {
      articlesCount: this.seedArticles.length + this.customArticles.size,
      ordersCount: this.orders.size,
      openEscalations: openTickets,
      totalTickets: tickets.length,
      resolvedTickets,
      llmEnabled: Boolean(resolveLLMConfig()),
      persistenceMode: this.persistenceMode,
    };
  }
}
