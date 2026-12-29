import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { WebSocket } from "ws";
import { fakeFirestore } from "./fake-firestore.js";

process.env.STAFF_EMAILS = " Rina@Example.com, omar@example.com ";
const { server, store } = await import("../server/index.js");

const verified = (name) => ({ uid: name, name, email: `${name}@example.com`, email_verified: true });
const ACCOUNTS = {
  alice: verified("alice"),
  bob: verified("bob"),
  rina: verified("rina"),
  omar: verified("omar"),
  // Has a reviewer's address, but Google never confirmed it.
  impostor: { uid: "impostor", name: "Rina", email: "rina@example.com", email_verified: false },
};
let base;

before(async () => {
  store.db = fakeFirestore();
  store.adminAuth = { verifyIdToken: async (token) => ACCOUNTS[token] };
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = `127.0.0.1:${server.address().port}`;
});

after(() => {
  server.closeAllConnections();
  server.close();
});

async function api(who, path, method = "GET", body) {
  const res = await fetch(`http://${base}/api${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...(who ? { Authorization: `Bearer ${who}` } : {}) },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

const ask = async (who, orderId) =>
  (await api(who, "/chat", "POST", { message: `I want a refund for ${orderId}`, conversationId: `conv-${who}` })).body
    .message.refundTicket;
const decide = (who, id, body) => api(who, `/tickets/${id}/refund`, "POST", { revision: 1, ...body });
const approve = { decision: "approve" };
const inQueue = async (who, id) => (await api(who, "/tickets")).body.tickets.find((t) => t.id === id);

async function listen(who) {
  const ws = new WebSocket(`ws://${base}/ws`);
  const events = [];
  ws.on("message", (raw) => events.push(JSON.parse(raw)));
  await once(ws, "open");
  ws.send(JSON.stringify({ type: "join", idToken: who, conversationId: `conv-${who}` }));
  await until(() => events.some((e) => e.type === "session.joined"));
  return { ws, events };
}

async function until(check) {
  for (let i = 0; i < 300; i += 1) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail("Timed out");
}

test("the server decides the role from the verified sign-in", async () => {
  for (const [who, role] of [["alice", "customer"], ["rina", "reviewer"], ["omar", "reviewer"], ["impostor", "customer"], [null, "demo"]]) {
    assert.equal((await api(who, "/tickets")).body.role, role, String(who));
  }
});

test("a customer cannot decide, close or answer a refund request, and others cannot find it", async () => {
  const { id } = await ask("alice", "NC-1088");
  const tries = (who) => [
    decide(who, id, approve),
    decide(who, id, { decision: "reject", reason: "Mine now" }),
    api(who, `/tickets/${id}`, "PATCH", { status: "in_progress" }),
    api(who, `/tickets/${id}/reply`, "POST", { body: "Approved!", author: "Rina" }),
  ];
  for (const { status, body } of await Promise.all(tries("alice"))) {
    assert.equal(status, 403);
    assert.match(body.error, /Only a reviewer/);
  }
  for (const who of ["bob", "impostor"]) {
    for (const { status } of await Promise.all(tries(who))) assert.equal(status, 404);
    assert.equal(await inQueue(who, id), undefined);
  }
  const mine = await inQueue("alice", id);
  assert.equal(mine.refund.status, "pending_approval");
  assert.equal(mine.replies.length, 0);
});

test("a reviewer sees the request without account IDs, and decides it once", async () => {
  const { id } = await ask("bob", "NC-1088");
  const waiting = await inQueue("rina", id);
  assert.equal(waiting.forReview, true);
  assert.equal(waiting.ownerId, undefined);
  assert.equal(waiting.conversationId, undefined);

  const question = await api("rina", `/tickets/${id}/reply`, "POST", { body: "Is the box sealed?", author: "The CEO" });
  assert.equal(question.status, 201);
  assert.equal(question.body.reply.author, "rina");

  const clicks = await Promise.all([decide("rina", id, approve), decide("omar", id, { decision: "reject", reason: "No box" })]);
  assert.deepEqual(clicks.map((c) => c.status).sort(), [200, 409]);
  for (const { body } of clicks) assert.equal(body.ticket.ownerId, undefined);
  const { refund } = await inQueue("bob", id);
  assert.equal(refund.history.filter((h) => ["approved", "rejected"].includes(h.action)).length, 1);
  assert.ok(await inQueue("omar", id), "decided requests stay in the reviewers' list");
});

test("a reviewer cannot decide their own request, but another reviewer can", async () => {
  const { id } = await ask("rina", "NC-1120");
  const own = await decide("rina", id, approve);
  assert.equal(own.status, 403);
  assert.match(own.body.error, /Another reviewer/);
  assert.equal((await inQueue("rina", id)).forReview, undefined);
  assert.equal((await decide("omar", id, approve)).body.ticket.refund.history[1].by, "omar");
});

test("a reviewer does not see other tickets or a demo visitor's refund", async () => {
  const handoff = (await api("alice", "/chat", "POST", { message: "I was charged twice and both charges settled!" })).body.message.ticket;
  assert.equal(await inQueue("rina", handoff.id), undefined);
  assert.equal((await api("rina", `/tickets/${handoff.id}`, "PATCH", { status: "resolved" })).status, 404);
  assert.equal((await api("alice", `/tickets/${handoff.id}`, "PATCH", { status: "resolved" })).status, 200);
  const demo = (await api(null, "/chat", "POST", { message: "I want a refund for NC-1088" })).body.message.refundTicket;
  assert.equal((await decide("rina", demo.id, approve)).status, 404);
});

test("reviewers and the customer get live updates, and nobody else does", async () => {
  const [rina, alice, bob] = await Promise.all(["rina", "alice", "bob"].map(listen));
  const { id } = await ask("alice", "NC-1120");
  const seen = (who, type) => who.events.find((e) => e.type === type && e.ticket.id === id);
  await until(() => seen(rina, "review.updated"));
  assert.equal(seen(rina, "review.updated").ticket.ownerId, undefined);

  await decide("omar", id, { decision: "reject", reason: "No photo" });
  await until(() => seen(alice, "ticket.updated") && alice.events.some((e) => e.type === "agent.reply"));
  await until(() => rina.events.some((e) => e.type === "review.updated" && e.ticket.refund.status === "rejected"));
  assert.ok(!bob.events.some((e) => e.ticket));
  assert.ok(!rina.events.some((e) => e.type === "agent.reply"));
  for (const { ws } of [rina, alice, bob]) ws.close();
});
