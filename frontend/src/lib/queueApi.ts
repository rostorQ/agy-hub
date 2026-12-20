import { requestJson } from "./api";

export type WorkOrderStatus =
  | "pending"
  | "blocked"
  | "working"
  | "review_pending"
  | "completed"
  | "failed"
  | "dead"
  | "cancelled";

export interface QueueStatusInfo {
  backend: "postgresql" | "sqlite" | string;
  counts: Record<string, number>;
  registered_agents: number;
  tables: string[];
}

export type CostTier = "oauth_free" | "standard" | "premium";

export interface WorkOrder {
  id: string;
  title: string;
  prompt: string;
  role_tag: string;
  required_capabilities: string[];
  input_files: string[];
  expected_output: string;
  acceptance_criteria: string;
  priority: number;
  cost_tier: CostTier;
  status: WorkOrderStatus;
  depends_on: string[];
  idempotency_key: string | null;
  claimed_by: string | null;
  lease_token?: string;
  lease_until: string | null;
  retry_count: number;
  max_retries: number;
  result_markdown: string;
  output_file_path: string;
  quality_report: { passed?: boolean; reasons?: string[] } | string;
  last_error: string;
  require_approval: boolean;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  mirror_path?: string;
}

export interface CreateWorkOrderPayload {
  title: string;
  prompt: string;
  role_tag?: string;
  required_capabilities?: string[];
  input_files?: string[];
  expected_output?: string;
  acceptance_criteria?: string;
  priority?: number;
  cost_tier?: CostTier;
  depends_on?: string[];
  idempotency_key?: string;
  max_retries?: number;
  require_approval?: boolean;
}

async function queueFetch<T>(path: string, init?: RequestInit): Promise<T> {
  return requestJson<T>(`/api/queue${path}`, init);
}

export interface WorkOrderAttempt {
  id: number;
  order_id: string;
  attempt_no: number;
  agent_id: string;
  cost_tier: string;
  status: string;
  output_markdown: string;
  quality_passed: number | null;
  quality_reasons: string;
  error_message: string;
  tokens_used: number;
  cost_usd: number;
  started_at: string;
  finished_at: string | null;
}

export interface WorkOrderArtifact {
  id: string;
  order_id: string;
  direction: string;
  file_path: string;
  mime_type: string;
  extracted_text: string;
  source_channel: string;
  created_at: string;
}

export interface WorkOrderEvent {
  id: number;
  order_id: string;
  event_type: string;
  actor: string;
  payload_json: string;
  created_at: string;
}

export interface WorkflowTemplateStep {
  title: string;
  role_tag: string;
  cost_tier: CostTier;
  priority: number;
  prompt: string;
  acceptance_criteria: string;
  require_approval: boolean;
}

export interface WorkflowTemplate {
  id: string;
  name: string;
  description: string;
  builtin: boolean;
  steps: WorkflowTemplateStep[];
}

export interface WorkOrderDetails {
  order: WorkOrder;
  attempts: WorkOrderAttempt[];
  artifacts: WorkOrderArtifact[];
  deliveries: Array<Record<string, unknown>>;
  events: WorkOrderEvent[];
}

export const queueApi = {
  getStatus: () => queueFetch<QueueStatusInfo>("/status"),

  getOrderDetails: (orderId: string) =>
    queueFetch<WorkOrderDetails>(`/orders/${encodeURIComponent(orderId)}/details`),

  requeueOrder: (orderId: string) =>
    queueFetch<{ order: WorkOrder }>(`/orders/${encodeURIComponent(orderId)}/requeue`, {
      method: "POST",
    }),

  listOrders: (params?: { status?: string; role_tag?: string; cost_tier?: string; limit?: number }) => {
    const qs = new URLSearchParams();
    if (params?.status && params.status !== "all") qs.set("status", params.status);
    if (params?.role_tag) qs.set("role_tag", params.role_tag);
    if (params?.cost_tier) qs.set("cost_tier", params.cost_tier);
    if (params?.limit) qs.set("limit", String(params.limit));
    const q = qs.toString();
    return queueFetch<WorkOrder[]>(`/orders${q ? `?${q}` : ""}`);
  },

  createOrder: (payload: CreateWorkOrderPayload) =>
    queueFetch<WorkOrder>("/orders", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  cancelOrder: (orderId: string) =>
    queueFetch<WorkOrder>(`/orders/${encodeURIComponent(orderId)}/cancel`, {
      method: "POST",
    }),

  deleteOrder: (orderId: string) =>
    queueFetch<{ deleted: boolean; id: string }>(`/orders/${encodeURIComponent(orderId)}`, {
      method: "DELETE",
    }),

  listTemplates: () => queueFetch<WorkflowTemplate[]>("/templates"),

  launchTemplate: (body: { template_id: string; topic: string; input_files?: string[] }) =>
    queueFetch<{ run_id: string; template_id: string; orders: WorkOrder[] }>("/templates/launch", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  getEmailBridgeStatus: () =>
    queueFetch<{
      enabled: boolean;
      configured: boolean;
      imap_host: string;
      imap_port: number;
      imap_user: string;
      drafts_folder: string;
      inbox_folder: string;
      answer_marker: string;
      recent_deliveries: Array<{
        id: string;
        order_id: string;
        direction: string;
        external_ref: string;
        status: string;
        payload: Record<string, unknown>;
        created_at: string;
      }>;
    }>("/email-bridge/status"),

  syncEmailBridge: () =>
    queueFetch<{
      ok: boolean;
      configured: boolean;
      drafts_folder?: string;
      created_from_inbox: number;
      completed_from_drafts: number;
      created_ids?: string[];
      completed_ids?: string[];
    }>("/email-bridge/sync", { method: "POST" }),
};
