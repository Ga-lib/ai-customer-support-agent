# SupportPilot — AI Customer Support Agent Spec

## Goal

Build a real-time customer support agent capable of:

1. Answering customer questions strictly grounded in company documentation (RAG with source citations).
2. Searching and managing a categorized knowledge base.
3. Handling multi-step customer requests using structured tool calling with visible step traces.
4. Escalating complex, sensitive, or unresolved issues to human support agents with a prepared handoff brief.
5. Streaming responses, tool execution steps, and human-agent replies live over WebSockets.

## Architecture

```
Browser (React 19 + TypeScript + Vite)
   │  REST (/api/*) + WebSocket (/ws)
   ▼
Node.js Server (Express + ws)
   ├── Hybrid RAG Retriever (chunking + BM25 + TF-IDF cosine + synonym expansion)
   ├── Tool Orchestrator (order lookup, refund policy check, shipping ETA, address update, ticket/escalation)
   ├── Optional External LLM Provider (OpenAI-compatible / Groq via env vars) with deterministic local fallback
   └── Persistence Layer (Firestore Enterprise when configured + in-memory sample workspace fallback)
```

## Non-Goals

- Real payment gateway charges or carrier label purchasing.
- Live email/SMS delivery.
- Mandatory login wall before trying the support workspace.

## Tools

| Tool | Purpose | Key Guardrail |
| :--- | :--- | :--- |
| `search_knowledge_base` | Retrieve grounded policy passages | Always returns scored source citations |
| `lookup_order` | Fetch order status, carrier, items, dates | Validates order ID pattern |
| `check_refund_eligibility` | Evaluate return window & refundable total | Uses exact order date and policy rules |
| `request_refund` | Create a refund request that waits for a person | Never issues a refund; one request for each order |
| `calculate_shipping_eta` | Estimate shipping speed & cost | Falls back to standard zone table |
| `update_shipping_address` | Change destination address | Permitted only while status is `processing` |
| `create_support_ticket` | File a tracked support request | Persists to Firestore for signed-in users |
| `escalate_to_human` | Route issue to human agent queue | Attaches full summary, sources, and urgency |

## Acceptance Criteria

- Sample questions across policies, orders, refunds, shipping, and escalations return grounded answers with cited sources.
- Multi-step prompts invoke multiple tools in sequence and stream live trace events over WebSocket.
- An eligible refund waits for approval. Only an approval marks it as issued, after the server checks the amount again.
- A signed-in customer's refund is decided by a reviewer, never by the person who asked.
- A refund is decided once. The customer sees the status, and the history shows who decided and when.
- Escalations appear immediately in the Human Handoff Queue; human replies push back to the chat thread in real time.
- Knowledge base articles can be searched, filtered, created and deleted, with immediate re-indexing.
- Unauthenticated visitors can test the full workspace; saving personal KB articles and tickets uses Google Sign-In. Only the server writes to Firestore; the rules allow owners to read their own documents.
- Automated tests cover RAG scoring, tool guardrails, multi-step escalation logic, REST endpoints, WebSocket streaming, the signed-in Firestore flow, and security rules.
