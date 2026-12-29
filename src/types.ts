export interface RagSource {
  chunkId?: string;
  articleId?: string;
  title: string;
  category?: string;
  section: string;
  excerpt?: string;
  score: number;
}

export interface ToolTraceItem {
  callId: string;
  name: string;
  args: Record<string, unknown>;
  ok: boolean;
  durationMs: number;
  summary: string;
}

export interface TicketReply {
  id: string;
  author: string;
  body: string;
  createdAt: string;
}

export interface RefundEvent {
  action: "requested" | "amount_changed" | "approved" | "issued" | "rejected";
  by: string;
  at: string;
  amount?: number;
  reason?: string;
}

export interface RefundRequest {
  status: "pending_approval" | "issued" | "rejected";
  orderId: string;
  amount: number;
  fee: number;
  orderTotal: number;
  policyReason: string;
  isDefectiveClaim: boolean;
  /** Goes up with every change, so a decision only counts for the figures the reviewer saw. */
  revision: number;
  history: RefundEvent[];
}

/** Decided by the server from the sign-in. A demo visitor plays both sides. */
export type Role = "demo" | "customer" | "reviewer";

export type RefundTicket = SupportTicket & { refund: RefundRequest };

export type RefundDecision = { decision: "approve" } | { decision: "reject"; reason: string };

export interface SupportTicket {
  id: string;
  conversationId: string;
  orderId?: string;
  subject: string;
  category: string;
  priority: "normal" | "high" | "urgent";
  status: "open" | "in_progress" | "resolved";
  reason: string;
  summary: string;
  recommendedAction: string;
  sources: RagSource[];
  replies: TicketReply[];
  refund?: RefundRequest;
  /** Another account's request, shown to a reviewer. */
  forReview?: boolean;
  isSeed?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "human";
  author?: string;
  content: string;
  sources?: RagSource[];
  toolTrace?: ToolTraceItem[];
  ticket?: SupportTicket | null;
  refundTicket?: RefundTicket | null;
  mode?: string;
  latencyMs?: number;
  createdAt: string;
  streaming?: boolean;
}

export interface KnowledgeArticle {
  id: string;
  ownerId?: string | null;
  title: string;
  category: "Shipping" | "Returns" | "Billing" | "Account" | "Technical" | "Security";
  summary: string;
  content: string;
  tags: string[];
  isSeed?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface OrderItem {
  sku: string;
  name: string;
  qty: number;
  unitPrice: number;
}

export interface OrderRecord {
  id: string;
  customerName: string;
  status: "processing" | "shipped" | "delivered";
  orderDate: string;
  shippedDate: string | null;
  deliveredDate: string | null;
  shippingTier: string;
  carrier: string;
  trackingNumber: string | null;
  destinationRegion: string;
  shippingAddress: string;
  plusMember: boolean;
  items: OrderItem[];
  total: number;
  isDefectiveReported: boolean;
}

export interface QuickPrompt {
  label: string;
  category: string;
  prompt: string;
}

export interface WorkspaceMetrics {
  articlesCount: number;
  ordersCount: number;
  openEscalations: number;
  totalTickets: number;
  resolvedTickets: number;
  llmEnabled: boolean;
}
