# Known issues and limits

- **No staff roles.** Each visitor or account is both the customer and the reviewer of its own copy. A real shop needs separate staff accounts.
- **Each account can use each sample order for one refund.** Three sample orders are eligible: NC-1042, NC-1088 and NC-1120. For a signed-in account the decision stays saved. A demo visitor gets a fresh copy when the server restarts.
- **Demo data is lost when the server restarts.** This includes a visitor's refund requests.
- **A refunded order keeps its order status.** The refund status shows next to it, but the address of a refunded `processing` order can still be changed.
- **No exceptions outside the policy.** An order outside the return window gets no refund request. The customer can ask for a human specialist.
- **The live "decided" message reaches the open chat only.** After a reload, the status is in the queue, on the order list, and in the answer to the same question.
- **A push to GitHub does not update the live app.** The free Google Cloud project accepts new versions only from Google's own app-building tools. `gcloud run deploy` with a personal sign-in is refused with "Deployments using end-user credentials are not allowed for this account", and **Redeploy** is turned off in the console.
