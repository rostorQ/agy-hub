import { requestJson } from "./api";

export type AutomationScheduleType = "interval" | "daily" | "weekly" | "once";
export type AutomationStatus = "idle" | "running" | "success" | "failed";

export interface AutomationItem {
  id: string;
  name: string;
  description: string;
  prompt: string;
  target_agent: string;
  schedule_type: AutomationScheduleType;
  schedule_expr: string;
  schedule_label: string;
  enabled: boolean;
  last_run_at: string | null;
  next_run_at: string | null;
  last_status: AutomationStatus;
  last_error: string;
  run_count: number;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface AutomationRunLog {
  id: number;
  automation_id: string;
  status: "running" | "success" | "failed";
  trigger_type: string;
  output_preview: string;
  error_text: string;
  started_at: string;
  finished_at: string | null;
  duration_ms: number;
}

export const automationsApi = {
  list: () => requestJson<AutomationItem[]>("/api/automations"),
  create: (body: {
    name: string;
    description?: string;
    prompt: string;
    target_agent?: string;
    schedule_type?: AutomationScheduleType;
    schedule_expr?: string;
    schedule_label?: string;
    enabled?: boolean;
  }) =>
    requestJson<AutomationItem>("/api/automations", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  patch: (
    id: string,
    body: Partial<{
      name: string;
      description: string;
      prompt: string;
      target_agent: string;
      schedule_type: AutomationScheduleType;
      schedule_expr: string;
      schedule_label: string;
      enabled: boolean;
    }>
  ) =>
    requestJson<AutomationItem>(`/api/automations/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  remove: (id: string) =>
    requestJson<{ ok: boolean; id: string }>(`/api/automations/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  runNow: (id: string) =>
    requestJson<{ ok: boolean; id: string; status: string }>(
      `/api/automations/${encodeURIComponent(id)}/run`,
      { method: "POST" }
    ),
  listRuns: (id: string, limit = 30) =>
    requestJson<AutomationRunLog[]>(`/api/automations/${encodeURIComponent(id)}/runs?limit=${limit}`),
};
