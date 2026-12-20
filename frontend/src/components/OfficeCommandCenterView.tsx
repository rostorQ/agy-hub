import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertOctagon,
  Bot,
  CheckCircle2,
  ClipboardCheck,
  Copy,
  Database,
  Download,
  FileText,
  History,
  Inbox,
  LayoutGrid,
  ListTodo,
  Mail,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  Square,
  Trash2,
  XCircle,
} from "lucide-react";
import {
  CostTier,
  QueueStatusInfo,
  WorkOrder,
  WorkOrderDetails,
  WorkOrderStatus,
  WorkflowTemplate,
  queueApi,
} from "../lib/queueApi";
import {
  OfficeAgent,
  OfficeApprovalItem,
  OfficeArtifact,
  OfficeArtifactVersion,
  OfficeConnType,
  OfficeEdge,
  OfficeGuardrailsStatus,
  OfficeTask,
  OfficeTaskEvent,
  OfficeTaskState,
  officeApi,
} from "../lib/officeApi";
import {
  CONN_TYPES,
  EXTERNAL_PRESETS,
  ROLE_TEMPLATES,
} from "../lib/officePresets";
import { confirmAction } from "../lib/confirm";
import { AgentLogo } from "./office/AgentLogo";
import { DbBridgeView } from "./office/DbBridgeView";
import { EmailBridgeView } from "./office/EmailBridgeView";
import { OfficeCanvas } from "./office/OfficeCanvas";
import { RichBody } from "./RichBody";
import { Modal } from "./ui/Modal";

interface OfficeCommandCenterViewProps {
  refreshSignal: number;
  onPendingCountChange?: (count: number) => void;
  onNotify: (title: string, subtitle: string, variant?: "success" | "error") => void;
}

type OfficeSubTab = "office" | "tasks" | "queue" | "email_bridge" | "db_bridge" | "approvals" | "agents" | "artifacts";

const WORK_ORDER_STATUS_STYLE: Record<WorkOrderStatus, { label: string; badge: string }> = {
  pending: { label: "대기(Inbox)", badge: "bg-blue-50 text-blue-700" },
  blocked: { label: "선행 대기(DAG)", badge: "bg-slate-100 text-slate-600" },
  working: { label: "작업 중(Lease)", badge: "bg-teal-50 text-[#0D9488]" },
  review_pending: { label: "결재 대기", badge: "bg-amber-50 text-[#D97706]" },
  completed: { label: "완료", badge: "bg-emerald-50 text-emerald-700" },
  failed: { label: "실패", badge: "bg-rose-50 text-[#DC2626]" },
  dead: { label: "Dead-Letter", badge: "bg-rose-100 text-rose-800" },
  cancelled: { label: "취소됨", badge: "bg-slate-100 text-slate-500" },
};

const COST_TIER_STYLE: Record<CostTier, { label: string; badge: string }> = {
  oauth_free: { label: "OAuth 무료", badge: "bg-emerald-50 text-emerald-700 border-emerald-200" },
  standard: { label: "Standard", badge: "bg-amber-50 text-amber-700 border-amber-200" },
  premium: { label: "Premium", badge: "bg-purple-50 text-purple-700 border-purple-200" },
};

const TASK_STATE_LABELS: Record<OfficeTaskState, { label: string; badge: string }> = {
  submitted: { label: "접수됨", badge: "bg-slate-100 text-slate-700" },
  working: { label: "작업 중", badge: "bg-teal-50 text-[#0D9488]" },
  "input-required": { label: "결재 대기", badge: "bg-amber-50 text-[#D97706]" },
  completed: { label: "완료", badge: "bg-emerald-50 text-emerald-700" },
  failed: { label: "실패", badge: "bg-rose-50 text-[#DC2626]" },
  paused: { label: "일시중지", badge: "bg-slate-100 text-slate-600" },
};

const ALL_STATES: Array<"all" | OfficeTaskState> = [
  "all",
  "submitted",
  "working",
  "input-required",
  "completed",
  "failed",
  "paused",
];

const OFFICE_DRAFTS_KEY = "agy_hub_office_drafts_v1";
const VALID_SUB_TABS: OfficeSubTab[] = ["office", "tasks", "queue", "email_bridge", "db_bridge", "approvals", "agents", "artifacts"];
const SUB_TAB_ORDER: OfficeSubTab[] = ["office", "tasks", "approvals", "agents", "artifacts"];

function loadSavedOfficeDrafts(): Record<string, unknown> {
  try {
    const raw = window.sessionStorage.getItem(OFFICE_DRAFTS_KEY);
    return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function getInitialSubTab(): OfficeSubTab {
  try {
    const sub = new URL(window.location.href).searchParams.get("sub") as OfficeSubTab | null;
    if (sub && VALID_SUB_TABS.includes(sub)) return sub;
  } catch {
    // ignore
  }
  return "office";
}

function normalizeBridgeSlug(raw: string): string {
  const s = raw.trim().toLowerCase();
  if (s === "adotall") return "adot_all";
  if (s === "eumcube") return "eum_cube";
  return s || "pickle";
}

export function OfficeCommandCenterView({
  refreshSignal,
  onPendingCountChange,
  onNotify,
}: OfficeCommandCenterViewProps) {
  const savedDrafts = useMemo(() => loadSavedOfficeDrafts(), []);
  const [subTab, setSubTab] = useState<OfficeSubTab>(getInitialSubTab);
  const [agents, setAgents] = useState<OfficeAgent[]>([]);
  const [edges, setEdges] = useState<OfficeEdge[]>([]);
  const [tasks, setTasks] = useState<OfficeTask[]>([]);
  const [artifacts, setArtifacts] = useState<OfficeArtifact[]>([]);
  const [loading, setLoading] = useState(true);

  // Office canvas state
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [pendingSlotPos, setPendingSlotPos] = useState<{ x: number; y: number } | null>(null);

  // Task queue state
  const [taskTitle, setTaskTitle] = useState(() => String(savedDrafts.taskTitle ?? ""));
  const [taskPrompt, setTaskPrompt] = useState(() => String(savedDrafts.taskPrompt ?? ""));
  const [taskAgentId, setTaskAgentId] = useState<string>("");
  const [taskRequireApproval, setTaskRequireApproval] = useState(true);
  const [submittingTask, setSubmittingTask] = useState(false);
  const [stateFilter, setStateFilter] = useState<"all" | OfficeTaskState>("all");
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [taskEvents, setTaskEvents] = useState<OfficeTaskEvent[]>([]);

  // Approvals state
  const [commentsByTask, setCommentsByTask] = useState<Record<string, string>>(
    () => (savedDrafts.commentsByTask as Record<string, string>) ?? {}
  );
  const [decidingTaskId, setDecidingTaskId] = useState<string | null>(null);

  // Agents form state
  const [newAgentId, setNewAgentId] = useState("");
  const [newName, setNewName] = useState("");
  const [newRole, setNewRole] = useState(ROLE_TEMPLATES[1].role);
  const [newPresetKey, setNewPresetKey] = useState("gemini");
  const [newConnType, setNewConnType] = useState<OfficeConnType>("MCP");
  const [newEndpoint, setNewEndpoint] = useState("peer://auto");
  const [creatingAgent, setCreatingAgent] = useState(false);

  // Artifacts & Guardrails state
  const [selectedArtifactId, setSelectedArtifactId] = useState<string | null>(null);
  const [approvals, setApprovals] = useState<OfficeApprovalItem[]>([]);
  const [guardrailsStatus, setGuardrailsStatus] = useState<OfficeGuardrailsStatus | null>(null);
  const [dispatchingDirector, setDispatchingDirector] = useState(false);
  const [attachingMedia, setAttachingMedia] = useState(false);
  const [togglingKillSwitch, setTogglingKillSwitch] = useState(false);

  // Universal Work-Order Queue state
  const [workOrders, setWorkOrders] = useState<WorkOrder[]>([]);
  const [queueStatusInfo, setQueueStatusInfo] = useState<QueueStatusInfo | null>(null);
  const [qoTitle, setQoTitle] = useState(() => String(savedDrafts.qoTitle ?? ""));
  const [qoPrompt, setQoPrompt] = useState(() => String(savedDrafts.qoPrompt ?? ""));
  const [qoRoleTag, setQoRoleTag] = useState("general");
  const [qoCostTier, setQoCostTier] = useState<CostTier>("oauth_free");
  const [qoPriority, setQoPriority] = useState(5);
  const [qoDependsOn, setQoDependsOn] = useState("");
  const [qoCriteria, setQoCriteria] = useState(() => String(savedDrafts.qoCriteria ?? ""));
  const [qoRequireApproval, setQoRequireApproval] = useState(false);
  const [qoFilter, setQoFilter] = useState<"all" | WorkOrderStatus>("all");
  const [creatingOrder, setCreatingOrder] = useState(false);
  const [orderDetails, setOrderDetails] = useState<WorkOrderDetails | null>(null);
  const [loadingOrderDetails, setLoadingOrderDetails] = useState(false);
  const [requeuingOrderId, setRequeuingOrderId] = useState<string | null>(null);

  // Phase 3: Workflow templates, Artifact versions, Agent quota editor
  const [workflowTemplates, setWorkflowTemplates] = useState<WorkflowTemplate[]>([]);
  const [selectedTemplateId, setSelectedTemplateId] = useState("research_write_review");
  const [templateTopic, setTemplateTopic] = useState("");
  const [launchingTemplate, setLaunchingTemplate] = useState(false);
  const [artifactVersions, setArtifactVersions] = useState<OfficeArtifactVersion[] | null>(null);
  const [loadingVersions, setLoadingVersions] = useState(false);
  const [quotaModal, setQuotaModal] = useState<{
    agentId: string;
    agentName: string;
    maxConcurrency: number;
    dailyTokenLimit: number;
    runTokenLimit: number;
    dailyCostLimitUsd: number;
  } | null>(null);
  const [savingQuota, setSavingQuota] = useState(false);

  // DB Bridge & Redesigned Agents UI state
  const [dbBridgeSlug, setDbBridgeSlug] = useState("pickle");
  const [agentFilter, setAgentFilter] = useState<"all" | "db_bridge" | "internal" | "disabled">("all");
  const [agentSearch, setAgentSearch] = useState("");
  const [showAddAgentModal, setShowAddAgentModal] = useState(false);
  const [showQueueForm, setShowQueueForm] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const loadSeqRef = useRef(0);
  const debounceTimerRef = useRef<number | null>(null);

  // Persist active sub-tab in URL query (?tab=office&sub=...)
  useEffect(() => {
    try {
      const url = new URL(window.location.href);
      if (url.searchParams.get("sub") !== subTab) {
        url.searchParams.set("sub", subTab);
        window.history.replaceState({}, "", url.pathname + url.search);
      }
    } catch {
      // ignore
    }
  }, [subTab]);

  // Auto-save form drafts to sessionStorage so tab switches/refreshes never lose work
  useEffect(() => {
    try {
      window.sessionStorage.setItem(
        OFFICE_DRAFTS_KEY,
        JSON.stringify({
          taskTitle,
          taskPrompt,
          qoTitle,
          qoPrompt,
          qoCriteria,
          commentsByTask,
        })
      );
    } catch {
      // ignore
    }
  }, [taskTitle, taskPrompt, qoTitle, qoPrompt, qoCriteria, commentsByTask]);

  // Keep sub-tab in sync when parent deep-links (e.g. Cmd+K palette) while this view is already mounted
  useEffect(() => {
    const target = getInitialSubTab();
    setSubTab((prev) => (prev === target ? prev : target));
  }, [refreshSignal]);

  // Number-key shortcuts (1~7) to switch sub-tabs when not typing
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if ((e.target as HTMLElement | null)?.isContentEditable) return;
      const idx = Number(e.key);
      if (Number.isInteger(idx) && idx >= 1 && idx <= SUB_TAB_ORDER.length) {
        setSubTab(SUB_TAB_ORDER[idx - 1]);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const loadAll = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    try {
      const [ag, ed, tk, ar, ap, gr, qo, qs, tpls] = await Promise.all([
        officeApi.getAgents(),
        officeApi.getEdges(),
        officeApi.getTasks(),
        officeApi.getArtifacts(),
        officeApi.getApprovals("pending").catch(() => []),
        officeApi.getGuardrailsStatus().catch(() => null),
        queueApi.listOrders().catch(() => []),
        queueApi.getStatus().catch(() => null),
        queueApi.listTemplates().catch(() => []),
      ]);
      if (seq !== loadSeqRef.current) return;
      setLoadError(null);
      setAgents(ag);
      setEdges(ed);
      setTasks(tk);
      setArtifacts(ar);
      setApprovals(ap);
      setWorkOrders(qo);
      setWorkflowTemplates(tpls);
      onPendingCountChange?.(ap.length);
      if (qs) setQueueStatusInfo(qs);
      if (gr) setGuardrailsStatus(gr);
      setSelectedTaskId((prev) => prev ?? (tk[0]?.id ?? null));
      setSelectedArtifactId((prev) => prev ?? (ar[0]?.id ?? null));
      setTaskAgentId((prev) => prev || (ag.find((a) => a.enabled)?.id ?? ""));
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      setLoadError(msg);
      onNotify("오피스 데이터 로드 실패", msg, "error");
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [onNotify]);

  // Initial immediate load + 250ms debounced SSE refresh to prevent burst request races
  useEffect(() => {
    if (refreshSignal === 0) {
      void loadAll();
      return;
    }
    if (debounceTimerRef.current) {
      window.clearTimeout(debounceTimerRef.current);
    }
    debounceTimerRef.current = window.setTimeout(() => {
      void loadAll();
    }, 250);
    return () => {
      if (debounceTimerRef.current) {
        window.clearTimeout(debounceTimerRef.current);
      }
    };
  }, [loadAll, refreshSignal]);

  useEffect(() => {
    if (!selectedTaskId) {
      setTaskEvents([]);
      return;
    }
    let cancelled = false;
    officeApi
      .getTaskEvents(selectedTaskId)
      .then((evs) => {
        if (!cancelled) setTaskEvents(evs);
      })
      .catch(() => {
        if (!cancelled) setTaskEvents([]);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedTaskId, tasks]);

  const agentById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const usageByAgentId = useMemo(
    () => new Map((guardrailsStatus?.agents ?? []).map((u) => [u.agent_id, u])),
    [guardrailsStatus]
  );
  const filteredTasks = useMemo(
    () => (stateFilter === "all" ? tasks : tasks.filter((t) => t.state === stateFilter)),
    [tasks, stateFilter]
  );
  const selectedAgent = selectedAgentId ? agentById.get(selectedAgentId) ?? null : null;
  const selectedIsDb =
    !!selectedAgent &&
    (selectedAgent.conn_type === "DB브릿지" || selectedAgent.conn_type === "브릿지" || selectedAgent.conn_type === "커넥터");
  const showSkeleton = loading && agents.length === 0 && tasks.length === 0 && !loadError;
  const selectedArtifact = useMemo(
    () => artifacts.find((a) => a.id === selectedArtifactId) ?? artifacts[0] ?? null,
    [artifacts, selectedArtifactId]
  );

  // ---- Handlers ----
  const handleMoveAgent = async (id: string, posX: number, posY: number) => {
    setAgents((prev) => prev.map((a) => (a.id === id ? { ...a, pos_x: posX, pos_y: posY } : a)));
    try {
      await officeApi.patchAgent(id, { pos_x: posX, pos_y: posY });
    } catch (err) {
      onNotify("좌표 저장 실패", err instanceof Error ? err.message : String(err), "error");
      void loadAll();
    }
  };

  const handleRemoveAgent = async (id: string) => {
    const target = agentById.get(id);
    const ok = await confirmAction({
      title: "에이전트 제거",
      message: `"${target?.name ?? id}" 에이전트를 오피스 배치에서 제거할까요?`,
      confirmLabel: "제거",
      danger: true,
    });
    if (!ok) return;
    try {
      await officeApi.deleteAgent(id);
      if (selectedAgentId === id) setSelectedAgentId(null);
      await loadAll();
      onNotify("에이전트 제거됨", "오피스 배치에서 제거했습니다.");
    } catch (err) {
      onNotify("제거 실패", err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleToggleAgent = async (agent: OfficeAgent) => {
    try {
      await officeApi.patchAgent(agent.id, { enabled: !agent.enabled });
      await loadAll();
    } catch (err) {
      onNotify("상태 변경 실패", err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleUpdateEndpoint = async (agentId: string, endpoint: string) => {
    try {
      await officeApi.patchAgent(agentId, { endpoint });
      await loadAll();
      onNotify("엔드포인트 저장됨", endpoint || "(시뮬레이터 폴백)");
    } catch (err) {
      onNotify("저장 실패", err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleRenameAgentId = async (agentId: string, nextId: string) => {
    const clean = nextId.trim();
    if (!clean || clean === agentId) return;
    try {
      const updated = await officeApi.patchAgent(agentId, { new_id: clean });
      setAgents((prev) => prev.map((a) => (a.id === agentId ? updated : a)));
      setSelectedAgentId(updated.id);
      await loadAll();
      onNotify("에이전트 ID 변경됨", `${agentId} → ${updated.id}`);
    } catch (err) {
      onNotify("ID 변경 실패", err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleConnectEdge = async (sourceId: string, targetId: string) => {
    try {
      await officeApi.createEdge({ source_id: sourceId, target_id: targetId, label: "handoff", style: "dotted" });
      await loadAll();
      onNotify("핸드오프 연결됨", "점선 엣지가 저장되었습니다.");
    } catch (err) {
      onNotify("연결 실패", err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleRemoveEdge = async (edgeId: string) => {
    const ok = await confirmAction({
      title: "연결선 해제",
      message: "선택한 에이전트 간 핸드오프 연결을 해제할까요?",
      confirmLabel: "해제",
      danger: true,
    });
    if (!ok) return;
    try {
      await officeApi.deleteEdge(edgeId);
      await loadAll();
    } catch (err) {
      onNotify("연결 해제 실패", err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleCreateAgent = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = newName.trim() || `${newRole} 에이전트`;
    setCreatingAgent(true);
    try {
      const idx = agents.length;
      const posX = pendingSlotPos ? pendingSlotPos.x : 48 + (idx % 3) * 312;
      const posY = pendingSlotPos ? pendingSlotPos.y : 72 + Math.floor(idx / 3) * 184;
      const isGeminiOrCustom = newPresetKey === "gemini" || newPresetKey === "custom";
      let finalEndpoint = isGeminiOrCustom ? newEndpoint.trim() : "";
      if (newConnType === "이메일브릿지") {
        finalEndpoint = finalEndpoint
          ? finalEndpoint.startsWith("mailto:") || !finalEndpoint.includes("@")
            ? finalEndpoint
            : `mailto:${finalEndpoint}`
          : "mailto:";
      } else if (newConnType === "DB브릿지") {
        finalEndpoint = `db-bridge://${(newAgentId.trim() || newPresetKey || "external").toLowerCase()}`;
      }
      await officeApi.createAgent({
        id: newAgentId.trim() || undefined,
        name: cleanName,
        role: newRole,
        preset_key: newPresetKey,
        conn_type: newConnType,
        endpoint: finalEndpoint,
        pos_x: posX,
        pos_y: posY,
      });
      setNewAgentId("");
      setNewName("");
      setPendingSlotPos(null);
      setShowAddAgentModal(false);
      await loadAll();
      onNotify("에이전트 배치 완료", `${cleanName} (${newConnType})`);
      setSubTab("office");
    } catch (err) {
      onNotify("에이전트 추가 실패", err instanceof Error ? err.message : String(err), "error");
    } finally {
      setCreatingAgent(false);
    }
  };

  const handleCreateTask = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!taskPrompt.trim()) return;
    const cleanTitle = taskTitle.trim() || taskPrompt.trim().slice(0, 48);
    setSubmittingTask(true);
    try {
      const created = await officeApi.createTask({
        title: cleanTitle,
        prompt: taskPrompt.trim(),
        agent_id: taskAgentId || null,
        require_approval: taskRequireApproval,
      });
      setTaskTitle("");
      setTaskPrompt("");
      setSelectedTaskId(created.id);
      await loadAll();
      onNotify("작업이 접수되었습니다", cleanTitle);
    } catch (err) {
      onNotify("작업 제출 실패", err instanceof Error ? err.message : String(err), "error");
    } finally {
      setSubmittingTask(false);
    }
  };

  const handleDecision = async (
    approvalId: string,
    action: "approve" | "request_edits" | "reject"
  ) => {
    const note = (commentsByTask[approvalId] ?? "").trim();
    if (action === "request_edits" && !note) {
      onNotify("코멘트 필요", "수정 요청 시 피드백(reviewer_note)을 입력해 주세요.", "error");
      return;
    }
    setDecidingTaskId(approvalId);
    try {
      if (action === "approve") {
        await officeApi.approveItem(approvalId, note);
      } else if (action === "request_edits") {
        await officeApi.requestEditsItem(approvalId, note);
      } else {
        await officeApi.rejectItem(approvalId, note);
      }
      setCommentsByTask((prev) => ({ ...prev, [approvalId]: "" }));
      await loadAll();
      onNotify(
        action === "approve"
          ? "결재 승인 완료"
          : action === "reject"
          ? "결재 반려됨"
          : "수정 요청 전달됨",
        action === "approve"
          ? "산출물 아카이브와 /workspace/_work/office/에 저장되었습니다."
          : action === "reject"
          ? "작업이 안전하게 일시중지되었습니다."
          : "에이전트가 피드백을 반영해 재실행합니다."
      );
    } catch (err) {
      onNotify("결재 처리 실패", err instanceof Error ? err.message : String(err), "error");
    } finally {
      setDecidingTaskId(null);
    }
  };

  const handleToggleKillSwitch = async () => {
    const currentlyOn = Boolean(guardrailsStatus?.kill_switch_on);
    if (!currentlyOn) {
      const ok = await confirmAction({
        title: "긴급 정지 (Kill Switch)",
        message: "긴급 정지를 활성화할까요? 현재 실행 중인 모든 오피스 작업이 즉시 중단됩니다.",
        confirmLabel: "긴급 정지 실행",
        danger: true,
        allowAutoConfirm: false,
      });
      if (!ok) return;
    }
    setTogglingKillSwitch(true);
    try {
      const res = await officeApi.toggleKillSwitch(!currentlyOn, "operator");
      await loadAll();
      onNotify(
        res.kill_switch_on ? "긴급 정지 활성화됨" : "긴급 정지 해제됨",
        res.kill_switch_on
          ? `실행 중인 작업 ${res.cancelled_tasks}건을 즉시 중단했습니다.`
          : "새 작업 실행이 다시 허용됩니다.",
        res.kill_switch_on ? "error" : "success"
      );
    } catch (err) {
      onNotify("Kill Switch 처리 실패", err instanceof Error ? err.message : String(err), "error");
    } finally {
      setTogglingKillSwitch(false);
    }
  };

  const handleCopyArtifact = async (content: string) => {
    try {
      await navigator.clipboard.writeText(content);
      onNotify("복사 완료", "산출물 내용이 클립보드에 복사되었습니다.");
    } catch {
      onNotify("복사 실패", "브라우저 클립보드 권한을 확인해 주세요.", "error");
    }
  };

  const handleCreateWorkOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!qoTitle.trim() || !qoPrompt.trim()) return;
    setCreatingOrder(true);
    try {
      const order = await queueApi.createOrder({
        title: qoTitle.trim(),
        prompt: qoPrompt.trim(),
        role_tag: qoRoleTag,
        cost_tier: qoCostTier,
        priority: qoPriority,
        depends_on: qoDependsOn ? [qoDependsOn] : [],
        acceptance_criteria: qoCriteria.trim(),
        require_approval: qoRequireApproval,
      });
      setQoTitle("");
      setQoPrompt("");
      setQoDependsOn("");
      setQoCriteria("");
      setShowQueueForm(false);
      onNotify(
        "공용 큐 작업지시서 등록됨",
        `${order.id} · ${order.status === "blocked" ? "선행 작업 완료 대기(DAG)" : "에이전트 Claim 대기 중"}`
      );
      await loadAll();
    } catch (err) {
      onNotify("작업지시서 등록 실패", err instanceof Error ? err.message : String(err), "error");
    } finally {
      setCreatingOrder(false);
    }
  };

  const handleCancelWorkOrder = async (orderId: string) => {
    const ok = await confirmAction({
      title: "작업지시서 취소",
      message: `공용 큐 작업지시서(${orderId})를 취소할까요?`,
      confirmLabel: "취소",
      danger: true,
    });
    if (!ok) return;
    try {
      await queueApi.cancelOrder(orderId);
      onNotify("작업지시서 취소됨", orderId);
      await loadAll();
    } catch (err) {
      onNotify("취소 실패", err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleDeleteWorkOrder = async (orderId: string) => {
    const ok = await confirmAction({
      title: "작업지시서 삭제",
      message: `공용 큐 작업지시서(${orderId})와 이력을 영구 삭제할까요?`,
      confirmLabel: "삭제",
      danger: true,
    });
    if (!ok) return;
    try {
      await queueApi.deleteOrder(orderId);
      onNotify("작업지시서 삭제됨", orderId);
      await loadAll();
    } catch (err) {
      onNotify("삭제 실패", err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleDirectorDispatch = async () => {
    if (!taskPrompt.trim() || dispatchingDirector) return;
    setDispatchingDirector(true);
    try {
      const res = await officeApi.directorAutoDispatch({
        prompt: taskPrompt.trim(),
        title: taskTitle.trim(),
        require_approval: taskRequireApproval,
        auto_synthesize: true,
      });
      setTaskTitle("");
      setTaskPrompt("");
      const summary = res.steps.map((s) => `${s.agent_name}`).join(" → ");
      onNotify(
        `총괄 자동 배분 완료 (${res.steps.length}단계)`,
        `${summary} (${res.created_tasks.length}건 즉시 실행 · ${res.created_orders.length}건 DAG 등록)`
      );
      await loadAll();
    } catch (err) {
      onNotify("총괄 자동 배분 실패", err instanceof Error ? err.message : String(err), "error");
    } finally {
      setDispatchingDirector(false);
    }
  };

  const handleAttachArtifactMedia = async (artifactId: string, file: File | null) => {
    if (!file || attachingMedia) return;
    setAttachingMedia(true);
    try {
      const updated = await officeApi.attachArtifactMedia(artifactId, file);
      setArtifacts((prev) => prev.map((a) => (a.id === updated.id ? updated : a)));
      onNotify("미디어 첨부 완료", `${file.name} 파일이 산출물에 연결되었습니다.`);
    } catch (err) {
      onNotify("미디어 첨부 실패", err instanceof Error ? err.message : String(err), "error");
    } finally {
      setAttachingMedia(false);
    }
  };

  const handleDeleteTask = async (taskId: string, title: string) => {
    const ok = await confirmAction({
      title: "작업 삭제",
      message: `"${title}" 작업과 이벤트 이력을 삭제할까요?`,
      confirmLabel: "삭제",
      danger: true,
    });
    if (!ok) return;
    try {
      await officeApi.deleteTask(taskId);
      if (selectedTaskId === taskId) setSelectedTaskId(null);
      await loadAll();
      onNotify("작업 삭제됨", title);
    } catch (err) {
      onNotify("작업 삭제 실패", err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleDeleteArtifact = async (artifactId: string, title: string) => {
    const ok = await confirmAction({
      title: "산출물 삭제",
      message: `"${title}" 산출물을 삭제할까요?`,
      confirmLabel: "삭제",
      danger: true,
    });
    if (!ok) return;
    try {
      await officeApi.deleteArtifact(artifactId);
      setSelectedArtifactId(null);
      await loadAll();
      onNotify("산출물 삭제됨", title);
    } catch (err) {
      onNotify("산출물 삭제 실패", err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleOpenOrderDetails = async (orderId: string) => {
    setLoadingOrderDetails(true);
    try {
      const details = await queueApi.getOrderDetails(orderId);
      setOrderDetails(details);
    } catch (err) {
      onNotify("상세 조회 실패", err instanceof Error ? err.message : String(err), "error");
    } finally {
      setLoadingOrderDetails(false);
    }
  };

  const handleRequeueWorkOrder = async (orderId: string) => {
    setRequeuingOrderId(orderId);
    try {
      await queueApi.requeueOrder(orderId);
      onNotify("재큐잉 완료", `${orderId} 작업이 대기(pending) 상태로 복원되었습니다.`);
      await loadAll();
      if (orderDetails?.order.id === orderId) {
        const refreshed = await queueApi.getOrderDetails(orderId);
        setOrderDetails(refreshed);
      }
    } catch (err) {
      onNotify("재큐잉 실패", err instanceof Error ? err.message : String(err), "error");
    } finally {
      setRequeuingOrderId(null);
    }
  };

  const handleDownloadMarkdown = (filename: string, content: string) => {
    const blob = new Blob([content], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename.endsWith(".md") ? filename : `${filename}.md`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleCancelTask = async (taskId: string, title: string) => {
    const ok = await confirmAction({
      title: "작업 중단",
      message: `"${title}" 실행을 중단(일시정지)할까요?`,
      confirmLabel: "중단",
      danger: true,
    });
    if (!ok) return;
    try {
      await officeApi.cancelTask(taskId);
      onNotify("작업 중단됨", title);
      await loadAll();
    } catch (err) {
      onNotify("작업 중단 실패", err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleRetryTask = async (taskId: string, title: string) => {
    try {
      await officeApi.retryTask(taskId);
      onNotify("작업 재실행 시작", title);
      await loadAll();
    } catch (err) {
      onNotify("재실행 실패", err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleLaunchTemplate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!templateTopic.trim() || !selectedTemplateId || launchingTemplate) return;
    setLaunchingTemplate(true);
    try {
      const res = await queueApi.launchTemplate({
        template_id: selectedTemplateId,
        topic: templateTopic.trim(),
      });
      setTemplateTopic("");
      onNotify("DAG 워크플로우 발행됨", `${res.orders.length}단계 작업지시서가 공용 큐에 연결되었습니다.`);
      await loadAll();
    } catch (err) {
      onNotify("템플릿 발행 실패", err instanceof Error ? err.message : String(err), "error");
    } finally {
      setLaunchingTemplate(false);
    }
  };

  const handleOpenArtifactVersions = async (artifactId: string) => {
    setLoadingVersions(true);
    try {
      const vers = await officeApi.getArtifactVersions(artifactId);
      setArtifactVersions(vers);
    } catch (err) {
      onNotify("버전 조회 실패", err instanceof Error ? err.message : String(err), "error");
    } finally {
      setLoadingVersions(false);
    }
  };

  const handleRestoreVersion = async (artifactId: string, versionId: number, versionNo: number) => {
    const ok = await confirmAction({
      title: "이전 버전 복원",
      message: `v${versionNo} 내용으로 현재 산출물을 복원할까요?`,
      confirmLabel: "복원",
    });
    if (!ok) return;
    try {
      await officeApi.restoreArtifactVersion(artifactId, versionId);
      onNotify("버전 복원 완료", `v${versionNo} 내용으로 복원했습니다.`);
      setArtifactVersions(null);
      await loadAll();
    } catch (err) {
      onNotify("버전 복원 실패", err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleSaveQuota = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!quotaModal || savingQuota) return;
    setSavingQuota(true);
    try {
      await officeApi.updateAgentQuota(quotaModal.agentId, {
        max_concurrency: quotaModal.maxConcurrency,
        daily_token_limit: quotaModal.dailyTokenLimit,
        run_token_limit: quotaModal.runTokenLimit,
        daily_cost_limit_usd: quotaModal.dailyCostLimitUsd,
      });
      onNotify("한도 설정 저장됨", `${quotaModal.agentName} 쿼터가 영구 반영되었습니다.`);
      setQuotaModal(null);
      await loadAll();
    } catch (err) {
      onNotify("한도 저장 실패", err instanceof Error ? err.message : String(err), "error");
    } finally {
      setSavingQuota(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Header: Tier 1 (title + safety/refresh controls) / Tier 2 (scrollable sub-tabs) */}
      <div className="rounded-2xl border border-slate-200 bg-white shadow-sm">
        <div className="flex items-start justify-between gap-3 px-4 pt-3">
          <div className="min-w-0">
            <h1 className="text-base font-bold tracking-tight text-slate-900">
              AI Office Command Center
            </h1>
            <p className="truncate text-xs text-slate-500">
              2D 도식 오피스 · Direct Peer(agy-1/2/3) & DB브릿지(queue-db) 통합 지휘 · HITL 결재 · 산출물 관리
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => void loadAll()}
              title="새로고침"
              aria-label="새로고침"
              className="inline-flex h-8 w-8 items-center justify-center rounded-xl border border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            </button>
            <button
              type="button"
              disabled={togglingKillSwitch}
              onClick={() => void handleToggleKillSwitch()}
              title="실행 중인 모든 오피스 에이전트 작업 즉시 중단"
              className={`inline-flex h-8 items-center gap-1.5 rounded-xl px-3 text-xs font-semibold transition disabled:opacity-50 ${
                guardrailsStatus?.kill_switch_on
                  ? "bg-rose-600 text-white shadow-sm hover:bg-rose-700"
                  : "border border-rose-200 bg-rose-50 text-rose-700 hover:bg-rose-100"
              }`}
            >
              <AlertOctagon className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">
                {guardrailsStatus?.kill_switch_on ? "긴급 정지 해제" : "긴급 정지"}
              </span>
            </button>
          </div>
        </div>

        <div
          role="tablist"
          aria-label="오피스 서브메뉴"
          className="flex items-center gap-1.5 overflow-x-auto px-4 pb-3 pt-2.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {(
            [
              { id: "office", label: "오피스", icon: LayoutGrid },
              {
                id: "tasks",
                label: "작업/큐",
                icon: ListTodo,
                count:
                  tasks.filter((t) => t.state === "working").length +
                  workOrders.filter((o) => o.status === "pending" || o.status === "working" || o.status === "blocked").length,
              },
              { id: "approvals", label: "결재함", icon: ClipboardCheck, count: approvals.length, warn: true },
              { id: "agents", label: "에이전트", icon: Bot, count: agents.length },
              { id: "artifacts", label: "산출물", icon: FileText, count: artifacts.length },
            ] as const
          ).map((tab, idx) => {
            const Icon = tab.icon;
            const active =
              tab.id === "tasks"
                ? subTab === "tasks" || subTab === "queue" || subTab === "email_bridge" || subTab === "db_bridge"
                : subTab === tab.id;
            const count = "count" in tab ? tab.count : 0;
            const isWarn = "warn" in tab && tab.warn && count > 0;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                title={`${tab.label} (단축키 ${idx + 1})`}
                onClick={() => setSubTab(tab.id)}
                className={`inline-flex shrink-0 items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium transition ${
                  active
                    ? "bg-slate-900 text-white shadow-sm"
                    : "bg-slate-100/80 text-slate-700 hover:bg-slate-200/80"
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{tab.label}</span>
                {count > 0 && (
                  <span
                    className={`rounded-full px-1.5 py-0.5 font-mono text-[11px] font-semibold tabular-nums ${
                      isWarn
                        ? "bg-amber-500 text-white"
                        : active
                        ? "bg-white/20 text-white"
                        : "bg-white text-slate-700"
                    }`}
                  >
                    {count}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {(subTab === "tasks" || subTab === "queue" || subTab === "email_bridge" || subTab === "db_bridge") && (
        <div className="flex flex-wrap items-center gap-1.5 rounded-2xl border border-slate-200 bg-white px-3 py-2 shadow-sm">
          {(
            [
              { id: "tasks", label: "오피스 작업", icon: ListTodo, count: tasks.filter((t) => t.state === "working").length, tone: "blue" },
              {
                id: "queue",
                label: "공용 큐 (DAG)",
                icon: Inbox,
                count: workOrders.filter((o) => o.status === "pending" || o.status === "working" || o.status === "blocked").length,
                tone: "blue",
              },
              {
                id: "email_bridge",
                label: "이메일 브릿지",
                icon: Mail,
                count: 0,
                tone: "amber",
              },
              {
                id: "db_bridge",
                label: "DB 브릿지",
                icon: Database,
                count: workOrders.filter(
                  (o) => o.role_tag.toLowerCase() !== "general" && (o.status === "pending" || o.status === "working")
                ).length,
                tone: "blue",
              },
            ] as const
          ).map((item) => {
            const Icon = item.icon;
            const active = subTab === item.id;
            const activeCls =
              item.tone === "amber"
                ? "bg-amber-600 text-white shadow-sm"
                : "bg-[#2563EB] text-white shadow-sm";
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setSubTab(item.id)}
                className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-semibold transition ${
                  active ? activeCls : "bg-slate-100 text-slate-600 hover:bg-slate-200"
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{item.label}</span>
                {item.count > 0 && (
                  <span
                    className={`rounded-full px-1.5 py-0.5 font-mono text-[10px] ${
                      active ? "bg-white/20 text-white" : "bg-white text-slate-700"
                    }`}
                  >
                    {item.count}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}

      {loadError && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-800">
          <span className="inline-flex items-center gap-2 font-semibold">
            <ShieldAlert className="h-4 w-4 text-rose-600" />
            오피스 데이터를 불러오지 못했습니다: {loadError}
          </span>
          <button
            type="button"
            onClick={() => void loadAll()}
            className="rounded-lg bg-rose-600 px-3 py-1 text-xs font-semibold text-white hover:bg-rose-700"
          >
            다시 시도
          </button>
        </div>
      )}

      {guardrailsStatus?.kill_switch_on && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-rose-300 bg-rose-50 px-4 py-3 text-xs text-rose-800">
          <span className="inline-flex items-center gap-2 font-semibold">
            <ShieldAlert className="h-4 w-4 text-rose-600" />
            긴급 정지(Kill Switch)가 활성화되어 모든 신규 실행이 차단되었습니다. (사유: {guardrailsStatus.kill_reason || "operator"})
          </span>
          <button
            type="button"
            disabled={togglingKillSwitch}
            onClick={() => void handleToggleKillSwitch()}
            className="rounded-lg bg-rose-600 px-3 py-1 text-xs font-semibold text-white hover:bg-rose-700"
          >
            정지 해제하고 재개
          </button>
        </div>
      )}

      {showSkeleton && (
        <div className="space-y-3" aria-busy="true" aria-label="오피스 데이터 로딩 중">
          {[0, 1, 2].map((i) => (
            <div key={i} className="animate-pulse rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
              <div className="h-3 w-1/3 rounded bg-slate-200" />
              <div className="mt-3 h-3 w-2/3 rounded bg-slate-100" />
              <div className="mt-2 h-3 w-1/2 rounded bg-slate-100" />
            </div>
          ))}
        </div>
      )}

      <div className={showSkeleton ? "hidden" : "space-y-4"}>
      {/* 1) OFFICE 2D CANVAS */}
      {subTab === "office" && (
        <div className="space-y-4">
          {/* Mobile: agent list instead of fixed-width 2D canvas */}
          <div className="space-y-2 md:hidden">
            <p className="px-1 text-[11px] text-slate-500">
              모바일에서는 2D 캔버스 대신 에이전트 목록으로 표시됩니다. 카드를 눌러 선택하세요.
            </p>
            {agents.map((a) => (
              <button
                key={a.id}
                type="button"
                onClick={() => setSelectedAgentId(a.id)}
                className={`flex w-full items-center justify-between gap-2 rounded-2xl border bg-white px-3.5 py-3 text-left shadow-sm ${
                  selectedAgentId === a.id ? "border-[#2563EB] ring-2 ring-[#2563EB]/15" : "border-slate-200"
                } ${a.enabled ? "" : "opacity-60"}`}
              >
                <span className="flex min-w-0 items-center gap-2.5">
                  <AgentLogo
                    presetKey={a.preset_key}
                    connType={a.conn_type}
                    endpoint={a.endpoint}
                    name={a.name}
                    size="md"
                  />
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-semibold text-slate-900">{a.name}</span>
                    <span className="block truncate text-[11px] text-slate-500">{a.role}</span>
                  </span>
                </span>
                <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-700">
                  {a.conn_type} · {a.status}
                </span>
              </button>
            ))}
          </div>

          <div className="hidden md:block">
          <OfficeCanvas
            agents={agents}
            edges={edges}
            selectedAgentId={selectedAgentId}
            onSelectAgent={setSelectedAgentId}
            onMoveAgent={handleMoveAgent}
            onRemoveAgent={handleRemoveAgent}
            onConnectEdge={handleConnectEdge}
            onRemoveEdge={handleRemoveEdge}
            onOpenAddAgent={(x, y) => {
              setPendingSlotPos({ x, y });
              setSubTab("agents");
              setShowAddAgentModal(true);
            }}
          />
          </div>

          {selectedAgent && (
            <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm max-md:sticky max-md:bottom-[calc(4.5rem+env(safe-area-inset-bottom))] max-md:z-20 max-md:shadow-lg">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2.5">
                  <AgentLogo
                    presetKey={selectedAgent.preset_key}
                    connType={selectedAgent.conn_type}
                    endpoint={selectedAgent.endpoint}
                    name={selectedAgent.name}
                    size="lg"
                  />
                  <div>
                    <h3 className="text-sm font-semibold text-slate-900">
                      {selectedAgent.name}{" "}
                      <span className="ml-1 rounded bg-slate-100 px-1.5 py-0.5 text-xs font-normal text-slate-600">
                        {selectedAgent.role} · {selectedAgent.conn_type}
                      </span>
                    </h3>
                    <p className="mt-0.5 text-xs text-slate-500">
                      좌표 ({Math.round(selectedAgent.pos_x)}, {Math.round(selectedAgent.pos_y)}) · 상태: {selectedAgent.status}
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setTaskAgentId(selectedAgent.id);
                      setSubTab("tasks");
                    }}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[#2563EB] px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-700"
                  >
                    <Play className="h-3.5 w-3.5" /> 이 에이전트에게 지시
                  </button>
                  {selectedIsDb && (
                    <button
                      type="button"
                      onClick={() => {
                        setDbBridgeSlug(normalizeBridgeSlug(selectedAgent.preset_key || selectedAgent.id));
                        setSubTab("db_bridge");
                      }}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-blue-200 bg-blue-50 px-3 py-1.5 text-xs font-semibold text-[#2563EB] hover:bg-blue-100"
                    >
                      <Database className="h-3.5 w-3.5" /> DB 조회
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void handleToggleAgent(selectedAgent)}
                    className="rounded-xl border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                  >
                    {selectedAgent.enabled ? "비활성화" : "활성화"}
                  </button>
                </div>
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-slate-100 pt-2.5">
                <label className="text-xs font-medium text-slate-600">에이전트 ID:</label>
                <input
                  type="text"
                  defaultValue={selectedAgent.id}
                  key={`id-${selectedAgent.id}`}
                  placeholder="영문/숫자/-/_"
                  onBlur={(e) => {
                    if (e.target.value.trim() && e.target.value.trim() !== selectedAgent.id) {
                      void handleRenameAgentId(selectedAgent.id, e.target.value.trim());
                    }
                  }}
                  className="w-40 rounded-xl border border-slate-200 px-2.5 py-1 font-mono text-xs text-slate-800 focus:border-[#2563EB] focus:outline-none"
                />
                {selectedAgent.conn_type === "이메일브릿지" ? (
                  <span className="rounded-xl bg-amber-50 px-2.5 py-1 text-[11px] font-medium text-amber-900">
                    이메일 브릿지 자동 연동
                  </span>
                ) : selectedIsDb ? (
                  <span className="rounded-xl bg-blue-50 px-2.5 py-1 font-mono text-[11px] text-blue-800">
                    DB 브릿지 (@{normalizeBridgeSlug(selectedAgent.preset_key || selectedAgent.id)})
                  </span>
                ) : (
                  <>
                    <label className="ml-2 text-xs font-medium text-slate-600">실행 엔드포인트:</label>
                    <input
                      type="text"
                      defaultValue={selectedAgent.endpoint}
                      key={selectedAgent.id + selectedAgent.endpoint}
                      placeholder="peer://agy-1 | peer://auto | https://..."
                      onBlur={(e) => {
                        if (e.target.value.trim() !== selectedAgent.endpoint) {
                          void handleUpdateEndpoint(selectedAgent.id, e.target.value.trim());
                        }
                      }}
                      className="min-w-[200px] flex-1 rounded-xl border border-slate-200 px-3 py-1 font-mono text-xs text-slate-800 focus:border-[#2563EB] focus:outline-none"
                    />
                  </>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* 2) TASKS QUEUE */}
      {subTab === "tasks" && (
        <div className="space-y-4">
          <form
            onSubmit={handleCreateTask}
            className="space-y-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm"
          >
            <div className="grid gap-2 md:grid-cols-3">
              <input
                type="text"
                value={taskTitle}
                onChange={(e) => setTaskTitle(e.target.value)}
                placeholder="작업 제목 (비우면 지시 앞부분 자동 사용)"
                className="rounded-xl border border-slate-200 px-3 py-2 text-[16px] text-slate-900 focus:border-[#2563EB] focus:outline-none md:text-xs"
              />
              <select
                value={taskAgentId}
                onChange={(e) => setTaskAgentId(e.target.value)}
                className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-[16px] text-slate-900 focus:border-[#2563EB] focus:outline-none md:text-xs"
              >
                <option value="">자동 배정 (peer://auto)</option>
                {agents
                  .filter((a) => a.enabled)
                  .map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name} · {a.role} ({a.endpoint || "시뮬레이터"})
                    </option>
                  ))}
              </select>
              <label className="flex items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700">
                <input
                  type="checkbox"
                  checked={taskRequireApproval}
                  onChange={(e) => setTaskRequireApproval(e.target.checked)}
                  className="h-3.5 w-3.5 rounded border-slate-300"
                />
                HITL 결재 거치기 (input-required)
              </label>
            </div>
            <div className="flex flex-col gap-2 sm:flex-row">
              <textarea
                rows={2}
                value={taskPrompt}
                onChange={(e) => setTaskPrompt(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && taskPrompt.trim() && !submittingTask) {
                    e.preventDefault();
                    void handleCreateTask(e as unknown as React.FormEvent);
                  }
                }}
                placeholder="자연어로 작업을 지시하세요 (Ctrl+Enter 제출)"
                className="flex-1 rounded-xl border border-slate-200 px-3 py-2 text-[16px] text-slate-900 focus:border-[#2563EB] focus:outline-none md:text-xs"
              />
              <div className="flex flex-wrap gap-2 sm:flex-nowrap">
                <button
                  type="submit"
                  disabled={submittingTask || !taskPrompt.trim()}
                  className="inline-flex flex-1 shrink-0 items-center justify-center gap-1.5 rounded-xl bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50 sm:flex-none"
                >
                  <Play className="h-3.5 w-3.5" />
                  {submittingTask ? "접수 중..." : "단일 작업 제출"}
                </button>
                <button
                  type="button"
                  disabled={dispatchingDirector || !taskPrompt.trim()}
                  onClick={() => void handleDirectorDispatch()}
                  className="inline-flex flex-1 shrink-0 items-center justify-center gap-1.5 rounded-xl bg-[#2563EB] px-3.5 py-2 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50 sm:flex-none"
                  title="복합 지시(조사·예약·이미지·노래·정리)를 총괄이 담당 에이전트별로 자동 분배하고 취합합니다"
                >
                  <Sparkles className="h-3.5 w-3.5" />
                  {dispatchingDirector ? "배분 중..." : "총괄 자동 배분"}
                </button>
              </div>
            </div>
          </form>

          {/* A2A state filters */}
          <div className="flex flex-wrap items-center gap-1.5">
            {ALL_STATES.map((st) => (
              <button
                key={st}
                type="button"
                onClick={() => setStateFilter(st)}
                className={`rounded-full px-3 py-1 text-xs font-medium transition ${
                  stateFilter === st
                    ? "bg-slate-900 text-white"
                    : "border border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
                }`}
              >
                {st === "all" ? `전체 (${tasks.length})` : `${TASK_STATE_LABELS[st].label} (${st})`}
              </button>
            ))}
          </div>

          <div className="grid items-start gap-4 lg:grid-cols-3">
            {/* Task list */}
            <div className="min-w-0 space-y-2 lg:col-span-2">
              {filteredTasks.length === 0 ? (
                <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-8 text-center text-xs text-slate-500">
                  조건에 맞는 작업이 없습니다. 상단 입력바에서 새 작업을 제출해 보세요.
                </div>
              ) : (
                filteredTasks.map((t) => {
                  const ag = t.agent_id ? agentById.get(t.agent_id) : null;
                  const meta = TASK_STATE_LABELS[t.state] ?? TASK_STATE_LABELS.submitted;
                  const active = selectedTaskId === t.id;
                  return (
                    <div
                      key={t.id}
                      onClick={() => setSelectedTaskId(t.id)}
                      className={`cursor-pointer rounded-2xl border bg-white p-4 transition ${
                        active ? "border-[#2563EB] ring-2 ring-[#2563EB]/15" : "border-slate-200 hover:border-slate-300"
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${meta.badge}`}>
                              {meta.label} · {t.state}
                            </span>
                            <span className="font-mono text-[11px] text-slate-400">{t.id}</span>
                            {ag && <span className="text-xs text-slate-500">담당: {ag.name}</span>}
                          </div>
                          <h3 className="mt-1.5 text-sm font-semibold text-slate-900">{t.title}</h3>
                          <p className="mt-0.5 line-clamp-2 text-xs text-slate-600">{t.prompt}</p>
                        </div>
                        <div className="flex shrink-0 items-center gap-1" onClick={(e) => e.stopPropagation()}>
                          {(t.state === "working" || t.state === "submitted") && (
                            <button
                              type="button"
                              onClick={() => void handleCancelTask(t.id, t.title)}
                              title="작업 중단"
                              className="inline-flex items-center gap-1 rounded-lg border border-amber-200 bg-amber-50 px-2 py-1 text-[11px] font-medium text-amber-700 hover:bg-amber-100"
                            >
                              <Square className="h-3 w-3" /> 중단
                            </button>
                          )}
                          {(t.state === "failed" || t.state === "paused" || t.state === "completed") && (
                            <button
                              type="button"
                              onClick={() => void handleRetryTask(t.id, t.title)}
                              title="작업 재실행"
                              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-50"
                            >
                              <RotateCcw className="h-3 w-3" /> 재실행
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => void handleDeleteTask(t.id, t.title)}
                            title="작업 삭제"
                            className="rounded-lg p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>

                      <div className="mt-3 flex items-center gap-2">
                        <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-slate-100">
                          <div
                            className="h-full rounded-full transition-all"
                            style={{
                              width: `${t.progress}%`,
                              backgroundColor:
                                t.state === "failed"
                                  ? "#DC2626"
                                  : t.state === "input-required"
                                  ? "#D97706"
                                  : "#0D9488",
                            }}
                          />
                        </div>
                        <span className="font-mono text-[11px] tabular-nums text-slate-500">{t.progress}%</span>
                        {t.state === "input-required" && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setSubTab("approvals");
                            }}
                            className="rounded-lg bg-amber-500 px-2 py-0.5 text-[11px] font-semibold text-white hover:bg-amber-600"
                          >
                            결재하기
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            {/* Event timeline & draft preview */}
            <div className="min-w-0 space-y-4 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm lg:sticky lg:top-4 lg:max-h-[calc(100dvh-9rem)] lg:overflow-y-auto">
              {(() => {
                const selTask = tasks.find((tk) => tk.id === selectedTaskId);
                if (!selTask?.draft_output) return null;
                return (
                  <div className="border-b border-slate-100 pb-3">
                    <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                      최근 초안 / 출력 미리보기
                    </h3>
                    <div className="mt-2 max-h-48 overflow-auto rounded-xl border border-slate-100 bg-slate-50/70 p-2.5 text-xs text-slate-800">
                      <RichBody body={selTask.draft_output} format="markdown" />
                    </div>
                  </div>
                );
              })()}
              <div>
                <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                  이벤트 타임라인 {selectedTaskId ? `(${selectedTaskId})` : ""}
                </h3>
                {taskEvents.length === 0 ? (
                  <p className="mt-4 text-xs text-slate-400">작업을 선택하면 상태 전이 이력이 표시됩니다.</p>
                ) : (
                  <ol className="mt-3 space-y-3 border-l border-slate-200 pl-3">
                    {taskEvents.map((ev) => (
                      <li key={ev.id} className="relative text-xs">
                        <span className="absolute -left-[17px] top-1 h-2 w-2 rounded-full bg-[#2563EB]" />
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono text-[11px] font-semibold text-slate-700">{ev.state}</span>
                          <span className="font-mono text-[11px] text-slate-400">
                            {ev.created_at.slice(11, 19)}
                          </span>
                        </div>
                        <p className="mt-0.5 text-slate-600">{ev.message}</p>
                      </li>
                    ))}
                  </ol>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 3) APPROVALS (Spacious HITL Review Inbox) */}
      {subTab === "approvals" && (
        <div className="space-y-5">
          {approvals.length === 0 ? (
            <div className="flex min-h-[340px] flex-col items-center justify-center rounded-2xl border border-dashed border-slate-300 bg-white p-12 text-center">
              <CheckCircle2 className="h-9 w-9 text-emerald-500" />
              <p className="mt-3 text-base font-semibold text-slate-800">결재 대기 중인 항목이 없습니다</p>
              <p className="mt-1.5 max-w-md text-xs leading-relaxed text-slate-500">
                고위험 액션 또는 HITL 결재 옵션을 켠 작업(내부 Peer · 이메일/DB 브릿지 포함)이 완료되면 검수 초안이 여기에 표시됩니다.
              </p>
            </div>
          ) : (
            approvals.map((ap) => {
              const busy = decidingTaskId === ap.id;
              const isHighRisk = ap.risk_level === "high";
              return (
                <div
                  key={ap.id}
                  className={`space-y-4 rounded-2xl border bg-white p-6 shadow-sm ${
                    isHighRisk ? "border-rose-300" : "border-amber-300"
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="rounded-full bg-amber-50 px-2.5 py-0.5 text-xs font-semibold text-[#D97706]">
                          pending · 결재 대기
                        </span>
                        <span
                          className={`rounded-full px-2 py-0.5 font-mono text-[11px] font-semibold ${
                            isHighRisk ? "bg-rose-50 text-rose-700" : "bg-slate-100 text-slate-600"
                          }`}
                        >
                          risk:{ap.risk_level} · {ap.action_type}
                        </span>
                        <span className="font-mono text-[11px] text-slate-400">
                          {ap.id} / {ap.run_id}
                        </span>
                      </div>
                      <h3 className="mt-2 text-lg font-bold text-slate-900">{ap.title}</h3>
                      <p className="mt-0.5 text-xs text-slate-500">
                        담당: {ap.agent_name} {ap.agent_role ? `(${ap.agent_role})` : ""}
                      </p>
                    </div>
                  </div>

                  <div className="min-h-[260px] max-h-[62dvh] overflow-auto rounded-2xl border border-slate-200 bg-[#FAF9F5] p-5 text-sm leading-relaxed text-slate-800">
                    <RichBody body={ap.draft_output || "(초안 내용 없음)"} format="markdown" />
                  </div>

                  <div className="flex flex-col gap-3">
                    <textarea
                      rows={2}
                      value={commentsByTask[ap.id] ?? ""}
                      onChange={(e) =>
                        setCommentsByTask((prev) => ({ ...prev, [ap.id]: e.target.value }))
                      }
                      placeholder="승인 메모 또는 수정 요청 피드백을 입력하세요 (수정 요청 시 필수)"
                      className="w-full rounded-xl border border-slate-200 px-3.5 py-2.5 text-[16px] text-slate-900 focus:border-[#2563EB] focus:outline-none md:text-sm"
                    />
                    <div className="flex flex-wrap items-center justify-end gap-2">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleDecision(ap.id, "reject")}
                        className="inline-flex items-center gap-1.5 rounded-xl border border-rose-200 bg-rose-50 px-4 py-2 text-xs font-semibold text-rose-700 hover:bg-rose-100 disabled:opacity-50"
                      >
                        <XCircle className="h-4 w-4" /> 반려
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleDecision(ap.id, "request_edits")}
                        className="inline-flex items-center gap-1.5 rounded-xl border border-amber-300 bg-amber-50 px-4 py-2 text-xs font-semibold text-amber-800 hover:bg-amber-100 disabled:opacity-50"
                      >
                        <RotateCcw className="h-4 w-4" /> 수정 요청
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleDecision(ap.id, "approve")}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-[#0D9488] px-5 py-2 text-xs font-semibold text-white hover:bg-teal-700 disabled:opacity-50"
                      >
                        <CheckCircle2 className="h-4 w-4" /> 승인 (Approve)
                      </button>
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      )}

      {/* 3.4) EMAIL BRIDGE (Dedicated Settings, Sync & Draft Monitor) */}
      {subTab === "email_bridge" && (
        <EmailBridgeView
          onOpenOrderDetails={(oid) => void handleOpenOrderDetails(oid)}
          onRefresh={() => void loadAll()}
          onNotify={onNotify}
        />
      )}

      {/* 3.5) DB BRIDGE INSPECTOR (External AI DB Query & Live Queue) */}
      {subTab === "db_bridge" && (
        <DbBridgeView
          agents={agents}
          workOrders={workOrders}
          queueStatusInfo={queueStatusInfo}
          selectedSlug={dbBridgeSlug}
          onSelectSlug={setDbBridgeSlug}
          onOpenOrderDetails={(oid) => void handleOpenOrderDetails(oid)}
          onRefresh={() => void loadAll()}
          onNotify={onNotify}
        />
      )}

      {/* 4) AGENTS (Redesigned Clean Management Layout) */}
      {subTab === "agents" && (
        <div className="space-y-4">
          {/* Compact Top Summary + Filter + Search + Add CTA */}
          {(() => {
            const isDbBridgeAgent = (a: OfficeAgent) =>
              a.conn_type === "DB브릿지" || a.conn_type === "이메일브릿지" || a.conn_type === "브릿지" || a.conn_type === "커넥터";
            const activeCnt = agents.filter((a) => a.enabled).length;
            const dbCnt = agents.filter(isDbBridgeAgent).length;
            const internalCnt = agents.length - dbCnt;
            const filteredAgents = agents.filter((a) => {
              if (agentFilter === "db_bridge" && !isDbBridgeAgent(a)) return false;
              if (agentFilter === "internal" && isDbBridgeAgent(a)) return false;
              if (agentFilter === "disabled" && a.enabled) return false;
              const q = agentSearch.trim().toLowerCase();
              if (q && !`${a.name} ${a.role} ${a.preset_key} ${a.conn_type} ${a.endpoint}`.toLowerCase().includes(q)) {
                return false;
              }
              return true;
            });

            return (
              <>
                <div className="flex flex-col gap-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm md:flex-row md:items-center md:justify-between">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {(
                      [
                        { id: "all", label: `전체 ${agents.length}` },
                        { id: "db_bridge", label: `DB브릿지 ${dbCnt}` },
                        { id: "internal", label: `내부 MCP/A2A ${internalCnt}` },
                        { id: "disabled", label: `비활성 ${agents.length - activeCnt}` },
                      ] as const
                    ).map((chip) => (
                      <button
                        key={chip.id}
                        type="button"
                        onClick={() => setAgentFilter(chip.id)}
                        className={`rounded-full px-3 py-1.5 text-xs font-semibold transition ${
                          agentFilter === chip.id
                            ? "bg-slate-900 text-white"
                            : "bg-slate-100 text-slate-600 hover:bg-slate-200"
                        }`}
                      >
                        {chip.label}
                      </button>
                    ))}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <div className="relative flex-1 sm:w-56 sm:flex-none">
                      <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                      <input
                        type="text"
                        value={agentSearch}
                        onChange={(e) => setAgentSearch(e.target.value)}
                        placeholder="이름 · 역할 · 연결 검색"
                        className="w-full rounded-xl border border-slate-200 py-1.5 pl-8 pr-3 text-[16px] outline-none focus:border-[#2563EB] md:text-xs"
                      />
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setPendingSlotPos(null);
                        setShowAddAgentModal(true);
                      }}
                      className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-[#2563EB] px-3.5 py-2 text-xs font-semibold text-white shadow-sm hover:bg-blue-700"
                    >
                      <Plus className="h-3.5 w-3.5" /> 새 에이전트 추가
                    </button>
                  </div>
                </div>

                {filteredAgents.length === 0 ? (
                  <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-10 text-center text-xs text-slate-500">
                    조건에 맞는 에이전트가 없습니다. 우측 상단 <b>+ 새 에이전트 추가</b> 버튼으로 배치해 보세요.
                  </div>
                ) : (
                  <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                    {filteredAgents.map((a) => {
                      const isDb = isDbBridgeAgent(a);
                      const slug = normalizeBridgeSlug(a.preset_key || a.id);
                      const u = usageByAgentId.get(a.id);
                      const barColor =
                        !u ? "#0D9488" : u.usage_pct >= 100 ? "#DC2626" : u.usage_pct >= 80 ? "#D97706" : "#0D9488";
                      const isEmail = a.conn_type === "이메일브릿지";
                      const connBadgeStyle = isEmail
                        ? "bg-amber-50 text-amber-800 ring-1 ring-amber-200"
                        : isDb
                        ? "bg-blue-50 text-[#2563EB] ring-1 ring-blue-200"
                        : a.conn_type === "MCP"
                        ? "bg-teal-50 text-[#0D9488] ring-1 ring-teal-200"
                        : "bg-violet-50 text-violet-700 ring-1 ring-violet-200";

                      return (
                        <div
                          key={a.id}
                          className={`flex flex-col justify-between gap-3 rounded-2xl border bg-white p-4 shadow-sm transition ${
                            a.enabled ? "border-slate-200 hover:border-slate-300" : "border-slate-200/70 opacity-65"
                          }`}
                        >
                          {/* Header */}
                          <div className="flex items-start justify-between gap-2">
                            <div className="flex min-w-0 flex-1 items-start gap-2.5">
                              <AgentLogo
                                presetKey={a.preset_key}
                                connType={a.conn_type}
                                endpoint={a.endpoint}
                                name={a.name}
                                size="lg"
                                className="mt-0.5"
                              />
                              <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span
                                  className={`h-2 w-2 shrink-0 rounded-full ${
                                    !a.enabled
                                      ? "bg-slate-300"
                                      : a.status === "working"
                                      ? "bg-teal-500"
                                      : a.status === "failed"
                                      ? "bg-rose-500"
                                      : "bg-emerald-500"
                                  }`}
                                />
                                <h3 className="truncate text-sm font-bold text-slate-900">{a.name}</h3>
                                <span className={`rounded-full px-2 py-0.5 text-[11px] font-bold ${connBadgeStyle}`}>
                                  {isEmail ? "이메일브릿지" : isDb ? "DB브릿지" : a.conn_type}
                                </span>
                              </div>
                              <p className="mt-1 text-xs font-medium text-slate-600">{a.role}</p>
                              <p className="mt-0.5 truncate font-mono text-[11px] text-slate-400">
                                {isDb ? `queue-db · role_tag=@${slug}` : a.endpoint || "peer://auto"}
                              </p>
                              </div>
                            </div>

                            <div className="flex shrink-0 items-center gap-1">
                              <button
                                type="button"
                                onClick={() => void handleToggleAgent(a)}
                                className={`rounded-full px-2.5 py-1 text-[11px] font-bold transition ${
                                  a.enabled
                                    ? "bg-emerald-50 text-emerald-700 hover:bg-emerald-100"
                                    : "bg-slate-100 text-slate-500 hover:bg-slate-200"
                                }`}
                              >
                                {a.enabled ? "ON" : "OFF"}
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleRemoveAgent(a.id)}
                                className="rounded-lg p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                                title="삭제"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          </div>

                          {/* Daily Quota Bar (internal agents only; external agents show live queue count) */}
                          {!isDb && u ? (
                            <div className="space-y-1">
                              <div className="flex items-center justify-between text-[11px] text-slate-500">
                                <span>일일 한도 · 동시성 {u.max_concurrency}</span>
                                <span className="font-mono tabular-nums">
                                  {u.tokens_used.toLocaleString()} / {u.daily_token_limit.toLocaleString()} ({u.usage_pct}%)
                                </span>
                              </div>
                              <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-100">
                                <div
                                  className="h-full rounded-full transition-all"
                                  style={{ width: `${Math.min(100, u.usage_pct)}%`, backgroundColor: barColor }}
                                />
                              </div>
                            </div>
                          ) : isDb ? (
                            (() => {
                              const extOrders = workOrders.filter((o) => o.role_tag.toLowerCase() === slug);
                              const activeExt = extOrders.filter((o) => o.status === "pending" || o.status === "working").length;
                              const doneExt = extOrders.filter((o) => o.status === "completed").length;
                              return (
                                <div className="flex items-center justify-between rounded-xl bg-slate-50 px-2.5 py-1.5 text-[11px] text-slate-500">
                                  <span>{isEmail ? "이메일 브릿지 연동" : "외부 큐 연동"}</span>
                                  <span className="font-mono tabular-nums text-slate-700">
                                    진행 {activeExt} · 완료 {doneExt}
                                  </span>
                                </div>
                              );
                            })()
                          ) : null}

                          {/* Quick Action Footer */}
                          <div className="flex flex-wrap items-center justify-between gap-1.5 border-t border-slate-100 pt-2.5">
                            <span className="font-mono text-[11px] text-slate-400">상태: {a.status}</span>
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => {
                                  setTaskAgentId(a.id);
                                  setSubTab("tasks");
                                }}
                                className="inline-flex items-center gap-1 rounded-lg bg-slate-900 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-slate-800"
                              >
                                <Play className="h-3 w-3" /> 지시
                              </button>
                              {isDb && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setDbBridgeSlug(slug);
                                    setSubTab("db_bridge");
                                  }}
                                  className="inline-flex items-center gap-1 rounded-lg border border-blue-200 bg-blue-50 px-2.5 py-1 text-[11px] font-semibold text-[#2563EB] hover:bg-blue-100"
                                >
                                  <Database className="h-3 w-3" /> DB 조회
                                </button>
                              )}
                              {!isDb && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setQuotaModal({
                                      agentId: a.id,
                                      agentName: a.name,
                                      maxConcurrency: u?.max_concurrency ?? 2,
                                      dailyTokenLimit: u?.daily_token_limit ?? 200000,
                                      runTokenLimit: 40000,
                                      dailyCostLimitUsd: u?.daily_cost_limit_usd ?? 5.0,
                                    });
                                  }}
                                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-50"
                                >
                                  <SlidersHorizontal className="h-3 w-3" /> 한도
                                </button>
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </>
            );
          })()}

          {/* Add New Agent Modal (replaces bulky inline form) */}
          <Modal
            open={showAddAgentModal}
            title="새 에이전트 배치"
            titleExtra={
              pendingSlotPos ? (
                <span className="rounded-full bg-blue-50 px-2 py-0.5 font-mono text-[11px] text-[#2563EB]">
                  좌표 ({Math.round(pendingSlotPos.x)}, {Math.round(pendingSlotPos.y)})
                </span>
              ) : undefined
            }
            onClose={() => setShowAddAgentModal(false)}
            maxWidth="lg"
            disableClose={creatingAgent}
          >
            <form onSubmit={handleCreateAgent} className="space-y-4">
              {/* Step 1: Select Platform */}
              <div className="space-y-2">
                <p className="text-xs font-bold text-slate-700">1. 플랫폼 선택</p>
                <div className="space-y-2">
                  <div>
                    <span className="mb-1 block text-[11px] font-medium text-[#2563EB]">외부 플랫폼</span>
                    <div className="flex flex-wrap gap-1.5">
                      {EXTERNAL_PRESETS.filter((p) => p.connType === "DB브릿지").map((p) => (
                        <button
                          key={p.key}
                          type="button"
                          onClick={() => {
                            setNewPresetKey(p.key);
                            setNewAgentId(p.key);
                            setNewName(p.name);
                            if (newConnType !== "이메일브릿지") {
                              setNewConnType("이메일브릿지");
                            }
                            setNewEndpoint("");
                          }}
                          className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold transition ${
                            newPresetKey === p.key
                              ? "bg-[#2563EB] text-white shadow-sm"
                              : "border border-blue-200 bg-blue-50/60 text-blue-800 hover:bg-blue-100"
                          }`}
                        >
                          <AgentLogo presetKey={p.key} connType={p.connType} endpoint={p.defaultEndpoint} name={p.name} size="xs" />
                          {p.name}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div>
                    <span className="mb-1 block text-[11px] font-medium text-teal-700">내부 플랫폼 (Gemini agy · 커스텀)</span>
                    <div className="flex flex-wrap gap-1.5">
                      {EXTERNAL_PRESETS.filter((p) => p.connType !== "DB브릿지").map((p) => (
                        <button
                          key={p.key}
                          type="button"
                          onClick={() => {
                            setNewPresetKey(p.key);
                            setNewAgentId(p.key === "gemini" ? "agy-custom" : "");
                            setNewName(p.key === "custom" ? newRole : p.name);
                            setNewConnType(p.connType);
                            setNewEndpoint(p.defaultEndpoint);
                          }}
                          className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold transition ${
                            newPresetKey === p.key
                              ? "bg-slate-900 text-white shadow-sm"
                              : "border border-slate-200 bg-slate-50 text-slate-700 hover:border-slate-400"
                          }`}
                        >
                          <AgentLogo presetKey={p.key} connType={p.connType} endpoint={p.defaultEndpoint} name={p.name} size="xs" />
                          {p.name}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              </div>

              {/* Step 2: Role */}
              <div className="space-y-1.5">
                <p className="text-xs font-bold text-slate-700">2. 역할 선택</p>
                <div className="flex flex-wrap gap-1.5">
                  {ROLE_TEMPLATES.map((rt) => (
                    <button
                      key={rt.key}
                      type="button"
                      onClick={() => setNewRole(rt.role)}
                      title={rt.desc}
                      className={`rounded-lg px-2.5 py-1 text-xs transition ${
                        newRole === rt.role
                          ? "bg-slate-900 font-semibold text-white"
                          : "border border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
                      }`}
                    >
                      {rt.role}
                    </button>
                  ))}
                </div>
              </div>

              {/* Step 3: Connection Type, Agent ID, Display Name */}
              <div className="grid gap-3 sm:grid-cols-3">
                <div className="space-y-1">
                  <label className="text-[11px] font-medium text-slate-600">3. 연결 방식</label>
                  <select
                    value={newConnType}
                    onChange={(e) => setNewConnType(e.target.value as OfficeConnType)}
                    className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 focus:border-[#2563EB] focus:outline-none"
                  >
                    {CONN_TYPES.map((ct) => (
                      <option key={ct} value={ct}>
                        {ct}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="space-y-1">
                  <label className="text-[11px] font-medium text-slate-600">에이전트 ID (변경 가능)</label>
                  <input
                    type="text"
                    value={newAgentId}
                    onChange={(e) => setNewAgentId(e.target.value)}
                    placeholder="예: pickle, agy-1"
                    className="w-full rounded-xl border border-slate-200 px-3 py-2 font-mono text-[16px] text-slate-900 focus:border-[#2563EB] focus:outline-none md:text-xs"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-[11px] font-medium text-slate-600">표시 이름</label>
                  <input
                    type="text"
                    value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                    placeholder="예: 피클"
                    className="w-full rounded-xl border border-slate-200 px-3 py-2 text-[16px] text-slate-900 focus:border-[#2563EB] focus:outline-none md:text-xs"
                  />
                </div>
              </div>

              {/* Step 4: Advanced Endpoint (ONLY for Gemini agy / Custom) */}
              {(newPresetKey === "gemini" || newPresetKey === "custom") && (
                <div className="space-y-1">
                  <label className="text-[11px] font-medium text-slate-600">
                    실행 엔드포인트 (Gemini agy / 커스텀 전용)
                  </label>
                  <input
                    type="text"
                    value={newEndpoint}
                    onChange={(e) => setNewEndpoint(e.target.value)}
                    placeholder="peer://auto | peer://agy-1 | https://..."
                    className="w-full rounded-xl border border-slate-200 px-3 py-2 font-mono text-[16px] text-slate-900 focus:border-[#2563EB] focus:outline-none md:text-xs"
                  />
                </div>
              )}

              <div className="flex justify-end gap-2 border-t border-slate-100 pt-3">
                <button
                  type="button"
                  disabled={creatingAgent}
                  onClick={() => setShowAddAgentModal(false)}
                  className="rounded-xl border border-slate-200 px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
                >
                  취소
                </button>
                <button
                  type="submit"
                  disabled={creatingAgent}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
                >
                  <Plus className="h-3.5 w-3.5" />
                  {creatingAgent ? "배치 중..." : "오피스에 추가"}
                </button>
              </div>
            </form>
          </Modal>
        </div>
      )}

      {/* 5) ARTIFACTS (independent 2-pane desktop scroll + mobile view swap) */}
      {subTab === "artifacts" && (
        <div className="grid items-start gap-4 lg:grid-cols-3">
          <div className={`min-w-0 space-y-2 lg:max-h-[calc(100dvh-9rem)] lg:overflow-y-auto lg:pr-1 ${selectedArtifact ? "hidden lg:block" : "block"}`}>
            {artifacts.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-8 text-center text-xs text-slate-500">
                완료된 작업의 산출물이 여기에 아카이브됩니다.
              </div>
            ) : (
              artifacts.map((art) => {
                const ag = art.agent_id ? agentById.get(art.agent_id) : null;
                const active = selectedArtifact?.id === art.id;
                return (
                  <button
                    key={art.id}
                    type="button"
                    onClick={() => setSelectedArtifactId(art.id)}
                    className={`w-full rounded-2xl border bg-white p-3.5 text-left transition ${
                      active ? "border-[#2563EB] ring-2 ring-[#2563EB]/15" : "border-slate-200 hover:border-slate-300"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-sm font-semibold text-slate-900">{art.title}</span>
                      <span className="font-mono text-[11px] text-slate-400">{art.id}</span>
                    </div>
                    <p className="mt-1 text-xs text-slate-500">
                      {ag ? ag.name : "에이전트"} · task {art.task_id}
                    </p>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5">
                      <span className="font-mono text-[11px] text-slate-400">{art.created_at}</span>
                      {(art.media_items?.length ?? 0) > 0 && (
                        <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-[#2563EB]">
                          미디어 {art.media_items?.length}건
                        </span>
                      )}
                    </div>
                  </button>
                );
              })
            )}
          </div>

          <div className={`min-w-0 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm md:p-5 lg:sticky lg:top-4 lg:col-span-2 lg:max-h-[calc(100dvh-9rem)] lg:overflow-y-auto ${selectedArtifact ? "block" : "hidden lg:block"}`}>
            {selectedArtifact && (
              <button
                type="button"
                onClick={() => setSelectedArtifactId(null)}
                className="mb-3 inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-600 hover:bg-slate-50 lg:hidden"
              >
                ← 산출물 목록으로
              </button>
            )}
            {!selectedArtifact ? (
              <p className="text-xs text-slate-400">좌측 목록에서 산출물을 선택하면 미리보기가 표시됩니다.</p>
            ) : (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
                  <div>
                    <h3 className="text-base font-bold text-slate-900">{selectedArtifact.title}</h3>
                    <p className="text-xs text-slate-500">
                      작업 {selectedArtifact.task_id} · {selectedArtifact.mime_type} · {selectedArtifact.created_at}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <label className="inline-flex cursor-pointer items-center gap-1 rounded-xl border border-blue-200 bg-blue-50 px-3 py-1.5 text-xs font-medium text-[#2563EB] hover:bg-blue-100">
                      <Plus className="h-3.5 w-3.5" />
                      {attachingMedia ? "첨부 중..." : "미디어 첨부"}
                      <input
                        type="file"
                        accept="image/*,audio/*,video/*"
                        className="hidden"
                        disabled={attachingMedia}
                        onChange={(e) => {
                          const f = e.target.files?.[0] ?? null;
                          e.target.value = "";
                          void handleAttachArtifactMedia(selectedArtifact.id, f);
                        }}
                      />
                    </label>
                    <button
                      type="button"
                      onClick={() => void handleCopyArtifact(selectedArtifact.content)}
                      className="inline-flex items-center gap-1 rounded-xl border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                    >
                      <Copy className="h-3.5 w-3.5" /> 복사
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleOpenArtifactVersions(selectedArtifact.id)}
                      className="inline-flex items-center gap-1 rounded-xl border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                    >
                      <History className="h-3.5 w-3.5" /> 버전
                    </button>
                    <a
                      href={officeApi.artifactDownloadUrl(selectedArtifact.id, "md")}
                      download
                      className="inline-flex items-center gap-1 rounded-xl border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                    >
                      <Download className="h-3.5 w-3.5" /> .md
                    </a>
                    <a
                      href={officeApi.artifactDownloadUrl(selectedArtifact.id, "html")}
                      download
                      className="inline-flex items-center gap-1 rounded-xl border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                    >
                      <Download className="h-3.5 w-3.5" /> .html
                    </a>
                    <button
                      type="button"
                      onClick={() => void handleDeleteArtifact(selectedArtifact.id, selectedArtifact.title)}
                      className="inline-flex items-center gap-1 rounded-xl border border-rose-200 px-3 py-1.5 text-xs font-medium text-rose-600 hover:bg-rose-50"
                    >
                      <Trash2 className="h-3.5 w-3.5" /> 삭제
                    </button>
                  </div>
                </div>
                {(selectedArtifact.media_items?.length ?? 0) > 0 && (
                  <div className="space-y-3 rounded-2xl border border-slate-200 bg-slate-50/70 p-3.5">
                    <p className="text-xs font-bold text-slate-700">
                      미디어 미리보기 · 재생 ({selectedArtifact.media_items?.length}건)
                    </p>
                    <div className="grid gap-3 sm:grid-cols-2">
                      {selectedArtifact.media_items?.map((m, idx) => (
                        <div
                          key={`${m.url}-${idx}`}
                          className="overflow-hidden rounded-xl border border-slate-200 bg-white p-2.5 shadow-sm"
                        >
                          {m.kind === "image" && (
                            <a href={m.url} target="_blank" rel="noreferrer" className="block">
                              <img
                                src={m.url}
                                alt={m.label}
                                loading="lazy"
                                className="max-h-56 w-full rounded-lg bg-slate-100 object-contain"
                              />
                            </a>
                          )}
                          {m.kind === "audio" && (
                            <audio controls preload="metadata" src={m.url} className="w-full" />
                          )}
                          {m.kind === "video" && (
                            <video controls preload="metadata" src={m.url} className="max-h-56 w-full rounded-lg bg-black" />
                          )}
                          <div className="mt-2 flex items-center justify-between gap-2 text-[11px]">
                            <span className="truncate font-medium text-slate-700" title={m.label}>
                              {m.label}
                            </span>
                            <a
                              href={m.url}
                              download
                              target="_blank"
                              rel="noreferrer"
                              className="shrink-0 font-semibold text-[#2563EB] hover:underline"
                            >
                              다운로드
                            </a>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
                <div className="text-slate-800">
                  <RichBody body={selectedArtifact.content} format="markdown" />
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* SUB-TAB: 공용 큐 (Universal Work-Order Queue) */}
      {subTab === "queue" && (
        <div className="space-y-4">
          {/* Quick Multi-Step DAG Workflow Template Bar (FEAT-03) */}
          {workflowTemplates.length > 0 && (
            <form
              onSubmit={handleLaunchTemplate}
              className="flex flex-col gap-2 rounded-2xl border border-blue-200/80 bg-blue-50/40 p-3.5 shadow-sm md:flex-row md:items-center"
            >
              <div className="flex items-center gap-1.5 text-xs font-bold text-blue-900 shrink-0">
                <Sparkles className="h-4 w-4 text-[#2563EB]" />
                원클릭 DAG 템플릿
              </div>
              <select
                value={selectedTemplateId}
                onChange={(e) => setSelectedTemplateId(e.target.value)}
                className="rounded-xl border border-slate-200 bg-white px-2.5 py-2 text-xs text-slate-800 outline-none focus:border-[#2563EB]"
              >
                {workflowTemplates.map((tpl) => (
                  <option key={tpl.id} value={tpl.id}>
                    {tpl.name}
                  </option>
                ))}
              </select>
              <input
                type="text"
                value={templateTopic}
                onChange={(e) => setTemplateTopic(e.target.value)}
                placeholder="주제 입력 (예: 2026 국내 AI 에이전트 시장 분석)"
                className="flex-1 rounded-xl border border-slate-200 bg-white px-3 py-2 text-[16px] text-slate-900 outline-none focus:border-[#2563EB] md:text-xs"
              />
              <button
                type="submit"
                disabled={launchingTemplate || !templateTopic.trim()}
                className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-xl bg-[#2563EB] px-3.5 py-2 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
              >
                <Play className="h-3.5 w-3.5" />
                {launchingTemplate ? "발행 중..." : "DAG 일괄 발행"}
              </button>
            </form>
          )}

          <div className="space-y-4">
          {/* Create Work Order Form (modal) */}
          <Modal
            open={showQueueForm}
            title="표준 작업지시서 등록"
            onClose={() => setShowQueueForm(false)}
            maxWidth="lg"
            disableClose={creatingOrder}
          >
          <form
            onSubmit={handleCreateWorkOrder}
            className="space-y-3"
          >
            <div>
              <p className="mt-0.5 text-[11px] text-slate-500">
                모든 에이전트(agy-1/2/3·외부 봇·웹훅)가 <code className="rounded bg-slate-100 px-1">POST /api/queue/claim</code> 또는{" "}
                <code className="rounded bg-slate-100 px-1">/workspace/_queue/</code>로 동일하게 가져가 처리합니다.
              </p>
            </div>

            <div className="space-y-1">
              <label className="text-[11px] font-medium text-slate-600">작업 제목</label>
              <input
                type="text"
                required
                value={qoTitle}
                onChange={(e) => setQoTitle(e.target.value)}
                placeholder="예: 경쟁사 가격표 조사 및 요약"
                className="w-full rounded-xl border border-slate-200 px-3 py-2 text-[16px] outline-none focus:border-[#2563EB] md:text-xs"
              />
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <label className="text-[11px] font-medium text-slate-600">역할 태그</label>
                <select
                  value={qoRoleTag}
                  onChange={(e) => setQoRoleTag(e.target.value)}
                  className="w-full rounded-xl border border-slate-200 bg-white px-2.5 py-2 text-xs outline-none focus:border-[#2563EB]"
                >
                  <option value="general">general (공통)</option>
                  <option value="research">research (리서치)</option>
                  <option value="writer">writer (작성)</option>
                  <option value="code">code (개발)</option>
                  <option value="ops">ops (운영)</option>
                </select>
              </div>
              <div className="space-y-1">
                <label className="text-[11px] font-medium text-slate-600">비용 티어</label>
                <select
                  value={qoCostTier}
                  onChange={(e) => setQoCostTier(e.target.value as CostTier)}
                  className="w-full rounded-xl border border-slate-200 bg-white px-2.5 py-2 text-xs outline-none focus:border-[#2563EB]"
                >
                  <option value="oauth_free">OAuth 무료 (1순위)</option>
                  <option value="standard">Standard</option>
                  <option value="premium">Premium</option>
                </select>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <label className="text-[11px] font-medium text-slate-600">우선순위 (1~10)</label>
                <input
                  type="number"
                  min={1}
                  max={10}
                  value={qoPriority}
                  onChange={(e) => setQoPriority(Number(e.target.value) || 5)}
                  className="w-full rounded-xl border border-slate-200 px-2.5 py-1.5 text-xs outline-none focus:border-[#2563EB]"
                />
              </div>
              <div className="space-y-1">
                <label className="text-[11px] font-medium text-slate-600">선행 작업 (DAG)</label>
                <select
                  value={qoDependsOn}
                  onChange={(e) => setQoDependsOn(e.target.value)}
                  className="w-full rounded-xl border border-slate-200 bg-white px-2.5 py-1.5 text-xs outline-none focus:border-[#2563EB]"
                >
                  <option value="">없음 (즉시 실행)</option>
                  {workOrders
                    .filter((o) => o.status !== "cancelled" && o.status !== "dead")
                    .map((o) => (
                      <option key={o.id} value={o.id}>
                        {o.id} · {o.title.slice(0, 18)}
                      </option>
                    ))}
                </select>
              </div>
            </div>

            <div className="space-y-1">
              <label className="text-[11px] font-medium text-slate-600">지시 프롬프트</label>
              <textarea
                rows={4}
                required
                value={qoPrompt}
                onChange={(e) => setQoPrompt(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && qoTitle.trim() && qoPrompt.trim() && !creatingOrder) {
                    e.preventDefault();
                    void handleCreateWorkOrder(e as unknown as React.FormEvent);
                  }
                }}
                placeholder="에이전트가 수행할 구체적인 지시사항을 입력하세요. (Ctrl+Enter 등록)"
                className="w-full rounded-xl border border-slate-200 px-3 py-2 text-[16px] outline-none focus:border-[#2563EB] md:text-xs"
              />
            </div>

            <div className="space-y-1">
              <label className="text-[11px] font-medium text-slate-600">
                품질 게이트 필수 키워드 (줄바꿈 구분, 선택)
              </label>
              <textarea
                rows={2}
                value={qoCriteria}
                onChange={(e) => setQoCriteria(e.target.value)}
                placeholder={"예:\n요약\n결론"}
                className="w-full rounded-xl border border-slate-200 px-3 py-1.5 text-xs outline-none focus:border-[#2563EB]"
              />
            </div>

            <label className="flex items-center gap-2 text-xs text-slate-700">
              <input
                type="checkbox"
                checked={qoRequireApproval}
                onChange={(e) => setQoRequireApproval(e.target.checked)}
                className="rounded border-slate-300"
              />
              완료 시 결재함 승인 필요
            </label>

            <button
              type="submit"
              disabled={creatingOrder}
              className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl bg-slate-900 px-4 py-2 text-xs font-semibold text-white transition hover:bg-slate-800 disabled:opacity-50"
            >
              <Plus className="h-3.5 w-3.5" />
              {creatingOrder ? "등록 중..." : "공용 큐에 작업지시서 등록"}
            </button>
          </form>
          </Modal>

          {/* Work Order List */}
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-slate-200 bg-white px-3.5 py-2.5 shadow-sm">
              <div className="flex flex-wrap items-center gap-1.5">
                {(["all", "pending", "blocked", "working", "review_pending", "completed", "failed", "dead", "cancelled"] as const).map((st) => (
                  <button
                    key={st}
                    type="button"
                    onClick={() => setQoFilter(st)}
                    className={`rounded-lg px-2.5 py-1 text-[11px] font-medium transition ${
                      qoFilter === st
                        ? "bg-slate-900 text-white"
                        : "bg-slate-100 text-slate-600 hover:bg-slate-200"
                    }`}
                  >
                    {st === "all" ? `전체 (${workOrders.length})` : WORK_ORDER_STATUS_STYLE[st].label}
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setShowQueueForm(true)}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800"
                >
                  <Plus className="h-3.5 w-3.5" /> 작업지시서 등록
                </button>
                {queueStatusInfo && (
                  <span
                    className={`rounded-full px-2 py-0.5 font-mono text-[11px] font-semibold ${
                      queueStatusInfo.backend === "postgresql"
                        ? "bg-emerald-50 text-emerald-700"
                        : "bg-slate-100 text-slate-600"
                    }`}
                  >
                    DB: {queueStatusInfo.backend === "postgresql" ? "PostgreSQL (7테이블)" : "SQLite queue.db (7테이블)"}
                  </span>
                )}
                <span className="font-mono text-[11px] text-slate-400">
                  파일 미러: /workspace/_queue/&#123;inbox,working,done,dead&#125;
                </span>
              </div>
            </div>

            {workOrders.filter((o) => qoFilter === "all" || o.status === qoFilter).length === 0 ? (
              <div className="rounded-2xl border border-dashed border-slate-200 bg-white p-8 text-center text-xs text-slate-400">
                등록된 공용 큐 작업지시서가 없습니다. 좌측에서 새 작업지시서를 등록해 보세요.
              </div>
            ) : (
              <div className="space-y-2.5">
                {workOrders
                  .filter((o) => qoFilter === "all" || o.status === qoFilter)
                  .map((order) => {
                    const st = WORK_ORDER_STATUS_STYLE[order.status] ?? WORK_ORDER_STATUS_STYLE.pending;
                    const tier = COST_TIER_STYLE[order.cost_tier] ?? COST_TIER_STYLE.oauth_free;
                    return (
                      <div
                        key={order.id}
                        onClick={() => void handleOpenOrderDetails(order.id)}
                        className="cursor-pointer rounded-2xl border border-slate-200 bg-white p-4 shadow-sm transition hover:border-slate-300 hover:shadow"
                      >
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${st.badge}`}>
                                {st.label}
                              </span>
                              <span className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${tier.badge}`}>
                                {tier.label}
                              </span>
                              <span className="rounded-full bg-slate-100 px-2 py-0.5 font-mono text-[11px] text-slate-600">
                                @{order.role_tag}
                              </span>
                              <span className="font-mono text-[11px] text-slate-400">
                                {order.id} · P{order.priority}
                              </span>
                              {order.retry_count > 0 && (
                                <span className="rounded-full bg-amber-50 px-2 py-0.5 font-mono text-[11px] text-amber-700">
                                  재시도 {order.retry_count}/{order.max_retries}
                                </span>
                              )}
                            </div>
                            <h3 className="mt-1.5 text-sm font-bold text-slate-900">{order.title}</h3>
                            <p className="mt-1 line-clamp-2 text-xs text-slate-600">{order.prompt}</p>
                          </div>

                          <div className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                            {(order.status === "dead" || order.status === "failed" || order.status === "cancelled") && (
                              <button
                                type="button"
                                disabled={requeuingOrderId === order.id}
                                onClick={() => void handleRequeueWorkOrder(order.id)}
                                title="다시 대기열에 올리기"
                                className="inline-flex items-center gap-1 rounded-lg border border-blue-200 bg-blue-50 px-2 py-1 text-[11px] font-medium text-blue-700 hover:bg-blue-100 disabled:opacity-50"
                              >
                                <RotateCcw className="h-3 w-3" /> 재큐잉
                              </button>
                            )}
                            {order.status !== "completed" && order.status !== "cancelled" && (
                              <button
                                type="button"
                                onClick={() => void handleCancelWorkOrder(order.id)}
                                title="취소"
                                className="rounded-lg border border-slate-200 px-2 py-1 text-[11px] text-slate-600 hover:bg-slate-50"
                              >
                                취소
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => void handleDeleteWorkOrder(order.id)}
                              title="삭제"
                              className="rounded-lg border border-rose-200 p-1 text-rose-600 hover:bg-rose-50"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>

                        <div className="mt-2.5 flex flex-wrap items-center gap-3 border-t border-slate-100 pt-2 text-[11px] text-slate-500">
                          {order.claimed_by && (
                            <span>
                              담당: <strong className="text-slate-700">{order.claimed_by}</strong>
                            </span>
                          )}
                          {order.depends_on.length > 0 && (
                            <span>선행 DAG: {order.depends_on.join(", ")}</span>
                          )}
                          {order.acceptance_criteria && (
                            <span>품질 기준: {order.acceptance_criteria}</span>
                          )}
                          {order.result_markdown && (
                            <span className="text-emerald-700">결과: {order.result_markdown.slice(0, 100)}</span>
                          )}
                          {order.output_file_path && (
                            <span className="font-mono text-[11px] text-slate-600">산출물: {order.output_file_path}</span>
                          )}
                          {order.last_error && (
                            <span className="text-rose-600">사유: {order.last_error}</span>
                          )}
                        </div>
                      </div>
                    );
                  })}
              </div>
            )}
          </div>
          </div>
        </div>
      )}

      </div>

      {/* Agent Quota Editor Modal (FEAT-06) */}
      <Modal
        open={Boolean(quotaModal)}
        title={quotaModal ? `${quotaModal.agentName} · 일일 한도 및 동시성 설정` : ""}
        onClose={() => setQuotaModal(null)}
        maxWidth="sm"
        disableClose={savingQuota}
      >
        {quotaModal && (
          <form onSubmit={handleSaveQuota} className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="text-xs font-medium text-slate-600">최대 동시 실행 수</label>
                <input
                  type="number"
                  min={1}
                  max={10}
                  value={quotaModal.maxConcurrency}
                  onChange={(e) => setQuotaModal({ ...quotaModal, maxConcurrency: Number(e.target.value) || 1 })}
                  className="w-full rounded-xl border border-slate-200 px-3 py-2 text-xs"
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs font-medium text-slate-600">일일 비용 한도 ($)</label>
                <input
                  type="number"
                  step="0.1"
                  min={0.1}
                  value={quotaModal.dailyCostLimitUsd}
                  onChange={(e) => setQuotaModal({ ...quotaModal, dailyCostLimitUsd: Number(e.target.value) || 1 })}
                  className="w-full rounded-xl border border-slate-200 px-3 py-2 text-xs"
                />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="text-xs font-medium text-slate-600">일일 토큰 한도</label>
                <input
                  type="number"
                  step={1000}
                  min={1000}
                  value={quotaModal.dailyTokenLimit}
                  onChange={(e) => setQuotaModal({ ...quotaModal, dailyTokenLimit: Number(e.target.value) || 10000 })}
                  className="w-full rounded-xl border border-slate-200 px-3 py-2 text-xs"
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs font-medium text-slate-600">회당 토큰 한도</label>
                <input
                  type="number"
                  step={1000}
                  min={500}
                  value={quotaModal.runTokenLimit}
                  onChange={(e) => setQuotaModal({ ...quotaModal, runTokenLimit: Number(e.target.value) || 5000 })}
                  className="w-full rounded-xl border border-slate-200 px-3 py-2 text-xs"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                disabled={savingQuota}
                onClick={() => setQuotaModal(null)}
                className="rounded-xl border border-slate-200 px-3.5 py-2 text-xs text-slate-700 hover:bg-slate-50"
              >
                취소
              </button>
              <button
                type="submit"
                disabled={savingQuota}
                className="rounded-xl bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
              >
                {savingQuota ? "저장 중..." : "한도 저장"}
              </button>
            </div>
          </form>
        )}
      </Modal>

      {/* Artifact Version History Modal (FEAT-05) */}
      <Modal
        open={Boolean(artifactVersions) || loadingVersions}
        title="산출물 버전 히스토리"
        onClose={() => setArtifactVersions(null)}
        maxWidth="lg"
      >
        {loadingVersions && !artifactVersions ? (
          <p className="py-6 text-center text-xs text-slate-500">버전 목록을 불러오는 중...</p>
        ) : artifactVersions && artifactVersions.length > 0 ? (
          <div className="space-y-3">
            {artifactVersions.map((ver) => (
              <div key={ver.id || ver.version_no} className="rounded-xl border border-slate-200 bg-slate-50/60 p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-xs">
                    <span className="rounded-full bg-slate-900 px-2 py-0.5 font-mono text-[11px] font-semibold text-white">
                      v{ver.version_no}
                    </span>
                    <span className="font-semibold text-slate-800">{ver.note || "스냅샷"}</span>
                    <span className="font-mono text-[11px] text-slate-400">{ver.created_at}</span>
                  </div>
                  {ver.id > 0 && (
                    <button
                      type="button"
                      onClick={() => void handleRestoreVersion(ver.artifact_id, ver.id, ver.version_no)}
                      className="rounded-lg border border-blue-200 bg-blue-50 px-2.5 py-1 text-[11px] font-semibold text-blue-700 hover:bg-blue-100"
                    >
                      이 버전으로 복원
                    </button>
                  )}
                </div>
                <pre className="mt-2 max-h-32 overflow-auto whitespace-pre-wrap rounded-lg border border-slate-200 bg-white p-2.5 font-mono text-[11px] text-slate-700">
                  {ver.content.slice(0, 600)}
                  {ver.content.length > 600 ? "\n..." : ""}
                </pre>
              </div>
            ))}
          </div>
        ) : (
          <p className="py-6 text-center text-xs text-slate-400">저장된 버전 기록이 없습니다.</p>
        )}
      </Modal>

      {/* Work Order Detail Modal (FEAT-01) */}
      <Modal
        open={Boolean(orderDetails) || loadingOrderDetails}
        title={orderDetails ? `${orderDetails.order.title} (${orderDetails.order.id})` : "작업지시서 상세 불러오는 중..."}
        onClose={() => setOrderDetails(null)}
        maxWidth="xl"
      >
        {loadingOrderDetails && !orderDetails ? (
          <p className="py-8 text-center text-xs text-slate-500">상세 내역을 불러오는 중입니다...</p>
        ) : orderDetails ? (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                <span className={`rounded-full px-2.5 py-0.5 font-semibold ${(WORK_ORDER_STATUS_STYLE[orderDetails.order.status] ?? WORK_ORDER_STATUS_STYLE.pending).badge}`}>
                  {(WORK_ORDER_STATUS_STYLE[orderDetails.order.status] ?? WORK_ORDER_STATUS_STYLE.pending).label}
                </span>
                <span className="rounded-full bg-slate-100 px-2 py-0.5 font-mono text-[11px] text-slate-700">
                  @{orderDetails.order.role_tag}
                </span>
                <span className="rounded-full bg-slate-100 px-2 py-0.5 font-mono text-[11px] text-slate-700">
                  {orderDetails.order.cost_tier}
                </span>
                {orderDetails.order.claimed_by && (
                  <span className="text-slate-600">담당: <b>{orderDetails.order.claimed_by}</b></span>
                )}
              </div>
              <div className="flex items-center gap-1.5">
                {orderDetails.order.result_markdown && (
                  <>
                    <button
                      type="button"
                      onClick={() => void handleCopyArtifact(orderDetails.order.result_markdown)}
                      className="inline-flex items-center gap-1 rounded-xl border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                    >
                      <Copy className="h-3.5 w-3.5" /> 결과 복사
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDownloadMarkdown(orderDetails.order.title || orderDetails.order.id, orderDetails.order.result_markdown)}
                      className="inline-flex items-center gap-1 rounded-xl border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                    >
                      <Download className="h-3.5 w-3.5" /> .md 저장
                    </button>
                  </>
                )}
                {(orderDetails.order.status === "dead" || orderDetails.order.status === "failed" || orderDetails.order.status === "cancelled") && (
                  <button
                    type="button"
                    disabled={requeuingOrderId === orderDetails.order.id}
                    onClick={() => void handleRequeueWorkOrder(orderDetails.order.id)}
                    className="inline-flex items-center gap-1 rounded-xl bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
                  >
                    <RotateCcw className="h-3.5 w-3.5" /> 재큐잉
                  </button>
                )}
              </div>
            </div>

            <div>
              <h4 className="mb-1 text-xs font-semibold uppercase tracking-wider text-slate-500">지시 사항</h4>
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded-xl border border-slate-200 bg-slate-50 p-3 font-mono text-xs text-slate-800">
                {orderDetails.order.prompt}
              </pre>
            </div>

            {orderDetails.order.result_markdown && (
              <div>
                <h4 className="mb-1 text-xs font-semibold uppercase tracking-wider text-slate-500">최종 결과물</h4>
                <div className="max-h-80 overflow-auto rounded-xl border border-slate-200 bg-white p-4">
                  <RichBody body={orderDetails.order.result_markdown} format="markdown" />
                </div>
              </div>
            )}

            {orderDetails.order.last_error && (
              <div className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-700">
                <b>오류 / 반려 사유:</b> {orderDetails.order.last_error}
              </div>
            )}

            {orderDetails.attempts.length > 0 && (
              <div>
                <h4 className="mb-1.5 text-xs font-semibold uppercase tracking-wider text-slate-500">
                  실행 시도 이력 ({orderDetails.attempts.length})
                </h4>
                <div className="space-y-1.5">
                  {orderDetails.attempts.map((att) => (
                    <div key={att.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2 text-xs">
                      <span className="font-mono font-semibold text-slate-800">
                        #{att.attempt_no} · {att.agent_id} ({att.cost_tier})
                      </span>
                      <span className="text-slate-600">
                        {att.status} {att.error_message ? `· ${att.error_message}` : ""}
                      </span>
                      <span className="font-mono text-[11px] text-slate-400">{att.started_at}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {orderDetails.events.length > 0 && (
              <div>
                <h4 className="mb-1.5 text-xs font-semibold uppercase tracking-wider text-slate-500">
                  감사 이벤트 ({orderDetails.events.length})
                </h4>
                <div className="max-h-40 space-y-1 overflow-auto rounded-xl border border-slate-200 p-2.5 text-[11px]">
                  {orderDetails.events.map((ev) => (
                    <div key={ev.id} className="flex items-center justify-between gap-2 border-b border-slate-100 pb-1 last:border-0">
                      <span className="font-mono font-semibold text-slate-700">{ev.event_type}</span>
                      <span className="truncate text-slate-500">{ev.actor}</span>
                      <span className="font-mono text-[11px] text-slate-400">{ev.created_at}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        ) : null}
      </Modal>
    </div>
  );
}
