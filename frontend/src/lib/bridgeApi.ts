import { OfficeArtifact } from "./officeApi";

export type BridgeAdapterType = "bridge" | "connector" | "webhook" | "a2a";
export type BridgeHandoffMode = "manual_copy" | "webhook";
export type BridgeHandoffStatus = "pending" | "sent" | "completed" | "timeout" | "cancelled";

export interface BridgeHandoff {
  id: string;
  run_id: string | null;
  agent_slug: string;
  display_name: string;
  adapter_type: BridgeAdapterType;
  handoff_mode: BridgeHandoffMode;
  status: BridgeHandoffStatus;
  prompt_payload: string;
  result_payload: string | null;
  webhook_url: string | null;
  expires_at: string;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
  callback_token?: string;
  callback_path?: string;
}

async function bridgeFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api/bridges${path}`, {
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

export const bridgeApi = {
  listHandoffs: (status?: string) =>
    bridgeFetch<BridgeHandoff[]>(
      status && status !== "all" ? `/handoffs?status=${encodeURIComponent(status)}` : "/handoffs"
    ),
  createHandoff: (body: {
    agent_slug: string;
    prompt: string;
    run_id?: string;
    handoff_mode?: BridgeHandoffMode;
    display_name?: string;
    webhook_url?: string;
    ttl_minutes?: number;
  }) => bridgeFetch<BridgeHandoff>("/handoffs", { method: "POST", body: JSON.stringify(body) }),
  completeHandoff: (handoffId: string, resultPayload: string, summary = "") =>
    bridgeFetch<{ handoff: BridgeHandoff; artifact?: OfficeArtifact }>(
      `/handoffs/${encodeURIComponent(handoffId)}/complete`,
      { method: "POST", body: JSON.stringify({ result_payload: resultPayload, summary }) }
    ),
  cancelHandoff: (handoffId: string) =>
    bridgeFetch<{ ok: boolean; id: string; status: string }>(
      `/handoffs/${encodeURIComponent(handoffId)}/cancel`,
      { method: "POST" }
    ),
};
