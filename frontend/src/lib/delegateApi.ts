import { AttachmentItem, requestJson } from "./api";

export interface DelegationTarget {
  agent_id: string;
  name: string;
  role: string;
  conn_type: string;
  preset_key: string;
  endpoint: string;
  status: string;
  mode: "task" | "db_bridge" | "handoff_manual" | "handoff_webhook";
  mode_label: string;
}

export interface DelegationResult {
  kind: "task" | "db_bridge" | "handoff";
  id: string;
  work_order_id?: string;
  role_tag?: string;
  state: string;
  mode?: "db_bridge" | "manual_copy" | "webhook";
  agent_id: string;
  agent_name: string;
  mode_label: string;
  prompt_payload?: string;
  callback_path?: string;
  expires_at?: string;
}

export interface RecentDelegationItem {
  kind: "task" | "handoff";
  id: string;
  title: string;
  agent_name: string;
  state: string;
  progress: number;
  preview: string;
  created_at: string;
  mode?: string;
}

async function delegateFetch<T>(path: string, init?: RequestInit): Promise<T> {
  return requestJson<T>(`/api/delegate${path}`, init);
}

export const delegateApi = {
  listTargets: () => delegateFetch<DelegationTarget[]>("/targets"),
  listRecent: (limit = 6) => delegateFetch<RecentDelegationItem[]>(`/recent?limit=${limit}`),
  delegate: (body: {
    agent_id: string;
    prompt: string;
    title?: string;
    require_approval?: boolean;
    attachments?: AttachmentItem[];
  }) => delegateFetch<DelegationResult>("", { method: "POST", body: JSON.stringify(body) }),
};
