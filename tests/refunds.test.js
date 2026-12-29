import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { WebSocket } from "ws";
import { runSupportAgent } from "../server/agent.js";
import { HybridRAGIndex } from "../server/rag.js";
import { evaluateRefund } from "../server/refunds.js";
import { SEED_ARTICLES } from "../server/seed.js";
import { server, store as liveStore } from "../server/index.js";
import { SupportStore, visitorOwner } from "../server/store.js";
import { fakeFirestore } from "./fake-firestore.js";

const VISITOR = visitorOwner("33333333-cccc-4ccc-8ccc-333333333333");
const index = new HybridRAGIndex(SEED_ARTICLES);

function chat(store, ownerId, message) {
  return runSupportAgent({ message, conversationId: "conv-refund", ownerId, store, ragIndex: index, streamDelayMs: 0 });
}
const refundsOf = async (store, ownerId) => (await store.listTickets({ ownerId })).filter((t) => t.refund);
const approve = (revision = 1) => ({ decision: "approve", revision, by: "Rina" });
const reject = (revision = 1) => ({ decision: "reject", revision, by: "Rina", reason: "Item was used" });
const actions = (ticket) => ticket.refund.history.map((h) => h.action);

/** The same rules must hold for a demo visitor in memory and an account in Firestore. */
for (const [who, ownerId] of [["visitor", VISITOR], ["account", "alice"]]) {
  const newStore = () => new SupportStore({ db: fakeFirestore(), firebaseConfig: null });

  test(`${who}: an eligible refund waits for approval and is not issued`, async () => {
    const store = newStore();
    const answer = await chat(store, ownerId, "I want a refund for NC-1088");
    const { refund } = answer.refundTicket;
    assert.equal(refund.status, "pending_approval");
    assert.equal(refund.orderId, "NC-1088");
    assert.equal(refund.amount, 219);
    assert.equal(refund.fee, 0);
    assert.match(refund.policyReason, /45-day return window/);
    assert.deepEqual(actions(answer.refundTicket), ["requested"]);
    assert.match(answer.content, /Waiting for approval/);
    assert.match(answer.content, /nothing has been refunded yet/);
    assert.equal((await refundsOf(store, ownerId)).length, 1);
  });

  test(`${who}: an order outside the policy gets no request`, async () => {
    const store = newStore();
    for (const orderId of ["NC-0915", "NC-1104", "NC-9999"]) {
      const answer = await chat(store, ownerId, `I want a refund for ${orderId}`);
      assert.equal(answer.refundTicket, null);
    }
    assert.equal((await refundsOf(store, ownerId)).length, 0);
  });

  test(`${who}: approval issues the refund once and keeps who and when`, async () => {
    const store = newStore();
    const { refundTicket } = await chat(store, ownerId, "I want a refund for NC-1088");
    const now = new Date();
    const { ticket, error } = await store.decideRefund(refundTicket.id, approve(), ownerId, now);
    assert.equal(error, undefined);
    assert.equal(ticket.refund.status, "issued");
    assert.equal(ticket.status, "resolved");
    assert.deepEqual(actions(ticket), ["requested", "approved", "issued"]);
    assert.equal(ticket.refund.history[1].by, "Rina");
    assert.equal(ticket.refund.history[1].at, now.toISOString());
    assert.match(ticket.replies.at(-1).body, /\$219\.00/);

    for (const again of [approve(2), reject(2)]) {
      const second = await store.decideRefund(refundTicket.id, again, ownerId);
      assert.match(second.error, /already approved/);
      assert.equal(second.ticket.refund.history.length, 3);
    }
    const asked = await chat(store, ownerId, "I want a refund for NC-1088");
    assert.match(asked.content, /Issued/);
    assert.ok(!asked.toolTrace.some((t) => t.name === "request_refund"));
    assert.equal((await refundsOf(store, ownerId)).length, 1);
  });

  test(`${who}: a rejected refund can never be issued`, async () => {
    const store = newStore();
    const { refundTicket } = await chat(store, ownerId, "I want a refund for NC-1088");
    const { ticket } = await store.decideRefund(refundTicket.id, reject(), ownerId);
    assert.equal(ticket.refund.status, "rejected");
    assert.equal(ticket.refund.history.at(-1).reason, "Item was used");

    const after = await store.decideRefund(refundTicket.id, approve(2), ownerId);
    assert.match(after.error, /already rejected/);
    assert.equal(after.ticket.refund.status, "rejected");
    const asked = await chat(store, ownerId, "I want a refund for NC-1088");
    assert.match(asked.content, /Not approved[\s\S]*Item was used/);
    assert.equal(asked.refundTicket.refund.status, "rejected");
  });

  test(`${who}: a double click and repeated requests have one result`, async () => {
    const store = newStore();
    const asks = await Promise.all([1, 2, 3].map(() => chat(store, ownerId, "I want a refund for NC-1088")));
    assert.equal(new Set(asks.map((a) => a.refundTicket.id)).size, 1);
    assert.equal((await refundsOf(store, ownerId)).length, 1);

    const id = asks[0].refundTicket.id;
    const results = await Promise.all([approve(), approve(), reject()].map((d) => store.decideRefund(id, d, ownerId)));
    assert.equal(results.filter((r) => !r.error).length, 1);
    const [saved] = await refundsOf(store, ownerId);
    assert.deepEqual(actions(saved), ["requested", "approved", "issued"]);
  });

  test(`${who}: a changed amount stops the approval until the new amount is approved`, async () => {
    const store = newStore();
    const { refundTicket } = await chat(store, ownerId, "I want a refund for NC-1088");
    const { orders } = store.workspace(ownerId);
    orders.set("NC-1088", { ...orders.get("NC-1088"), total: 150, plusMember: false });

    // The second click of a double click must not approve an amount nobody has seen.
    const [first, second] = await Promise.all(
      [approve(), approve()].map((d) => store.decideRefund(refundTicket.id, d, ownerId))
    );
    assert.match(first.error, /changed from \$219\.00 to \$143\.50/);
    assert.match(second.error, /request changed/);
    assert.equal(second.ticket.refund.status, "pending_approval");
    assert.equal(second.ticket.refund.amount, 143.5);
    assert.equal(second.ticket.refund.fee, 6.5);

    const { ticket } = await store.decideRefund(refundTicket.id, approve(2), ownerId);
    assert.equal(ticket.refund.status, "issued");
    assert.deepEqual(actions(ticket), ["requested", "amount_changed", "approved", "issued"]);
  });

  test(`${who}: an order that is no longer eligible cannot be approved, only rejected`, async () => {
    const store = newStore();
    const { refundTicket } = await chat(store, ownerId, "Please cancel NC-1042");
    assert.equal(refundTicket.refund.amount, 158);
    const { orders } = store.workspace(ownerId);
    orders.set("NC-1042", { ...orders.get("NC-1042"), status: "shipped" });
    const blocked = await store.decideRefund(refundTicket.id, approve(), ownerId);
    assert.match(blocked.error, /no longer eligible/);
    assert.equal(blocked.ticket.refund.status, "pending_approval");
    assert.equal((await store.decideRefund(refundTicket.id, reject(), ownerId)).ticket.refund.status, "rejected");
  });

  test(`${who}: nobody else can see or decide the request`, async () => {
    const store = newStore();
    const { refundTicket } = await chat(store, ownerId, "I want a refund for NC-1088");
    assert.equal(await store.decideRefund(refundTicket.id, approve(), "mallory"), null);
    const theirs = await chat(store, "mallory", "I want a refund for NC-1088");
    assert.notEqual(theirs.refundTicket.id, refundTicket.id);
    assert.equal((await refundsOf(store, ownerId))[0].refund.status, "pending_approval");
  });

  test(`${who}: a waiting refund cannot be closed without a decision`, async () => {
    const store = newStore();
    const { refundTicket } = await chat(store, ownerId, "I want a refund for NC-1088");
    await assert.rejects(store.updateTicket(refundTicket.id, { status: "resolved" }, ownerId), { status: 409 });
    assert.equal((await store.updateTicket(refundTicket.id, { status: "in_progress" }, ownerId)).status, "in_progress");
  });
}

test("the return fee applies on the last day of the window, and nothing the day after", () => {
  const now = new Date("2026-12-29T12:00:00Z");
  const order = { id: "NC-1", status: "delivered", total: 100, plusMember: false };
  const inside = evaluateRefund({ ...order, deliveredDate: "2026-11-29" }, { now });
  assert.deepEqual([inside.eligible, inside.returnFee, inside.refundableAmount], [true, 6.5, 93.5]);
  const outside = evaluateRefund({ ...order, deliveredDate: "2026-11-28" }, { now });
  assert.deepEqual([outside.eligible, outside.returnFee, outside.refundableAmount], [false, 0, 0]);
});

test("questions about refunds do not create a request", async () => {
  const store = new SupportStore({ db: fakeFirestore(), firebaseConfig: null });
  for (const message of [
    "I don't want a refund for NC-1088, where is it?",
    "What is the status of my refund for NC-1088?",
    "Is NC-1042 eligible for free shipping?",
    "How long do refunds take?",
  ]) {
    assert.equal((await chat(store, VISITOR, message)).refundTicket, null, message);
  }
});

test("a defective claim makes one case for a person, not two", async () => {
  const store = new SupportStore({ db: fakeFirestore(), firebaseConfig: null });
  const answer = await chat(store, VISITOR, "My webcam in order NC-1120 stopped focusing. It's been over 30 days—am I still eligible?");
  assert.equal(answer.refundTicket.refund.amount, 149);
  assert.match(answer.refundTicket.recommendedAction, /photo/);
  assert.equal(answer.ticket, null);
});

test("an account's request is refused, not kept in memory, while Firestore is down", async () => {
  const db = fakeFirestore();
  const store = new SupportStore({ db, firebaseConfig: null });
  const { refundTicket } = await chat(store, "alice", "I want a refund for NC-1088");
  const fail = async () => {
    throw new Error("unavailable");
  };
  store.db = { ...db, runTransaction: fail, collection: () => ({ doc: () => ({ get: fail, set: fail }) }) };

  await assert.rejects(store.decideRefund(refundTicket.id, approve(), "alice"), { status: 503 });
  const answer = await chat(store, "alice", "I want a refund for NC-1042");
  assert.equal(answer.refundTicket, null);
  assert.match(answer.content, /Refund request not created/);
  store.db = db;
  assert.equal((await refundsOf(store, "alice")).length, 1);
});

test("a visitor's decided refund is not forgotten when the queue is full", async () => {
  const store = new SupportStore({ firebaseConfig: null });
  const { refundTicket } = await chat(store, VISITOR, "I want a refund for NC-1088");
  await store.decideRefund(refundTicket.id, approve(), VISITOR);
  for (let i = 0; i < 120; i += 1) await store.createTicket({ subject: `Filler ${i}` }, VISITOR);
  assert.match((await chat(store, VISITOR, "I want a refund for NC-1088")).content, /Issued/);
  assert.equal((await store.listTickets({ ownerId: VISITOR })).length, 100);
});

// The same flow over HTTP and WebSocket, the way the app uses it.
const CARLA = "44444444-dddd-4ddd-8ddd-444444444444";
const DAVE = "55555555-eeee-4eee-8eee-555555555555";
let base;

before(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = `127.0.0.1:${server.address().port}`;
});

after(() => {
  server.closeAllConnections();
  server.close();
});

async function api(visitor, path, method = "GET", body) {
  const res = await fetch(`http://${base}/api${path}`, {
    method,
    headers: { "Content-Type": "application/json", "X-Visitor-Id": visitor },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

const ask = async (visitor, orderId) =>
  (await api(visitor, "/chat", "POST", { message: `I want a refund for ${orderId}`, conversationId: "conv-carla" })).body
    .message.refundTicket;

test("the API ignores an amount and a name sent by the browser, and tells the customer live", async () => {
  const ws = new WebSocket(`ws://${base}/ws`);
  const events = [];
  ws.on("message", (raw) => events.push(JSON.parse(raw)));
  await once(ws, "open");
  ws.send(JSON.stringify({ type: "join", visitorId: CARLA, conversationId: "conv-carla" }));

  const ticket = await ask(CARLA, "NC-1088");
  const path = `/tickets/${ticket.id}/refund`;
  const body = { decision: "approve", revision: 1, amount: 99999, fee: -5, by: "The CEO" };
  assert.equal((await api(DAVE, path, "POST", body)).status, 404);

  const clicks = await Promise.all([api(CARLA, path, "POST", body), api(CARLA, path, "POST", body)]);
  assert.deepEqual(clicks.map((c) => c.status).sort(), [200, 409]);
  const { refund } = clicks.find((c) => c.status === 200).body.ticket;
  assert.equal(refund.amount, 219);
  assert.equal(refund.fee, 0);
  assert.equal(refund.history[1].by, "Demo reviewer");

  for (let i = 0; i < 200 && !events.some((e) => e.type === "agent.reply"); i += 1) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(events.filter((e) => e.type === "agent.reply").length, 1);
  assert.ok(events.some((e) => e.type === "ticket.updated" && e.ticket.refund.status === "issued"));
  ws.close();
});

test("the API needs a reason to reject, and only takes known decisions", async () => {
  const { id } = await ask(CARLA, "NC-1120");
  const decide = (body) => api(CARLA, `/tickets/${id}/refund`, "POST", { revision: 1, ...body });
  for (const reason of [undefined, "", "   ", "x".repeat(501)]) {
    const res = await decide({ decision: "reject", reason });
    assert.equal(res.status, 400);
    assert.match(res.body.error, /reason/);
  }
  assert.equal((await decide({ decision: "issue" })).status, 400);
  assert.equal((await decide({ decision: "approve", revision: undefined })).status, 400);
  assert.equal((await decide({ decision: "reject", reason: "No photo" })).status, 200);
  assert.equal((await decide({ decision: "approve", revision: 2 })).status, 409);
  assert.equal((await api(CARLA, "/tickets/TKT-401/refund", "POST", { decision: "approve", revision: 1 })).status, 404);
  const saved = (await liveStore.listTickets({ ownerId: visitorOwner(CARLA) })).find((t) => t.id === id);
  assert.equal(saved.refund.status, "rejected");
});
