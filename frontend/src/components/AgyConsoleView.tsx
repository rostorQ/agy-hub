import {
  ChangeEvent,
  ClipboardEvent,
  DragEvent,
  FormEvent,
  KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AlertTriangle,
  Bot,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  CornerDownRight,
  Cpu,
  Filter,
  Loader2,
  Paperclip,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  Send,
  SlidersHorizontal,
  Sparkles,
  Square,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import {
  AgyJob,
  AgyWorker,
  AgyWorkerUsage,
  AgyWorkerUsageSummary,
  AttachmentItem,
  bulkDeleteAgyJobs,
  cancelAgyJob,
  createAgyJob,
  deleteAgyJob,
  deleteAgyWorker,
  getAgyWorkerUsage,
  isAbortError,
  listAgyJobs,
  listAgyWorkersUsage,
  updateAgyWorker,
  uploadFile,
} from "../lib/api";
import { confirmAction } from "../lib/confirm";
import {
  buildModelCatalog,
  DEFAULT_MODEL_SLUGS,
  formatModelCompact,
  formatModelDisplay,
  ModelFamily,
  parseModelMeta,
} from "../lib/models";
import {
  delegateApi,
  DelegationResult,
  DelegationTarget,
  RecentDelegationItem,
} from "../lib/delegateApi";
import { RichBody } from "./RichBody";
import { FilePreviewModal, PreviewFile } from "./FilePreviewModal";
import { HostOpsModal } from "./HostOpsModal";
import {
  AlertBanner,
  Badge,
  Button,
  Card,
  CardHeader,
  EmptyState,
  Modal,
  ModelGroupIcon,
  SegmentedTabs,
} from "./ui";

interface AgyConsoleViewProps {
  refreshSignal: number;
  pendingContinue: { worker: string; conversationId: string } | null;
  onPendingContinueConsumed: () => void;
  onJobsChanged?: () => void;
  onOpenOffice?: (sub?: string) => void;
  onNotify: (title: string, subtitle: string, variant?: "success" | "error") => void;
}

const DRAFT_STORAGE_KEY = "agy_hub_prompt_draft";
const PRESET_STORAGE_KEY = "agy_hub_prompt_presets";
const RECENT_MODELS_KEY = "agy_hub_recent_models";
const MAX_PRESETS = 12;

const QUICK_TEMPLATES: Array<{ label: string; prompt: string }> = [
  {
    label: "피어 쿼터 확인",
    prompt: "peers MCP의 peer_list(include_usage=true)로 모든 에이전트 온라인 상태와 남은 쿼터를 표로 정리해 줘.",
  },
  {
    label: "병렬 리서치",
    prompt: "peer_broadcast로 다른 에이전트들에게 아래 주제를 분업 조사시키고 /workspace/research_summary.md 로 통합해 줘:\n",
  },
  {
    label: "요약→파일 저장",
    prompt: "핵심 내용만 마크다운 표와 요약으로 정리하고 /workspace/summary.md 에 저장해 줘:\n",
  },
  {
    label: "코드 리뷰",
    prompt: "첨부하거나 지정한 코드의 버그·보안·성능 개선 포인트를 우선순위별로 리뷰해 줘:\n",
  },
];

function quotaToneClass(pct: number): string {
  if (pct >= 50) return "bg-emerald-50 text-emerald-700 ring-emerald-200/70";
  if (pct >= 20) return "bg-amber-50 text-amber-700 ring-amber-200/70";
  return "bg-rose-50 text-rose-700 ring-rose-200/70";
}

function loadRecentModels(): string[] {
  try {
    const raw = window.localStorage.getItem(RECENT_MODELS_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed)
      ? parsed.filter((m): m is string => typeof m === "string" && m.trim() !== "").slice(0, 8)
      : [];
  } catch {
    return [];
  }
}

type StatusFilter = "all" | "active" | "done" | "failed";

function loadPresets(): string[] {
  try {
    const raw = window.localStorage.getItem(PRESET_STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed)
      ? parsed.filter((p): p is string => typeof p === "string" && p.trim() !== "").slice(0, MAX_PRESETS)
      : [];
  } catch {
    return [];
  }
}

function formatCompactTime(iso: string): string {
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso.replace("T", " ").slice(0, 16);
  const now = new Date();
  const sameDay =
    dt.getFullYear() === now.getFullYear() &&
    dt.getMonth() === now.getMonth() &&
    dt.getDate() === now.getDate();
  const hh = String(dt.getHours()).padStart(2, "0");
  const mm = String(dt.getMinutes()).padStart(2, "0");
  if (sameDay) return `${hh}:${mm}`;
  const mo = String(dt.getMonth() + 1).padStart(2, "0");
  const dd = String(dt.getDate()).padStart(2, "0");
  return `${mo}.${dd} ${hh}:${mm}`;
}

function formatResetCountdown(resetIso: string | null, nowMs: number): {
  relative: string;
  exact: string;
} | null {
  if (!resetIso) return null;
  const dt = new Date(resetIso);
  const ms = dt.getTime();
  if (Number.isNaN(ms)) return null;
  const mo = String(dt.getMonth() + 1).padStart(2, "0");
  const dd = String(dt.getDate()).padStart(2, "0");
  const hh = String(dt.getHours()).padStart(2, "0");
  const mm = String(dt.getMinutes()).padStart(2, "0");
  const exact = `${mo}/${dd} ${hh}:${mm}`;

  const diffMin = Math.max(0, Math.round((ms - nowMs) / 60_000));
  if (diffMin <= 1) {
    return { relative: "곧 리셋", exact };
  }
  const days = Math.floor(diffMin / (60 * 24));
  const hours = Math.floor((diffMin % (60 * 24)) / 60);
  const mins = diffMin % 60;
  if (days > 0) {
    return {
      relative: hours > 0 ? `${days}일 ${hours}시간 후` : `${days}일 후`,
      exact,
    };
  }
  if (hours > 0) {
    return {
      relative: mins > 0 ? `${hours}시간 ${mins}분 후` : `${hours}시간 후`,
      exact,
    };
  }
  return { relative: `${mins}분 후`, exact };
}

function formatDuration(startedAt: string | null, finishedAt: string | null, nowMs: number): string | null {
  if (!startedAt) return null;
  const start = new Date(startedAt).getTime();
  const end = finishedAt ? new Date(finishedAt).getTime() : nowMs;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  const sec = Math.round((end - start) / 100) / 10;
  if (sec < 60) return `${sec.toFixed(1)}초`;
  const totalSec = Math.floor(sec);
  const min = Math.floor(totalSec / 60);
  if (min < 60) return `${min}분 ${totalSec % 60}초`;
  return `${Math.floor(min / 60)}시간 ${min % 60}분`;
}

function loadSavedDraft(): string {
  try {
    return window.sessionStorage.getItem(DRAFT_STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

function isWorkerOnline(lastSeen: string | null, nowMs: number): boolean {
  if (!lastSeen) return false;
  const diffMs = nowMs - new Date(lastSeen).getTime();
  return Number.isFinite(diffMs) && diffMs < 30_000;
}

function statusChip(status: AgyJob["status"]) {
  switch (status) {
    case "queued":
      return <Badge tone="warning">대기 중</Badge>;
    case "running":
      return (
        <Badge tone="info">
          <Loader2 className="h-3 w-3 animate-spin" /> 실행 중
        </Badge>
      );
    case "cancelling":
      return <Badge tone="warning">취소 중</Badge>;
    case "done":
      return <Badge tone="success">완료</Badge>;
    case "failed":
      return <Badge tone="danger">실패</Badge>;
    case "cancelled":
      return <Badge tone="neutral">취소됨</Badge>;
  }
}

export function AgyConsoleView({
  refreshSignal,
  pendingContinue,
  onPendingContinueConsumed,
  onJobsChanged,
  onOpenOffice,
  onNotify,
}: AgyConsoleViewProps) {
  const [jobs, setJobs] = useState<AgyJob[]>([]);
  const [workers, setWorkers] = useState<AgyWorker[]>([]);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [filterWorker, setFilterWorker] = useState("all");
  const [targetWorker, setTargetWorker] = useState("any");
  const [loading, setLoading] = useState(true);
  const [prompt, setPrompt] = useState<string>(() => loadSavedDraft());
  const [conversationId, setConversationId] = useState("");
  const [modelOverride, setModelOverride] = useState("");
  const [usageSummaries, setUsageSummaries] = useState<AgyWorkerUsageSummary[]>([]);
  const [delegateTargets, setDelegateTargets] = useState<DelegationTarget[]>([]);
  const [recentDelegations, setRecentDelegations] = useState<RecentDelegationItem[]>([]);
  const [lastDelegation, setLastDelegation] = useState<DelegationResult | null>(null);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const [collapsedJobIds, setCollapsedJobIds] = useState<Set<number>>(() => new Set());
  const [attachments, setAttachments] = useState<AttachmentItem[]>([]);
  const [uploadingCount, setUploadingCount] = useState(0);
  const uploading = uploadingCount > 0;
  const [submitting, setSubmitting] = useState(false);
  const [retryingJobId, setRetryingJobId] = useState<number | null>(null);
  const [busyJobIds, setBusyJobIds] = useState<Set<number>>(() => new Set());
  const [deletingWorkerIds, setDeletingWorkerIds] = useState<Set<string>>(() => new Set());
  const [error, setError] = useState<string | null>(null);
  const [presets, setPresets] = useState<string[]>(() => loadPresets());
  const [jobSearch, setJobSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [copiedJobId, setCopiedJobId] = useState<number | null>(null);
  const [cleaningFailed, setCleaningFailed] = useState(false);
  const [previewFile, setPreviewFile] = useState<PreviewFile | null>(null);
  const [editingWorker, setEditingWorker] = useState<{
    id: string;
    label: string;
    availableModels: string[];
  } | null>(null);
  const [editingWorkerName, setEditingWorkerName] = useState("");
  const [editingWorkerNameOpen, setEditingWorkerNameOpen] = useState(false);
  const [editingModel, setEditingModel] = useState("");
  const [selectedFamilyTab, setSelectedFamilyTab] = useState<ModelFamily | "default">("default");
  const [showCustomModelInput, setShowCustomModelInput] = useState(false);
  const [recentModels, setRecentModels] = useState<string[]>(() => loadRecentModels());
  const [savingWorkerModel, setSavingWorkerModel] = useState(false);
  const [workerUsage, setWorkerUsage] = useState<AgyWorkerUsage | null>(null);
  const [usageLoading, setUsageLoading] = useState(false);
  const [usageError, setUsageError] = useState<string | null>(null);
  const [showJobFilterModal, setShowJobFilterModal] = useState(false);
  const [showHostOpsModal, setShowHostOpsModal] = useState(false);
  const [mobileSlideIdx, setMobileSlideIdx] = useState(0);

  const promptInputRef = useRef<HTMLTextAreaElement | null>(null);
  const mobileCarouselRef = useRef<HTMLDivElement | null>(null);
  const busyJobIdsRef = useRef<Set<number>>(new Set());
  const deletingWorkerIdsRef = useRef<Set<string>>(new Set());
  const loadAbortRef = useRef<AbortController | null>(null);
  const loadSeqRef = useRef(0);

  const setJobBusy = useCallback((id: number, busy: boolean) => {
    const next = new Set(busyJobIdsRef.current);
    if (busy) next.add(id);
    else next.delete(id);
    busyJobIdsRef.current = next;
    setBusyJobIds(next);
  }, []);

  const setWorkerBusy = useCallback((id: string, busy: boolean) => {
    const next = new Set(deletingWorkerIdsRef.current);
    if (busy) next.add(id);
    else next.delete(id);
    deletingWorkerIdsRef.current = next;
    setDeletingWorkerIds(next);
  }, []);

  useEffect(() => {
    return () => {
      loadAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    try {
      if (prompt) {
        window.sessionStorage.setItem(DRAFT_STORAGE_KEY, prompt);
      } else {
        window.sessionStorage.removeItem(DRAFT_STORAGE_KEY);
      }
    } catch {
      // Ignore storage quota / private mode restrictions
    }
    const el = promptInputRef.current;
    if (el) {
      el.style.height = "auto";
      el.style.height = `${Math.min(260, Math.max(88, el.scrollHeight))}px`;
    }
  }, [prompt]);

  useEffect(() => {
    if (!pendingContinue) return;
    if (pendingContinue.worker) {
      setTargetWorker(pendingContinue.worker);
    }
    if (pendingContinue.conversationId) {
      setConversationId(pendingContinue.conversationId);
    }
    onPendingContinueConsumed();
    const timer = window.setTimeout(() => {
      promptInputRef.current?.focus();
    }, 50);
    return () => window.clearTimeout(timer);
  }, [pendingContinue, onPendingContinueConsumed]);

  const loadJobs = useCallback(async () => {
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    const seq = ++loadSeqRef.current;

    try {
      const [res, usageRes, delTargets, delRecent] = await Promise.all([
        listAgyJobs(40, filterWorker, controller.signal),
        listAgyWorkersUsage(controller.signal).catch(() => null),
        delegateApi.listTargets().catch(() => null),
        delegateApi.listRecent(6).catch(() => null),
      ]);
      if (seq !== loadSeqRef.current) return;
      setJobs(Array.isArray(res.items) ? res.items : []);
      setWorkers(Array.isArray(res.workers) ? res.workers : []);
      if (usageRes && Array.isArray(usageRes.items)) {
        setUsageSummaries(usageRes.items);
      }
      if (Array.isArray(delTargets)) {
        setDelegateTargets(delTargets);
      }
      if (Array.isArray(delRecent)) {
        setRecentDelegations(delRecent);
      }
      setNowMs(Date.now());
    } catch (err) {
      if (isAbortError(err) || seq !== loadSeqRef.current) return;
      setError(err instanceof Error ? err.message : "Agy 작업 목록을 불러오지 못했습니다.");
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [filterWorker]);

  useEffect(() => {
    void loadJobs();
  }, [loadJobs, refreshSignal]);

  const fetchWorkerUsage = useCallback(async (workerId: string, signal?: AbortSignal) => {
    setUsageLoading(true);
    setUsageError(null);
    try {
      const data = await getAgyWorkerUsage(workerId, signal);
      if (signal?.aborted) return;
      setWorkerUsage(data);
      setNowMs(Date.now());
    } catch (err) {
      if (isAbortError(err)) return;
      setUsageError(err instanceof Error ? err.message : "사용량 정보를 불러오지 못했습니다.");
    } finally {
      if (!signal?.aborted) {
        setUsageLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!editingWorker) {
      setWorkerUsage(null);
      setUsageError(null);
      setShowCustomModelInput(false);
      setEditingWorkerNameOpen(false);
      return;
    }
    setEditingWorkerNameOpen(false);
    const trimmed = editingModel.trim();
    setSelectedFamilyTab(trimmed ? parseModelMeta(trimmed).family : "default");
    const controller = new AbortController();
    void fetchWorkerUsage(editingWorker.id, controller.signal);
    return () => controller.abort();
  }, [editingWorker, fetchWorkerUsage]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      setNowMs(Date.now());
      void loadJobs();
    }, 15_000);
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        setNowMs(Date.now());
        void loadJobs();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [loadJobs]);

  const handleUpload = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    await uploadAndAttach(file);
    e.target.value = "";
  };

  const uploadAndAttach = async (file: File) => {
    setUploadingCount((c) => c + 1);
    setError(null);
    try {
      const uploaded = await uploadFile(file);
      setAttachments((prev) => [
        ...prev,
        {
          name: uploaded.name,
          url: uploaded.url,
          saved_path: uploaded.saved_path,
          mime_type: uploaded.mime_type,
        },
      ]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "파일 업로드 실패";
      setError(msg);
      onNotify("파일 업로드 실패", msg, "error");
    } finally {
      setUploadingCount((c) => Math.max(0, c - 1));
    }
  };

  const handlePromptPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(e.clipboardData?.files ?? []).filter((f) =>
      f.type.startsWith("image/")
    );
    if (files.length === 0) return;
    e.preventDefault();
    for (const f of files) {
      const named =
        f.name && f.name !== "image.png"
          ? f
          : new File([f], `paste_${Date.now()}.${f.type.split("/")[1] || "png"}`, {
              type: f.type,
            });
      void uploadAndAttach(named);
    }
  };

  const persistPresets = (next: string[]) => {
    setPresets(next);
    try {
      window.localStorage.setItem(PRESET_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore storage quota / private mode restrictions
    }
  };

  const handleSavePreset = () => {
    const text = prompt.trim();
    if (!text) return;
    if (presets.includes(text)) {
      onNotify("이미 저장된 프리셋", "같은 내용의 프리셋이 있습니다.", "error");
      return;
    }
    if (presets.length >= MAX_PRESETS) {
      onNotify("프리셋 한도 초과", `최대 ${MAX_PRESETS}개까지 저장할 수 있습니다.`, "error");
      return;
    }
    persistPresets([text, ...presets]);
    onNotify("프리셋 저장됨", text.slice(0, 40));
  };

  const handleApplyPreset = (text: string) => {
    setPrompt((prev) => (prev.trim() ? `${prev.trimEnd()}\n${text}` : text));
    window.setTimeout(() => promptInputRef.current?.focus(), 30);
  };

  const handleCopyOutput = async (job: AgyJob) => {
    try {
      await navigator.clipboard.writeText(job.output_markdown);
      setCopiedJobId(job.id);
      onNotify("응답 복사 완료", `#${job.id} 응답 원문을 복사했습니다.`);
      window.setTimeout(() => setCopiedJobId((cur) => (cur === job.id ? null : cur)), 1600);
    } catch {
      onNotify("복사 실패", "클립보드 권한을 확인해 주세요.", "error");
    }
  };

  const selectedExternalTarget = useMemo(() => {
    if (!targetWorker.startsWith("ext:")) return null;
    const extId = targetWorker.slice(4);
    return delegateTargets.find((t) => t.agent_id === extId) ?? null;
  }, [targetWorker, delegateTargets]);

  const submitPrompt = async () => {
    if (!prompt.trim() || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      if (selectedExternalTarget) {
        const res = await delegateApi.delegate({
          agent_id: selectedExternalTarget.agent_id,
          prompt: prompt.trim(),
          require_approval: true,
          attachments,
        });
        setLastDelegation(res);
        setPrompt("");
        try {
          window.sessionStorage.removeItem(DRAFT_STORAGE_KEY);
        } catch {
          // Ignore
        }
        setAttachments([]);
        void loadJobs();
        onNotify(
          `${selectedExternalTarget.name}에 위임 완료`,
          `${res.mode_label} · ${res.id}`
        );
        return;
      }

      const created = await createAgyJob({
        prompt: prompt.trim(),
        target_worker: targetWorker,
        conversation_id: conversationId.trim(),
        model: modelOverride.trim() || undefined,
        attachments,
      });
      setPrompt("");
      try {
        window.sessionStorage.removeItem(DRAFT_STORAGE_KEY);
      } catch {
        // Ignore
      }
      setAttachments([]);
      void loadJobs();
      onJobsChanged?.();
      onNotify(
        "Agy 명령 등록됨",
        `#${created.id} · ${workerNameMap.get(targetWorker) ?? (targetWorker === "any" ? "자동 워커" : targetWorker)}`
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : "명령 등록 실패";
      setError(msg);
      onNotify("명령 등록 실패", msg, "error");
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    await submitPrompt();
  };

  const handlePromptKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      void submitPrompt();
    }
  };

  const handleRetry = async (job: AgyJob) => {
    if (retryingJobId !== null) return;
    setRetryingJobId(job.id);
    setError(null);
    try {
      const created = await createAgyJob({
        prompt: job.prompt,
        target_worker: job.target_worker,
        conversation_id: job.conversation_id,
        attachments: job.attachments,
      });
      void loadJobs();
      onJobsChanged?.();
      onNotify("작업 재실행 등록됨", `#${job.id} → 새 작업 #${created.id} 등록`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "작업 재실행에 실패했습니다.";
      setError(msg);
      onNotify("작업 재실행 실패", msg, "error");
    } finally {
      setRetryingJobId(null);
    }
  };

  const handleCancel = async (job: AgyJob) => {
    if (busyJobIdsRef.current.has(job.id)) return;
    setJobBusy(job.id, true);
    setError(null);
    const prevJobs = jobs;
    const optimisticStatus: AgyJob["status"] =
      job.status === "queued" ? "cancelled" : "cancelling";
    setJobs((prev) =>
      prev.map((j) => (j.id === job.id ? { ...j, status: optimisticStatus } : j))
    );
    try {
      await cancelAgyJob(job.id);
      void loadJobs();
      onJobsChanged?.();
      onNotify("작업 중단 요청됨", `#${job.id} 작업 중단을 요청했습니다.`);
    } catch (err) {
      setJobs(prevJobs);
      const msg = err instanceof Error ? err.message : "작업 중단 요청에 실패했습니다.";
      setError(msg);
      onNotify("작업 중단 실패", msg, "error");
    } finally {
      setJobBusy(job.id, false);
    }
  };

  const handleDelete = async (job: AgyJob) => {
    if (busyJobIdsRef.current.has(job.id)) return;
    const isActive = job.status === "running" || job.status === "cancelling";
    const confirmMsg = isActive
      ? `#${job.id} 실행/취소 중인 작업을 강제 삭제할까요?`
      : `#${job.id} Agy 실행 기록을 삭제할까요?`;
    const ok = await confirmAction({
      title: isActive ? "실행 중 작업 강제 삭제" : "실행 기록 삭제",
      message: confirmMsg,
      confirmLabel: "삭제",
    });
    if (!ok) return;
    setJobBusy(job.id, true);
    setError(null);
    const prevJobs = jobs;
    setJobs((prev) => prev.filter((j) => j.id !== job.id));
    try {
      await deleteAgyJob(job.id);
      void loadJobs();
      onJobsChanged?.();
      onNotify("실행 기록 삭제됨", `#${job.id} 기록을 삭제했습니다.`);
    } catch (err) {
      setJobs(prevJobs);
      const msg = err instanceof Error ? err.message : "기록 삭제에 실패했습니다.";
      setError(msg);
      onNotify("기록 삭제 실패", msg, "error");
    } finally {
      setJobBusy(job.id, false);
    }
  };

  const handleCleanupFailedJobs = async () => {
    if (cleaningFailed || failedOrCancelledCount === 0) return;
    const scopeLabel =
      filterWorker === "all"
        ? "모든 워커의"
        : `${workerNameMap.get(filterWorker) ?? filterWorker} 워커의`;
    const ok = await confirmAction({
      title: "실패·취소 기록 정리",
      message: `${scopeLabel} 실패·취소된 실행 기록 ${failedOrCancelledCount}건을 모두 삭제할까요?`,
      confirmLabel: "모두 삭제",
    });
    if (!ok) return;
    setCleaningFailed(true);
    setError(null);
    const prevJobs = jobs;
    setJobs((prev) =>
      prev.filter((j) => j.status !== "failed" && j.status !== "cancelled")
    );
    try {
      const res = await bulkDeleteAgyJobs({
        statuses: ["failed", "cancelled"],
        worker: filterWorker,
      });
      void loadJobs();
      onJobsChanged?.();
      onNotify("실패·취소 기록 정리됨", `${res.deleted}건의 기록을 삭제했습니다.`);
    } catch (err) {
      setJobs(prevJobs);
      const msg = err instanceof Error ? err.message : "실패·취소 기록 삭제에 실패했습니다.";
      setError(msg);
      onNotify("일괄 삭제 실패", msg, "error");
    } finally {
      setCleaningFailed(false);
    }
  };

  const handleSaveWorkerModel = async (e: FormEvent) => {
    e.preventDefault();
    if (!editingWorker || savingWorkerModel) return;
    const cleanName = editingWorkerName.trim();
    if (!cleanName) return;
    setSavingWorkerModel(true);
    setError(null);
    try {
      const cleanModel = editingModel.trim();
      const updated = await updateAgyWorker(editingWorker.id, {
        display_name: cleanName,
        model: cleanModel,
      });
      setWorkers((prev) =>
        prev.map((w) =>
          w.worker_id === updated.worker_id
            ? { ...w, display_name: updated.display_name, model: updated.model }
            : w
        )
      );
      if (cleanModel) {
        const nextRecent = [cleanModel, ...recentModels.filter((m) => m !== cleanModel)].slice(0, 8);
        setRecentModels(nextRecent);
        try {
          window.localStorage.setItem(RECENT_MODELS_KEY, JSON.stringify(nextRecent));
        } catch {
          // Ignore storage restrictions
        }
      }
      onNotify(
        "워커 설정 저장됨",
        `${updated.display_name} · ${formatModelDisplay(updated.model)}`
      );
      setEditingWorker(null);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "워커 설정을 저장하지 못했습니다.";
      setError(msg);
      onNotify("워커 설정 실패", msg, "error");
    } finally {
      setSavingWorkerModel(false);
    }
  };

  const handleDeleteWorker = async (workerId: string) => {
    if (deletingWorkerIdsRef.current.has(workerId)) return;
    const ok = await confirmAction({
      title: "오프라인 워커 제거",
      message: `오프라인 워커 "${workerId}" 등록 정보를 목록에서 제거할까요?`,
      confirmLabel: "제거",
    });
    if (!ok) return;
    setWorkerBusy(workerId, true);
    setError(null);
    const prevWorkers = workers;
    setWorkers((prev) => prev.filter((w) => w.worker_id !== workerId));
    try {
      await deleteAgyWorker(workerId);
      if (targetWorker === workerId) setTargetWorker("any");
      if (filterWorker === workerId) setFilterWorker("all");
      void loadJobs();
      onNotify("오프라인 워커 제거됨", `${workerId} 워커가 목록에서 제거되었습니다.`);
    } catch (err) {
      setWorkers(prevWorkers);
      const msg = err instanceof Error ? err.message : "워커 제거에 실패했습니다.";
      setError(msg);
      onNotify("워커 제거 실패", msg, "error");
    } finally {
      setWorkerBusy(workerId, false);
    }
  };

  const handleContinue = (job: AgyJob) => {
    setConversationId(job.conversation_id);
    if (job.target_worker && job.target_worker !== "any") {
      setTargetWorker(job.target_worker);
    }
    promptInputRef.current?.focus();
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const handleLoadPromptToComposer = (job: AgyJob) => {
    setPrompt(job.prompt);
    if (job.target_worker && job.target_worker !== "any") {
      setTargetWorker(job.target_worker);
    }
    if (job.model) {
      setModelOverride(job.model);
    }
    window.setTimeout(() => {
      promptInputRef.current?.focus();
      window.scrollTo({ top: 0, behavior: "smooth" });
    }, 30);
    onNotify("명령 불러옴", `#${job.id} 프롬프트를 입력창에 채웠습니다.`);
  };

  const toggleCollapseJob = (jobId: number) => {
    setCollapsedJobIds((prev) => {
      const next = new Set(prev);
      if (next.has(jobId)) next.delete(jobId);
      else next.add(jobId);
      return next;
    });
  };

  const handleComposerDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    if (!isDraggingFiles) setIsDraggingFiles(true);
  };

  const handleComposerDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setIsDraggingFiles(false);
  };

  const handleComposerDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDraggingFiles(false);
    const files = Array.from(e.dataTransfer?.files ?? []);
    for (const file of files) {
      void uploadAndAttach(file);
    }
  };

  const usageByWorker = useMemo(() => {
    const map = new Map<string, { gemini5h?: number; claude5h?: number }>();
    for (const u of usageSummaries) {
      const g5 = u.buckets.find((b) => b.group === "Gemini" && b.window === "5시간");
      const c5 = u.buckets.find((b) => b.group === "Claude·GPT" && b.window === "5시간");
      map.set(u.worker_id, {
        gemini5h: g5 ? Math.round(g5.remaining_pct) : undefined,
        claude5h: c5 ? Math.round(c5.remaining_pct) : undefined,
      });
    }
    return map;
  }, [usageSummaries]);

  const latestContinuableJob = useMemo(() => {
    return (
      jobs.find(
        (j) =>
          Boolean(j.conversation_id) &&
          (targetWorker === "any" || j.target_worker === targetWorker)
      ) ?? null
    );
  }, [jobs, targetWorker]);

  const quickModelOptions = useMemo(() => {
    const targetObj =
      targetWorker === "any"
        ? null
        : workers.find((w) => w.worker_id === targetWorker) ?? null;
    const pool = [
      ...(targetObj?.available_models ?? []),
      ...recentModels,
      ...DEFAULT_MODEL_SLUGS,
    ];
    return Array.from(new Set(pool.map((m) => m.trim()).filter(Boolean))).slice(0, 20);
  }, [targetWorker, workers, recentModels]);

  const onlineCount = workers.filter((w) => isWorkerOnline(w.last_seen_at, nowMs)).length;
  const workerNameMap = new Map(workers.map((w) => [w.worker_id, w.display_name]));
  const failedOrCancelledCount = jobs.filter(
    (j) => j.status === "failed" || j.status === "cancelled"
  ).length;

  const jobQuery = jobSearch.trim().toLowerCase();
  const visibleJobs = jobs.filter((job) => {
    if (statusFilter === "active" && !(["queued", "running", "cancelling"] as string[]).includes(job.status)) {
      return false;
    }
    if (statusFilter === "done" && job.status !== "done") return false;
    if (statusFilter === "failed" && job.status !== "failed" && job.status !== "cancelled") {
      return false;
    }
    if (jobQuery) {
      return (
        job.prompt.toLowerCase().includes(jobQuery) ||
        job.output_markdown.toLowerCase().includes(jobQuery) ||
        job.error_text.toLowerCase().includes(jobQuery) ||
        `#${job.id}` === jobQuery
      );
    }
    return true;
  });

  const selectableTargets: Array<{
    id: string;
    label: string;
    sub: string;
    model: string;
    availableModels: string[];
    online: boolean;
    activeJobs: number;
    registered: boolean;
  }> =
    workers.length > 0
      ? workers.map((w) => ({
          id: w.worker_id,
          label: w.display_name,
          sub: w.description || w.workdir || w.worker_id,
          model: w.model || "",
          availableModels: w.available_models ?? [],
          online: isWorkerOnline(w.last_seen_at, nowMs),
          activeJobs: w.active_jobs,
          registered: true,
        }))
      : [
          { id: "agy-1", label: "Agy 1번", sub: "agy-1 · 미연결", model: "", availableModels: [], online: false, activeJobs: 0, registered: false },
          { id: "agy-2", label: "Agy 2번", sub: "agy-2 · 미연결", model: "", availableModels: [], online: false, activeJobs: 0, registered: false },
          { id: "agy-3", label: "Agy 3번", sub: "agy-3 · 미연결", model: "", availableModels: [], online: false, activeJobs: 0, registered: false },
        ];

  const selectedWorkerObj =
    targetWorker === "any"
      ? null
      : selectableTargets.find((w) => w.id === targetWorker) ?? null;
  const isSelectedTargetOffline = selectedExternalTarget
    ? false
    : targetWorker === "any"
    ? onlineCount === 0
    : selectedWorkerObj
    ? !selectedWorkerObj.online
    : onlineCount === 0;

  const hasJobFilter = filterWorker !== "all" || statusFilter !== "all";

  useEffect(() => {
    setMobileSlideIdx(0);
    mobileCarouselRef.current?.scrollTo({ left: 0 });
  }, [filterWorker, statusFilter]);

  useEffect(() => {
    setMobileSlideIdx((prev) =>
      visibleJobs.length === 0 ? 0 : Math.min(prev, visibleJobs.length - 1)
    );
  }, [visibleJobs.length]);

  const scrollToMobileSlide = (idx: number) => {
    const el = mobileCarouselRef.current;
    if (!el) return;
    const firstChild = el.firstElementChild as HTMLElement | null;
    const cardStep = firstChild ? firstChild.offsetWidth + 12 : el.clientWidth;
    el.scrollTo({ left: idx * cardStep, behavior: "smooth" });
    setMobileSlideIdx(idx);
  };

  const handleCarouselScroll = () => {
    const el = mobileCarouselRef.current;
    if (!el || visibleJobs.length <= 1) return;
    const firstChild = el.firstElementChild as HTMLElement | null;
    const cardStep = firstChild ? firstChild.offsetWidth + 12 : el.clientWidth;
    if (cardStep <= 0) return;
    const idx = Math.max(0, Math.min(visibleJobs.length - 1, Math.round(el.scrollLeft / cardStep)));
    setMobileSlideIdx(idx);
  };

  return (
    <div className="space-y-4 md:space-y-6">
      {/* Page Title Header (Desktop md+ only; mobile uses compact top app bar) */}
      <div className="hidden flex-wrap items-center justify-between gap-3 md:flex">
        <div className="flex flex-wrap items-center gap-2.5">
          <h1 className="ui-page-title">Agy 콘솔</h1>
          <Badge
            tone={onlineCount > 0 ? "success" : "neutral"}
            shape="pill"
            dot
            pulseDot={onlineCount > 0}
            className="text-xs tabular-nums"
          >
            {onlineCount > 0 ? `온라인 ${onlineCount}/${workers.length}대` : "워커 오프라인"}
          </Badge>
        </div>
        <Button variant="secondary" size="sm" onClick={() => setShowHostOpsModal(true)}>
          <Cpu className="h-3.5 w-3.5" /> 호스트 명령
        </Button>
      </div>

      {/* 2-Column Layout: Mobile uses inline worker pills; Desktop lg+ shows Right sticky 4-col panel */}
      <div className="grid items-start gap-4 md:gap-5 lg:grid-cols-12">
        <div className="min-w-0 space-y-4 md:space-y-5 lg:col-span-8">
          {/* Command Composer Card (with file drag-and-drop) */}
          <div
            onDragOver={handleComposerDragOver}
            onDragLeave={handleComposerDragLeave}
            onDrop={handleComposerDrop}
            className="relative"
          >
          {isDraggingFiles && (
            <div className="pointer-events-none absolute inset-0 z-20 flex flex-col items-center justify-center gap-1.5 rounded-card border-2 border-dashed border-sky-500 bg-sky-50/90 text-sky-800 backdrop-blur-[1px]">
              <Upload className="h-6 w-6 text-sky-600" />
              <span className="text-sm font-semibold">여기에 파일을 놓아 첨부하세요</span>
            </div>
          )}
          <Card padded className="transition focus-within:border-slate-300 focus-within:shadow-card-hover">
            <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-violet-50 text-violet-600 ring-1 ring-violet-200/70">
                  <Sparkles className="h-3.5 w-3.5" />
                </span>
                <span className="ui-section-title truncate">
                  {selectedExternalTarget
                    ? `${selectedExternalTarget.name}에게 위임 (${selectedExternalTarget.mode_label})`
                    : targetWorker === "any"
                    ? "자동 (빈 Agy)에게 명령"
                    : `${workerNameMap.get(targetWorker) ?? targetWorker}에게 명령`}
                </span>
              </div>
              <div className="flex items-center gap-1.5 md:hidden">
                <button
                  type="button"
                  onClick={() => setShowHostOpsModal(true)}
                  className="inline-flex h-7 items-center gap-1 rounded-lg border border-slate-200 bg-surface px-2 text-2xs font-medium text-slate-700 hover:bg-slate-50"
                >
                  <Cpu className="h-3 w-3" /> 호스트
                </button>
                <Badge
                  tone={onlineCount > 0 ? "success" : "neutral"}
                  shape="pill"
                  dot
                  pulseDot={onlineCount > 0}
                  className="text-2xs tabular-nums"
                >
                  {onlineCount > 0 ? `온라인 ${onlineCount}/${workers.length}` : "오프라인"}
                </Badge>
              </div>
              <Badge tone="violet" className="hidden md:inline-flex">
                완료 시 자동 푸시 회신
              </Badge>
            </div>

            {/* Compact 1-line Worker Picker Pills (Mobile & Tablet < xl) */}
            <div className="no-scrollbar -mx-1 mb-3 flex items-center gap-1.5 overflow-x-auto px-1 pb-0.5 lg:hidden">
              <button
                type="button"
                onClick={() => setTargetWorker("any")}
                className={`inline-flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-3 text-xs font-medium transition ${
                  targetWorker === "any"
                    ? "bg-slate-900 text-white shadow-sm"
                    : "border border-slate-200/90 bg-surface text-slate-700 hover:bg-slate-50"
                }`}
              >
                <Cpu className="h-3.5 w-3.5" />
                자동
              </button>
              {selectableTargets.map((w) => {
                const selected = targetWorker === w.id;
                return (
                  <span
                    key={w.id}
                    className={`inline-flex h-9 shrink-0 items-center rounded-full transition ${
                      selected
                        ? "bg-slate-900 text-white shadow-sm"
                        : "border border-slate-200/90 bg-surface text-slate-700"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => setTargetWorker(w.id)}
                      className={`inline-flex h-full items-center gap-1.5 whitespace-nowrap pl-3 text-xs font-medium ${
                        w.registered && !w.online ? "pr-1.5" : "pr-3"
                      }`}
                    >
                      <span
                        className={`h-2 w-2 shrink-0 rounded-full ${
                          w.online ? "bg-emerald-400" : "bg-slate-300"
                        }`}
                      />
                      {w.label}
                      {usageByWorker.get(w.id)?.gemini5h !== undefined && (
                        <span
                          title={`Gemini 5시간 잔여 ${usageByWorker.get(w.id)?.gemini5h}%`}
                          className={`rounded px-1 py-0.5 font-mono text-[10px] font-semibold leading-none tabular-nums ${
                            selected
                              ? "bg-white/15 text-white/95"
                              : quotaToneClass(usageByWorker.get(w.id)?.gemini5h ?? 100)
                          }`}
                        >
                          G {usageByWorker.get(w.id)?.gemini5h}%
                        </span>
                      )}
                      {w.model && (
                        <span
                          title={formatModelDisplay(w.model)}
                          className={`max-w-[110px] truncate rounded px-1.5 py-0.5 text-[10px] font-medium leading-none ${
                            selected ? "bg-white/15 text-white/90" : "bg-slate-100 text-slate-600"
                          }`}
                        >
                          {formatModelCompact(w.model)}
                        </span>
                      )}
                      {w.activeJobs > 0 && (
                        <span
                          className={`rounded-full px-1.5 font-mono text-2xs tabular-nums ${
                            selected ? "bg-white/20 text-white" : "bg-sky-100 text-sky-700"
                          }`}
                        >
                          {w.activeJobs}
                        </span>
                      )}
                    </button>
                    {w.registered && (
                      <button
                        type="button"
                        onClick={() => {
                          setEditingWorker({
                            id: w.id,
                            label: w.label,
                            availableModels: w.availableModels,
                          });
                          setEditingWorkerName(w.label);
                          setEditingModel(w.model);
                        }}
                        aria-label={`${w.label} 모델 설정`}
                        title="워커 모델 설정"
                        className={`flex h-6 w-6 items-center justify-center rounded-full transition ${
                          w.online ? "mr-1" : ""
                        } ${
                          selected
                            ? "text-white/75 hover:bg-white/15 hover:text-white"
                            : "text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                        }`}
                      >
                        <SlidersHorizontal className="h-3 w-3" />
                      </button>
                    )}
                    {w.registered && !w.online && (
                      <button
                        type="button"
                        disabled={deletingWorkerIds.has(w.id)}
                        onClick={() => void handleDeleteWorker(w.id)}
                        aria-label={`${w.label} 제거`}
                        className={`mr-1 flex h-6 w-6 items-center justify-center rounded-full transition disabled:opacity-45 ${
                          selected
                            ? "text-white/70 hover:bg-white/15 hover:text-white"
                            : "text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                        }`}
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </span>
                );
              })}
              {delegateTargets.map((ext) => {
                const extKey = `ext:${ext.agent_id}`;
                const selected = targetWorker === extKey;
                return (
                  <button
                    key={extKey}
                    type="button"
                    onClick={() => setTargetWorker(extKey)}
                    className={`inline-flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-3 text-xs font-medium transition ${
                      selected
                        ? "bg-teal-700 text-white shadow-sm"
                        : "border border-teal-200/90 bg-teal-50/70 text-teal-900 hover:bg-teal-100/70"
                    }`}
                  >
                    <Bot className="h-3.5 w-3.5" />
                    {ext.name}
                    <span
                      className={`rounded px-1.5 py-0.5 text-[10px] font-medium leading-none ${
                        selected ? "bg-white/20 text-white" : "bg-white/90 text-teal-700"
                      }`}
                    >
                      {ext.conn_type}
                    </span>
                  </button>
                );
              })}
            </div>

            {lastDelegation && (
              <div className="mb-3 space-y-2 rounded-control border border-teal-200 bg-teal-50/80 px-3 py-2.5 text-xs text-teal-900">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold">
                    위임됨: {lastDelegation.agent_name} ({lastDelegation.mode_label}) ·{" "}
                    <span className="font-mono">{lastDelegation.id}</span>
                  </span>
                  <div className="flex items-center gap-1.5">
                    {lastDelegation.prompt_payload && (
                      <button
                        type="button"
                        onClick={() => {
                          void navigator.clipboard.writeText(lastDelegation.prompt_payload || "");
                          onNotify("지시서 복사됨", "외부 앱에 붙여넣고 결과를 결재·핸드오프 함에 등록하세요.");
                        }}
                        className="inline-flex items-center gap-1 rounded-lg bg-white px-2 py-1 text-[11px] font-semibold text-teal-800 ring-1 ring-teal-200 hover:bg-teal-100/60"
                      >
                        <Copy className="h-3 w-3" /> 지시서 복사
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setLastDelegation(null)}
                      className="rounded p-0.5 text-teal-700 hover:bg-teal-100"
                      aria-label="닫기"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
                {(lastDelegation.kind === "db_bridge" || lastDelegation.kind === "handoff") && (
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-teal-800">
                    <span>
                      <b>DB브릿지</b> 작업큐(<code>{lastDelegation.work_order_id ?? lastDelegation.id}</code>
                      {lastDelegation.role_tag ? ` · @${lastDelegation.role_tag}` : ""})에 자동 등록되었습니다. 외부 에이전트가 DB에 답변을 쓰면 산출물로 자동 저장됩니다.
                    </span>
                    {onOpenOffice && (
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => onOpenOffice("db_bridge")}
                          className="rounded-lg bg-[#2563EB] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-blue-700"
                        >
                          DB 브릿지 보기
                        </button>
                        <button
                          type="button"
                          onClick={() => onOpenOffice("queue")}
                          className="rounded-lg border border-teal-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-teal-800 hover:bg-teal-50"
                        >
                          공용 큐
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {conversationId ? (
              <div className="mb-3 flex items-center justify-between rounded-control border border-violet-200 bg-violet-50/70 px-3 py-2 text-xs text-violet-800">
                <span className="flex items-center gap-1.5 truncate font-mono">
                  <CornerDownRight className="h-3.5 w-3.5 shrink-0" />
                  이어하기: [{targetWorker}] {conversationId.slice(0, 12)}
                </span>
                <button
                  type="button"
                  onClick={() => setConversationId("")}
                  className="rounded p-0.5 text-violet-600 transition hover:bg-violet-100"
                  title="새 대화로 전환"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            ) : (
              latestContinuableJob && (
                <div className="mb-2.5 flex items-center justify-between gap-2 rounded-control border border-slate-200/80 bg-slate-50/70 px-3 py-1.5 text-xs text-slate-600">
                  <span className="truncate">
                    최근 대화: <span className="font-medium text-slate-800">{latestContinuableJob.prompt.split("\n")[0].slice(0, 42)}</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => handleContinue(latestContinuableJob)}
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-white px-2 py-1 text-[11px] font-semibold text-violet-700 ring-1 ring-violet-200/80 transition hover:bg-violet-50"
                  >
                    <CornerDownRight className="h-3 w-3" /> 이어하기
                  </button>
                </div>
              )
            )}

            <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3">
              <div className="no-scrollbar -mx-1 flex items-center gap-1.5 overflow-x-auto px-1 pb-0.5">
                {QUICK_TEMPLATES.map((tpl) => (
                  <button
                    key={tpl.label}
                    type="button"
                    onClick={() => handleApplyPreset(tpl.prompt)}
                    title={tpl.prompt}
                    className="inline-flex shrink-0 items-center gap-1 rounded-full border border-slate-200/90 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-700 transition hover:border-slate-300 hover:bg-white hover:text-slate-900"
                  >
                    <Sparkles className="h-3 w-3 text-violet-500" />
                    {tpl.label}
                  </button>
                ))}
                {presets.map((p, idx) => (
                  <span
                    key={`${idx}-${p.slice(0, 12)}`}
                    className="inline-flex shrink-0 items-center rounded-full border border-violet-200/80 bg-violet-50/70 text-xs text-violet-800"
                  >
                    <button
                      type="button"
                      onClick={() => handleApplyPreset(p)}
                      title={p}
                      className="max-w-[200px] truncate py-1 pl-3 pr-1.5 font-medium transition hover:text-violet-950"
                    >
                      {p.split("\n")[0]}
                    </button>
                    <button
                      type="button"
                      onClick={() => persistPresets(presets.filter((_, i) => i !== idx))}
                      aria-label="프리셋 삭제"
                      className="mr-1 flex h-5 w-5 items-center justify-center rounded-full text-violet-500 transition hover:bg-violet-100 hover:text-violet-900"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                ))}
                {prompt.trim() && (
                  <button
                    type="button"
                    onClick={handleSavePreset}
                    className="inline-flex shrink-0 items-center gap-1 rounded-full border border-dashed border-slate-300 px-3 py-1 text-xs font-medium text-slate-600 transition hover:border-slate-400 hover:bg-slate-50"
                  >
                    <Plus className="h-3 w-3" /> 프리셋 저장
                  </button>
                )}
              </div>
              <textarea
                ref={promptInputRef}
                rows={3}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                onKeyDown={handlePromptKeyDown}
                onPaste={handlePromptPaste}
                placeholder="agy에게 지시할 명령을 입력하세요... (Ctrl+Enter 전송)"
                className="ui-input min-h-[84px] w-full bg-slate-50/40 p-3 text-[16px] leading-relaxed focus:bg-white sm:min-h-[108px] sm:p-3.5 sm:text-sm"
              />

              {!loading && isSelectedTargetOffline && (
                <div className="flex items-start gap-2 rounded-control border border-amber-200 bg-amber-50/80 px-3 py-2 text-xs text-amber-800">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600" />
                  <span>
                    현재 선택한 대상 워커가 오프라인입니다. 명령은 대기열에 저장되며 워커가 온라인이 되면 자동 실행됩니다.
                  </span>
                </div>
              )}

              {attachments.length > 0 && (
                <div className="flex flex-wrap gap-2">
                  {attachments.map((att, idx) => (
                    <span
                      key={`${att.name}-${idx}`}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs text-slate-700"
                    >
                      <Paperclip className="h-3 w-3 text-slate-500" />
                      <span className="max-w-[180px] truncate">{att.name}</span>
                      <button
                        type="button"
                        onClick={() =>
                          setAttachments((prev) => prev.filter((_, i) => i !== idx))
                        }
                        className="text-slate-400 hover:text-slate-900"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </span>
                  ))}
                </div>
              )}

              {error && (
                <AlertBanner
                  tone="error"
                  message={error}
                  onRetry={() => void loadJobs()}
                  onDismiss={() => setError(null)}
                />
              )}

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <label className="inline-flex h-10 shrink-0 cursor-pointer items-center gap-1.5 rounded-control border border-slate-200/90 bg-surface px-3 text-xs font-medium text-slate-700 shadow-sm transition hover:border-slate-300 hover:bg-slate-50 hover:text-slate-900 sm:h-9">
                    <Paperclip className="h-3.5 w-3.5 text-slate-500" />
                    {uploading ? "업로드 중..." : "첨부"}
                    <input
                      type="file"
                      onChange={(e) => void handleUpload(e)}
                      disabled={uploading}
                      className="hidden"
                    />
                  </label>
                  <select
                    value={modelOverride}
                    onChange={(e) => setModelOverride(e.target.value)}
                    aria-label="이번 명령 모델 선택"
                    title="이번 명령에만 적용할 모델 선택 (기본은 워커 설정 모델)"
                    className="h-10 max-w-[180px] rounded-control border border-slate-200/90 bg-surface px-2.5 text-xs font-medium text-slate-700 shadow-sm transition hover:border-slate-300 focus:border-slate-400 focus:outline-none sm:h-9"
                  >
                    <option value="">모델: 워커 기본</option>
                    {quickModelOptions.map((m) => (
                      <option key={m} value={m}>
                        {formatModelCompact(m)}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="flex flex-1 items-center justify-end gap-2.5 sm:flex-initial">
                  <span className="hidden font-mono text-caption text-slate-400 sm:inline">
                    Ctrl+Enter
                  </span>
                  <Button
                    type="submit"
                    variant="primary"
                    size="lg"
                    loading={submitting}
                    disabled={!prompt.trim()}
                    className="w-full px-4 sm:h-9 sm:w-auto"
                  >
                    {!submitting && <Send className="h-3.5 w-3.5" />}
                    {submitting
                      ? "전송 중..."
                      : selectedExternalTarget
                      ? `${selectedExternalTarget.name} 위임`
                      : targetWorker === "any"
                      ? "실행 (자동)"
                      : `${workerNameMap.get(targetWorker) ?? targetWorker} 전송`}
                  </Button>
                </div>
              </div>
            </form>
          </Card>
          </div>

          {/* Filter Strip + Job History */}
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <p className="ui-section-title">
                  실행 내역{" "}
                  <span className="font-mono font-normal tabular-nums text-slate-500">
                    {visibleJobs.length === jobs.length ? jobs.length : `${visibleJobs.length}/${jobs.length}`}
                  </span>
                </p>
                {visibleJobs.length > 1 && (
                  <span className="rounded-full bg-slate-100 px-2 py-0.5 font-mono text-2xs tabular-nums text-slate-600 md:hidden">
                    {Math.min(mobileSlideIdx + 1, visibleJobs.length)} / {visibleJobs.length}
                  </span>
                )}
              </div>

              {/* Mobile Filter Icon Button */}
              <button
                type="button"
                onClick={() => setShowJobFilterModal(true)}
                aria-label="실행 내역 필터 열기"
                className={`inline-flex h-9 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition md:hidden ${
                  hasJobFilter
                    ? "border-slate-900 bg-slate-900 text-white shadow-sm"
                    : "border-slate-200 bg-surface text-slate-700 hover:bg-slate-50"
                }`}
              >
                <Filter className="h-3.5 w-3.5" />
                {hasJobFilter && <span>필터 적용됨</span>}
              </button>

              {/* Desktop Worker Filter */}
              <div className="hidden md:block">
                <SegmentedTabs
                  size="sm"
                  value={filterWorker}
                  onChange={setFilterWorker}
                  options={[
                    { value: "all", label: "전체" },
                    ...selectableTargets.map((w) => ({ value: w.id, label: w.label })),
                  ]}
                />
              </div>
            </div>

            {/* Desktop Status Filter + Failed Cleanup + Search */}
            <div className="hidden flex-col gap-2 md:flex md:flex-row md:items-center md:justify-between">
              <div className="flex flex-wrap items-center gap-2">
                <SegmentedTabs
                  size="sm"
                  value={statusFilter}
                  onChange={setStatusFilter}
                  options={[
                    { value: "all", label: "모두" },
                    { value: "active", label: "진행 중" },
                    { value: "done", label: "완료" },
                    { value: "failed", label: "실패·취소" },
                  ]}
                />
                {failedOrCancelledCount > 0 && (
                  <Button
                    variant="danger"
                    size="sm"
                    loading={cleaningFailed}
                    onClick={() => void handleCleanupFailedJobs()}
                  >
                    {!cleaningFailed && <Trash2 className="h-3 w-3" />}
                    실패·취소 비우기 ({failedOrCancelledCount})
                  </Button>
                )}
              </div>
              <div className="relative md:w-56">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                <input
                  type="text"
                  value={jobSearch}
                  onChange={(e) => setJobSearch(e.target.value)}
                  placeholder="명령·응답 검색..."
                  className="ui-input h-9 w-full pl-8 pr-8 text-xs"
                />
                {jobSearch && (
                  <button
                    type="button"
                    onClick={() => setJobSearch("")}
                    aria-label="검색어 지우기"
                    className="absolute right-1 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-md text-slate-400 hover:text-slate-700"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            </div>

            {loading && jobs.length === 0 ? (
              <div className="space-y-4">
                {[0, 1].map((idx) => (
                  <Card key={idx} padded className="animate-pulse space-y-3">
                    <div className="flex items-center gap-2">
                      <div className="h-4 w-10 rounded bg-slate-200" />
                      <div className="h-5 w-16 rounded-md bg-slate-200" />
                      <div className="h-5 w-14 rounded-md bg-slate-100" />
                    </div>
                    <div className="h-14 w-full rounded-control bg-slate-100" />
                    <div className="h-20 w-full rounded-control bg-slate-100/70" />
                  </Card>
                ))}
              </div>
            ) : !loading && visibleJobs.length === 0 ? (
              <EmptyState
                icon={<Bot className="h-5 w-5" />}
                title={jobs.length === 0 ? "표시할 Agy 실행 내역이 없습니다" : "조건에 맞는 작업이 없습니다"}
                description={
                  jobs.length === 0
                    ? "Agy 워커를 선택하고 콘솔에서 첫 명령을 보내보세요."
                    : "검색어 또는 상태 필터를 바꿔 보세요."
                }
              />
            ) : (
              <>
              <div
                ref={mobileCarouselRef}
                onScroll={handleCarouselScroll}
                className="no-scrollbar -mx-3 flex snap-x snap-mandatory items-start gap-3 overflow-x-auto px-3 pb-1 md:mx-0 md:block md:space-y-4 md:overflow-visible md:px-0 md:pb-0"
              >
                {visibleJobs.map((job) => (
                  <div
                    key={job.id}
                    className="w-[calc(100vw-2rem)] max-w-full shrink-0 snap-center md:w-auto"
                  >
                  <Card padded>
                    {(() => {
                      const duration = formatDuration(job.started_at, job.finished_at, nowMs);
                      return (
                        <div className="flex items-center justify-between gap-2 border-b border-slate-100 pb-2.5">
                          <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
                            <span className="shrink-0 font-mono text-2xs tabular-nums text-slate-400">
                              #{job.id}
                            </span>
                            <Badge tone="violet" className="shrink-0">
                              {workerNameMap.get(job.target_worker) ?? job.target_worker}
                            </Badge>
                            {job.model && (
                              <span
                                title={job.model}
                                className="hidden max-w-[165px] shrink-0 truncate rounded-badge bg-indigo-50 px-1.5 py-0.5 text-2xs font-medium text-indigo-700 sm:inline-block"
                              >
                                {formatModelDisplay(job.model)}
                              </span>
                            )}
                            <span className="shrink-0">{statusChip(job.status)}</span>
                            <span
                              className="truncate font-mono text-2xs tabular-nums text-slate-400"
                              title={job.created_at.replace("T", " ")}
                            >
                              {formatCompactTime(job.created_at)}
                              {duration ? ` · ${duration}` : ""}
                            </span>
                          </div>

                          <div className="flex shrink-0 items-center gap-1">
                            <button
                              type="button"
                              onClick={() => handleLoadPromptToComposer(job)}
                              title="입력창으로 불러와 수정 재전송"
                              aria-label={`#${job.id} 프롬프트 불러오기`}
                              className="flex h-8 w-8 items-center justify-center rounded-lg border border-slate-200 bg-surface text-slate-600 transition hover:border-slate-300 hover:bg-slate-50 hover:text-slate-900"
                            >
                              <Pencil className="h-3.5 w-3.5" />
                            </button>
                            {(job.status === "done" || job.status === "failed" || job.status === "cancelled") && (
                              <button
                                type="button"
                                disabled={retryingJobId === job.id}
                                onClick={() => void handleRetry(job)}
                                title={job.status === "done" ? "같은 지시로 재생성" : "작업 재실행"}
                                aria-label={`#${job.id} 작업 재실행`}
                                className="flex h-8 w-8 items-center justify-center rounded-lg border border-slate-200 bg-surface text-slate-600 transition hover:border-slate-300 hover:bg-slate-50 hover:text-slate-900 disabled:cursor-not-allowed disabled:opacity-45"
                              >
                                {retryingJobId === job.id ? (
                                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                ) : (
                                  <RotateCcw className="h-3.5 w-3.5" />
                                )}
                              </button>
                            )}
                            {job.conversation_id && (
                              <button
                                type="button"
                                onClick={() => handleContinue(job)}
                                title={`이어하기 (conv:${job.conversation_id.slice(0, 8)})`}
                                aria-label={`#${job.id} 대화 이어하기`}
                                className="flex h-8 w-8 items-center justify-center rounded-lg border border-slate-200 bg-surface text-slate-600 transition hover:border-violet-200 hover:bg-violet-50 hover:text-violet-700"
                              >
                                <CornerDownRight className="h-3.5 w-3.5" />
                              </button>
                            )}
                            {(job.status === "queued" || job.status === "running") && (
                              <button
                                type="button"
                                disabled={busyJobIds.has(job.id)}
                                onClick={() => void handleCancel(job)}
                                title="작업 중단"
                                aria-label={`#${job.id} 작업 중단`}
                                className="flex h-8 w-8 items-center justify-center rounded-lg border border-rose-200 bg-rose-50/70 text-rose-600 transition hover:bg-rose-100 disabled:cursor-not-allowed disabled:opacity-45"
                              >
                                {busyJobIds.has(job.id) ? (
                                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                ) : (
                                  <Square className="h-3 w-3" />
                                )}
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={busyJobIds.has(job.id)}
                              onClick={() => void handleDelete(job)}
                              className="flex h-8 w-8 items-center justify-center rounded-lg border border-slate-200 bg-surface text-slate-500 transition hover:border-rose-200 hover:bg-rose-50 hover:text-rose-600 disabled:cursor-not-allowed disabled:opacity-45"
                              title={
                                job.status === "running" || job.status === "cancelling"
                                  ? "멈춘 작업 강제 삭제"
                                  : "기록 삭제"
                              }
                              aria-label={`#${job.id} 기록 삭제`}
                            >
                              {busyJobIds.has(job.id) ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Trash2 className="h-3.5 w-3.5" />
                              )}
                            </button>
                          </div>
                        </div>
                      );
                    })()}

                    <div className="mt-3 rounded-control border border-slate-200/70 bg-slate-50/80 p-3.5">
                      <p className="text-caption font-semibold uppercase tracking-wider text-slate-400">
                        명령
                      </p>
                      <p className="mt-1 whitespace-pre-wrap break-words text-sm leading-relaxed text-slate-900">
                        {job.prompt}
                      </p>
                    </div>

                    {job.error_text && (
                      <div className="mt-3 break-words rounded-control border border-rose-200 bg-rose-50 p-3 text-xs text-rose-700">
                        {job.error_text}
                      </div>
                    )}

                    {job.output_markdown && (
                      <div className="mt-4">
                        <div className="mb-2 flex items-center justify-between gap-2">
                          <p className="text-caption font-semibold uppercase tracking-wider text-slate-400">
                            응답
                          </p>
                          <div className="flex items-center gap-1.5">
                            {job.output_markdown.length > 600 && (
                              <button
                                type="button"
                                onClick={() => toggleCollapseJob(job.id)}
                                className="inline-flex h-7 items-center gap-1 rounded-lg border border-slate-200 bg-surface px-2 text-2xs font-medium text-slate-600 transition hover:border-slate-300 hover:bg-slate-50"
                              >
                                {collapsedJobIds.has(job.id) ? (
                                  <>
                                    <ChevronDown className="h-3 w-3" /> 펼치기
                                  </>
                                ) : (
                                  <>
                                    <ChevronUp className="h-3 w-3" /> 접기
                                  </>
                                )}
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => void handleCopyOutput(job)}
                              className="inline-flex h-7 items-center gap-1 rounded-lg border border-slate-200 bg-surface px-2 text-2xs font-medium text-slate-600 transition hover:border-slate-300 hover:bg-slate-50"
                            >
                              {copiedJobId === job.id ? (
                                <Check className="h-3 w-3 text-emerald-600" />
                              ) : (
                                <Copy className="h-3 w-3" />
                              )}
                              {copiedJobId === job.id ? "복사됨" : "응답 복사"}
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                const blob = new Blob([job.output_markdown || ""], { type: "text/markdown;charset=utf-8" });
                                const url = URL.createObjectURL(blob);
                                const a = document.createElement("a");
                                a.href = url;
                                a.download = `agy-job-${job.id}.md`;
                                a.click();
                                URL.revokeObjectURL(url);
                              }}
                              className="inline-flex h-7 items-center gap-1 rounded-lg border border-slate-200 bg-surface px-2 text-2xs font-medium text-slate-600 transition hover:border-slate-300 hover:bg-slate-50"
                            >
                              .md 저장
                            </button>
                          </div>
                        </div>
                        {collapsedJobIds.has(job.id) ? (
                          <button
                            type="button"
                            onClick={() => toggleCollapseJob(job.id)}
                            className="w-full rounded-control border border-dashed border-slate-200 bg-slate-50/70 px-3 py-2 text-left text-xs text-slate-500 hover:border-slate-300 hover:text-slate-800"
                          >
                            {job.output_markdown.slice(0, 140).replace(/\s+/g, " ")}... (클릭하여 펼치기)
                          </button>
                        ) : (
                        <RichBody
                          body={job.output_markdown}
                          format="markdown"
                          onOpenFile={(f) => {
                            const matchedAtt = job.attachments.find(
                              (att) => att.name.toLowerCase() === f.name.toLowerCase()
                            );
                            if (matchedAtt) {
                              setPreviewFile({
                                name: matchedAtt.name,
                                url: matchedAtt.url,
                                mime_type: matchedAtt.mime_type,
                              });
                            } else {
                              setPreviewFile(f);
                            }
                          }}
                        />
                        )}
                      </div>
                    )}

                    {job.attachments.length > 0 && (
                      <div className="mt-4 border-t border-slate-100 pt-3">
                        <p className="mb-2 text-caption font-medium text-slate-500">
                          첨부 / 생성 아티팩트 ({job.attachments.length})
                        </p>
                        <div className="grid gap-2 sm:grid-cols-2">
                          {job.attachments.map((att, idx) => {
                            const isImg = att.mime_type?.startsWith("image/");
                            return (
                              <button
                                type="button"
                                key={`${att.url}-${idx}`}
                                onClick={() =>
                                  setPreviewFile({
                                    name: att.name,
                                    url: att.url,
                                    mime_type: att.mime_type,
                                  })
                                }
                                className="flex flex-col gap-1.5 rounded-control border border-slate-200/90 bg-slate-50/70 p-2.5 text-left text-xs text-slate-800 transition hover:border-slate-300 hover:bg-slate-50"
                              >
                                {isImg && (
                                  <img
                                    src={att.url}
                                    alt={att.name}
                                    loading="lazy"
                                    decoding="async"
                                    className="max-h-44 w-full rounded-lg object-cover"
                                  />
                                )}
                                <span className="truncate font-medium">{att.name}</span>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </Card>
                  </div>
                ))}
              </div>
              {visibleJobs.length > 1 && (
                <div className="flex flex-col items-center gap-1.5 pt-1 md:hidden">
                  {visibleJobs.length <= 7 && (
                    <div className="flex items-center gap-1.5">
                      {visibleJobs.map((j, idx) => (
                        <button
                          key={j.id}
                          type="button"
                          onClick={() => scrollToMobileSlide(idx)}
                          aria-label={`${idx + 1}번째 실행 결과로 이동`}
                          className={`h-1.5 rounded-full transition-all ${
                            idx === Math.min(mobileSlideIdx, visibleJobs.length - 1)
                              ? "w-5 bg-slate-900"
                              : "w-1.5 bg-slate-300"
                          }`}
                        />
                      ))}
                    </div>
                  )}
                  <p className="text-center text-2xs text-slate-500">
                    좌우 스와이프 ({Math.min(mobileSlideIdx + 1, visibleJobs.length)} / {visibleJobs.length})
                  </p>
                </div>
              )}
              </>
            )}
          </div>
        </div>

        {/* Target Agy Workers: Compact sticky right panel on lg+ with independent scroll */}
        <Card
          as="aside"
          className="hidden min-w-0 lg:sticky lg:top-4 lg:col-span-4 lg:block lg:max-h-[calc(100dvh-5.5rem)] lg:overflow-y-auto"
        >
          <CardHeader
            title="워커 선택"
            subtitle="명령을 전달할 대상"
          />

          <div className="divide-y divide-slate-100">
            <button
              type="button"
              onClick={() => setTargetWorker("any")}
              className={`flex w-full items-center justify-between gap-2 border-l-[3px] px-3.5 py-2.5 text-left transition ${
                targetWorker === "any"
                  ? "border-l-slate-900 bg-slate-100/80"
                  : "border-l-transparent hover:bg-slate-50/80"
              }`}
            >
              <div className="flex min-w-0 items-center gap-2.5">
                <div
                  className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border ${
                    targetWorker === "any"
                      ? "border-slate-900 bg-slate-900 text-white"
                      : "border-slate-200 bg-surface text-slate-600"
                  }`}
                >
                  <Cpu className="h-3.5 w-3.5" />
                </div>
                <div className="min-w-0">
                  <p className="truncate text-xs font-semibold text-slate-900">
                    자동 (빈 Agy)
                  </p>
                  <p className="truncate text-2xs text-slate-500">
                    대기 중인 워커 자동 수락
                  </p>
                </div>
              </div>
              <span
                className={`rounded-badge px-2 py-0.5 text-2xs font-medium ring-1 ${
                  targetWorker === "any"
                    ? "bg-slate-900 text-white ring-slate-900"
                    : "bg-slate-100 text-slate-600 ring-slate-200/80"
                }`}
              >
                {targetWorker === "any" ? "선택됨" : "자동"}
              </span>
            </button>

            {selectableTargets.map((w) => {
              const selected = targetWorker === w.id;
              return (
                <div
                  key={w.id}
                  className={`flex items-center justify-between gap-2 border-l-[3px] px-3.5 py-2.5 transition ${
                    selected
                      ? "border-l-slate-900 bg-slate-100/80"
                      : "border-l-transparent hover:bg-slate-50/80"
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => setTargetWorker(w.id)}
                    className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                  >
                    <div
                      className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border ${
                        selected
                          ? "border-slate-900 bg-slate-900 text-white"
                          : "border-slate-200 bg-surface text-slate-600"
                      }`}
                    >
                      <Bot className="h-3.5 w-3.5" />
                    </div>
                    <div className="min-w-0">
                      <p className="truncate text-xs font-semibold text-slate-900">
                        {w.label}
                      </p>
                      <p className="truncate text-2xs text-slate-500" title={w.model || w.sub}>
                        {w.model ? formatModelDisplay(w.model) : w.sub}
                      </p>
                      {(usageByWorker.get(w.id)?.gemini5h !== undefined ||
                        usageByWorker.get(w.id)?.claude5h !== undefined) && (
                        <div className="mt-1 flex flex-wrap items-center gap-1">
                          {usageByWorker.get(w.id)?.gemini5h !== undefined && (
                            <span
                              title="Gemini 5시간 잔여 쿼터"
                              className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums ring-1 ${quotaToneClass(
                                usageByWorker.get(w.id)?.gemini5h ?? 100
                              )}`}
                            >
                              G {usageByWorker.get(w.id)?.gemini5h}%
                            </span>
                          )}
                          {usageByWorker.get(w.id)?.claude5h !== undefined && (
                            <span
                              title="Claude·GPT 5시간 잔여 쿼터"
                              className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums ring-1 ${quotaToneClass(
                                usageByWorker.get(w.id)?.claude5h ?? 100
                              )}`}
                            >
                              C {usageByWorker.get(w.id)?.claude5h}%
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                  </button>

                  <div className="flex shrink-0 items-center gap-1.5">
                    {w.activeJobs > 0 && (
                      <Badge tone="info" className="px-1.5 font-mono text-2xs font-semibold tabular-nums">
                        {w.activeJobs}
                      </Badge>
                    )}
                    <Badge
                      tone={w.online ? "success" : "neutral"}
                      shape="pill"
                      dot
                      pulseDot={w.online}
                    >
                      {w.online ? "온라인" : "오프라인"}
                    </Badge>
                    {w.registered && (
                      <button
                        type="button"
                        onClick={() => {
                          setEditingWorker({
                            id: w.id,
                            label: w.label,
                            availableModels: w.availableModels,
                          });
                          setEditingWorkerName(w.label);
                          setEditingModel(w.model);
                        }}
                        className="flex h-7 w-7 items-center justify-center rounded-lg text-slate-400 transition hover:bg-slate-100 hover:text-slate-700"
                        title="워커 모델 설정"
                        aria-label={`${w.label} 모델 설정`}
                      >
                        <SlidersHorizontal className="h-3.5 w-3.5" />
                      </button>
                    )}
                    {w.registered && !w.online && (
                      <button
                        type="button"
                        disabled={deletingWorkerIds.has(w.id)}
                        onClick={() => void handleDeleteWorker(w.id)}
                        className="flex h-7 w-7 items-center justify-center rounded-lg text-slate-400 transition hover:bg-rose-50 hover:text-rose-600 disabled:cursor-not-allowed disabled:opacity-45"
                        title="오프라인 워커 제거"
                      >
                        {deletingWorkerIds.has(w.id) ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <X className="h-3.5 w-3.5" />
                        )}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {delegateTargets.length > 0 && (
            <>
              <div className="border-t border-slate-200/80 px-4 py-2.5">
                <p className="text-xs font-semibold text-slate-900">연결된 외부 에이전트 (위임)</p>
                <p className="text-2xs text-slate-500">오피스에 배치된 에이전트에 직접 일 시키기</p>
              </div>
              <div className="divide-y divide-slate-100">
                {delegateTargets.map((ext) => {
                  const extKey = `ext:${ext.agent_id}`;
                  const selected = targetWorker === extKey;
                  return (
                    <button
                      key={extKey}
                      type="button"
                      onClick={() => setTargetWorker(extKey)}
                      className={`flex w-full items-center justify-between gap-2 border-l-[3px] px-3.5 py-2.5 text-left transition ${
                        selected
                          ? "border-l-teal-600 bg-teal-50/70"
                          : "border-l-transparent hover:bg-slate-50/80"
                      }`}
                    >
                      <div className="min-w-0">
                        <p className="truncate text-xs font-semibold text-slate-900">{ext.name}</p>
                        <p className="truncate text-2xs text-slate-500">
                          {ext.role} · {ext.mode_label}
                        </p>
                      </div>
                      <span
                        className={`shrink-0 rounded-badge px-2 py-0.5 text-2xs font-medium ring-1 ${
                          selected
                            ? "bg-teal-700 text-white ring-teal-700"
                            : "bg-teal-50 text-teal-700 ring-teal-200/80"
                        }`}
                      >
                        {ext.conn_type}
                      </span>
                    </button>
                  );
                })}
              </div>
            </>
          )}

          {recentDelegations.length > 0 && (
            <div className="border-t border-slate-200/80 px-4 py-3">
              <p className="mb-2 text-2xs font-semibold uppercase tracking-wider text-slate-400">
                최근 외부 위임 ({recentDelegations.length})
              </p>
              <div className="space-y-1.5">
                {recentDelegations.slice(0, 4).map((item) => (
                  <div
                    key={`${item.kind}-${item.id}`}
                    className="flex items-center justify-between gap-2 rounded-lg bg-slate-50 px-2.5 py-1.5 text-2xs"
                  >
                    <span className="truncate font-medium text-slate-700" title={item.title}>
                      {item.agent_name} · {item.title}
                    </span>
                    <span className="shrink-0 font-mono text-[10px] text-slate-500">{item.state}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </Card>
      </div>

      <FilePreviewModal
        file={previewFile}
        onClose={() => setPreviewFile(null)}
        onNotify={onNotify}
      />

      {/* Mobile Job Filter Popup Modal */}
      <Modal
        open={showJobFilterModal}
        title="실행 내역 필터"
        onClose={() => setShowJobFilterModal(false)}
        maxWidth="sm"
      >
        <div className="space-y-4">
          <div>
            <p className="mb-1.5 text-xs font-semibold text-slate-700">검색</p>
            <input
              type="text"
              value={jobSearch}
              onChange={(e) => setJobSearch(e.target.value)}
              placeholder="지시 내용 또는 응답 키워드 검색..."
              className="w-full rounded-xl border border-slate-200 px-3 py-2 text-[16px] outline-none focus:border-slate-400 md:text-xs"
            />
          </div>
          <div>
            <p className="mb-2 text-xs font-semibold text-slate-700">워커</p>
            <div className="flex flex-wrap gap-1.5">
              {[
                { id: "all", label: "전체" },
                ...selectableTargets.map((w) => ({ id: w.id, label: w.label })),
              ].map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setFilterWorker(opt.id)}
                  className={`rounded-full px-3 py-1.5 text-xs font-medium transition ${
                    filterWorker === opt.id
                      ? "bg-slate-900 text-white shadow-sm"
                      : "border border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div>
            <p className="mb-2 text-xs font-semibold text-slate-700">상태</p>
            <div className="flex flex-wrap gap-1.5">
              {(
                [
                  { value: "all", label: "모두" },
                  { value: "active", label: "진행 중" },
                  { value: "done", label: "완료" },
                  { value: "failed", label: "실패·취소" },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setStatusFilter(opt.value)}
                  className={`rounded-full px-3 py-1.5 text-xs font-medium transition ${
                    statusFilter === opt.value
                      ? "bg-slate-900 text-white shadow-sm"
                      : "border border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          {failedOrCancelledCount > 0 && (
            <div className="border-t border-slate-100 pt-3">
              <Button
                variant="danger"
                size="sm"
                loading={cleaningFailed}
                onClick={() => {
                  setShowJobFilterModal(false);
                  void handleCleanupFailedJobs();
                }}
                className="w-full"
              >
                {!cleaningFailed && <Trash2 className="h-3.5 w-3.5" />}
                실패·취소 비우기 ({failedOrCancelledCount})
              </Button>
            </div>
          )}

          <div className="flex justify-end gap-2 pt-1">
            {hasJobFilter && (
              <Button
                variant="secondary"
                onClick={() => {
                  setFilterWorker("all");
                  setStatusFilter("all");
                }}
              >
                초기화
              </Button>
            )}
            <Button variant="primary" onClick={() => setShowJobFilterModal(false)}>
              적용
            </Button>
          </div>
        </div>
      </Modal>

      {/* Per-Worker Name & Model Configuration Modal */}
      <Modal
        open={editingWorker !== null}
        title={editingWorker ? `${editingWorkerName.trim() || editingWorker.label} 설정` : "워커 설정"}
        titleExtra={
          editingWorker ? (
            <button
              type="button"
              onClick={() => setEditingWorkerNameOpen((v) => !v)}
              aria-label="워커 이름 변경"
              title="워커 이름 변경"
              className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border transition ${
                editingWorkerNameOpen
                  ? "border-slate-900 bg-slate-900 text-white"
                  : "border-slate-200 bg-slate-50 text-slate-500 hover:bg-slate-100 hover:text-slate-800"
              }`}
            >
              <Pencil className="h-3.5 w-3.5" />
            </button>
          ) : null
        }
        onClose={() => setEditingWorker(null)}
        disableClose={savingWorkerModel}
        maxWidth="sm"
      >
        <form onSubmit={(e) => void handleSaveWorkerModel(e)} className="space-y-4">
          {editingWorkerNameOpen && (
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700">
                워커 이름
              </label>
              <input
                type="text"
                required
                autoFocus
                maxLength={80}
                value={editingWorkerName}
                onChange={(e) => setEditingWorkerName(e.target.value)}
                placeholder="예: Agy 1번 (빠른 요약)"
                className="ui-input h-10 w-full px-3 text-[16px] sm:text-xs"
              />
            </div>
          )}

          {(() => {
            const liveSlugs = Array.from(
              new Set([
                ...(editingWorker?.availableModels ?? []),
                ...workers.flatMap((w) => w.available_models ?? []),
                ...recentModels,
              ])
            );
            const allSlugs = liveSlugs.length > 0 ? liveSlugs : DEFAULT_MODEL_SLUGS;
            const catalog = buildModelCatalog(allSlugs);
            const trimmedModel = editingModel.trim();
            const currentMeta = trimmedModel ? parseModelMeta(trimmedModel) : null;
            const activeFamilyGroup =
              selectedFamilyTab === "default"
                ? null
                : catalog.find((g) => g.family === selectedFamilyTab) ?? catalog[0] ?? null;
            const activeModelGroup = activeFamilyGroup
              ? activeFamilyGroup.models.find(
                  (m) => currentMeta && currentMeta.family === activeFamilyGroup.family && m.modelName === currentMeta.modelName
                ) ?? activeFamilyGroup.models[0] ?? null
              : null;
            const hasEfforts = Boolean(
              activeModelGroup &&
                (activeModelGroup.variants.length > 1 || activeModelGroup.variants[0]?.effort !== null)
            );

            const pickModelGroup = (familyGroup: typeof activeFamilyGroup, modelName: string) => {
              if (!familyGroup) return;
              const mg = familyGroup.models.find((m) => m.modelName === modelName);
              if (!mg || mg.variants.length === 0) return;
              if (mg.variants.length === 1) {
                setEditingModel(mg.variants[0].slug);
                return;
              }
              const preferredEffort = currentMeta?.effort;
              const matched =
                (preferredEffort && mg.variants.find((v) => v.effort === preferredEffort)) ||
                mg.variants.find((v) => v.effort === "high") ||
                mg.variants[mg.variants.length - 1];
              setEditingModel(matched.slug);
            };

            return (
              <div className="space-y-3">
                {/* Currently Selected Summary */}
                <div className="flex items-center justify-between gap-2">
                  <label className="text-xs font-medium text-slate-700">모델 선택</label>
                  <span
                    className="max-w-[210px] truncate rounded-md bg-slate-100 px-2 py-0.5 text-xs font-semibold text-slate-800"
                    title={trimmedModel || "기본값 (CLI 설정)"}
                  >
                    {formatModelDisplay(trimmedModel)}
                  </span>
                </div>

                {/* Step 1: Major Family Tabs */}
                <div className="grid grid-cols-4 gap-1 rounded-xl bg-slate-100/90 p-1">
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedFamilyTab("default");
                      setEditingModel("");
                    }}
                    className={`rounded-lg px-2 py-2 text-xs font-medium transition ${
                      selectedFamilyTab === "default"
                        ? "bg-white font-semibold text-slate-900 shadow-sm"
                        : "text-slate-600 hover:text-slate-900"
                    }`}
                  >
                    기본값
                  </button>
                  {catalog.slice(0, 3).map((group) => {
                    const active = selectedFamilyTab === group.family;
                    return (
                      <button
                        key={group.family}
                        type="button"
                        onClick={() => {
                          setSelectedFamilyTab(group.family);
                          if (!currentMeta || currentMeta.family !== group.family) {
                            const firstModel = group.models[0];
                            if (firstModel) pickModelGroup(group, firstModel.modelName);
                          }
                        }}
                        className={`truncate rounded-lg px-1.5 py-2 text-xs font-medium transition ${
                          active
                            ? "bg-white font-semibold text-slate-900 shadow-sm"
                            : "text-slate-600 hover:text-slate-900"
                        }`}
                      >
                        {group.family}
                      </button>
                    );
                  })}
                </div>

                {/* Step 2: Model Name Buttons */}
                {activeFamilyGroup && (
                  <div className="space-y-2.5 rounded-xl border border-slate-200/80 bg-white p-3">
                    <div>
                      <p className="mb-1.5 text-[11px] font-medium text-slate-500">
                        {activeFamilyGroup.family} 모델
                      </p>
                      <div
                        className={`grid gap-1.5 ${
                          activeFamilyGroup.models.length === 2
                            ? "grid-cols-2"
                            : "grid-cols-3"
                        }`}
                      >
                        {activeFamilyGroup.models.map((mg) => {
                          const isSelected = activeModelGroup?.modelName === mg.modelName;
                          return (
                            <button
                              key={mg.modelName}
                              type="button"
                              onClick={() => pickModelGroup(activeFamilyGroup, mg.modelName)}
                              className={`flex h-9 items-center justify-center rounded-lg border px-2 text-xs font-semibold transition ${
                                isSelected
                                  ? "border-slate-900 bg-slate-900 text-white shadow-sm"
                                  : "border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100"
                              }`}
                            >
                              {mg.modelName}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    {/* Step 3: Effort Level (Low -> Medium -> High -> XHigh) */}
                    {hasEfforts && activeModelGroup && (
                      <div className="border-t border-slate-100 pt-2.5">
                        <div className="mb-1.5 flex items-center justify-between">
                          <span className="text-[11px] font-medium text-slate-500">
                            Effort (추론 강도)
                          </span>
                          <span className="text-[10px] text-slate-400">
                            낮음 → 최고 (XHigh)
                          </span>
                        </div>
                        <div
                          className={`grid gap-1.5 ${
                            activeModelGroup.variants.length >= 4
                              ? "grid-cols-4"
                              : activeModelGroup.variants.length === 3
                              ? "grid-cols-3"
                              : "grid-cols-2"
                          }`}
                        >
                          {activeModelGroup.variants.map((v) => {
                            const active = trimmedModel === v.slug;
                            const isXHigh = v.effort === "xhigh";
                            return (
                              <button
                                key={v.slug}
                                type="button"
                                onClick={() => setEditingModel(v.slug)}
                                className={`flex h-9 items-center justify-center gap-1 rounded-lg border px-2 text-xs font-semibold transition ${
                                  active
                                    ? isXHigh
                                      ? "border-violet-600 bg-violet-600 text-white shadow-sm"
                                      : "border-slate-900 bg-slate-900 text-white shadow-sm"
                                    : isXHigh
                                    ? "border-violet-200 bg-violet-50/70 text-violet-700 hover:bg-violet-100/70"
                                    : "border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100"
                                }`}
                              >
                                {v.effortLabel ?? v.modelName}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* Collapsible Direct Slug Input for Power Users */}
                <div className="flex items-center justify-between pt-0.5">
                  <span className="truncate font-mono text-[10px] text-slate-400">
                    {trimmedModel ? `ID: ${trimmedModel}` : "CLI 기본 모델 사용"}
                  </span>
                  <button
                    type="button"
                    onClick={() => setShowCustomModelInput((v) => !v)}
                    className="shrink-0 text-[11px] font-medium text-slate-500 underline-offset-2 hover:text-slate-800 hover:underline"
                  >
                    {showCustomModelInput ? "직접 입력 닫기" : "ID 직접 입력"}
                  </button>
                </div>

                {showCustomModelInput && (
                  <input
                    type="text"
                    value={editingModel}
                    onChange={(e) => {
                      const val = e.target.value;
                      setEditingModel(val);
                      setSelectedFamilyTab(val.trim() ? parseModelMeta(val.trim()).family : "default");
                    }}
                    placeholder="agy models 에서 확인한 모델 ID 입력"
                    className="ui-input h-10 w-full px-3 font-mono text-[16px] sm:text-xs"
                  />
                )}
              </div>
            );
          })()}

          {/* Model Quota / Usage Summary Card */}
          <div className="rounded-xl border border-slate-200/90 bg-slate-50/75 p-3.5">
            <div className="flex items-center justify-between gap-2 border-b border-slate-200/80 pb-2">
              <div className="flex items-center gap-1.5">
                <span className="text-xs font-semibold text-slate-700">모델별 잔여 한도</span>
                {workerUsage && (
                  <span className="rounded bg-slate-200/70 px-1.5 py-0.5 text-[10px] font-medium text-slate-600">
                    {workerUsage.source === "cli" ? "실시간" : "실행 집계"}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-1.5">
                <span className="text-xs font-medium text-slate-500">리셋 일정</span>
                {editingWorker && (
                  <button
                    type="button"
                    disabled={usageLoading}
                    onClick={() => void fetchWorkerUsage(editingWorker.id)}
                    aria-label="사용량 새로고침"
                    title="사용량 새로고침"
                    className="flex h-6 w-6 items-center justify-center rounded-md text-slate-400 transition hover:bg-slate-200/70 hover:text-slate-700 disabled:opacity-45"
                  >
                    <RotateCcw className={`h-3 w-3 ${usageLoading ? "animate-spin" : ""}`} />
                  </button>
                )}
              </div>
            </div>

            {usageLoading && !workerUsage ? (
              <div className="flex items-center justify-center gap-2 py-6 text-xs text-slate-500">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                사용량 조회 중...
              </div>
            ) : usageError ? (
              <p className="py-3 text-xs text-rose-600">{usageError}</p>
            ) : workerUsage && workerUsage.buckets.length > 0 ? (
              <>
                <div className="divide-y divide-dashed divide-slate-200/90">
                  {workerUsage.buckets.map((b) => {
                    const pct = Math.max(0, Math.min(100, b.remaining_pct));
                    const resetInfo = formatResetCountdown(b.reset_at, nowMs);
                    const barColor =
                      pct >= 50
                        ? "bg-emerald-500"
                        : pct >= 20
                        ? "bg-amber-500"
                        : "bg-rose-500";
                    const pctTextColor =
                      pct >= 50
                        ? "text-emerald-600"
                        : pct >= 20
                        ? "text-amber-600"
                        : "text-rose-600";
                    return (
                      <div
                        key={`${b.group}-${b.window}`}
                        className="flex items-center justify-between gap-2 py-2.5 first:pt-2.5 last:pb-1"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <ModelGroupIcon group={b.group} className="h-3.5 w-3.5 shrink-0" />
                            <span className="truncate text-xs font-bold text-slate-800">
                              {b.group}
                            </span>
                            <span className="shrink-0 rounded bg-slate-200/80 px-1.5 py-0.5 text-[10px] font-medium text-slate-600">
                              {b.window}
                            </span>
                          </div>
                          <div className="mt-1.5 flex items-center gap-2">
                            <div className="h-1.5 w-20 overflow-hidden rounded-full bg-slate-200/90 sm:w-24">
                              <div
                                className={`h-full rounded-full transition-all ${barColor}`}
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                            <span className={`font-mono text-xs font-bold tabular-nums ${pctTextColor}`}>
                              {Number.isInteger(pct) ? `${pct}%` : `${pct.toFixed(2)}%`}
                            </span>
                          </div>
                        </div>
                        <div className="shrink-0 text-right">
                          {resetInfo ? (
                            <>
                              <p className="text-xs font-semibold text-slate-800">
                                {resetInfo.relative}
                              </p>
                              <p className="font-mono text-[10px] tabular-nums text-slate-500">
                                {resetInfo.exact}
                              </p>
                            </>
                          ) : (
                            <p className="text-xs font-medium text-slate-400">미사용</p>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
                {workerUsage.source === "jobs" && (
                  <p className="mt-2 border-t border-slate-200/70 pt-2 text-[10px] text-slate-400">
                    실제 <code className="font-mono">agy usage</code> 한도를 보려면 워커(<code className="font-mono">agy_bridge.py</code>)를 최신 버전으로 재시작하세요.
                  </p>
                )}
              </>
            ) : (
              <p className="py-4 text-center text-xs text-slate-400">표시할 사용량 데이터가 없습니다.</p>
            )}
          </div>

          <div className="flex justify-end gap-2">
            <Button
              variant="secondary"
              disabled={savingWorkerModel}
              onClick={() => setEditingWorker(null)}
            >
              취소
            </Button>
            <Button
              type="submit"
              variant="primary"
              loading={savingWorkerModel}
              disabled={!editingWorkerName.trim()}
            >
              저장
            </Button>
          </div>
        </form>
      </Modal>
      <HostOpsModal
        open={showHostOpsModal}
        onClose={() => setShowHostOpsModal(false)}
        onNotify={onNotify}
      />
    </div>
  );
}
