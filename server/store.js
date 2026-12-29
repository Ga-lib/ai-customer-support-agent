import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { initializeApp, getApps, applicationDefault } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { getAuth } from "firebase-admin/auth";
import { SEED_ARTICLES, buildSeedOrders, buildSeedTickets } from "./seed.js";
import { resolveLLMConfig } from "./llm.js";
import { decide, money, newRefund, refundTicketId } from "./refunds.js";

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
const MAX_SAVED_ARTICLES = 100;
const MAX_LISTED_TICKETS = 500;
const MAX_TICKETS = 100;
const MAX_REVIEWED_REFUNDS = 200;
const VISITOR_PREFIX = "visitor:";
const DOC_ID = /^[a-zA-Z0-9_-]{1,120}$/;

/** An error whose message is safe to show to the person using the app. */
export class PublicError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function storageError(action, err) {
  console.error(`Firestore could not ${action}:`, err.message);
  return new PublicError(503, `Could not ${action} right now. Please try again.`);
}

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

  /**
   * The account behind a sign-in token, or null when none was sent. A bad token is an error:
   * treating it as "not signed in" would put the person's work in a throwaway workspace.
   */
  async verifyToken(authHeader) {
    const token = /^Bearer\s+(\S+)$/.exec(authHeader || "")?.[1];
    if (!token) return null;
    try {
      return await this.adminAuth.verifyIdToken(token);
    } catch (err) {
      console.error("Sign-in token rejected:", err.code || err.message);
      throw new PublicError(401, "Your sign-in could not be confirmed. Please sign in again.");
    }
  }

  /** This account's documents in Firestore; an empty list for anonymous visitors. */
  async savedDocs(collection, ownerId, limit) {
    if (!this.isSaved(ownerId)) return [];
    try {
      const snap = await this.db.collection(collection).where("ownerId", "==", ownerId).limit(limit).get();
      return snap.docs.map((doc) => ({ ...doc.data(), id: doc.id }));
    } catch (err) {
      throw storageError(collection === "tickets" ? "load your tickets" : "load your articles", err);
    }
  }

  async listArticles({ ownerId = null, category = null, query = "" } = {}) {
    const saved = await this.savedDocs("kb_articles", ownerId, MAX_SAVED_ARTICLES);
    const custom = [...this.workspace(ownerId).articles.values(), ...saved];

    const q = String(query || "").trim().toLowerCase();
    return [...this.seedArticles, ...custom].filter((a) => {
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
      const saved = await this.savedDocs("kb_articles", ownerId, MAX_SAVED_ARTICLES);
      if (saved.length >= MAX_SAVED_ARTICLES) {
        throw new PublicError(409, `You can save up to ${MAX_SAVED_ARTICLES} articles. Delete one first.`);
      }
      try {
        await this.db.collection("kb_articles").doc(id).set(article);
        return article;
      } catch (err) {
        throw storageError("save the article", err);
      }
    }
    const { articles } = this.workspace(ownerId);
    if (articles.size >= MAX_CUSTOM_ARTICLES) articles.delete(articles.keys().next().value);
    articles.set(id, article);
    return article;
  }

  async deleteArticle(articleId, ownerId) {
    if (!this.isSaved(ownerId)) return this.workspace(ownerId).articles.delete(articleId);
    if (!DOC_ID.test(articleId)) return false;
    try {
      const ref = this.db.collection("kb_articles").doc(articleId);
      const snap = await ref.get();
      if (!snap.exists || snap.data().ownerId !== ownerId) return false;
      await ref.delete();
      return true;
    } catch (err) {
      throw storageError("delete the article", err);
    }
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
    const saved = await this.savedDocs("tickets", ownerId, MAX_LISTED_TICKETS);
    return [...this.workspace(ownerId).tickets.values(), ...saved].sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );
  }

  /**
   * Refund requests of every account, for a reviewer. Everything that waits comes first in the
   * limit, so a long history cannot push a waiting request out.
   */
  async listRefundsForReview(reviewerId) {
    if (!this.db) return [];
    const byStatus = (op, value) =>
      this.db.collection("tickets").where("refund.status", op, value).limit(MAX_REVIEWED_REFUNDS).get();
    try {
      const found = await Promise.all([byStatus("==", "pending_approval"), byStatus("in", ["issued", "rejected"])]);
      return found
        .flatMap((snap) => snap.docs.map((doc) => ({ ...doc.data(), id: doc.id })))
        .filter((ticket) => ticket.ownerId !== reviewerId);
    } catch (err) {
      throw storageError("load the refund requests", err);
    }
  }

  /** The account a saved refund request belongs to, or null when there is no such request. */
  async refundOwner(ticketId) {
    if (!this.db || !ticketId.startsWith("RFD-") || !DOC_ID.test(ticketId)) return null;
    try {
      const snap = await this.db.collection("tickets").doc(ticketId).get();
      return snap.exists && snap.data().refund ? snap.data().ownerId : null;
    } catch (err) {
      throw storageError("load the refund request", err);
    }
  }

  /** True when an account's ticket could not be written to Firestore and lives in memory only. */
  isUnsaved(ticketId, ownerId) {
    const ticket = this.workspace(ownerId).tickets.get(ticketId);
    return Boolean(ticket && !ticket.isSeed && this.isSaved(ownerId));
  }

  /** Saves to Firestore for an account. Falls back to memory, so a handoff is never dropped. */
  async saveTicket(ticket, ownerId) {
    const { tickets } = this.workspace(ownerId);
    if (this.isSaved(ownerId) && !ticket.isSeed) {
      try {
        await this.db.collection("tickets").doc(ticket.id).set(ticket);
        tickets.delete(ticket.id);
        return ticket;
      } catch (err) {
        console.error("Could not save the ticket, keeping it in memory:", err.message);
      }
    }
    if (!tickets.has(ticket.id) && tickets.size >= MAX_TICKETS) {
      // A refund is never dropped: forgetting it would let the same order be refunded again.
      const oldest = [...tickets.values()].find((t) => !t.refund);
      if (oldest) tickets.delete(oldest.id);
    }
    tickets.set(ticket.id, ticket);
    return ticket;
  }

  /** Applies `change` to one of this owner's tickets, or returns null when they have no such ticket. */
  async changeTicket(ticketId, ownerId, change) {
    const local = this.workspace(ownerId).tickets.get(ticketId);
    if (local) return this.saveTicket(change(local), ownerId);
    if (!this.isSaved(ownerId) || !DOC_ID.test(ticketId)) return null;
    const ref = this.db.collection("tickets").doc(ticketId);
    try {
      // A transaction, so two replies sent at the same moment are both kept.
      return await this.db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists || snap.data().ownerId !== ownerId) return null;
        const next = change({ ...snap.data(), id: ticketId });
        tx.set(ref, next);
        return next;
      });
    } catch (err) {
      if (err instanceof PublicError) throw err;
      throw storageError("update the ticket", err);
    }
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
    return this.changeTicket(ticketId, ownerId, (ticket) => {
      if (patch.status === "resolved" && ticket.refund?.status === "pending_approval") {
        throw new PublicError(409, "Approve or reject the refund first.");
      }
      return {
        ...ticket,
        ...(patch.status ? { status: patch.status } : {}),
        ...(patch.priority ? { priority: patch.priority } : {}),
        updatedAt: new Date().toISOString(),
      };
    });
  }

  /** This owner's refund request for an order, or null. */
  async findRefund(orderId, ownerId = null) {
    const id = refundTicketId(orderId, ownerId);
    if (!this.isSaved(ownerId)) return this.workspace(ownerId).tickets.get(id) || null;
    try {
      const snap = await this.db.collection("tickets").doc(id).get();
      return snap.exists && snap.data().ownerId === ownerId ? { ...snap.data(), id } : null;
    } catch (err) {
      throw storageError("load the refund request", err);
    }
  }

  /**
   * Records a request that waits for a person. One order has one request, whatever its status.
   * Unlike a handoff, it is never kept in memory for an account when Firestore is down: a
   * forgotten decision could lead to a second refund.
   */
  async requestRefund(check, { conversationId, summary, sources }, ownerId = null, now = new Date()) {
    const at = now.toISOString();
    const ticket = {
      id: refundTicketId(check.orderId, ownerId),
      ownerId: ownerId || null,
      conversationId,
      orderId: check.orderId,
      subject: `Refund approval: ${money(check.refundableAmount)} for ${check.orderId}`,
      category: "Returns",
      priority: "high",
      status: "open",
      reason: check.reason,
      summary,
      recommendedAction: check.isDefectiveClaim
        ? "Ask for a photo of the fault, then approve the refund, or reject it and offer a replacement."
        : "Check the order and the policy reason, then approve or reject the refund.",
      sources,
      replies: [],
      refund: newRefund(check, at),
      isSeed: false,
      createdAt: at,
      updatedAt: at,
    };

    if (!this.isSaved(ownerId)) {
      const existing = this.workspace(ownerId).tickets.get(ticket.id);
      if (existing) return { ticket: existing, created: false };
      return { ticket: await this.saveTicket(ticket, ownerId), created: true };
    }
    const ref = this.db.collection("tickets").doc(ticket.id);
    try {
      return await this.db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (snap.exists) {
          if (snap.data().ownerId !== ownerId) throw new Error("refund ID belongs to another account");
          return { ticket: { ...snap.data(), id: ticket.id }, created: false };
        }
        tx.set(ref, ticket);
        return { ticket, created: true };
      });
    } catch (err) {
      throw storageError("save the refund request", err);
    }
  }

  /**
   * Approves or rejects a refund. The status check, the recheck of the amount and the change
   * happen together, so of two clicks at the same moment only one can win.
   * Returns null when this owner has no such request, otherwise { ticket, reply, error }.
   */
  async decideRefund(ticketId, input, ownerId = null, now = new Date()) {
    let outcome = null; // set again on every attempt, because Firestore may retry the transaction
    const ticket = await this.changeTicket(ticketId, ownerId, (current) => {
      outcome = null;
      if (!current.refund) return current;
      const { refund, error } = decide(current.refund, input, this.getOrder(current.refund.orderId, ownerId), now);
      outcome = { error, reply: null };
      if (!refund) return current;

      const next = { ...current, refund, updatedAt: now.toISOString() };
      if (error) return { ...next, subject: `Refund approval: ${money(refund.amount)} for ${refund.orderId}`, reason: refund.policyReason };
      outcome.reply = {
        id: `rep-${crypto.randomUUID()}`,
        author: input.by,
        body:
          refund.status === "issued"
            ? `Your refund of **${money(refund.amount)}** for order **${refund.orderId}** was approved and marked as issued. This is a demo, so no real money moves.`
            : `Your refund request for order **${refund.orderId}** was not approved. Reason: ${input.reason}`,
        createdAt: now.toISOString(),
      };
      return { ...next, status: "resolved", replies: [...(current.replies || []), outcome.reply].slice(-100) };
    });
    return ticket && outcome && { ticket, ...outcome };
  }

  async addTicketReply(ticketId, { author = "Support Specialist", body }, ownerId = null) {
    const reply = { id: `rep-${crypto.randomUUID()}`, author, body, createdAt: new Date().toISOString() };
    const ticket = await this.changeTicket(ticketId, ownerId, (current) => ({
      ...current,
      status: current.status === "open" ? "in_progress" : current.status,
      replies: [...(current.replies || []), reply].slice(-100),
      updatedAt: reply.createdAt,
    }));
    return ticket && { ticket, reply };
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
