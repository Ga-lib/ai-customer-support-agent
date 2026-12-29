# SupportPilot — AI Customer Support Agent

A real-time customer support agent that answers questions from company documentation, searches a live knowledge base, executes multi-step order and policy tool calls, and escalates complex issues to human specialists over WebSockets.

**[Open the live demo](https://supportpilot-agent.cloud.run)** — try any scenario immediately with no API key required.

![SupportPilot checking a refund, with its steps and sources](docs/screenshot.png)

## What is in it

- **Grounded documentation answers (RAG):** Hybrid chunked retrieval combining BM25, TF-IDF cosine similarity, and domain synonym expansion with inline numbered citations (`[1]`, `[2]`).
- **Searchable knowledge base:** Category filters, full-text search, markdown reader, and live article creation/deletion that immediately re-indexes the retriever.
- **Multi-step tool use:** Rules in `server/agent.js` read the request and choose the steps, so the same request always takes the same path. Visible execution trace streamed step-by-step for `search_knowledge_base`, `lookup_order`, `check_refund_eligibility`, `request_refund`, `calculate_shipping_eta`, `update_shipping_address`, `create_support_ticket`, and `escalate_to_human`.
- **Policy guardrails:** Shipping address updates are allowed only while an order is `processing`. Shipped orders are blocked and routed for a carrier intercept. Refund eligibility enforces 30-day standard, 45-day Plus, and 90-day defective windows.
- **Human approval for refunds:** An eligible refund becomes a request that waits in the queue. It is marked as issued only after a reviewer approves it. Signed-in customers cannot approve their own.
- **Human escalation queue:** Automatically detects security incidents, settled duplicate charges, frustration, explicit handoff requests, and undocumented queries, packaging a structured brief, recommended action, and SLA target.
- **Real-time WebSocket chat:** Streams thinking indicators, tool events, source excerpts, token output, and live specialist replies back into the customer thread.
- **Optional external LLM provider:** Works with no API key: answers are put together from the matched passages and tool results. With an OpenAI-compatible endpoint (`LLM_API_KEY`), a model writes the final answer from the same facts. It never chooses or runs tools.

## How refund approval works

![A refund waiting for approval in the support queue](docs/refund-approval.png)

1. The customer asks for a refund. If the policy allows it, the server creates a request with the order, amount, fee and policy reason. Nothing is refunded yet.
2. A reviewer opens the **Escalations** tab and taps **Approve** or **Reject**. In the demo, a switch shows the queue as the customer or as the reviewer. Reject needs a reason, and the customer sees it.
3. On approval, the server works out the amount again from the order. If it changed, nothing is issued and the reviewer must check the new amount.
4. The customer sees the new status in the chat, with a history of who decided and when.

Safety rules:

- The browser never sends an amount, and the server ignores one if it is sent.
- One order has one refund request. Both decisions are final, so a refund cannot be approved twice and a rejected one cannot be issued.
- The check and the change happen in one step, so a double click has one result.
- It works for demo visitors (in memory) and signed-in accounts (saved in Firestore).

Who can decide:

| Who | Sees | Can decide |
| :--- | :--- | :--- |
| Demo visitor | Own private copy | Own demo requests |
| Signed-in customer | Own tickets | Nothing |
| Signed-in reviewer | Own tickets, and every signed-in customer's refund requests | Other people's requests, never their own |

The server gives the reviewer role to the verified Google emails in `STAFF_EMAILS`. The browser cannot claim it.

This is a demo: no real money moves and no payment service is connected.

## Privacy and limits

- Every visitor gets a private copy of the sample orders, tickets and articles. Nobody sees what another visitor adds or changes.
- A signed-in customer's refund request can be read by the reviewers: the order, the amounts, the message and the replies. The account ID is removed. Their other tickets stay private.
- A visitor's copy is kept in memory only, and disappears when the server restarts. Signed-in articles (up to 100) and tickets are saved in Firestore under that account.
- If Firestore cannot be reached, the app says so instead of showing unsaved work as saved.
- Browsers cannot write to Firestore: only the server does, after checking the sign-in token and every field. `firestore.rules` lets an account read its own documents and nothing else.
- Chat is limited to 35 messages a minute for each address.
- Sample order dates move with today's date, so the return-window examples keep working.
- This is a demo with sample data. Do not enter real customer details.

## Architecture

```
Browser (React 19 + TypeScript + Vite)
   │  REST (/api/*) + WebSocket (/ws)
   ▼
Node.js Server (Express 5 + ws)
   ├── Hybrid RAG Retriever (server/rag.js)
   ├── Tool Orchestrator & Guardrails (server/tools.js, server/agent.js)
   ├── Optional OpenAI-compatible Adapter (server/llm.js)
   └── Workspace Store (server/store.js — Firestore + sample workspace)
```

## Sample scenarios to try

| Scenario | Prompt |
| :--- | :--- |
| Multi-step refund check | `Can I return order NC-1088 for a refund? Please check the policy and calculate what I'd get back.` |
| Refund approval | `I want a refund for NC-1088`, then open **Escalations** and approve or reject it |
| Allowed tool mutation | `Update the shipping address on order NC-1042 to House 28, Road 11, Banani, Dhaka 1213.` |
| Blocked mutation + escalation | `I need to change the delivery address for order NC-1104 right away.` |
| 90-day defective policy | `My webcam in order NC-1120 stopped focusing. It's been over 30 days—am I still eligible?` |
| Urgent billing handoff | `I was charged twice on my card and both charges settled! Please connect me with a human specialist.` |
| Grounded docs Q&A | `How do webhook signatures and retry backoffs work for the Merchant API?` |

## Configuration

| Variable | Required | Default | Purpose |
| :--- | :--- | :--- | :--- |
| `PORT` | No | `8080` | HTTP and WebSocket port |
| `STAFF_EMAILS` | No | *(empty)* | Google emails of the reviewers, separated by commas. When empty, nobody can decide a signed-in customer's refund |
| `LLM_API_KEY` | No | *(empty)* | Optional OpenAI-compatible API key |
| `GROQ_API_KEY` | No | *(empty)* | Optional Groq free-tier API key |
| `OPENROUTER_API_KEY` | No | *(empty)* | Optional OpenRouter free-tier API key |
| `LLM_BASE_URL` | No | *(auto)* | Optional override for OpenAI-compatible base URL |
| `LLM_MODEL` | No | *(auto)* | Optional model identifier override |
| `FIRESTORE_DATABASE_ID` | No | `support-agent-db` | Named Firestore database identifier |

## Run locally

```bash
npm install
npm run build
npm start
```

Open `http://localhost:8080`.

## Run tests

```bash
npm test
npm run typecheck
npm run test:emulators   # signed-in flow and security rules, needs Java 25+
```

`test:emulators` signs in through an emulated Google account and checks saving, restarts, privacy and rules on local emulators. It never touches the real project.

## Release the security rules

```bash
npx firebase-tools deploy --only firestore:rules
```

## License

MIT — see [LICENSE](LICENSE).
