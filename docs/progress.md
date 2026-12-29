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

Next:

- Check the live-connection label and one signed-in refund on the live app. Both are covered by automated tests.
