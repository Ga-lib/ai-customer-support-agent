# Decisions

## 2026-12-29: human approval for refunds

- **A refund request is a ticket with a `refund` part.** It reuses the storage, privacy, live updates and Firestore rules that tickets already have.
- **The request ID comes from the owner and the order.** Asking twice, even at the same moment, finds the same request.
- **Both decisions are final.** A customer who disagrees with a rejection can ask for a human specialist, which opens a normal ticket.
- **The reviewer's screen sends a revision number, never an amount.** If the amount changed, the old revision is refused. The second tap of a double tap cannot approve a new amount that nobody has read.
- **A changed amount needs a new approval.** The server updates the request and issues nothing.
- **Refund requests are not kept in memory when Firestore is down.** Normal handoffs are. A forgotten refund decision could lead to a second refund.
- **A defective claim that is eligible makes one case, not two.** The refund request replaces the separate escalation ticket, and it asks the reviewer to check a photo of the fault.
- **The reviewer's name comes from the server.** It is the account name, or "Demo reviewer" for a visitor.

## 2026-12-29: reviewer accounts

- **Reviewers are listed in the `STAFF_EMAILS` setting.** No admin screen and no new collection. No address is stored in the public repo.
- **The email must be verified by Google.** An unverified address with the same text gets no role.
- **Nobody decides their own refund,** not even a reviewer.
- **Reviewers see refund requests only,** without the customer's account and conversation IDs.
- **A customer cannot write on a refund ticket.** The reviewer reads it, so a fake "specialist" reply there would mislead them.
- **Demo visitors still play both sides.** Everyone can try the whole flow without an account.
