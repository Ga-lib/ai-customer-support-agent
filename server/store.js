import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { initializeApp, getApps, applicationDefault } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { getAuth } from "firebase-admin/auth";
import { SEED_ARTICLES, buildSeedOrders, buildSeedTickets } from "./seed.js";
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

const MAX_WORKSPACES = 500;
const MAX_CUSTOM_ARTICLES = 50;
const MAX_TICKETS = 100;
const VISITOR_PREFIX = "visitor:";

/** Visitors without an account keep their data in memory only. */
export function visitorOwner(id) {
  return /^[A-Za-z0-9-]{16,64}$/.test(String(id || "")) ? `${VISITOR_PREFIX}${id}` : null;
}

function newTicketId() {
  // Random, because a counter restarts with the server and would overwrite saved tickets.
  return `TKT-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
}

/**
 * Every owner (a signed-in account or one anonymous visitor) works in a separate copy of the
 * sample data, so nobody sees or changes what somebody else wrote.
 */
export class SupportStore {
  constructor({ db, adminAuth, firebaseConfig = loadFirebaseConfig() } = {}) {
    this.seedArticles = SEED_ARTICLES.map((a) => ({ ...a }));
    this.workspaces = new Map();
    this.firebaseConfig = firebaseConfig;
    this.db = db || null;
    this.adminAuth = adminAuth || null;
    this.persistenceMode = this.db ? "firestore" : "memory-demo";

    if (!this.db && this.firebaseConfig?.projectId) {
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

  /** True when this owner's data is saved in Firestore. */
  isSaved(ownerId) {
    return Boolean(this.db && ownerId && !ownerId.startsWith(VISITOR_PREFIX));
  }

  workspace(ownerId) {
    const key = ownerId || "local";
    let ws = this.workspaces.get(key);
    if (ws) {
      this.workspaces.delete(key); // move to the end, so the least recently used goes first
    } else {
      ws = {
        articles: new Map(),
        orders: new Map(buildSeedOrders().map((o) => [o.id, o])),
        tickets: new Map(buildSeedTickets().map((t) => [t.id, t])),
      };
      if (this.workspaces.size >= MAX_WORKSPACES) {
        this.workspaces.delete(this.workspaces.keys().next().value);
      }
    }
    this.workspaces.set(key, ws);
    return ws;
  }

  async verifyToken(authHeader) {
    if (!authHeader || !authHeader.startsWith("Bearer ") || !this.adminAuth) return null;
    const token = authHeader.slice(7).trim();
    if (!token) return null;
    try {
      return await this.adminAuth.verifyIdToken(token);
    } catch {
      return null;
    }
  }

  async listArticles({ ownerId = null, category = null, query = "" } = {}) {
    const custom = new Map(this.workspace(ownerId).articles);
    if (this.isSaved(ownerId)) {
      try {
        const snap = await this.db
          .collection("kb_articles")
          .where("ownerId", "==", ownerId)
          .limit(100)
          .get();
        for (const doc of snap.docs) custom.set(doc.id, { ...doc.data(), id: doc.id, isSeed: false });
      } catch (err) {
        console.error("Could not read saved articles:", err.message);
      }
    }

    const q = String(query || "").trim().toLowerCase();
    return [...this.seedArticles, ...custom.values()].filter((a) => {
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
    const id = `kb-${crypto.randomBytes(8).toString("hex")}`;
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

    if (this.isSaved(ownerId)) {
      try {
        await this.db.collection("kb_articles").doc(id).set(article);
        return article;
      } catch (err) {
        console.error("Could not save the article, keeping it in memory:", err.message);
      }
    }
    const { articles } = this.workspace(ownerId);
    if (articles.size >= MAX_CUSTOM_ARTICLES) articles.delete(articles.keys().next().value);
    articles.set(id, article);
    return article;
  }

  async deleteArticle(articleId, ownerId) {
    if (this.isSaved(ownerId)) {
      try {
        const ref = this.db.collection("kb_articles").doc(articleId);
        const snap = await ref.get();
        if (snap.exists && snap.data()?.ownerId === ownerId) {
          await ref.delete();
          return true;
        }
      } catch (err) {
        console.error("Could not delete the saved article:", err.message);
      }
    }
    return this.workspace(ownerId).articles.delete(articleId);
  }

  listOrders(ownerId = null) {
    return Array.from(this.workspace(ownerId).orders.values());
  }

  getOrder(orderId, ownerId = null) {
    return this.workspace(ownerId).orders.get(String(orderId || "").toUpperCase()) || null;
  }

  updateOrderAddress(orderId, newAddress, ownerId = null) {
    const { orders } = this.workspace(ownerId);
    const key = String(orderId || "").toUpperCase();
    const order = orders.get(key);
    if (!order) return null;
    const updated = { ...order, shippingAddress: newAddress };
    orders.set(key, updated);
    return updated;
  }

  async listTickets({ ownerId = null } = {}) {
    const items = new Map(this.workspace(ownerId).tickets);
    if (this.isSaved(ownerId)) {
      try {
        const snap = await this.db.collection("tickets").where("ownerId", "==", ownerId).limit(100).get();
        for (const doc of snap.docs) {
          if (!items.has(doc.id)) items.set(doc.id, { ...doc.data(), id: doc.id });
        }
      } catch (err) {
        console.error("Could not read saved tickets:", err.message);
      }
    }
    return Array.from(items.values()).sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );
  }

  /** A ticket of this owner, from memory or, after a restart, from Firestore. */
  async getTicket(ticketId, ownerId = null) {
    const local = this.workspace(ownerId).tickets.get(ticketId);
    if (local || !this.isSaved(ownerId)) return local || null;
    try {
      const snap = await this.db.collection("tickets").doc(ticketId).get();
      const data = snap.exists ? snap.data() : null;
      return data?.ownerId === ownerId ? { ...data, id: ticketId } : null;
    } catch (err) {
      console.error("Could not read the saved ticket:", err.message);
      return null;
    }
  }

  async saveTicket(ticket, ownerId) {
    const { tickets } = this.workspace(ownerId);
    if (!tickets.has(ticket.id) && tickets.size >= MAX_TICKETS) tickets.delete(tickets.keys().next().value);
    tickets.set(ticket.id, ticket);
    if (this.isSaved(ownerId) && !ticket.isSeed) {
      try {
        await this.db.collection("tickets").doc(ticket.id).set(ticket);
      } catch (err) {
        console.error("Could not save the ticket, keeping it in memory:", err.message);
      }
    }
    return ticket;
  }

  async createTicket(data, ownerId = null) {
    const now = new Date().toISOString();
    return this.saveTicket(
      {
        id: newTicketId(),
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
      },
      ownerId
    );
  }

  async updateTicket(ticketId, patch, ownerId = null) {
    const ticket = await this.getTicket(ticketId, ownerId);
    if (!ticket) return null;
    return this.saveTicket(
      {
        ...ticket,
        ...(patch.status ? { status: patch.status } : {}),
        ...(patch.priority ? { priority: patch.priority } : {}),
        updatedAt: new Date().toISOString(),
      },
      ownerId
    );
  }

  async addTicketReply(ticketId, { author = "Support Specialist", body }, ownerId = null) {
    const ticket = await this.getTicket(ticketId, ownerId);
    if (!ticket) return null;
    const reply = { id: `rep-${crypto.randomUUID()}`, author, body, createdAt: new Date().toISOString() };
    const updated = await this.saveTicket(
      {
        ...ticket,
        status: ticket.status === "open" ? "in_progress" : ticket.status,
        replies: [...(ticket.replies || []), reply].slice(-100),
        updatedAt: reply.createdAt,
      },
      ownerId
    );
    return { ticket: updated, reply };
  }

  /** Sample-data counts only, so the public numbers say nothing about visitors. */
  getMetrics() {
    const tickets = buildSeedTickets();
    return {
      articlesCount: this.seedArticles.length,
      ordersCount: buildSeedOrders().length,
      openEscalations: tickets.filter((t) => t.status === "open").length,
      totalTickets: tickets.length,
      resolvedTickets: tickets.filter((t) => t.status === "resolved").length,
      llmEnabled: Boolean(resolveLLMConfig()),
      persistenceMode: this.persistenceMode,
    };
  }
}
