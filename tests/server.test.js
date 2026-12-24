import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { WebSocket } from "ws";
import { server } from "../server/index.js";

const ALICE = "11111111-aaaa-4aaa-8aaa-111111111111";
const BOB = "22222222-bbbb-4bbb-8bbb-222222222222";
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
    headers: { "Content-Type": "application/json", ...(visitor ? { "X-Visitor-Id": visitor } : {}) },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

async function openSocket(visitorId, conversationId) {
  const ws = new WebSocket(`ws://${base}/ws`);
  const events = [];
  ws.on("message", (raw) => events.push(JSON.parse(raw)));
  await once(ws, "open");
  ws.send(JSON.stringify({ type: "join", visitorId, conversationId }));
  await until(() => events.some((e) => e.type === "session.joined"));
  return { ws, events };
}

async function until(check) {
  for (let i = 0; i < 400; i += 1) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail("Timed out");
}

test("a visitor's article is searchable for that visitor only", async () => {
  const created = await api(ALICE, "/kb", "POST", {
    title: "Zeppelin courier plan",
    category: "Shipping",
    content: "Zeppelin couriers fly parcels on Fridays only.",
  });
  assert.equal(created.status, 201);
  const { id } = created.body.article;
  const hits = async (who) => (await api(who, "/kb/search?q=zeppelin")).body.results;

  assert.ok((await hits(ALICE)).some((r) => r.articleId === id));
  for (const other of [BOB, null]) {
    assert.ok(!(await hits(other)).some((r) => r.articleId === id));
    assert.ok(!(await api(other, "/kb")).body.articles.some((a) => a.id === id));
  }
  assert.equal((await api(BOB, `/kb/${id}`, "DELETE")).status, 404);
  assert.equal((await api(ALICE, `/kb/${id}`, "DELETE")).status, 200);
});

test("changing a sample order does not change it for anyone else", async () => {
  await api(ALICE, "/chat", "POST", {
    message: "Update the shipping address on order NC-1042 to 77 Lake View, Gulshan, Dhaka 1212.",
  });
  const address = async (who) =>
    (await api(who, "/orders")).body.orders.find((o) => o.id === "NC-1042").shippingAddress;
  assert.match(await address(ALICE), /77 Lake View/);
  assert.match(await address(BOB), /Dhanmondi/);
});

test("chat streams an answer, and tickets and replies reach their owner only", async () => {
  const alice = await openSocket(ALICE, "conv-alice");
  const bob = await openSocket(BOB, "conv-alice"); // same conversation ID on purpose
  alice.ws.send(
    JSON.stringify({
      type: "chat.send",
      visitorId: ALICE,
      conversationId: "conv-alice",
      message: "I was charged twice and both charges settled!",
    })
  );
  await until(() => alice.events.some((e) => e.type === "message.complete"));
  assert.ok(alice.events.some((e) => e.type === "token"));
  const { ticket } = alice.events.find((e) => e.type === "escalation.created");

  assert.equal((await api(BOB, `/tickets/${ticket.id}/reply`, "POST", { body: "hi" })).status, 404);
  assert.equal((await api(ALICE, `/tickets/${ticket.id}/reply`, "POST", { body: "On it" })).status, 201);
  await until(() => alice.events.some((e) => e.type === "agent.reply"));
  assert.deepEqual(bob.events.map((e) => e.type), ["session.ready", "session.joined"]);
  alice.ws.close();
  bob.ws.close();
});

test("an oversized frame closes one socket and leaves the server running", async () => {
  const { ws } = await openSocket(BOB, "conv-big");
  ws.on("error", () => {});
  ws.send("x".repeat(20 * 1024));
  await once(ws, "close");
  assert.equal((await api(null, "/health")).status, 200);
});

test("a bad sign-in token gets a clear 401 over REST and WebSocket, and nothing is created", async () => {
  const res = await fetch(`http://${base}/api/kb`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer not-a-token", "X-Visitor-Id": ALICE },
    body: JSON.stringify({ title: "Lost note", category: "Billing", content: "This must not vanish silently." }),
  });
  assert.equal(res.status, 401);
  assert.match((await res.json()).error, /sign in again/i);
  assert.ok(!(await api(ALICE, "/kb")).body.articles.some((a) => a.title === "Lost note"));

  const { ws, events } = await openSocket(ALICE, "conv-token");
  ws.send(JSON.stringify({ type: "chat.send", visitorId: ALICE, idToken: "not-a-token", message: "hello" }));
  await until(() => events.some((e) => e.type === "error"));
  assert.match(events.at(-1).error, /sign in again/i);
  ws.close();
});

test("bad requests get JSON errors without a stack trace", async () => {
  const broken = await fetch(`http://${base}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{oops",
  });
  assert.equal(broken.status, 400);
  assert.deepEqual(await broken.json(), { error: "Bad request." });
  assert.equal((await api(ALICE, "/nothing-here")).status, 404);
});

test("chat is limited to 35 messages a minute for each address", async () => {
  let last;
  for (let i = 0; i < 40; i += 1) last = await api(BOB, "/chat", "POST", { message: "shipping cost" });
  assert.equal(last.status, 429);
});
