import { useCallback, useEffect, useMemo, useState } from "react";
import {
  CheckCircle2,
  Clock,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  Save,
  Trash2,
  XCircle,
  Zap,
} from "lucide-react";
import {
  AutomationItem,
  AutomationRunLog,
  AutomationScheduleType,
  automationsApi,
} from "../lib/automationsApi";
import { confirmAction } from "../lib/confirm";
import { Modal } from "./ui/Modal";

interface AutomationsViewProps {
  refreshSignal: number;
  onNotify: (title: string, subtitle: string, variant?: "success" | "error") => void;
}

const STATUS_BADGE: Record<string, { label: string; cls: string }> = {
  idle: { label: "대기", cls: "bg-slate-100 text-slate-600" },
  running: { label: "실행 중", cls: "bg-sky-50 text-sky-700 ring-1 ring-sky-200" },
  success: { label: "성공", cls: "bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200" },
  failed: { label: "실패", cls: "bg-rose-50 text-rose-700 ring-1 ring-rose-200" },
};

const SCHEDULE_PLACEHOLDERS: Record<AutomationScheduleType, string> = {
  daily: "09:00",
  interval: "60m (또는 2h)",
  weekly: "mon,wed,fri:09:00",
  once: "2026-12-25T09:00",
};

function fmtTime(iso: string | null): string {
  if (!iso) return "-";
  return iso.replace("T", " ").slice(0, 16);
}

export function AutomationsView({ refreshSignal, onNotify }: AutomationsViewProps) {
  const [items, setItems] = useState<AutomationItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [runs, setRuns] = useState<AutomationRunLog[]>([]);
  const [loadingRuns, setLoadingRuns] = useState(false);

  // Create modal
  const [showCreate, setShowCreate] = useState(false);
  const [creating, setCreating] = useState(false);
  const [cName, setCName] = useState("");
  const [cDesc, setCDesc] = useState("");
  const [cPrompt, setCPrompt] = useState("");
  const [cTarget, setCTarget] = useState("any");
  const [cSchedType, setCSchedType] = useState<AutomationScheduleType>("daily");
  const [cSchedExpr, setCSchedExpr] = useState("09:00");

  // Edit detail state
  const [editDesc, setEditDesc] = useState("");
  const [editPrompt, setEditPrompt] = useState("");
  const [editSchedType, setEditSchedType] = useState<AutomationScheduleType>("daily");
  const [editSchedExpr, setEditSchedExpr] = useState("09:00");
  const [editTarget, setEditTarget] = useState("any");
  const [savingEdit, setSavingEdit] = useState(false);

  const loadAll = useCallback(async () => {
    try {
      const list = await automationsApi.list();
      setItems(list);
      setSelectedId((prev) => (prev && list.some((i) => i.id === prev) ? prev : list[0]?.id ?? null));
    } catch (err) {
      onNotify("자동화 목록 로드 실패", err instanceof Error ? err.message : String(err), "error");
    } finally {
      setLoading(false);
    }
  }, [onNotify]);

  useEffect(() => {
    void loadAll();
  }, [loadAll, refreshSignal]);

  const selected = useMemo(
    () => items.find((i) => i.id === selectedId) ?? null,
    [items, selectedId]
  );

  const loadRuns = useCallback(async (id: string) => {
    setLoadingRuns(true);
    try {
      const data = await automationsApi.listRuns(id, 30);
      setRuns(data);
    } catch {
      setRuns([]);
    } finally {
      setLoadingRuns(false);
    }
  }, []);

  useEffect(() => {
    if (!selected) {
      setRuns([]);
      return;
    }
    setEditDesc(selected.description);
    setEditPrompt(selected.prompt);
    setEditSchedType(selected.schedule_type);
    setEditSchedExpr(selected.schedule_expr);
    setEditTarget(selected.target_agent);
    void loadRuns(selected.id);
  }, [selected?.id, selected?.updated_at, loadRuns]);

  const handleToggle = async (item: AutomationItem) => {
    try {
      const updated = await automationsApi.patch(item.id, { enabled: !item.enabled });
      setItems((prev) => prev.map((x) => (x.id === updated.id ? updated : x)));
      onNotify(
        updated.enabled ? "자동화 켜짐" : "자동화 꺼짐",
        `${updated.name}${updated.next_run_at ? ` · 다음 실행 ${fmtTime(updated.next_run_at)}` : ""}`
      );
    } catch (err) {
      onNotify("상태 변경 실패", err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleRunNow = async (item: AutomationItem) => {
    try {
      await automationsApi.runNow(item.id);
      onNotify("자동화 수동 실행 시작", item.name);
      await loadAll();
      if (selectedId === item.id) void loadRuns(item.id);
    } catch (err) {
      onNotify("실행 실패", err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleDelete = async (item: AutomationItem) => {
    const ok = await confirmAction({
      title: "자동화 삭제",
      message: `"${item.name}" 자동화 작업과 실행 로그를 삭제할까요?`,
      confirmLabel: "삭제",
      danger: true,
    });
    if (!ok) return;
    try {
      await automationsApi.remove(item.id);
      onNotify("자동화 삭제됨", item.name);
      await loadAll();
    } catch (err) {
      onNotify("삭제 실패", err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cName.trim() || !cPrompt.trim() || creating) return;
    setCreating(true);
    try {
      const created = await automationsApi.create({
        name: cName.trim(),
        description: cDesc.trim(),
        prompt: cPrompt.trim(),
        target_agent: cTarget.trim() || "any",
        schedule_type: cSchedType,
        schedule_expr: cSchedExpr.trim() || "09:00",
        enabled: true,
      });
      setCName("");
      setCDesc("");
      setCPrompt("");
      setShowCreate(false);
      setSelectedId(created.id);
      onNotify("자동화 등록 완료", `${created.name} (${created.schedule_label})`);
      await loadAll();
    } catch (err) {
      onNotify("자동화 등록 실패", err instanceof Error ? err.message : String(err), "error");
    } finally {
      setCreating(false);
    }
  };

  const handleSaveEdit = async () => {
    if (!selected || savingEdit) return;
    setSavingEdit(true);
    try {
      const updated = await automationsApi.patch(selected.id, {
        description: editDesc,
        prompt: editPrompt,
        schedule_type: editSchedType,
        schedule_expr: editSchedExpr,
        target_agent: editTarget,
      });
      setItems((prev) => prev.map((x) => (x.id === updated.id ? updated : x)));
      onNotify("자동화 수정 저장됨", `${updated.name} (${updated.schedule_label})`);
    } catch (err) {
      onNotify("저장 실패", err instanceof Error ? err.message : String(err), "error");
    } finally {
      setSavingEdit(false);
    }
  };

  const activeCount = items.filter((i) => i.enabled).length;
  const totalRuns = items.reduce((acc, i) => acc + i.run_count, 0);

  return (
    <div className="space-y-4">
      {/* Header + Summary */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-white px-4 py-3.5 shadow-sm">
        <div className="flex items-center gap-3">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-amber-50 text-amber-600 ring-1 ring-amber-200/70">
            <Zap className="h-4.5 w-4.5" />
          </div>
          <div>
            <h1 className="text-base font-bold tracking-tight text-slate-900">자동화 대시보드</h1>
            <p className="text-xs text-slate-500">
              Agy가 생성한 반복·예약 작업과 시작 시기·ON/OFF·실행 로그를 한곳에서 관리합니다.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded-full bg-slate-100 px-2.5 py-1 font-mono text-xs font-semibold text-slate-700">
            전체 {items.length}
          </span>
          <span className="rounded-full bg-emerald-50 px-2.5 py-1 font-mono text-xs font-semibold text-emerald-700">
            활성 {activeCount}
          </span>
          <span className="rounded-full bg-blue-50 px-2.5 py-1 font-mono text-xs font-semibold text-[#2563EB]">
            누적 실행 {totalRuns}
          </span>
          <button
            type="button"
            onClick={() => void loadAll()}
            className="inline-flex h-8 w-8 items-center justify-center rounded-xl border border-slate-200 text-slate-600 hover:bg-slate-50"
            title="새로고침"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          </button>
          <button
            type="button"
            onClick={() => setShowCreate(true)}
            className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-3.5 py-2 text-xs font-semibold text-white hover:bg-slate-800"
          >
            <Plus className="h-3.5 w-3.5" /> 새 자동화
          </button>
        </div>
      </div>

      {/* Main 2-Column Split */}
      <div className="grid items-start gap-4 lg:grid-cols-12">
        {/* Left: Automation List */}
        <div className="min-w-0 space-y-2.5 lg:col-span-5 lg:max-h-[calc(100dvh-10rem)] lg:overflow-y-auto lg:pr-1">
          {items.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-10 text-center">
              <Clock className="mx-auto h-8 w-8 text-slate-300" />
              <p className="mt-2.5 text-sm font-semibold text-slate-800">등록된 자동화 작업이 없습니다</p>
              <p className="mt-1 text-xs text-slate-500">
                우측 상단 <b>+ 새 자동화</b> 버튼으로 추가하거나, Agy에게 &quot;매일 9시에 AI 뉴스 요약 자동화 만들어줘&quot;라고 지시하면 여기에 자동 등록됩니다.
              </p>
            </div>
          ) : (
            items.map((item) => {
              const st = STATUS_BADGE[item.last_status] ?? STATUS_BADGE.idle;
              const isSelected = selected?.id === item.id;
              return (
                <div
                  key={item.id}
                  onClick={() => setSelectedId(item.id)}
                  className={`cursor-pointer rounded-2xl border bg-white p-4 shadow-sm transition ${
                    isSelected
                      ? "border-[#2563EB] ring-2 ring-[#2563EB]/15"
                      : "border-slate-200 hover:border-slate-300"
                  } ${item.enabled ? "" : "opacity-65"}`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${st.cls}`}>
                          {st.label}
                        </span>
                        <span className="rounded-full bg-amber-50 px-2 py-0.5 text-[10px] font-semibold text-amber-800">
                          {item.schedule_label}
                        </span>
                        <span className="font-mono text-[10px] text-slate-400">by {item.created_by}</span>
                      </div>
                      <h3 className="mt-1.5 truncate text-sm font-bold text-slate-900">{item.name}</h3>
                      {item.description && (
                        <p className="mt-0.5 line-clamp-2 text-xs text-slate-500">{item.description}</p>
                      )}
                    </div>

                    {/* ON/OFF Switch */}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleToggle(item);
                      }}
                      className={`shrink-0 rounded-full px-2.5 py-1 text-[11px] font-bold transition ${
                        item.enabled
                          ? "bg-emerald-500 text-white hover:bg-emerald-600"
                          : "bg-slate-200 text-slate-600 hover:bg-slate-300"
                      }`}
                    >
                      {item.enabled ? "ON" : "OFF"}
                    </button>
                  </div>

                  <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-2.5 text-[11px] text-slate-500">
                    <div className="flex flex-wrap items-center gap-2 font-mono">
                      <span>대상: {item.target_agent}</span>
                      <span>·</span>
                      <span>다음: {item.enabled ? fmtTime(item.next_run_at) : "중지됨"}</span>
                    </div>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleRunNow(item);
                        }}
                        className="inline-flex items-center gap-1 rounded-lg bg-slate-900 px-2 py-1 text-[11px] font-semibold text-white hover:bg-slate-800"
                      >
                        <Play className="h-3 w-3" /> 실행
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleDelete(item);
                        }}
                        className="rounded-lg p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                        title="삭제"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Right: Selected Automation Detail + Execution Logs */}
        <div className="min-w-0 space-y-4 lg:sticky lg:top-4 lg:col-span-7 lg:max-h-[calc(100dvh-10rem)] lg:overflow-y-auto">
          {!selected ? (
            <div className="rounded-2xl border border-slate-200 bg-white p-8 text-center text-xs text-slate-400 shadow-sm">
              좌측 목록에서 자동화 작업을 선택하면 작업 내용·시작 시기 설정과 실행 로그를 확인할 수 있습니다.
            </div>
          ) : (
            <>
              {/* Editable Details */}
              <div className="space-y-3 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
                  <div>
                    <h2 className="text-base font-bold text-slate-900">{selected.name}</h2>
                    <p className="font-mono text-[11px] text-slate-400">
                      {selected.id} · 누적 {selected.run_count}회 · 최근 실행 {fmtTime(selected.last_run_at)}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void handleRunNow(selected)}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100"
                    >
                      <Play className="h-3.5 w-3.5" /> 지금 실행
                    </button>
                    <button
                      type="button"
                      disabled={savingEdit}
                      onClick={() => void handleSaveEdit()}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-[#2563EB] px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
                    >
                      <Save className="h-3.5 w-3.5" /> {savingEdit ? "저장 중..." : "변경 저장"}
                    </button>
                  </div>
                </div>

                <div className="grid gap-3 sm:grid-cols-3">
                  <div className="space-y-1">
                    <label className="text-[11px] font-semibold text-slate-600">시작 시기 유형</label>
                    <select
                      value={editSchedType}
                      onChange={(e) => setEditSchedType(e.target.value as AutomationScheduleType)}
                      className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 outline-none focus:border-[#2563EB]"
                    >
                      <option value="daily">매일 (HH:MM)</option>
                      <option value="interval">주기 반복 (30m / 2h)</option>
                      <option value="weekly">매주 (mon,fri:09:00)</option>
                      <option value="once">1회 예약 (ISO 시각)</option>
                    </select>
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] font-semibold text-slate-600">시작 시각 / 주기</label>
                    <input
                      type="text"
                      value={editSchedExpr}
                      onChange={(e) => setEditSchedExpr(e.target.value)}
                      placeholder={SCHEDULE_PLACEHOLDERS[editSchedType]}
                      className="w-full rounded-xl border border-slate-200 px-3 py-2 font-mono text-xs text-slate-900 outline-none focus:border-[#2563EB]"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] font-semibold text-slate-600">실행 대상</label>
                    <input
                      type="text"
                      value={editTarget}
                      onChange={(e) => setEditTarget(e.target.value)}
                      placeholder="any | agy-1 | pickle"
                      className="w-full rounded-xl border border-slate-200 px-3 py-2 font-mono text-xs text-slate-900 outline-none focus:border-[#2563EB]"
                    />
                  </div>
                </div>

                <div className="space-y-1">
                  <label className="text-[11px] font-semibold text-slate-600">설명</label>
                  <input
                    type="text"
                    value={editDesc}
                    onChange={(e) => setEditDesc(e.target.value)}
                    placeholder="이 자동화가 무엇을 하는지 간단히 설명"
                    className="w-full rounded-xl border border-slate-200 px-3 py-2 text-xs text-slate-900 outline-none focus:border-[#2563EB]"
                  />
                </div>

                <div className="space-y-1">
                  <label className="text-[11px] font-semibold text-slate-600">작업 내용 (실행 프롬프트)</label>
                  <textarea
                    rows={4}
                    value={editPrompt}
                    onChange={(e) => setEditPrompt(e.target.value)}
                    className="w-full rounded-xl border border-slate-200 px-3 py-2 text-xs leading-relaxed text-slate-900 outline-none focus:border-[#2563EB]"
                  />
                </div>
              </div>

              {/* Execution Logs */}
              <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-bold text-slate-900">실행 로그 ({runs.length}건)</h3>
                  <button
                    type="button"
                    onClick={() => void loadRuns(selected.id)}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-50"
                  >
                    <RefreshCw className={`h-3 w-3 ${loadingRuns ? "animate-spin" : ""}`} /> 로그 갱신
                  </button>
                </div>

                {runs.length === 0 ? (
                  <p className="mt-4 rounded-xl border border-dashed border-slate-200 p-6 text-center text-xs text-slate-400">
                    아직 실행 로그가 없습니다. 상단 <b>지금 실행</b>을 누르거나 예약 시각이 되면 로그가 기록됩니다.
                  </p>
                ) : (
                  <div className="mt-3 space-y-2.5">
                    {runs.map((r) => (
                      <div key={r.id} className="rounded-xl border border-slate-200 bg-slate-50/70 p-3 text-xs">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            {r.status === "success" ? (
                              <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                            ) : r.status === "failed" ? (
                              <XCircle className="h-4 w-4 text-rose-600" />
                            ) : (
                              <Loader2 className="h-4 w-4 animate-spin text-sky-600" />
                            )}
                            <span className="font-mono font-semibold text-slate-800">#{r.id}</span>
                            <span className="rounded bg-white px-1.5 py-0.5 text-[10px] font-medium text-slate-600 ring-1 ring-slate-200">
                              {r.trigger_type === "manual" ? "수동 실행" : "예약 실행"}
                            </span>
                            <span className="font-mono text-[11px] text-slate-500">
                              {fmtTime(r.started_at)}
                            </span>
                          </div>
                          <span className="font-mono text-[11px] text-slate-400">
                            {r.duration_ms > 0 ? `${(r.duration_ms / 1000).toFixed(1)}s` : "-"}
                          </span>
                        </div>
                        {r.error_text && (
                          <p className="mt-2 rounded-lg bg-rose-50 px-2.5 py-1.5 font-mono text-[11px] text-rose-700">
                            {r.error_text}
                          </p>
                        )}
                        {r.output_preview && (
                          <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap rounded-lg border border-slate-200 bg-white p-2.5 font-sans text-[11.5px] leading-relaxed text-slate-700">
                            {r.output_preview}
                          </pre>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>

      {/* Create Automation Modal */}
      <Modal
        open={showCreate}
        title="새 자동화 작업 등록"
        onClose={() => setShowCreate(false)}
        maxWidth="lg"
        disableClose={creating}
      >
        <form onSubmit={handleCreate} className="space-y-3.5">
          <div className="space-y-1">
            <label className="text-[11px] font-semibold text-slate-600">작업명</label>
            <input
              type="text"
              required
              value={cName}
              onChange={(e) => setCName(e.target.value)}
              placeholder="예: 매일 아침 AI 트렌드 브리핑"
              className="w-full rounded-xl border border-slate-200 px-3 py-2 text-[16px] text-slate-900 outline-none focus:border-[#2563EB] md:text-xs"
            />
          </div>
          <div className="space-y-1">
            <label className="text-[11px] font-semibold text-slate-600">설명</label>
            <input
              type="text"
              value={cDesc}
              onChange={(e) => setCDesc(e.target.value)}
              placeholder="이 자동화의 목적을 한 줄로 적어두세요"
              className="w-full rounded-xl border border-slate-200 px-3 py-2 text-[16px] text-slate-900 outline-none focus:border-[#2563EB] md:text-xs"
            />
          </div>
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1">
              <label className="text-[11px] font-semibold text-slate-600">시작 시기 유형</label>
              <select
                value={cSchedType}
                onChange={(e) => {
                  const next = e.target.value as AutomationScheduleType;
                  setCSchedType(next);
                  setCSchedExpr(
                    next === "daily"
                      ? "09:00"
                      : next === "interval"
                      ? "60m"
                      : next === "weekly"
                      ? "mon,wed,fri:09:00"
                      : ""
                  );
                }}
                className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 outline-none focus:border-[#2563EB]"
              >
                <option value="daily">매일</option>
                <option value="interval">주기 반복</option>
                <option value="weekly">매주</option>
                <option value="once">1회 예약</option>
              </select>
            </div>
            <div className="space-y-1">
              <label className="text-[11px] font-semibold text-slate-600">시작 시각 / 주기</label>
              <input
                type="text"
                required
                value={cSchedExpr}
                onChange={(e) => setCSchedExpr(e.target.value)}
                placeholder={SCHEDULE_PLACEHOLDERS[cSchedType]}
                className="w-full rounded-xl border border-slate-200 px-3 py-2 font-mono text-[16px] text-slate-900 outline-none focus:border-[#2563EB] md:text-xs"
              />
            </div>
            <div className="space-y-1">
              <label className="text-[11px] font-semibold text-slate-600">실행 대상</label>
              <input
                type="text"
                value={cTarget}
                onChange={(e) => setCTarget(e.target.value)}
                placeholder="any | agy-1 | pickle"
                className="w-full rounded-xl border border-slate-200 px-3 py-2 font-mono text-[16px] text-slate-900 outline-none focus:border-[#2563EB] md:text-xs"
              />
            </div>
          </div>
          <div className="space-y-1">
            <label className="text-[11px] font-semibold text-slate-600">작업 내용 (프롬프트)</label>
            <textarea
              rows={4}
              required
              value={cPrompt}
              onChange={(e) => setCPrompt(e.target.value)}
              placeholder="실행 시 에이전트에게 전달할 지시 내용을 입력하세요"
              className="w-full rounded-xl border border-slate-200 px-3 py-2 text-[16px] text-slate-900 outline-none focus:border-[#2563EB] md:text-xs"
            />
          </div>
          <div className="flex justify-end gap-2 border-t border-slate-100 pt-3">
            <button
              type="button"
              onClick={() => setShowCreate(false)}
              className="rounded-xl border border-slate-200 px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              취소
            </button>
            <button
              type="submit"
              disabled={creating || !cName.trim() || !cPrompt.trim()}
              className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
            >
              <Plus className="h-3.5 w-3.5" /> {creating ? "등록 중..." : "자동화 등록"}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
