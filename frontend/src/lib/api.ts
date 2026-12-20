export interface AuthStatus {
  authenticated: boolean;
  pin_configured: boolean;
  locked: boolean;
  retry_after_seconds: number;
  pin_length: number;
  min_pin_length: number;
  max_pin_length: number;
  app_name: string;
  time_kst: string;
}

export interface AuthLogItem {
  id: number;
  client_ip: string;
  success: boolean;
  user_agent: string;
  note: string;
  created_at: string;
}

export interface TopicSummary {
  id: number;
  slug: string;
  name: string;
  icon: string;
  color: string;
  priority_default: "low" | "normal" | "high";
  notify_enabled: boolean;
  total_count: number;
  unread_count: number;
}

export interface AttachmentItem {
  name: string;
  url: string;
  saved_path?: string;
  mime_type?: string;
}

export interface PushMessage {
  id: number;
  topic_id: number;
  topic_slug: string;
  topic_name: string;
  topic_color: string;
  topic_icon: string;
  title: string;
  body: string;
  format: "markdown" | "json" | "text";
  priority: "low" | "normal" | "high";
  tags: string[];
  url: string;
  attachments: AttachmentItem[];
  is_read: boolean;
  is_pinned: boolean;
  is_archived: boolean;
  source: string;
  created_at: string;
}

export interface DashboardSummary {
  app_name: string;
  version: string;
  phase: string;
  arch: string;
  timezone: string;
  time_kst: string;
  stats: {
    total_messages: number;
    unread_messages: number;
    push_devices: number;
    active_api_keys: number;
    active_agy_jobs: number;
  };
  topics: TopicSummary[];
}

export interface ApiKeyItem {
  id: number;
  name: string;
  key_prefix: string;
  scopes: string[];
  is_active: boolean;
  created_at: string;
  last_used_at: string | null;
}

export interface CreatedApiKey extends ApiKeyItem {
  raw_key: string;
  notice: string;
}

export interface PushSubscriptionItem {
  id: number;
  endpoint_preview: string;
  endpoint: string;
  device_label: string;
  user_agent: string;
  created_at: string;
  last_used_at: string | null;
}

export type PushVibrateMode = "default" | "short" | "strong" | "high_only" | "off";

export interface PushConfig {
  vapid_public_key: string;
  dnd_enabled: boolean;
  dnd_start: string;
  dnd_end: string;
  dnd_bypass_high: boolean;
  vibrate_mode?: PushVibrateMode;
  silent?: boolean;
  privacy_mode?: boolean;
  subscriptions: PushSubscriptionItem[];
}

export interface AgyWorker {
  worker_id: string;
  display_name: string;
  workdir: string;
  description: string;
  model?: string;
  available_models?: string[];
  last_seen_at: string;
  active_jobs: number;
}

export interface AgyUsageBucket {
  group: string;
  window: string;
  remaining_pct: number;
  used_count: number;
  reset_at: string | null;
}

export interface AgyWorkerUsage {
  worker_id: string;
  source: "cli" | "jobs";
  updated_at: string;
  buckets: AgyUsageBucket[];
}

export interface AgyWorkerUsageSummary extends AgyWorkerUsage {
  display_name: string;
  model: string;
  online: boolean;
  last_seen_at: string;
}

export interface AgyJob {
  id: number;
  target_worker: string;
  conversation_id: string;
  model?: string;
  prompt: string;
  status: "queued" | "running" | "cancelling" | "done" | "failed" | "cancelled";
  output_markdown: string;
  error_text: string;
  attachments: AttachmentItem[];
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface ArtifactItem {
  name: string;
  rel_path: string;
  source?: "work" | "artifact" | "upload";
  size: number;
  mime_type: string;
  url: string;
  modified_epoch: number;
}

export interface UploadedFile {
  name: string;
  saved_path: string;
  size: number;
  mime_type: string;
  url: string;
}

export const UNAUTHORIZED_EVENT = "agy:unauthorized";

export function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === "AbortError") ||
    (typeof err === "object" &&
      err !== null &&
      "name" in err &&
      (err as { name?: unknown }).name === "AbortError")
  );
}

let lastUnauthorizedAt = 0;

function emitUnauthorized(): void {
  if (typeof window === "undefined") return;
  const now = Date.now();
  if (now - lastUnauthorizedAt < 1500) return;
  lastUnauthorizedAt = now;
  window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT));
}

function createNetworkApiError(): ApiError {
  const offline = typeof navigator !== "undefined" && !navigator.onLine;
  return new ApiError(
    offline
      ? "오프라인 상태입니다. 네트워크 연결을 확인해 주세요."
      : "서버와 연결할 수 없습니다. 네트워크 상태를 확인해 주세요.",
    0
  );
}

export class ApiError extends Error {
  status: number;
  locked?: boolean;
  retryAfterSeconds?: number;
  remainingAttempts?: number;

  constructor(
    message: string,
    status: number,
    extra?: {
      locked?: boolean;
      retryAfterSeconds?: number;
      remainingAttempts?: number;
    }
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.locked = extra?.locked;
    this.retryAfterSeconds = extra?.retryAfterSeconds;
    this.remainingAttempts = extra?.remainingAttempts;
  }
}

export async function requestJson<T>(
  url: string,
  init?: RequestInit,
  options?: { timeoutMs?: number; skipAuthEvent?: boolean }
): Promise<T> {
  const controller = new AbortController();
  const timeoutMs = options?.timeoutMs ?? 15_000;
  let timedOut = false;

  const externalSignal = init?.signal;
  const onExternalAbort = () => controller.abort();

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const timer = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  let res: Response;
  const isFormData = typeof FormData !== "undefined" && init?.body instanceof FormData;
  try {
    res = await fetch(url, {
      credentials: "same-origin",
      cache: "no-store",
      ...init,
      signal: controller.signal,
      headers: {
        ...(isFormData ? {} : { "Content-Type": "application/json" }),
        ...(init?.headers ?? {}),
      },
    });
  } catch (err) {
    if (timedOut) {
      throw new ApiError("요청 시간이 초과되었습니다. 잠시 후 다시 시도해 주세요.", 408);
    }
    if (externalSignal?.aborted || isAbortError(err)) {
      throw err;
    }
    throw createNetworkApiError();
  } finally {
    window.clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }

  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }

  if (!res.ok) {
    if (
      res.status === 401 &&
      !options?.skipAuthEvent &&
      !url.startsWith("/api/auth/verify") &&
      !url.startsWith("/api/auth/status")
    ) {
      emitUnauthorized();
    }
    const detail = (data as { detail?: unknown } | null)?.detail;
    if (typeof detail === "string") {
      throw new ApiError(detail, res.status);
    }
    if (detail && typeof detail === "object") {
      const obj = detail as {
        message?: string;
        locked?: boolean;
        retry_after_seconds?: number;
        remaining_attempts?: number;
      };
      throw new ApiError(
        obj.message ?? `요청 처리에 실패했습니다. (${res.status})`,
        res.status,
        {
          locked: obj.locked,
          retryAfterSeconds: obj.retry_after_seconds,
          remainingAttempts: obj.remaining_attempts,
        }
      );
    }
    throw new ApiError(`요청 처리에 실패했습니다. (${res.status})`, res.status);
  }

  return data as T;
}

// ---- Auth ----
export function getAuthStatus(): Promise<AuthStatus> {
  return requestJson<AuthStatus>("/api/auth/status");
}

export function verifyPin(
  pin: string
): Promise<{ authenticated: boolean; session_expire_days: number }> {
  return requestJson("/api/auth/verify", {
    method: "POST",
    body: JSON.stringify({ pin }),
  });
}

export function lockSession(): Promise<{ authenticated: boolean }> {
  return requestJson("/api/auth/lock", { method: "POST" });
}

export function changePin(
  currentPin: string,
  newPin: string
): Promise<{ updated: boolean; message: string }> {
  return requestJson("/api/auth/change-pin", {
    method: "POST",
    body: JSON.stringify({ current_pin: currentPin, new_pin: newPin }),
  });
}

export function getAuthLogs(limit = 30): Promise<{ items: AuthLogItem[] }> {
  return requestJson(`/api/auth/logs?limit=${limit}`);
}

export function getDashboardSummary(): Promise<DashboardSummary> {
  return requestJson("/api/dashboard/summary");
}

// ---- Topics ----
export function createTopic(payload: {
  slug: string;
  name: string;
  icon?: string;
  color?: string;
  priority_default?: "low" | "normal" | "high";
  notify_enabled?: boolean;
}): Promise<TopicSummary> {
  return requestJson("/api/topics", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function updateTopic(
  topicId: number,
  payload: Partial<{
    name: string;
    icon: string;
    color: string;
    priority_default: "low" | "normal" | "high";
    notify_enabled: boolean;
  }>
): Promise<TopicSummary> {
  return requestJson(`/api/topics/${topicId}`, {
    method: "PATCH",
    body: JSON.stringify(payload),
  });
}

export function deleteTopic(topicId: number): Promise<{ deleted: boolean }> {
  return requestJson(`/api/topics/${topicId}`, { method: "DELETE" });
}

// ---- Messages & Push ----
export function listMessages(
  params: {
    topic?: string;
    q?: string;
    unread_only?: boolean;
    pinned_only?: boolean;
    archived?: boolean;
    priority?: "low" | "normal" | "high";
    limit?: number;
    offset?: number;
  },
  signal?: AbortSignal
): Promise<{ total: number; items: PushMessage[] }> {
  const qs = new URLSearchParams();
  if (params.topic && params.topic !== "all") qs.set("topic", params.topic);
  if (params.q) qs.set("q", params.q);
  if (params.unread_only) qs.set("unread_only", "true");
  if (params.pinned_only) qs.set("pinned_only", "true");
  if (params.archived) qs.set("archived", "true");
  if (params.priority) qs.set("priority", params.priority);
  if (params.limit) qs.set("limit", String(params.limit));
  if (params.offset) qs.set("offset", String(params.offset));
  return requestJson(`/api/messages?${qs.toString()}`, { signal });
}

export function getMessage(id: number): Promise<PushMessage> {
  return requestJson(`/api/messages/${id}`);
}

export function sendManualPush(payload: {
  topic: string;
  title: string;
  body: string;
  format?: "markdown" | "json" | "text";
  priority?: "low" | "normal" | "high";
  tags?: string[];
  url?: string;
  attachments?: AttachmentItem[];
  notify?: boolean;
}): Promise<{ ok: boolean; message: PushMessage }> {
  return requestJson("/api/push", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function patchMessage(
  id: number,
  payload: Partial<{ is_read: boolean; is_pinned: boolean; is_archived: boolean }>
): Promise<PushMessage> {
  return requestJson(`/api/messages/${id}`, {
    method: "PATCH",
    body: JSON.stringify(payload),
  });
}

export function markAllMessagesRead(topic?: string): Promise<{ updated: number }> {
  return requestJson("/api/messages/mark-all-read", {
    method: "POST",
    body: JSON.stringify({ topic: topic ?? "all" }),
  });
}

export function deleteMessage(id: number): Promise<{ deleted: boolean }> {
  return requestJson(`/api/messages/${id}`, { method: "DELETE" });
}

export function bulkDeleteMessages(
  ids: number[]
): Promise<{ deleted: number; ids: number[] }> {
  return requestJson("/api/messages/bulk-delete", {
    method: "POST",
    body: JSON.stringify({ ids }),
  });
}

export function bulkArchiveMessages(
  ids: number[],
  isArchived = true
): Promise<{ updated: number; ids: number[] }> {
  return requestJson("/api/messages/bulk-archive", {
    method: "POST",
    body: JSON.stringify({ ids, is_archived: isArchived }),
  });
}

export function bulkMarkMessagesRead(
  ids: number[],
  isRead = true
): Promise<{ updated: number; ids: number[] }> {
  return requestJson("/api/messages/bulk-read", {
    method: "POST",
    body: JSON.stringify({ ids, is_read: isRead }),
  });
}

export function cleanupMessages(
  olderThanDays = 30,
  includeUnread = false
): Promise<{ deleted: number; cutoff: string }> {
  return requestJson("/api/messages/cleanup", {
    method: "POST",
    body: JSON.stringify({
      older_than_days: olderThanDays,
      include_unread: includeUnread,
    }),
  });
}

// ---- API Keys ----
export function listApiKeys(): Promise<{ items: ApiKeyItem[] }> {
  return requestJson("/api/keys");
}

export function createApiKey(name: string, scopes: string[]): Promise<CreatedApiKey> {
  return requestJson("/api/keys", {
    method: "POST",
    body: JSON.stringify({ name, scopes }),
  });
}

export function deleteApiKey(id: number): Promise<{ deleted: boolean }> {
  return requestJson(`/api/keys/${id}`, { method: "DELETE" });
}

// ---- Web Push & DND ----
export function getPushConfig(): Promise<PushConfig> {
  return requestJson("/api/push/config");
}

export function subscribePush(payload: {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  device_label: string;
}): Promise<{ subscribed: boolean }> {
  return requestJson("/api/push/subscribe", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function unsubscribePush(subId: number): Promise<{ deleted: boolean }> {
  return requestJson(`/api/push/subscribe/${subId}`, { method: "DELETE" });
}

export function updateDnd(payload: {
  dnd_enabled: boolean;
  dnd_start: string;
  dnd_end: string;
  dnd_bypass_high: boolean;
}): Promise<typeof payload> {
  return requestJson("/api/push/dnd", {
    method: "PATCH",
    body: JSON.stringify(payload),
  });
}

export function updatePushStyle(payload: {
  vibrate_mode: PushVibrateMode;
  silent: boolean;
  privacy_mode: boolean;
}): Promise<typeof payload> {
  return requestJson("/api/push/style", {
    method: "PATCH",
    body: JSON.stringify(payload),
  });
}

export interface PushDeliveryLog {
  id: number;
  title: string;
  device_label: string;
  status: "sent" | "failed" | "skipped_dnd" | "no_devices";
  http_status: number | null;
  error_text: string;
  created_at: string;
}

export function sendTestWebPush(): Promise<{
  sent: number;
  failed?: number;
  skipped_dnd: boolean;
  removed: number;
  errors?: string[];
}> {
  return requestJson("/api/push/test", { method: "POST" });
}

export function getPushLogs(limit = 20): Promise<{ items: PushDeliveryLog[] }> {
  return requestJson(`/api/push/logs?limit=${limit}`);
}

export function clearPushLogs(): Promise<{ deleted: number }> {
  return requestJson("/api/push/logs", { method: "DELETE" });
}

// ---- Files & Artifacts ----
export async function uploadFile(file: File): Promise<UploadedFile> {
  const form = new FormData();
  form.append("file", file);
  const controller = new AbortController();
  let timedOut = false;
  const timer = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, 60_000);

  let res: Response;
  try {
    res = await fetch("/api/files/upload", {
      method: "POST",
      credentials: "same-origin",
      body: form,
      signal: controller.signal,
    });
  } catch (err) {
    if (timedOut) {
      throw new ApiError("파일 업로드 시간이 초과되었습니다. 잠시 후 다시 시도해 주세요.", 408);
    }
    if (isAbortError(err)) {
      throw err;
    }
    throw createNetworkApiError();
  } finally {
    window.clearTimeout(timer);
  }

  let data: { detail?: string } | null = null;
  try {
    data = (await res.json()) as { detail?: string };
  } catch {
    data = null;
  }
  if (!res.ok) {
    if (res.status === 401) {
      emitUnauthorized();
    }
    throw new ApiError(
      data?.detail || `파일 업로드에 실패했습니다. (${res.status})`,
      res.status
    );
  }
  return data as unknown as UploadedFile;
}

export function listArtifacts(
  limit = 60,
  signal?: AbortSignal
): Promise<{ items: ArtifactItem[] }> {
  return requestJson(`/api/files/artifacts?limit=${limit}`, { signal });
}

export function deleteArtifact(relPath: string): Promise<{ deleted: boolean }> {
  const encoded = relPath
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  return requestJson(`/api/files/artifact/${encoded}`, { method: "DELETE" });
}

export function deleteUpload(relPath: string): Promise<{ deleted: boolean }> {
  const encoded = relPath
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  return requestJson(`/api/files/upload/${encoded}`, { method: "DELETE" });
}

export async function fetchTextPreview(
  url: string,
  maxBytes = 200_000,
  signal?: AbortSignal
): Promise<{ text: string; truncated: boolean }> {
  const res = await fetch(url, { credentials: "same-origin", signal });
  if (!res.ok) {
    throw new ApiError(`파일을 불러오지 못했습니다. (${res.status})`, res.status);
  }
  if (!res.body) {
    const text = await res.text();
    if (text.length > maxBytes) {
      return { text: text.slice(0, maxBytes), truncated: true };
    }
    return { text, truncated: false };
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let total = 0;
  let truncated = false;
  const parts: string[] = [];
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength > maxBytes) {
        const remain = Math.max(0, maxBytes - total);
        if (remain > 0) {
          parts.push(decoder.decode(value.subarray(0, remain), { stream: false }));
        }
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      total += value.byteLength;
      parts.push(decoder.decode(value, { stream: true }));
    }
    if (!truncated) {
      parts.push(decoder.decode());
    }
  } finally {
    reader.releaseLock();
  }
  return { text: parts.join(""), truncated };
}

export function signFileUrl(
  url: string,
  signal?: AbortSignal
): Promise<{ url: string; expires_in: number }> {
  return requestJson("/api/files/sign", {
    method: "POST",
    body: JSON.stringify({ url }),
    signal,
  });
}

// ---- Auto Rules ----
export type MessageRuleAction = "mute_push" | "auto_read" | "auto_archive";

export interface MessageRule {
  id: number;
  name: string;
  topic_slug: string;
  keyword: string;
  action: MessageRuleAction;
  is_active: boolean;
  hit_count: number;
  created_at: string;
}

export function listRules(): Promise<{ items: MessageRule[] }> {
  return requestJson("/api/rules");
}

export function createRule(payload: {
  name?: string;
  topic_slug?: string;
  keyword: string;
  action: MessageRuleAction;
}): Promise<MessageRule> {
  return requestJson("/api/rules", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function setRuleActive(id: number, isActive: boolean): Promise<MessageRule> {
  return requestJson(`/api/rules/${id}`, {
    method: "PATCH",
    body: JSON.stringify({ is_active: isActive }),
  });
}

export function deleteRule(id: number): Promise<{ deleted: boolean }> {
  return requestJson(`/api/rules/${id}`, { method: "DELETE" });
}

// ---- Agy Jobs ----
export function listAgyJobs(
  limit = 40,
  worker?: string,
  signal?: AbortSignal
): Promise<{
  workers: AgyWorker[];
  items: AgyJob[];
}> {
  const qs = new URLSearchParams({ limit: String(limit) });
  if (worker && worker !== "all") qs.set("worker", worker);
  return requestJson(`/api/agy/jobs?${qs.toString()}`, { signal });
}

export function createAgyJob(payload: {
  prompt: string;
  target_worker?: string;
  conversation_id?: string;
  model?: string;
  attachments?: AttachmentItem[];
}): Promise<AgyJob> {
  return requestJson("/api/agy/jobs", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function updateAgyWorker(
  workerId: string,
  payload: { model?: string; display_name?: string; description?: string }
): Promise<AgyWorker> {
  return requestJson(`/api/agy/workers/${encodeURIComponent(workerId)}`, {
    method: "PATCH",
    body: JSON.stringify(payload),
  });
}

export function deleteAgyWorker(workerId: string): Promise<{ deleted: boolean }> {
  return requestJson(`/api/agy/workers/${encodeURIComponent(workerId)}`, {
    method: "DELETE",
  });
}

export function listAgyWorkersUsage(
  signal?: AbortSignal
): Promise<{ items: AgyWorkerUsageSummary[] }> {
  return requestJson("/api/agy/workers/usage", { signal });
}

export function getAgyWorkerUsage(
  workerId: string,
  signal?: AbortSignal
): Promise<AgyWorkerUsage> {
  return requestJson(`/api/agy/workers/${encodeURIComponent(workerId)}/usage`, {
    signal,
  });
}

export function cancelAgyJob(jobId: number): Promise<AgyJob> {
  return requestJson(`/api/agy/jobs/${jobId}/cancel`, { method: "POST" });
}

export function deleteAgyJob(jobId: number): Promise<{ deleted: boolean }> {
  return requestJson(`/api/agy/jobs/${jobId}`, { method: "DELETE" });
}

export function bulkDeleteAgyJobs(payload: {
  ids?: number[];
  statuses?: string[];
  worker?: string;
}): Promise<{ deleted: number }> {
  return requestJson("/api/agy/jobs/bulk-delete", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

// ---- Host Ops Commands (Delete-blocked) ----
export interface OpsAgentInfo {
  agent_id: string;
  display_name?: string;
  hostname: string;
  workdir: string;
  agent_url?: string;
  mode?: "direct" | "poll";
  last_seen_at: string;
  online: boolean;
}

export interface OpsCommandItem {
  id: number;
  agent_id?: string;
  command: string;
  workdir: string;
  requested_by: string;
  status: "queued" | "running" | "done" | "failed" | "blocked";
  exit_code: number | null;
  stdout: string;
  stderr: string;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export function listOpsCommands(
  limit = 20,
  signal?: AbortSignal
): Promise<{ agent_online: boolean; agents: OpsAgentInfo[]; items: OpsCommandItem[] }> {
  return requestJson(`/api/ops/commands?limit=${limit}`, { signal });
}

export function registerOpsAgent(payload: {
  agent_id: string;
  display_name?: string;
  agent_url: string;
  agent_token: string;
  workdir?: string;
}): Promise<OpsAgentInfo & { ok: boolean }> {
  return requestJson("/api/ops/agents", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function deleteOpsAgent(agentId: string): Promise<{ deleted: boolean; agent_id: string }> {
  return requestJson(`/api/ops/agents/${encodeURIComponent(agentId)}`, {
    method: "DELETE",
  });
}

export function execOpsCommand(payload: {
  command: string;
  agent_id?: string;
  workdir?: string;
  wait?: boolean;
  timeout?: number;
}): Promise<OpsCommandItem> {
  return requestJson("/api/ops/exec", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}
