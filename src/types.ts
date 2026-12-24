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
