# Progress

## 2026-12-29: human approval for refunds

Done:

- Refund policy moved to `server/refunds.js`, with the same results as before.
- Requests, approve, reject, recheck and history in the server, for visitors and accounts.
- Approve and Reject in the support queue. Status and history in the chat, and status on the order list.
- Tests for eligible, not eligible, approve, reject, double click, changed amount, privacy and storage failure.
- Signed-in refund test on the Firebase emulators.
- README, screenshot, spec and data blueprint.

Next:

- Deploy. The live app still runs the version from 2026-12-25. The command-line deploy was refused (see `known-issues.md`), so it must go through the Google tool that made the earlier versions.
- Then approve one refund and reject one on the live app.
