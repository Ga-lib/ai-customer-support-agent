import test from "node:test";
import assert from "node:assert/strict";
import { HybridRAGIndex } from "../server/rag.js";
import { PublicError, SupportStore, visitorOwner } from "../server/store.js";
import { SEED_ARTICLES } from "../server/seed.js";
import { executeTool } from "../server/tools.js";
import { runSupportAgent } from "../server/agent.js";
import { resolveLLMConfig } from "../server/llm.js";

test("RAG retrieves relevant policy passages with citations", () => {
  const index = new HybridRAGIndex(SEED_ARTICLES);
  const hits = index.search("How do webhook signatures and retries work?");
  assert.ok(hits.length > 0, "Expected matching webhook passages");
  assert.equal(hits[0].title, "Merchant API & Webhook Integration");
  assert.ok(hits[0].score > 0.2);
});

test("RAG re-indexes newly added custom articles immediately", () => {
  const index = new HybridRAGIndex(SEED_ARTICLES);
  const custom = {
    id: "kb-custom-holiday",
    title: "Holiday Extended Returns",
    category: "Returns",
    summary: "December purchases may be returned until January 31.",
    tags: ["holiday", "december"],
    content: "## Extended Window\nOrders placed in December qualify for holiday returns through January 31.",
  };
  index.rebuild([...SEED_ARTICLES, custom]);
  const hits = index.search("Can I return a December holiday order in January?");
  assert.ok(hits.some((h) => h.articleId === "kb-custom-holiday"));
});

test("check_refund_eligibility enforces standard, defective, and expired windows", async () => {
  const store = new SupportStore();
  const ragIndex = new HybridRAGIndex(SEED_ARTICLES);
  const ctx = { store, ragIndex };

  // NC-1088: Plus member, delivered 10 days ago -> eligible, $0 fee
  const okRes = await executeTool("check_refund_eligibility", { orderId: "NC-1088" }, ctx);
  assert.equal(okRes.eligible, true);
  assert.equal(okRes.returnFee, 0);
  assert.equal(okRes.refundableAmount, 219);

  // NC-0915: non-Plus, delivered 67 days ago -> expired
  const expiredRes = await executeTool("check_refund_eligibility", { orderId: "NC-0915" }, ctx);
  assert.equal(expiredRes.eligible, false);
  assert.equal(expiredRes.refundableAmount, 0);

  // NC-1120: defective webcam delivered 50 days ago -> eligible under 90-day coverage
  const defRes = await executeTool("check_refund_eligibility", { orderId: "NC-1120", isDefective: true }, ctx);
  assert.equal(defRes.eligible, true);
  assert.equal(defRes.windowDays, 90);
  assert.equal(defRes.returnFee, 0);
});

test("update_shipping_address permits processing orders and blocks shipped orders", async () => {
  const store = new SupportStore();
  const ragIndex = new HybridRAGIndex(SEED_ARTICLES);
  const ctx = { store, ragIndex };

  const okUpdate = await executeTool(
    "update_shipping_address",
    { orderId: "NC-1042", newAddress: "House 28, Road 11, Banani, Dhaka 1213" },
    ctx
  );
  assert.equal(okUpdate.ok, true);
  assert.equal(store.getOrder("NC-1042").shippingAddress, "House 28, Road 11, Banani, Dhaka 1213");

  const blocked = await executeTool(
    "update_shipping_address",
    { orderId: "NC-1104", newAddress: "99 New Street, Boston, MA 02109" },
    ctx
  );
  assert.equal(blocked.ok, false);
  assert.equal(blocked.requiresEscalation, true);
});

test("agent runs multi-step tools and escalates urgent billing disputes", async () => {
  const store = new SupportStore();
  const ragIndex = new HybridRAGIndex(SEED_ARTICLES);
  const events = [];

  const result = await runSupportAgent({
    message: "I was charged twice on my card and both charges settled! Please connect me with a human specialist.",
    conversationId: "conv-test-esc",
    store,
    ragIndex,
    streamDelayMs: 0,
    emit: (e) => events.push(e),
  });

  assert.ok(result.ticket, "Expected escalation ticket to be created");
  assert.equal(result.ticket.priority, "urgent");
  assert.ok(result.toolTrace.some((t) => t.name === "search_knowledge_base"));
  assert.ok(result.toolTrace.some((t) => t.name === "escalate_to_human"));
  assert.ok(events.some((e) => e.type === "token"));
  assert.ok(events.some((e) => e.type === "message.complete"));
});

test("agent updates processing order address in one multi-step flow", async () => {
  const store = new SupportStore();
  const ragIndex = new HybridRAGIndex(SEED_ARTICLES);

  const result = await runSupportAgent({
    message: "Update the shipping address on order NC-1042 to 77 Lake View, Gulshan, Dhaka 1212.",
    conversationId: "conv-test-addr",
    store,
    ragIndex,
    streamDelayMs: 0,
  });

  assert.ok(result.toolTrace.some((t) => t.name === "lookup_order"));
  assert.ok(result.toolTrace.some((t) => t.name === "update_shipping_address" && t.ok));
  assert.match(result.content, /77 Lake View/);
});

test("resolveLLMConfig detects optional free LLM providers safely", () => {
  assert.equal(resolveLLMConfig({}), null);
  const groq = resolveLLMConfig({ GROQ_API_KEY: "test-groq" });
  assert.equal(groq?.provider, "groq");
  assert.match(groq?.baseUrl || "", /groq\.com/);
  const openrouter = resolveLLMConfig({ OPENROUTER_API_KEY: "test-or" });
  assert.equal(openrouter?.provider, "openrouter");
  assert.match(openrouter?.baseUrl || "", /openrouter\.ai/);
  const custom = resolveLLMConfig({ LLM_API_KEY: "test-custom", LLM_BASE_URL: "https://example.com/v1/", LLM_MODEL: "m1" });
  assert.equal(custom?.provider, "custom");
  assert.equal(custom?.baseUrl, "https://example.com/v1");
  assert.equal(custom?.model, "m1");
});

test("signed-in tickets survive a restart and stay with their owner", async () => {
  const db = fakeFirestore();
  const before = new SupportStore({ db, firebaseConfig: null });
  const ticket = await before.createTicket({ subject: "Refund", summary: "Private" }, "alice");

  const after = new SupportStore({ db, firebaseConfig: null });
  const other = await after.createTicket({ subject: "Other", summary: "Other" }, "bob");
  assert.notEqual(other.id, ticket.id);
  assert.equal(await after.updateTicket(ticket.id, { status: "resolved" }, "bob"), null);
  assert.equal((await after.updateTicket(ticket.id, { status: "resolved" }, "alice")).status, "resolved");
  assert.ok(!(await after.listTickets({ ownerId: "bob" })).some((t) => t.id === ticket.id));
});

test("nothing from an anonymous visitor is written to Firestore", async () => {
  const db = fakeFirestore();
  const store = new SupportStore({ db, firebaseConfig: null });
  const visitor = visitorOwner("0b6c1d1e-5c1f-4b53-9d0e-1f2a3b4c5d6e");
  await store.createTicket({ subject: "Hello", summary: "Hi" }, visitor);
  await store.createArticle({ title: "Note", category: "Billing", content: "Long enough text" }, visitor);
  assert.equal(db.size(), 0);
});

const firestoreDown = {
  collection: () => {
    const fail = async () => {
      throw new Error("unavailable");
    };
    return { doc: () => ({ get: fail, set: fail }), where: () => ({ limit: () => ({ get: fail }) }) };
  },
  runTransaction: async () => {
    throw new Error("unavailable");
  },
};

test("an article is never reported as saved when Firestore is down", async () => {
  const store = new SupportStore({ db: firestoreDown, firebaseConfig: null });
  const article = { title: "Note", category: "Billing", content: "Long enough text" };
  await assert.rejects(store.createArticle(article, "alice"), (err) => err instanceof PublicError && err.status === 503);
  await assert.rejects(store.listArticles({ ownerId: "alice" }), { status: 503 });
  await assert.rejects(store.updateTicket("TKT-12345678", { status: "resolved" }, "alice"), { status: 503 });
});

test("a handoff survives a Firestore outage, says so, and is saved on the next change", async () => {
  const store = new SupportStore({ db: firestoreDown, firebaseConfig: null });
  const { ticket, content } = await runSupportAgent({
    message: "I was charged twice and both charges settled!",
    conversationId: "conv-outage",
    ownerId: "alice",
    store,
    ragIndex: new HybridRAGIndex(SEED_ARTICLES),
    streamDelayMs: 0,
  });
  assert.match(content, /could not be saved to your account/);

  store.db = fakeFirestore();
  await store.updateTicket(ticket.id, { status: "in_progress" }, "alice");
  assert.equal(store.db.size(), 1);
  assert.equal((await store.listTickets({ ownerId: "alice" })).filter((t) => t.id === ticket.id).length, 1);
});

test("a rejected sign-in token is an error, not an anonymous visitor", async () => {
  const adminAuth = {
    verifyIdToken: async (token) => {
      if (token === "good") return { uid: "alice" };
      throw Object.assign(new Error("expired"), { code: "auth/id-token-expired" });
    },
  };
  const store = new SupportStore({ adminAuth, firebaseConfig: null });
  assert.equal(await store.verifyToken(undefined), null);
  assert.equal((await store.verifyToken("Bearer good")).uid, "alice");
  await assert.rejects(store.verifyToken("Bearer old"), { status: 401 });
});

function fakeFirestore() {
  const docs = new Map();
  const snapshot = (key) => ({
    id: key.split("/")[1],
    exists: docs.has(key),
    data: () => docs.get(key),
  });
  return {
    size: () => docs.size,
    runTransaction: (run) => run({ get: (ref) => ref.get(), set: (ref, value) => ref.set(value) }),
    collection: (name) => ({
      doc: (id) => ({
        get: async () => snapshot(`${name}/${id}`),
        set: async (value) => void docs.set(`${name}/${id}`, value),
        delete: async () => void docs.delete(`${name}/${id}`),
      }),
      where: (field, _op, value) => ({
        limit: () => ({
          get: async () => ({
            docs: [...docs.keys()]
              .filter((k) => k.startsWith(`${name}/`) && docs.get(k)[field] === value)
              .map(snapshot),
          }),
        }),
      }),
    }),
  };
}

test("only delivery questions get a shipping estimate", async () => {
  const ask = async (message) => {
    const store = new SupportStore();
    const result = await runSupportAgent({
      message,
      conversationId: "conv-how-long",
      store,
      ragIndex: new HybridRAGIndex(SEED_ARTICLES),
      streamDelayMs: 0,
    });
    return { ...result, estimated: result.toolTrace.some((step) => step.name === "calculate_shipping_eta") };
  };

  for (const message of [
    "How long does a refund take?",
    "How long is the warranty?",
    "How long do I have to return a delivered item?",
    "How long is a password reset link valid?",
  ]) {
    assert.equal((await ask(message)).estimated, false, message);
  }
  assert.match((await ask("How long does a refund take?")).content, /5–7 business days after inspection/);

  for (const message of [
    "How long does shipping take?",
    "How long until my package arrives?",
    "How long will my order take to get to Bangladesh?",
    "How much is express shipping?",
    "When will my order arrive?",
  ]) {
    assert.equal((await ask(message)).estimated, true, message);
  }
});

test("questions lead with the section that answers them", () => {
  const index = new HybridRAGIndex(SEED_ARTICLES);
  const top = (query, category) => index.search(query, { category })[0]?.section;
  assert.equal(top("How long is the warranty?", "Returns"), "Coverage Period");
  assert.equal(top("How long does the warranty last?", "Returns"), "Coverage Period");
  assert.equal(top("How long does a refund take?", "Returns"), "Refund Processing Timeline");
  assert.equal(top("How long do I have to return an item?", "Returns"), "Standard Return Window");
  assert.equal(top("What does the warranty not cover?", "Returns"), "Exclusions");
  assert.equal(top("What isn't covered by the warranty?", "Returns"), "Exclusions");
  assert.equal(top("How do I submit a warranty claim?", "Returns"), "Submitting a Claim");
  assert.equal(top("How do webhook retries work?", "Technical"), "Retry Schedule");
  assert.equal(top("What are the API rate limits?", "Technical"), "Rate Limits");
  assert.equal("rank" in index.search("warranty")[0], false);
});

test("questions are routed to the right article", async () => {
  const cases = {
    "How do I change my email address?": "Updating Your Email Address",
    "How much does membership cost?": "Pricing Plans",
    "Can I cancel my membership?": "Cancellation Policy",
    "Tell me the details of your webhook security": "Webhook Security",
    "Is my private data exportable?": "Exporting or Deleting Data",
    "How do I get a VAT invoice?": "Downloading Invoices",
    "How long is the warranty?": "Coverage Period",
  };
  for (const [message, section] of Object.entries(cases)) {
    const { sources } = await runSupportAgent({
      message,
      conversationId: "conv-routing",
      store: new SupportStore(),
      ragIndex: new HybridRAGIndex(SEED_ARTICLES),
      streamDelayMs: 0,
    });
    assert.equal(sources[0]?.section, section, message);
  }
});
