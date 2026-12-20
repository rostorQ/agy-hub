import { requestJson } from "./api";

export type OfficeConnType = "A2A" | "MCP" | "DB브릿지" | "브릿지" | "커넥터";
export type OfficeAgentStatus = "idle" | "working" | "input-required" | "paused" | "failed";
export type OfficeTaskState =
  | "submitted"
  | "working"
  | "input-required"
  | "completed"
  | "failed"
  | "paused";

export interface OfficeAgent {
  id: string;
  name: string;
  role: string;
  preset_key: string;
  conn_type: OfficeConnType;
  endpoint: string;
  status: OfficeAgentStatus;
  enabled: boolean;
  pos_x: number;
  pos_y: number;
  created_at: string;
}

export interface OfficeEdge {
  id: string;
  source_id: string;
  target_id: string;
  label: string;
  style: string;
}

export interface OfficeTask {
  id: string;
  title: string;
  prompt: string;
  agent_id: string | null;
  state: OfficeTaskState;
  progress: number;
  require_approval: boolean;
  draft_output: string;
  decision: string;
  conversation_id: string;
  created_at: string;
  updated_at: string;
}

export interface OfficeTaskEvent {
  id: number;
  task_id: string;
  state: string;
  message: string;
  payload: string;
  created_at: string;
}

export interface OfficeArtifact {
  id: string;
  task_id: string;
  agent_id: string | null;
  title: string;
  mime_type: string;
  content: string;
  created_at: string;
}

async function officeFetch<T>(path: string, init?: RequestInit): Promise<T> {
  return requestJson<T>(`/api/office${path}`, init);
}

export interface OfficeArtifactVersion {
  id: number;
  artifact_id: string;
  task_id: string;
  version_no: number;
  title: string;
  content: string;
  note: string;
  created_at: string;
}

export interface OfficeApprovalItem {
  id: string;
  run_id: string;
  task_id: string;
  agent_id: string;
  agent_name: string;
  agent_role: string;
  action_type: string;
  risk_level: string;
  status: "pending" | "approved" | "rejected" | "revision_requested";
  reviewer_note: string;
  title: string;
  prompt: string;
  draft_output: string;
  created_at: string;
  resolved_at: string | null;
}

export interface OfficeAgentUsageItem {
  agent_id: string;
  name: string;
  tokens_used: number;
  daily_token_limit: number;
  run_token_limit: number;
  cost_usd: number;
  daily_cost_limit_usd: number;
  max_concurrency: number;
  usage_pct: number;
}

export interface OfficeGuardrailsStatus {
  usage_date: string;
  kill_switch_on: boolean;
  kill_reason: string;
  active_tasks: number;
  agents: OfficeAgentUsageItem[];
}

export interface A2AAgentProbe {
  url: string;
  online: boolean;
  name: string;
  error: string | null;
}

export interface A2AStatusResponse {
  auth_mode?: string;
  direct_peers?: string[];
  use_mock_agents: boolean;
  collector: A2AAgentProbe;
  writer: A2AAgentProbe;
}

export const officeApi = {
  getAgents: () => officeFetch<OfficeAgent[]>("/agents"),
  createAgent: (body: {
    name: string;
    role: string;
    preset_key?: string;
    conn_type: OfficeConnType;
    endpoint?: string;
    pos_x: number;
    pos_y: number;
  }) => officeFetch<OfficeAgent>("/agents", { method: "POST", body: JSON.stringify(body) }),
  patchAgent: (
    id: string,
    body: Partial<Pick<OfficeAgent, "name" | "role" | "conn_type" | "endpoint" | "enabled" | "pos_x" | "pos_y" | "status">>
  ) => officeFetch<OfficeAgent>(`/agents/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(body) }),
  deleteAgent: (id: string) =>
    officeFetch<{ ok: boolean; id: string }>(`/agents/${encodeURIComponent(id)}`, { method: "DELETE" }),

  getEdges: () => officeFetch<OfficeEdge[]>("/edges"),
  createEdge: (body: { source_id: string; target_id: string; label?: string; style?: string }) =>
    officeFetch<OfficeEdge>("/edges", { method: "POST", body: JSON.stringify(body) }),
  deleteEdge: (id: string) =>
    officeFetch<{ ok: boolean; id: string }>(`/edges/${encodeURIComponent(id)}`, { method: "DELETE" }),

  getTasks: (state?: string) =>
    officeFetch<OfficeTask[]>(state && state !== "all" ? `/tasks?state=${encodeURIComponent(state)}` : "/tasks"),
  createTask: (body: { title: string; prompt: string; agent_id?: string | null; require_approval?: boolean }) =>
    officeFetch<OfficeTask>("/tasks", { method: "POST", body: JSON.stringify(body) }),
  getTaskEvents: (taskId: string) =>
    officeFetch<OfficeTaskEvent[]>(`/tasks/${encodeURIComponent(taskId)}/events`),
  cancelTask: (taskId: string) =>
    officeFetch<{ ok: boolean; id: string; state: string }>(`/tasks/${encodeURIComponent(taskId)}/cancel`, { method: "POST" }),
  retryTask: (taskId: string) =>
    officeFetch<{ ok: boolean; id: string; state: string }>(`/tasks/${encodeURIComponent(taskId)}/retry`, { method: "POST" }),
  deleteTask: (taskId: string) =>
    officeFetch<{ ok: boolean; id: string }>(`/tasks/${encodeURIComponent(taskId)}`, { method: "DELETE" }),

  getApprovals: (status = "pending") =>
    officeFetch<OfficeApprovalItem[]>(`/approvals?status=${encodeURIComponent(status)}`),
  approveItem: (approvalId: string, reviewerNote = "") =>
    officeFetch<{ id: string; task_id: string; state: OfficeTaskState; artifact?: OfficeArtifact | null }>(
      `/approvals/${encodeURIComponent(approvalId)}/approve`,
      { method: "POST", body: JSON.stringify({ reviewer_note: reviewerNote }) }
    ),
  requestEditsItem: (approvalId: string, reviewerNote: string) =>
    officeFetch<{ id: string; task_id: string; state: OfficeTaskState }>(
      `/approvals/${encodeURIComponent(approvalId)}/request-edits`,
      { method: "POST", body: JSON.stringify({ reviewer_note: reviewerNote }) }
    ),
  rejectItem: (approvalId: string, reviewerNote = "") =>
    officeFetch<{ id: string; task_id: string; state: OfficeTaskState }>(
      `/approvals/${encodeURIComponent(approvalId)}/reject`,
      { method: "POST", body: JSON.stringify({ reviewer_note: reviewerNote }) }
    ),
  decideApproval: (taskId: string, action: "approve" | "request_edits", comment = "") =>
    officeFetch<{ id: string; state: OfficeTaskState; artifact?: OfficeArtifact | null }>(
      `/approvals/${encodeURIComponent(taskId)}/decision`,
      { method: "POST", body: JSON.stringify({ action, comment }) }
    ),

  getGuardrailsStatus: () => officeFetch<OfficeGuardrailsStatus>("/guardrails/status"),
  updateAgentQuota: (
    agentId: string,
    body: {
      max_concurrency?: number;
      daily_token_limit?: number;
      run_token_limit?: number;
      daily_cost_limit_usd?: number;
    }
  ) =>
    officeFetch<{
      agent_id: string;
      max_concurrency: number;
      daily_token_limit: number;
      run_token_limit: number;
      daily_cost_limit_usd: number;
    }>(`/guardrails/quota/${encodeURIComponent(agentId)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  toggleKillSwitch: (active: boolean, reason = "operator") =>
    officeFetch<{ kill_switch_on: boolean; reason: string; cancelled_tasks: number }>(
      "/system/kill-switch",
      { method: "POST", body: JSON.stringify({ active, reason }) }
    ),

  getArtifacts: () => officeFetch<OfficeArtifact[]>("/artifacts"),
  getArtifactVersions: (id: string) =>
    officeFetch<OfficeArtifactVersion[]>(`/artifacts/${encodeURIComponent(id)}/versions`),
  restoreArtifactVersion: (artifactId: string, versionId: number) =>
    officeFetch<{ ok: boolean; artifact_id: string; version_no: number }>(
      `/artifacts/${encodeURIComponent(artifactId)}/versions/${versionId}/restore`,
      { method: "POST" }
    ),
  artifactDownloadUrl: (id: string, format: "md" | "html" = "md") =>
    `/api/office/artifacts/${encodeURIComponent(id)}/download?format=${format}`,
  deleteArtifact: (id: string) =>
    officeFetch<{ ok: boolean; id: string }>(`/artifacts/${encodeURIComponent(id)}`, { method: "DELETE" }),

  getA2AStatus: () => officeFetch<A2AStatusResponse>("/a2a/status"),
  runA2APipeline: (body: {
    prompt: string;
    title?: string;
    require_approval?: boolean;
    force_mode?: "auto" | "peer" | "mock" | "a2a";
  }) =>
    officeFetch<{ task_id: string; id: string; state: OfficeTaskState; mode: string }>("/tasks/run", {
      method: "POST",
      body: JSON.stringify(body),
    }),
};
