// Signed-in flow and security rules against the local Firebase emulators: npm run test:emulators
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { once } from "node:events";

const { FIRESTORE_EMULATOR_HOST, FIREBASE_AUTH_EMULATOR_HOST } = process.env;
if (!FIRESTORE_EMULATOR_HOST || !FIREBASE_AUTH_EMULATOR_HOST) {
  throw new Error("Run this with: npm run test:emulators. It must never touch the real project.");
}

process.env.STAFF_EMAILS = "Rina@example.com";
const { server, store } = await import("../../server/index.js");
const { SupportStore } = await import("../../server/store.js");
const { projectId, firestoreDatabaseId } = JSON.parse(fs.readFileSync("firebase-applet-config.json", "utf8"));

let base;
let alice;
let bob;
let rina; // a reviewer

/** Signs in through the emulated Google provider. */
async function googleSignIn(name) {
  const claims = JSON.stringify({ sub: name, email: `${name}@example.com`, email_verified: true });
  const res = await fetch(
    `http://${FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithIdp?key=demo`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        postBody: `id_token=${encodeURIComponent(claims)}&providerId=google.com`,
        requestUri: "http://localhost",
        returnSecureToken: true,
      }),
    }
  );
  const { idToken, localId } = await res.json();
  assert.ok(idToken, "the auth emulator returned no token");
  return { token: idToken, uid: localId };
}

before(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = `http://127.0.0.1:${server.address().port}/api`;
  alice = await googleSignIn("alice");
  bob = await googleSignIn("bob");
  rina = await googleSignIn("rina");
});

after(() => {
  server.closeAllConnections();
  server.close();
});

async function call(url, account, method = "GET", body) {
  const res = await fetch(url, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(account ? { Authorization: `Bearer ${account.token}` } : {}),
    },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}
const api = (account, path, method, body) => call(base + path, account, method, body);

/** Straight to Firestore, the way a browser or a script with a stolen config would. */
const firestore = (account, path, method, body) =>
  call(
    `http://${FIRESTORE_EMULATOR_HOST}/v1/projects/${projectId}/databases/${firestoreDatabaseId}/documents${path}`,
    account,
    method,
    body
  );

const ARTICLE = {
  title: "Zeppelin courier plan",
  category: "Shipping",
  content: "Zeppelin couriers fly parcels on Fridays only.",
};

test("a signed-in article is saved, private, searchable and deletable", async () => {
  const { status, body } = await api(alice, "/kb", "POST", ARTICLE);
  assert.equal(status, 201);
  const { id } = body.article;

  const restarted = new SupportStore();
  assert.ok((await restarted.listArticles({ ownerId: alice.uid })).some((a) => a.id === id));
  assert.ok((await api(alice, "/kb/search?q=zeppelin")).body.results.some((r) => r.articleId === id));
  assert.ok(!(await api(bob, "/kb")).body.articles.some((a) => a.id === id));

  assert.equal((await api(bob, `/kb/${id}`, "DELETE")).status, 404);
  assert.equal((await api(alice, `/kb/${id}`, "DELETE")).status, 200);
  assert.ok(!(await restarted.listArticles({ ownerId: alice.uid })).some((a) => a.id === id));
});

test("a signed-in ticket survives a restart and keeps replies sent at the same moment", async () => {
  const chat = await api(alice, "/chat", "POST", { message: "I was charged twice and both charges settled!" });
  const { ticket, content } = chat.body.message;
  assert.doesNotMatch(content, /could not be saved/);
  assert.ok(!store.isUnsaved(ticket.id, alice.uid));

  const replies = ["one", "two", "three"];
  await Promise.all(replies.map((body) => api(alice, `/tickets/${ticket.id}/reply`, "POST", { body })));
  assert.equal((await api(alice, `/tickets/${ticket.id}`, "PATCH", { status: "resolved" })).status, 200);
  assert.equal((await api(bob, `/tickets/${ticket.id}`, "PATCH", { status: "open" })).status, 404);

  const saved = (await new SupportStore().listTickets({ ownerId: alice.uid })).find((t) => t.id === ticket.id);
  assert.equal(saved.status, "resolved");
  assert.deepEqual(saved.replies.map((r) => r.body).sort(), [...replies].sort());
});

test("a signed-in refund is decided once, survives a restart and stays private", async () => {
  const ask = (account, orderId) => api(account, "/chat", "POST", { message: `I want a refund for ${orderId}` });
  const saved = async (id) => (await new SupportStore().listTickets({ ownerId: alice.uid })).find((t) => t.id === id);

  // Asked twice at the same moment: one request.
  const asks = await Promise.all([ask(alice, "NC-1088"), ask(alice, "NC-1088")]);
  const [{ id }, twin] = asks.map((a) => a.body.message.refundTicket);
  assert.equal(twin.id, id);
  assert.equal((await saved(id)).refund.status, "pending_approval");

  const approve = { decision: "approve", revision: 1, amount: 99999 };
  assert.equal((await api(bob, `/tickets/${id}/refund`, "POST", approve)).status, 404);
  assert.equal((await api(alice, `/tickets/${id}/refund`, "POST", approve)).status, 403);
  const queue = (await api(rina, "/tickets")).body;
  assert.equal(queue.role, "reviewer");
  assert.ok(queue.tickets.some((t) => t.id === id && t.forReview && !t.ownerId));
  assert.ok(!(await api(bob, "/tickets")).body.tickets.some((t) => t.id === id));
  const clicks = await Promise.all([1, 2, 3].map(() => api(rina, `/tickets/${id}/refund`, "POST", approve)));
  assert.deepEqual(clicks.map((c) => c.status).sort(), [200, 409, 409]);
  const issued = await saved(id);
  assert.equal(issued.refund.status, "issued");
  assert.equal(issued.refund.amount, 219);
  assert.deepEqual(issued.refund.history.map((h) => h.action), ["requested", "approved", "issued"]);
  assert.equal(issued.refund.history[1].by, "rina");

  const other = (await ask(alice, "NC-1120")).body.message.refundTicket.id;
  const reject = { decision: "reject", revision: 1, reason: "No photo of the fault" };
  assert.equal((await api(rina, `/tickets/${other}/refund`, "POST", reject)).status, 200);
  assert.equal((await api(rina, `/tickets/${other}/refund`, "POST", { ...approve, revision: 2 })).status, 409);
  assert.equal((await saved(other)).refund.history.at(-1).reason, "No photo of the fault");

  assert.equal((await firestore(bob, `/tickets/${id}`)).status, 403);
  const fields = { ownerId: { stringValue: alice.uid } };
  assert.equal((await firestore(alice, `/tickets/${id}`, "PATCH", { fields })).status, 403);
});

test("rules let an account read its own documents and nothing else", async () => {
  const { id } = (await api(alice, "/kb", "POST", ARTICLE)).body.article;
  const doc = `/kb_articles/${id}`;
  assert.equal((await firestore(alice, doc)).status, 200);
  assert.equal((await firestore(bob, doc)).status, 403);
  assert.equal((await firestore(null, doc)).status, 403);
  assert.equal((await firestore(alice, "/kb_articles")).status, 403);
  assert.equal((await firestore(alice, "/anything/else")).status, 403);
});

test("rules block every direct write, even by the owner", async () => {
  const { id } = (await api(alice, "/kb", "POST", ARTICLE)).body.article;
  const fields = { ownerId: { stringValue: alice.uid }, title: { stringValue: "Direct write" } };
  for (const collection of ["kb_articles", "tickets", "conversations"]) {
    assert.equal((await firestore(alice, `/${collection}?documentId=x1`, "POST", { fields })).status, 403);
  }
  assert.equal((await firestore(alice, `/kb_articles/${id}`, "PATCH", { fields })).status, 403);
  assert.equal((await firestore(alice, `/kb_articles/${id}`, "DELETE")).status, 403);
});
