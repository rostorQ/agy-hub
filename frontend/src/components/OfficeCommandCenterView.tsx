import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Activity,
  AlertOctagon,
  Bot,
  CheckCircle2,
  ClipboardCheck,
  Copy,
  FileText,
  LayoutGrid,
  ListTodo,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Settings2,
  ShieldAlert,
  SlidersHorizontal,
  Trash2,
  XCircle,
} from "lucide-react";
import {
  BridgeHandoff,
  bridgeApi,
} from "../lib/bridgeApi";
import {
  A2AStatusResponse,
  OfficeAgent,
  OfficeApprovalItem,
  OfficeArtifact,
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
  PEER_QUICK_ENDPOINTS,
  ROLE_TEMPLATES,
} from "../lib/officePresets";
import { OfficeCanvas } from "./office/OfficeCanvas";
import { RichBody } from "./RichBody";

interface OfficeCommandCenterViewProps {
  refreshSignal: number;
  onNotify: (title: string, subtitle: string, variant?: "success" | "error") => void;
}

type OfficeSubTab = "office" | "tasks" | "approvals" | "agents" | "artifacts";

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

export function OfficeCommandCenterView({
  refreshSignal,
  onNotify,
}: OfficeCommandCenterViewProps) {
  const [subTab, setSubTab] = useState<OfficeSubTab>("office");
  const [agents, setAgents] = useState<OfficeAgent[]>([]);
  const [edges, setEdges] = useState<OfficeEdge[]>([]);
  const [tasks, setTasks] = useState<OfficeTask[]>([]);
  const [artifacts, setArtifacts] = useState<OfficeArtifact[]>([]);
  const [loading, setLoading] = useState(true);

  // Office canvas state
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [pendingSlotPos, setPendingSlotPos] = useState<{ x: number; y: number } | null>(null);

  // Task queue state
  const [taskTitle, setTaskTitle] = useState("");
  const [taskPrompt, setTaskPrompt] = useState("");
  const [taskAgentId, setTaskAgentId] = useState<string>("");
  const [taskRequireApproval, setTaskRequireApproval] = useState(true);
  const [submittingTask, setSubmittingTask] = useState(false);
  const [stateFilter, setStateFilter] = useState<"all" | OfficeTaskState>("all");
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [taskEvents, setTaskEvents] = useState<OfficeTaskEvent[]>([]);

  // Approvals state
  const [commentsByTask, setCommentsByTask] = useState<Record<string, string>>({});
  const [decidingTaskId, setDecidingTaskId] = useState<string | null>(null);

  // Agents form state
  const [newName, setNewName] = useState("");
  const [newRole, setNewRole] = useState(ROLE_TEMPLATES[1].role);
  const [newPresetKey, setNewPresetKey] = useState("gemini");
  const [newConnType, setNewConnType] = useState<OfficeConnType>("MCP");
  const [newEndpoint, setNewEndpoint] = useState("peer://auto");
  const [creatingAgent, setCreatingAgent] = useState(false);

  // Artifacts & Phase 2/3 state
  const [selectedArtifactId, setSelectedArtifactId] = useState<string | null>(null);
  const [a2aStatus, setA2aStatus] = useState<A2AStatusResponse | null>(null);
  const [approvals, setApprovals] = useState<OfficeApprovalItem[]>([]);
  const [handoffs, setHandoffs] = useState<BridgeHandoff[]>([]);
  const [guardrailsStatus, setGuardrailsStatus] = useState<OfficeGuardrailsStatus | null>(null);
  const [runningPipeline, setRunningPipeline] = useState(false);
  const [togglingKillSwitch, setTogglingKillSwitch] = useState(false);

  // Phase 4 Bridge Handoff state
  const [handoffSlug, setHandoffSlug] = useState("pickle");
  const [handoffPrompt, setHandoffPrompt] = useState("");
  const [handoffWebhookUrl, setHandoffWebhookUrl] = useState("");
  const [creatingHandoff, setCreatingHandoff] = useState(false);
  const [handoffResults, setHandoffResults] = useState<Record<string, string>>({});
  const [completingHandoffId, setCompletingHandoffId] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    try {
      const [ag, ed, tk, ar, ap, ho, a2a, gr] = await Promise.all([
        officeApi.getAgents(),
        officeApi.getEdges(),
        officeApi.getTasks(),
        officeApi.getArtifacts(),
        officeApi.getApprovals("pending").catch(() => []),
        bridgeApi.listHandoffs().catch(() => []),
        officeApi.getA2AStatus().catch(() => null),
        officeApi.getGuardrailsStatus().catch(() => null),
      ]);
      setAgents(ag);
      setEdges(ed);
      setTasks(tk);
      setArtifacts(ar);
      setApprovals(ap);
      setHandoffs(ho);
      if (a2a) setA2aStatus(a2a);
      if (gr) setGuardrailsStatus(gr);
      setSelectedTaskId((prev) => prev ?? (tk[0]?.id ?? null));
      setSelectedArtifactId((prev) => prev ?? (ar[0]?.id ?? null));
      setTaskAgentId((prev) => prev || (ag.find((a) => a.enabled)?.id ?? ""));
    } catch (err) {
      onNotify("오피스 데이터 로드 실패", err instanceof Error ? err.message : String(err), "error");
    } finally {
      setLoading(false);
    }
  }, [onNotify]);

  useEffect(() => {
    void loadAll();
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
      await officeApi.createAgent({
        name: cleanName,
        role: newRole,
        preset_key: newPresetKey,
        conn_type: newConnType,
        endpoint: newEndpoint.trim(),
        pos_x: posX,
        pos_y: posY,
      });
      setNewName("");
      setPendingSlotPos(null);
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
      const ok = window.confirm(
        "긴급 정지(Kill Switch)를 활성화할까요? 현재 실행 중인 모든 오피스 작업이 즉시 중단됩니다."
      );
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

  const handleRunA2APipeline = async (forceMode: "auto" | "peer" | "mock" | "a2a") => {
    if (!taskPrompt.trim() || runningPipeline) return;
    const cleanTitle = taskTitle.trim() || taskPrompt.trim().slice(0, 48);
    setRunningPipeline(true);
    try {
      const res = await officeApi.runA2APipeline({
        title: cleanTitle,
        prompt: taskPrompt.trim(),
        require_approval: taskRequireApproval,
        force_mode: forceMode,
      });
      setTaskTitle("");
      setTaskPrompt("");
      setSelectedTaskId(res.task_id);
      await loadAll();
      onNotify(
        `A2A 파이프라인 시작 (${res.mode.toUpperCase()})`,
        `Collector → Writer · ${cleanTitle}`
      );
    } catch (err) {
      onNotify("A2A 파이프라인 실패", err instanceof Error ? err.message : String(err), "error");
    } finally {
      setRunningPipeline(false);
    }
  };

  const activeHandoffs = useMemo(
    () => handoffs.filter((h) => h.status === "pending" || h.status === "sent" || h.status === "timeout"),
    [handoffs]
  );

  const handleCreateHandoff = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!handoffPrompt.trim() || creatingHandoff) return;
    setCreatingHandoff(true);
    try {
      const created = await bridgeApi.createHandoff({
        agent_slug: handoffSlug,
        prompt: handoffPrompt.trim(),
        webhook_url: handoffWebhookUrl.trim() || undefined,
      });
      setHandoffPrompt("");
      await loadAll();
      onNotify(
        "외부 핸드오프 준비됨",
        `${created.display_name} (${created.handoff_mode === "webhook" ? "웹훅" : "수동 복사"})`
      );
    } catch (err) {
      onNotify("핸드오프 생성 실패", err instanceof Error ? err.message : String(err), "error");
    } finally {
      setCreatingHandoff(false);
    }
  };

  const handleCompleteHandoff = async (handoffId: string) => {
    const resultText = (handoffResults[handoffId] ?? "").trim();
    if (!resultText) {
      onNotify("결과 입력 필요", "외부 앱에서 받은 실행 결과를 붙여넣어 주세요.", "error");
      return;
    }
    setCompletingHandoffId(handoffId);
    try {
      await bridgeApi.completeHandoff(handoffId, resultText);
      setHandoffResults((prev) => ({ ...prev, [handoffId]: "" }));
      await loadAll();
      onNotify("핸드오프 완료 & 보고서 생성", "산출물 탭과 /workspace/_work/office/에 저장되었습니다.");
    } catch (err) {
      onNotify("결과 등록 실패", err instanceof Error ? err.message : String(err), "error");
    } finally {
      setCompletingHandoffId(null);
    }
  };

  const handleCopyBridgeNodePrompt = async (agent: OfficeAgent) => {
    const slug = (agent.preset_key || agent.name).toLowerCase();
    const existing = activeHandoffs.find((h) => h.agent_slug === slug || h.display_name === agent.name);
    const text =
      existing?.prompt_payload ||
      `[AI Office 외부 핸드오프 · ${agent.name}]\n역할: ${agent.role}\n주의: 전화·결제·예약 등 비가역 작업은 반드시 최종 확인 후 실행하세요.`;
    try {
      await navigator.clipboard.writeText(text);
      onNotify("지시서 복사 완료", `${agent.name} 지시서를 클립보드에 복사했습니다.`);
    } catch {
      onNotify("복사 실패", "클립보드 권한을 확인해 주세요.", "error");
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

  return (
    <div className="space-y-4">
      {/* Header + 5 MVP Sub-tabs + 2 Future Placeholders */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-white px-4 py-3 shadow-sm">
        <div>
          <h1 className="text-base font-bold tracking-tight text-slate-900">
            AI Office Command Center
          </h1>
          <p className="text-xs text-slate-500">
            2D 도식 오피스 · Direct Peer(agy-1/2/3) & A2A/MCP 통합 지휘 · HITL 결재 · 산출물 관리
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {(
            [
              { id: "office", label: "오피스", icon: LayoutGrid },
              { id: "tasks", label: "작업 큐", icon: ListTodo, count: tasks.filter((t) => t.state === "working").length },
              { id: "approvals", label: "결재·핸드오프", icon: ClipboardCheck, count: approvals.length + activeHandoffs.length, warn: true },
              { id: "agents", label: "에이전트", icon: Bot, count: agents.length },
              { id: "artifacts", label: "산출물", icon: FileText, count: artifacts.length },
            ] as const
          ).map((tab) => {
            const Icon = tab.icon;
            const active = subTab === tab.id;
            const count = "count" in tab ? tab.count : 0;
            const isWarn = "warn" in tab && tab.warn && count > 0;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setSubTab(tab.id)}
                className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium transition ${
                  active
                    ? "bg-slate-900 text-white shadow-sm"
                    : "bg-slate-100/80 text-slate-700 hover:bg-slate-200/80"
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{tab.label}</span>
                {count > 0 && (
                  <span
                    className={`rounded-full px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums ${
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

          {/* Future placeholders (disabled per MVP blueprint) */}
          <span
            title="향후 확장 예정: 토큰·지연시간·성공률"
            className="inline-flex cursor-not-allowed items-center gap-1 rounded-xl border border-dashed border-slate-200 px-2.5 py-1.5 text-xs text-slate-400"
          >
            <Activity className="h-3.5 w-3.5" />
            로그·지표
            <span className="rounded bg-slate-100 px-1 text-[10px]">준비 중</span>
          </span>
          <span
            title="향후 확장 예정: 가드레일·ADK 정책"
            className="inline-flex cursor-not-allowed items-center gap-1 rounded-xl border border-dashed border-slate-200 px-2.5 py-1.5 text-xs text-slate-400"
          >
            <Settings2 className="h-3.5 w-3.5" />
            설정
            <span className="rounded bg-slate-100 px-1 text-[10px]">준비 중</span>
          </span>

          <button
            type="button"
            disabled={togglingKillSwitch}
            onClick={() => void handleToggleKillSwitch()}
            title="실행 중인 모든 오피스 에이전트 작업 즉시 중단"
            className={`ml-1 inline-flex h-8 items-center gap-1.5 rounded-xl px-3 text-xs font-semibold transition disabled:opacity-50 ${
              guardrailsStatus?.kill_switch_on
                ? "bg-rose-600 text-white shadow-sm hover:bg-rose-700"
                : "border border-rose-200 bg-rose-50 text-rose-700 hover:bg-rose-100"
            }`}
          >
            <AlertOctagon className="h-3.5 w-3.5" />
            {guardrailsStatus?.kill_switch_on ? "긴급 정지 해제" : "긴급 정지"}
          </button>

          <button
            type="button"
            onClick={() => void loadAll()}
            title="새로고침"
            className="inline-flex h-8 w-8 items-center justify-center rounded-xl border border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          </button>
        </div>
      </div>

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

      {/* 1) OFFICE 2D CANVAS */}
      {subTab === "office" && (
        <div className="space-y-4">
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
            }}
            onCopyBridgePrompt={(agent) => void handleCopyBridgeNodePrompt(agent)}
            onOpenBridgeResult={(agent) => {
              if (agent.preset_key) setHandoffSlug(agent.preset_key);
              setSubTab("approvals");
            }}
          />

          {selectedAgent && (
            <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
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
                  <button
                    type="button"
                    onClick={() => void handleToggleAgent(selectedAgent)}
                    className="rounded-xl border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                  >
                    {selectedAgent.enabled ? "비활성화" : "활성화"}
                  </button>
                </div>
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <label className="text-xs font-medium text-slate-600">실행 엔드포인트:</label>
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
                  className="min-w-[240px] flex-1 rounded-xl border border-slate-200 px-3 py-1.5 font-mono text-xs text-slate-800 focus:border-[#2563EB] focus:outline-none"
                />
                {PEER_QUICK_ENDPOINTS.map((p) => (
                  <button
                    key={p.value}
                    type="button"
                    onClick={() => void handleUpdateEndpoint(selectedAgent.id, p.value)}
                    className="rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 font-mono text-[11px] text-slate-700 hover:border-[#2563EB] hover:text-[#2563EB]"
                  >
                    {p.value}
                  </button>
                ))}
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
                className="rounded-xl border border-slate-200 px-3 py-2 text-xs text-slate-900 focus:border-[#2563EB] focus:outline-none"
              />
              <select
                value={taskAgentId}
                onChange={(e) => setTaskAgentId(e.target.value)}
                className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 focus:border-[#2563EB] focus:outline-none"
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
            <div className="flex gap-2">
              <textarea
                rows={2}
                value={taskPrompt}
                onChange={(e) => setTaskPrompt(e.target.value)}
                placeholder="자연어로 작업을 지시하세요 (예: 경쟁사 3곳 요금제를 비교해 /workspace/pricing.md 초안을 작성해 줘)"
                className="flex-1 rounded-xl border border-slate-200 px-3 py-2 text-xs text-slate-900 focus:border-[#2563EB] focus:outline-none"
              />
              <button
                type="submit"
                disabled={submittingTask || !taskPrompt.trim()}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
              >
                <Play className="h-3.5 w-3.5" />
                {submittingTask ? "접수 중..." : "단일 작업 제출"}
              </button>
              <button
                type="button"
                disabled={runningPipeline || !taskPrompt.trim()}
                onClick={() =>
                  void handleRunA2APipeline(
                    (a2aStatus?.direct_peers?.length ?? 0) > 0
                      ? "peer"
                      : a2aStatus?.collector.online && a2aStatus?.writer.online
                      ? "a2a"
                      : "auto"
                  )
                }
                className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-[#0D9488] px-3.5 py-2 text-xs font-semibold text-white hover:bg-teal-700 disabled:opacity-50"
                title="OAuth Peer(agy-2→agy-3) 또는 A2A 2단계 수집→작성 파이프라인 실행 (API 키 불필요)"
              >
                <Play className="h-3.5 w-3.5" />
                {runningPipeline ? "실행 중..." : "수집→작성 파이프라인"}
              </button>
            </div>
            {a2aStatus && (
              <div className="flex flex-wrap items-center gap-2 border-t border-slate-100 pt-2 text-[11px] text-slate-600">
                <span className="font-semibold text-slate-700">연동 상태 (API 키 불필요):</span>
                <span
                  className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-mono ${
                    (a2aStatus.direct_peers?.length ?? 0) > 0
                      ? "bg-emerald-50 text-emerald-700"
                      : "bg-slate-100 text-slate-500"
                  }`}
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      (a2aStatus.direct_peers?.length ?? 0) > 0 ? "bg-emerald-500" : "bg-slate-400"
                    }`}
                  />
                  OAuth Peer{" "}
                  {(a2aStatus.direct_peers?.length ?? 0) > 0
                    ? `(${a2aStatus.direct_peers?.join(", ")})`
                    : "미연결"}
                </span>
                <span
                  className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-mono ${
                    a2aStatus.collector.online
                      ? "bg-emerald-50 text-emerald-700"
                      : "bg-slate-100 text-slate-500"
                  }`}
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      a2aStatus.collector.online ? "bg-emerald-500" : "bg-slate-400"
                    }`}
                  />
                  Collector {a2aStatus.collector.online ? "온라인" : "오프라인"}
                </span>
                <span
                  className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-mono ${
                    a2aStatus.writer.online
                      ? "bg-emerald-50 text-emerald-700"
                      : "bg-slate-100 text-slate-500"
                  }`}
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      a2aStatus.writer.online ? "bg-emerald-500" : "bg-slate-400"
                    }`}
                  />
                  Writer {a2aStatus.writer.online ? "온라인" : "오프라인"}
                </span>
              </div>
            )}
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

          <div className="grid gap-4 lg:grid-cols-3">
            {/* Task list */}
            <div className="space-y-2 lg:col-span-2">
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
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            void officeApi.deleteTask(t.id).then(() => loadAll());
                          }}
                          title="작업 삭제"
                          className="rounded-lg p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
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

            {/* Event timeline */}
            <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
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
                        <span className="font-mono text-[10px] text-slate-400">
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
      )}

      {/* 3) APPROVALS & BRIDGE HANDOFF INBOX (Phase 3 + Phase 4) */}
      {subTab === "approvals" && (
        <div className="space-y-4">
          {/* Phase 4 External Bridge Quick Dispatch Bar */}
          <form
            onSubmit={handleCreateHandoff}
            className="space-y-2.5 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-bold uppercase tracking-wider text-slate-700">
                외부 에이전트 브릿지 핸드오프 (Phase 4 · 수동 복사 / 웹훅)
              </h3>
              <span className="text-[11px] text-amber-700">
                전화·결제·예약·공공문서는 실행 전 반드시 인간 확인 · 비밀번호/쿠키 저장 금지
              </span>
            </div>
            <div className="grid gap-2 md:grid-cols-4">
              <select
                value={handoffSlug}
                onChange={(e) => setHandoffSlug(e.target.value)}
                className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900"
              >
                <option value="pickle">피클 (브릿지 · 수동)</option>
                <option value="adot_all">에이닷올 SKT (브릿지 · 수동)</option>
                <option value="eum_cube">이음큐브 KT (브릿지 · 수동)</option>
                <option value="instinct">인스팅트 (브릿지 · 수동)</option>
                <option value="bird">버드 네이버 (커넥터 · 수동)</option>
                <option value="muse">뮤즈 Meta (웹훅)</option>
                <option value="manus">마누스 Manus (웹훅)</option>
              </select>
              <input
                type="text"
                value={handoffPrompt}
                onChange={(e) => setHandoffPrompt(e.target.value)}
                placeholder="외부 에이전트에 위임할 업무 (예: 내일 오후 2시 식당 4인 예약 가능 여부 확인)"
                className="rounded-xl border border-slate-200 px-3 py-2 text-xs text-slate-900 md:col-span-2"
              />
              <button
                type="submit"
                disabled={creatingHandoff || !handoffPrompt.trim()}
                className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-slate-900 px-3 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
              >
                <Plus className="h-3.5 w-3.5" />
                {creatingHandoff ? "생성 중..." : "핸드오프 생성"}
              </button>
            </div>
            {(handoffSlug === "muse" || handoffSlug === "manus") && (
              <input
                type="text"
                value={handoffWebhookUrl}
                onChange={(e) => setHandoffWebhookUrl(e.target.value)}
                placeholder="(선택) 아웃바운드 웹훅 URL (비워두면 콜백 토큰만 발급)"
                className="w-full rounded-xl border border-slate-200 px-3 py-1.5 font-mono text-xs text-slate-800"
              />
            )}
          </form>

          {/* Active External Bridge Handoffs */}
          {activeHandoffs.length > 0 && (
            <div className="space-y-3">
              {activeHandoffs.map((h) => {
                const isTimeout = h.status === "timeout";
                const isCompleting = completingHandoffId === h.id;
                return (
                  <div
                    key={h.id}
                    className={`space-y-3 rounded-2xl border bg-white p-5 shadow-sm ${
                      isTimeout ? "border-rose-300" : "border-blue-200"
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="rounded-full bg-blue-50 px-2.5 py-0.5 text-xs font-semibold text-[#2563EB]">
                          {h.adapter_type === "webhook"
                            ? "웹훅"
                            : h.adapter_type === "connector"
                            ? "커넥터"
                            : "브릿지"}
                        </span>
                        <span
                          className={`rounded-full px-2 py-0.5 font-mono text-[11px] font-semibold ${
                            isTimeout
                              ? "bg-rose-50 text-rose-700"
                              : "bg-amber-50 text-[#D97706]"
                          }`}
                        >
                          {h.status} · {h.handoff_mode}
                        </span>
                        <span className="text-sm font-bold text-slate-900">{h.display_name}</span>
                        <span className="font-mono text-[11px] text-slate-400">
                          {h.id} · 만료 {h.expires_at.slice(11, 16)}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => void handleCopyArtifact(h.prompt_payload)}
                          className="inline-flex items-center gap-1 rounded-xl border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                        >
                          <Copy className="h-3.5 w-3.5" /> 지시서 복사
                        </button>
                        <button
                          type="button"
                          onClick={() => void bridgeApi.cancelHandoff(h.id).then(() => loadAll())}
                          className="rounded-xl border border-slate-200 px-2.5 py-1.5 text-xs text-slate-500 hover:bg-rose-50 hover:text-rose-600"
                        >
                          취소
                        </button>
                      </div>
                    </div>

                    <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded-xl border border-slate-200 bg-[#FAF9F5] p-3 font-mono text-xs text-slate-700">
                      {h.prompt_payload}
                    </pre>

                    <div className="flex flex-col gap-2 sm:flex-row">
                      <textarea
                        rows={2}
                        value={handoffResults[h.id] ?? ""}
                        onChange={(e) =>
                          setHandoffResults((prev) => ({ ...prev, [h.id]: e.target.value }))
                        }
                        placeholder="외부 앱에서 실행한 결과를 여기에 붙여넣고 등록하면 Writer 최종 보고서로 자동 아카이브됩니다."
                        className="flex-1 rounded-xl border border-slate-200 px-3 py-2 text-xs text-slate-900 focus:border-[#2563EB] focus:outline-none"
                      />
                      <button
                        type="button"
                        disabled={isCompleting}
                        onClick={() => void handleCompleteHandoff(h.id)}
                        className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-xl bg-[#0D9488] px-4 py-2 text-xs font-semibold text-white hover:bg-teal-700 disabled:opacity-50"
                      >
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        {isCompleting ? "등록 중..." : "결과 등록"}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {approvals.length === 0 && activeHandoffs.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-10 text-center">
              <CheckCircle2 className="mx-auto h-7 w-7 text-emerald-500" />
              <p className="mt-2 text-sm font-semibold text-slate-800">결재 대기 중인 항목이 없습니다</p>
              <p className="mt-1 text-xs text-slate-500">
                고위험 액션 또는 HITL 결재 옵션을 켠 작업이 완료되면 체크포인트와 초안이 여기에 도착합니다.
              </p>
            </div>
          ) : (
            approvals.map((ap) => {
              const busy = decidingTaskId === ap.id;
              const isHighRisk = ap.risk_level === "high";
              return (
                <div
                  key={ap.id}
                  className={`space-y-3 rounded-2xl border bg-white p-5 shadow-sm ${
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
                      <h3 className="mt-1.5 text-base font-bold text-slate-900">{ap.title}</h3>
                      <p className="text-xs text-slate-500">
                        담당: {ap.agent_name} {ap.agent_role ? `(${ap.agent_role})` : ""}
                      </p>
                    </div>
                  </div>

                  <div className="max-h-80 overflow-auto rounded-xl border border-slate-200 bg-[#FAF9F5] p-4 text-slate-800">
                    <RichBody body={ap.draft_output || "(초안 내용 없음)"} format="markdown" />
                  </div>

                  <div className="flex flex-col gap-2 sm:flex-row">
                    <input
                      type="text"
                      value={commentsByTask[ap.id] ?? ""}
                      onChange={(e) =>
                        setCommentsByTask((prev) => ({ ...prev, [ap.id]: e.target.value }))
                      }
                      placeholder="reviewer_note: 승인 메모 또는 수정 요청 피드백 (수정 요청 시 필수)"
                      className="flex-1 rounded-xl border border-slate-200 px-3 py-2 text-xs text-slate-900 focus:border-[#2563EB] focus:outline-none"
                    />
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleDecision(ap.id, "reject")}
                        className="inline-flex items-center gap-1 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-semibold text-rose-700 hover:bg-rose-100 disabled:opacity-50"
                      >
                        <XCircle className="h-3.5 w-3.5" /> 반려
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleDecision(ap.id, "request_edits")}
                        className="inline-flex items-center gap-1.5 rounded-xl border border-amber-300 bg-amber-50 px-3.5 py-2 text-xs font-semibold text-amber-800 hover:bg-amber-100 disabled:opacity-50"
                      >
                        <RotateCcw className="h-3.5 w-3.5" /> 수정 요청
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleDecision(ap.id, "approve")}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-[#0D9488] px-4 py-2 text-xs font-semibold text-white hover:bg-teal-700 disabled:opacity-50"
                      >
                        <CheckCircle2 className="h-3.5 w-3.5" /> 승인 (Approve)
                      </button>
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      )}

      {/* 4) AGENTS (13 Roles + 9 External Presets + Dynamic CRUD) */}
      {subTab === "agents" && (
        <div className="space-y-4">
          <form
            onSubmit={handleCreateAgent}
            className="space-y-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm"
          >
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-bold text-slate-900">새 에이전트 배치</h2>
              {pendingSlotPos && (
                <span className="rounded-full bg-blue-50 px-2.5 py-0.5 font-mono text-[11px] text-[#2563EB]">
                  슬롯 좌표 ({Math.round(pendingSlotPos.x)}, {Math.round(pendingSlotPos.y)})
                </span>
              )}
            </div>

            {/* 9 External Presets */}
            <div>
              <p className="mb-1.5 text-xs font-semibold text-slate-600">외부 / 내부 프리셋 (9종)</p>
              <div className="flex flex-wrap gap-1.5">
                {EXTERNAL_PRESETS.map((p) => (
                  <button
                    key={p.key}
                    type="button"
                    onClick={() => {
                      setNewPresetKey(p.key);
                      setNewConnType(p.connType);
                      setNewEndpoint(p.defaultEndpoint);
                      if (!newName.trim()) setNewName(`${p.name} · ${newRole}`);
                    }}
                    className={`rounded-full px-3 py-1 text-xs font-medium transition ${
                      newPresetKey === p.key
                        ? "bg-slate-900 text-white"
                        : "border border-slate-200 bg-slate-50 text-slate-700 hover:border-slate-400"
                    }`}
                  >
                    {p.name}{" "}
                    <span className="ml-1 opacity-70">{p.connType}</span>
                  </button>
                ))}
              </div>
            </div>

            {/* 13 Role Templates */}
            <div>
              <p className="mb-1.5 text-xs font-semibold text-slate-600">역할 템플릿 (13종)</p>
              <div className="flex flex-wrap gap-1.5">
                {ROLE_TEMPLATES.map((rt) => (
                  <button
                    key={rt.key}
                    type="button"
                    onClick={() => {
                      setNewRole(rt.role);
                      setNewConnType(rt.defaultConn);
                    }}
                    title={rt.desc}
                    className={`rounded-lg px-2.5 py-1 text-xs transition ${
                      newRole === rt.role
                        ? "bg-[#2563EB] font-semibold text-white"
                        : "border border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
                    }`}
                  >
                    {rt.role}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid gap-2 md:grid-cols-4">
              <input
                type="text"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="에이전트 이름 (예: 리서치 담당)"
                className="rounded-xl border border-slate-200 px-3 py-2 text-xs text-slate-900 focus:border-[#2563EB] focus:outline-none"
              />
              <select
                value={newConnType}
                onChange={(e) => setNewConnType(e.target.value as OfficeConnType)}
                className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 focus:border-[#2563EB] focus:outline-none"
              >
                {CONN_TYPES.map((ct) => (
                  <option key={ct} value={ct}>
                    연결 배지: {ct}
                  </option>
                ))}
              </select>
              <input
                type="text"
                value={newEndpoint}
                onChange={(e) => setNewEndpoint(e.target.value)}
                placeholder="peer://auto | peer://agy-1 | https://..."
                className="rounded-xl border border-slate-200 px-3 py-2 font-mono text-xs text-slate-900 focus:border-[#2563EB] focus:outline-none"
              />
              <button
                type="submit"
                disabled={creatingAgent}
                className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
              >
                <Plus className="h-3.5 w-3.5" />
                {creatingAgent ? "배치 중..." : "오피스에 추가"}
              </button>
            </div>
          </form>

          {/* Current deployed agents */}
          <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-3">
            {agents.map((a) => (
              <div
                key={a.id}
                className="flex flex-col justify-between gap-2 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-sm font-semibold text-slate-900">{a.name}</span>
                      <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-700">
                        {a.conn_type}
                      </span>
                    </div>
                    <p className="text-xs text-slate-500">
                      {a.role} {a.preset_key ? `· preset:${a.preset_key}` : ""}
                    </p>
                    <p className="mt-1 truncate font-mono text-[11px] text-slate-400">
                      {a.endpoint || "(시뮬레이터 폴백)"}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleRemoveAgent(a.id)}
                    className="rounded-lg p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                    title="삭제"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
                {/* Daily quota gauge */}
                {(() => {
                  const u = usageByAgentId.get(a.id);
                  if (!u) return null;
                  const barColor =
                    u.usage_pct >= 100
                      ? "#DC2626"
                      : u.usage_pct >= 80
                      ? "#D97706"
                      : "#0D9488";
                  return (
                    <div className="space-y-1 pt-1">
                      <div className="flex items-center justify-between text-[11px] text-slate-500">
                        <span>일일 한도 (동시성 {u.max_concurrency})</span>
                        <span className="font-mono tabular-nums">
                          {u.tokens_used.toLocaleString()} / {u.daily_token_limit.toLocaleString()} tok ({u.usage_pct}%)
                        </span>
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-100">
                        <div
                          className="h-full rounded-full transition-all"
                          style={{ width: `${Math.min(100, u.usage_pct)}%`, backgroundColor: barColor }}
                        />
                      </div>
                    </div>
                  );
                })()}
                <div className="flex items-center justify-between border-t border-slate-100 pt-2">
                  <span className="text-[11px] text-slate-500">상태: {a.status}</span>
                  <button
                    type="button"
                    onClick={() => void handleToggleAgent(a)}
                    className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium transition ${
                      a.enabled
                        ? "bg-teal-50 text-[#0D9488] hover:bg-teal-100"
                        : "bg-slate-100 text-slate-500 hover:bg-slate-200"
                    }`}
                  >
                    <SlidersHorizontal className="h-3 w-3" />
                    {a.enabled ? "ON" : "OFF"}
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 5) ARTIFACTS */}
      {subTab === "artifacts" && (
        <div className="grid gap-4 lg:grid-cols-3">
          <div className="space-y-2">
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
                      <span className="font-mono text-[10px] text-slate-400">{art.id}</span>
                    </div>
                    <p className="mt-1 text-xs text-slate-500">
                      {ag ? ag.name : "에이전트"} · task {art.task_id}
                    </p>
                    <p className="mt-0.5 font-mono text-[10px] text-slate-400">{art.created_at}</p>
                  </button>
                );
              })
            )}
          </div>

          <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm lg:col-span-2">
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
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void handleCopyArtifact(selectedArtifact.content)}
                      className="inline-flex items-center gap-1 rounded-xl border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                    >
                      <Copy className="h-3.5 w-3.5" /> 복사
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        void officeApi.deleteArtifact(selectedArtifact.id).then(() => {
                          setSelectedArtifactId(null);
                          return loadAll();
                        })
                      }
                      className="inline-flex items-center gap-1 rounded-xl border border-rose-200 px-3 py-1.5 text-xs font-medium text-rose-600 hover:bg-rose-50"
                    >
                      <Trash2 className="h-3.5 w-3.5" /> 삭제
                    </button>
                  </div>
                </div>
                <div className="text-slate-800">
                  <RichBody body={selectedArtifact.content} format="markdown" />
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
