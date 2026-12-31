# Progress

## 2026-12-29: human approval for refunds

Done:

- Refund policy moved to `server/refunds.js`, with the same results as before.
- Requests, approve, reject, recheck and history in the server, for visitors and accounts.
- Approve and Reject in the support queue. Status and history in the chat, and status on the order list.
- Tests for eligible, not eligible, approve, reject, double click, changed amount, privacy and storage failure.
- Signed-in refund test on the Firebase emulators.
- README, screenshot, spec and data blueprint.
- Deployed on 2026-12-29 as revision `supportpilot-00008-dx7`.
- Checked on the live app as a demo visitor: NC-1088 approved with a double tap (one approval, $219.00), NC-1120 rejected with a reason. Both show the right status and history in the chat and the queue.

## 2026-12-29: reviewer accounts

Done:

- Reviewer role from the verified sign-in, checked on the server for every change to a refund ticket.
- Reviewer list with live updates, and a Customer / Reviewer switch in the demo.
- Tests for each role, the reviewer's own request, an unverified email and live updates. The emulator test uses a real reviewer sign-in.
- Fixed: the queue was slightly wider than a phone screen when the reply box was showing.
- Deployed on 2026-12-31 as revision `supportpilot-00009-569`, with `STAFF_EMAILS` set.
- Checked on the live app as a demo visitor: the customer view has no decision buttons, and the reviewer view approved NC-1088 once.
- Checked signed in on 2026-12-31: the queue says "You are a reviewer" and the connection label says Live.

Next:

- Optional: ask for a refund from a second Google account on the live app and approve it from the reviewer account. Automated tests cover this already.
