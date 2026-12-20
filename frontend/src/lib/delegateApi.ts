import { AttachmentItem } from "./api";

export interface DelegationTarget {
  agent_id: string;
  name: string;
  role: string;
  conn_type: string;
  preset_key: string;
  endpoint: string;
  status: string;
  mode: "task" | "handoff_manual" | "handoff_webhook";
  mode_label: string;
}

export interface DelegationResult {
  kind: "task" | "handoff";
  id: string;
  state: string;
  mode?: "manual_copy" | "webhook";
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
  const res = await fetch(`/api/delegate${path}`, {
    credentials: "same-origin",
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
    ...init,
  });
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const data = (await res.json()) as { detail?: string };
      if (data.detail) detail = data.detail;
    } catch {
      // ignore
    }
    throw new Error(detail);
  }
  return (await res.json()) as T;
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
