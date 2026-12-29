# Plan: human approval for refunds

## Goal

An eligible refund becomes a request that waits for a person. It is marked as issued only after
that person approves it. This is a demo, so no money moves and no payment service is used.

## How it works today

- `check_refund_eligibility` in `server/tools.js` works out the window, the fee and the amount. It only answers. Nothing is recorded.
- The support queue shows tickets. Tickets are private to one owner: a signed-in account (Firestore) or a demo visitor (memory).
- `changeTicket` in `server/store.js` already changes one ticket inside a transaction.

## Design

A refund request is a ticket with a `refund` part. It uses the same storage, privacy and live
updates as every other ticket, so the Firestore rules do not change.

```
eligible refund -> pending_approval --approve + recheck--> issued   (final)
                                    \--reject + reason---> rejected (final)
```

1. **Policy in one place.** `server/refunds.js` holds the calculation. The chat, the request and the approval all call it.
2. **One request for each order.** The ID comes from the owner and the order, so asking again finds the same request.
3. **Approve.** `POST /api/tickets/:id/refund` takes a decision, a reason and the revision the reviewer saw. It never uses an amount from the browser.
4. **Recheck.** The server calculates again from the order. If the amount changed, nothing is issued, the request shows the new amount and the reviewer must approve again. If the order is no longer eligible, nothing is issued.
5. **Final decisions.** The status check and the change happen in one transaction, so a double click has one winner.
6. **History.** Each step stores what happened, who did it and when. The name comes from the server.
7. **Storage failure.** For a signed-in account, a request or decision that cannot be saved is refused with a clear message. It is never kept only in memory.

## Steps

1. Move the refund calculation to `server/refunds.js` without changing results.
2. Add the request, the decision and the recheck to `server/store.js`.
3. Add the `request_refund` tool and the chat answers for each status.
4. Add the endpoint and send live updates to the customer chat.
5. Add the refund panel to the queue, and the status to the chat and the order list.
6. Test: eligible, not eligible, approve, reject, double click, changed amount, privacy, storage failure.
7. Repeat the main cases for a signed-in account on the Firebase emulators.
8. Update the README, screenshot, spec and docs. Push, deploy, then approve one and reject one on the live app.

## Not included

- Real payments, partial refunds, and refunds outside the policy window.

## Done when

- `npm test`, `npm run typecheck`, `npm run build` and `npm run test:emulators` pass.
- The changes are on `main` and CI is green.
- Approve and reject both work on the live app.

# Plan: reviewer accounts

## Goal

Only a reviewer can decide a signed-in customer's refund. Nobody can approve their own.

## Design

| Who | Sees | Can decide |
| :--- | :--- | :--- |
| Demo visitor | Own demo copy, with a Customer / Reviewer switch | Own demo requests |
| Signed-in customer | Own tickets | Nothing |
| Signed-in reviewer | Own tickets, and every signed-in customer's refund requests | Other people's requests |

1. **Who is a reviewer.** The server compares the verified email in the sign-in token with the `STAFF_EMAILS` setting. The browser cannot claim the role. No address is stored in the repo.
2. **What a reviewer gets.** Refund requests only, never a customer's other tickets. The customer's account ID and conversation ID are removed first.
3. **Refund tickets are protected as a whole.** A customer cannot change the status or write a reply on one, because the reviewer reads it.
4. **Live updates.** A new or changed request reaches open reviewer screens at once.
5. **Firestore rules do not change.** The browser still reads its own documents only, and never writes.

## Done when

- Tests cover customer, reviewer, own request, unverified email, demo visitor and live updates.
- The emulator test does the same with real sign-in tokens.
- CI is green and the live app has `STAFF_EMAILS` set.
