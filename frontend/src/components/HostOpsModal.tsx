import { FormEvent, useCallback, useEffect, useState } from "react";
import { Play, Plus, RefreshCw, Server, ShieldAlert, Terminal, Trash2, X } from "lucide-react";
import {
  deleteOpsAgent,
  execOpsCommand,
  isAbortError,
  listOpsCommands,
  OpsAgentInfo,
  OpsCommandItem,
  registerOpsAgent,
} from "../lib/api";
import { confirmAction } from "../lib/confirm";
import { AlertBanner, Badge, Button, Modal } from "./ui";

interface HostOpsModalProps {
  open: boolean;
  onClose: () => void;
  onNotify: (title: string, subtitle: string, variant?: "success" | "error") => void;
}

const OPS_PRESETS = [
  { label: "컨테이너 상태", cmd: "docker ps --format 'table {{.Names}}\\t{{.Status}}'" },
  {
    label: "권한 복구",
    cmd: "docker exec -u root agy-agent chown -R 1000:1000 /workspace",
  },
  {
    label: "스케줄러 상태",
    cmd: "docker exec -u node agy-agent bash /workspace/schedule-dashboard/daemon.sh status",
  },
  { label: "디스크 용량", cmd: "df -h / /workspace" },
];

export function HostOpsModal({ open, onClose, onNotify }: HostOpsModalProps) {
  const [agents, setAgents] = useState<OpsAgentInfo[]>([]);
  const [selectedAgent, setSelectedAgent] = useState<string>("");
  const [agentOnline, setAgentOnline] = useState(false);
  const [items, setItems] = useState<OpsCommandItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [command, setCommand] = useState("");
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Direct DockFile Agent registration form
  const [showAddForm, setShowAddForm] = useState(false);
  const [newAgentId, setNewAgentId] = useState("");
  const [newDisplayName, setNewDisplayName] = useState("");
  const [newAgentUrl, setNewAgentUrl] = useState("");
  const [newAgentToken, setNewAgentToken] = useState("");
  const [savingAgent, setSavingAgent] = useState(false);

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError(null);
    try {
      const res = await listOpsCommands(20, signal);
      if (signal?.aborted) return;
      const list = Array.isArray(res.agents) ? res.agents : [];
      setAgents(list);
      setAgentOnline(Boolean(res.agent_online));
      setItems(Array.isArray(res.items) ? res.items : []);
      setSelectedAgent((prev) => {
        if (prev && list.some((a) => a.agent_id === prev)) return prev;
        const firstOnline = list.find((a) => a.online);
        return firstOnline?.agent_id || list[0]?.agent_id || "";
      });
    } catch (err) {
      if (isAbortError(err)) return;
      setError(err instanceof Error ? err.message : "호스트 명령 내역을 불러오지 못했습니다.");
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [open, load]);

  const handleRegisterAgent = async (e: FormEvent) => {
    e.preventDefault();
    const id = newAgentId.trim();
    const url = newAgentUrl.trim();
    const token = newAgentToken.trim();
    if (!id || !url || !token || savingAgent) return;
    setSavingAgent(true);
    setError(null);
    try {
      const res = await registerOpsAgent({
        agent_id: id,
        display_name: newDisplayName.trim() || id,
        agent_url: url,
        agent_token: token,
      });
      setShowAddForm(false);
      setNewAgentId("");
      setNewDisplayName("");
      setNewAgentUrl("");
      setNewAgentToken("");
      setSelectedAgent(res.agent_id);
      await load();
      if (res.online) {
        onNotify("서버 연결 완료", `${res.display_name || res.agent_id} (온라인)`);
      } else {
        onNotify("서버 등록됨 (오프라인)", "주소·토큰 또는 Tailscale 연결을 확인하세요.", "error");
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "서버 등록에 실패했습니다.";
      setError(msg);
      onNotify("서버 등록 실패", msg, "error");
    } finally {
      setSavingAgent(false);
    }
  };

  const handleDeleteAgent = async (agent: OpsAgentInfo) => {
    const ok = await confirmAction({
      title: "서버 연결 해제",
      message: `${agent.display_name || agent.agent_id} 연결을 목록에서 삭제할까요?`,
      confirmLabel: "삭제",
      danger: true,
    });
    if (!ok) return;
    try {
      await deleteOpsAgent(agent.agent_id);
      onNotify("서버 삭제 완료", agent.display_name || agent.agent_id);
      await load();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "서버 삭제에 실패했습니다.";
      setError(msg);
    }
  };

  const runCommand = async (rawCmd: string) => {
    const clean = rawCmd.trim();
    if (!clean || running) return;
    setRunning(true);
    setError(null);
    try {
      const res = await execOpsCommand({
        command: clean,
        agent_id: selectedAgent || undefined,
        wait: true,
        timeout: 30,
      });
      setCommand("");
      void load();
      if (res.status === "done") {
        onNotify("호스트 명령 완료", `#${res.id} (${res.agent_id || "기본"}) exit 0`);
      } else if (res.status === "queued" || res.status === "running") {
        onNotify("호스트 명령 대기 중", "에이전트가 실행 중입니다. 잠시 후 새로고침하세요.");
      } else {
        onNotify("호스트 명령 실패", res.stderr.slice(0, 80) || `exit ${res.exit_code}`, "error");
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "명령 실행에 실패했습니다.";
      setError(msg);
      onNotify("명령 차단/실패", msg, "error");
    } finally {
      setRunning(false);
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    void runCommand(command);
  };

  const activeAgentObj = agents.find((a) => a.agent_id === selectedAgent) || null;

  return (
    <Modal open={open} title="호스트 · 도커 명령 실행" onClose={onClose} maxWidth="lg">
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Badge
              tone={agentOnline ? "success" : "neutral"}
              shape="pill"
              dot
              pulseDot={agentOnline}
            >
              {agentOnline
                ? `에이전트 온라인 (${agents.filter((a) => a.online).length}/${agents.length})`
                : "연결된 서버 없음"}
            </Badge>
            <span className="inline-flex items-center gap-1 rounded-md bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-800">
              <ShieldAlert className="h-3 w-3" /> 삭제·파괴 명령 자동 차단
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setShowAddForm((v) => !v)}
            >
              {showAddForm ? <X className="h-3.5 w-3.5" /> : <Plus className="h-3.5 w-3.5" />}
              {showAddForm ? "닫기" : "서버 연결"}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={loading}
              onClick={() => void load()}
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            </Button>
          </div>
        </div>

        {/* Server selector pills */}
        {agents.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5">
            {agents.map((a) => {
              const isSelected = a.agent_id === selectedAgent;
              return (
                <div
                  key={a.agent_id}
                  className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-xs font-medium transition ${
                    isSelected
                      ? "border-slate-900 bg-slate-900 text-white"
                      : "border-slate-200 bg-white text-slate-700 hover:border-slate-300"
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => setSelectedAgent(a.agent_id)}
                    className="inline-flex items-center gap-1.5"
                  >
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${
                        a.online ? "bg-emerald-400" : "bg-slate-400"
                      }`}
                    />
                    <Server className="h-3 w-3 opacity-75" />
                    <span>{a.display_name || a.agent_id}</span>
                  </button>
                  {a.mode === "direct" && (
                    <button
                      type="button"
                      onClick={() => void handleDeleteAgent(a)}
                      title="서버 연결 삭제"
                      className={`ml-0.5 rounded p-0.5 transition ${
                        isSelected
                          ? "text-slate-300 hover:bg-slate-700 hover:text-white"
                          : "text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                      }`}
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* Inline DockFile Agent Registration Form */}
        {showAddForm && (
          <form
            onSubmit={handleRegisterAgent}
            className="space-y-2.5 rounded-xl border border-slate-200 bg-slate-50/80 p-3"
          >
            <p className="text-xs font-semibold text-slate-800">
              기존 DockFile Agent 연결 (Tailscale IP)
            </p>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <input
                type="text"
                value={newAgentId}
                onChange={(e) => setNewAgentId(e.target.value)}
                placeholder="서버 ID (예: host-1)"
                className="ui-input h-9 px-2.5 text-[16px] sm:text-xs"
                required
              />
              <input
                type="text"
                value={newDisplayName}
                onChange={(e) => setNewDisplayName(e.target.value)}
                placeholder="표시 이름 (예: 1번 rostor)"
                className="ui-input h-9 px-2.5 text-[16px] sm:text-xs"
              />
              <input
                type="url"
                value={newAgentUrl}
                onChange={(e) => setNewAgentUrl(e.target.value)}
                placeholder="에이전트 주소 (예: http://100.x.y.z:9090)"
                className="ui-input h-9 px-2.5 font-mono text-[16px] sm:text-xs"
                required
              />
              <input
                type="password"
                value={newAgentToken}
                onChange={(e) => setNewAgentToken(e.target.value)}
                placeholder="AGENT_TOKEN"
                className="ui-input h-9 px-2.5 font-mono text-[16px] sm:text-xs"
                required
              />
            </div>
            <div className="flex justify-end gap-1.5">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => setShowAddForm(false)}
              >
                취소
              </Button>
              <Button
                type="submit"
                variant="primary"
                size="sm"
                loading={savingAgent}
                disabled={savingAgent || !newAgentId.trim() || !newAgentUrl.trim() || !newAgentToken.trim()}
              >
                연결 테스트 및 저장
              </Button>
            </div>
          </form>
        )}

        {/* Quick Safe Presets */}
        <div className="flex flex-wrap gap-1.5">
          {OPS_PRESETS.map((p) => (
            <button
              key={p.label}
              type="button"
              disabled={running}
              onClick={() => setCommand(p.cmd)}
              className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-medium text-slate-700 transition hover:border-slate-300 hover:bg-slate-100 disabled:opacity-50"
            >
              {p.label}
            </button>
          ))}
        </div>

        {/* Command Input */}
        <form onSubmit={handleSubmit} className="flex flex-col gap-2 sm:flex-row">
          <input
            type="text"
            value={command}
            onChange={(e) => setCommand(e.target.value)}
            placeholder={
              activeAgentObj
                ? `[${activeAgentObj.display_name || activeAgentObj.agent_id}] 예: docker ps`
                : "예: docker ps, docker logs agy-hub --tail 30"
            }
            className="ui-input h-10 flex-1 px-3 font-mono text-[16px] sm:text-xs"
          />
          <Button
            type="submit"
            variant="primary"
            disabled={!command.trim() || running}
            loading={running}
            className="shrink-0"
          >
            {!running && <Play className="h-3.5 w-3.5" />}
            {running ? "실행 중..." : "실행"}
          </Button>
        </form>

        {error && <AlertBanner tone="error" message={error} onDismiss={() => setError(null)} />}

        {/* Recent Execution History (AI + User) */}
        <div className="space-y-2">
          <p className="text-xs font-semibold text-slate-600">
            최근 실행 이력 (AI · 사용자 공용)
          </p>
          {items.length === 0 ? (
            <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50/60 p-5 text-center text-xs text-slate-400">
              <Terminal className="mx-auto mb-1.5 h-5 w-5 text-slate-300" />
              실행 이력이 없습니다. 상단 <strong>서버 연결</strong> 버튼으로 기존 DockFile Agent를 등록하세요.
            </div>
          ) : (
            <div className="max-h-[40vh] space-y-2 overflow-y-auto pr-0.5">
              {items.map((it) => (
                <div
                  key={it.id}
                  className="rounded-xl border border-slate-200/80 bg-slate-50/70 p-3 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="font-mono text-2xs text-slate-400">#{it.id}</span>
                      {it.agent_id && (
                        <span className="rounded bg-indigo-50 px-1.5 py-0.5 font-mono text-[10px] font-medium text-indigo-700">
                          {it.agent_id}
                        </span>
                      )}
                      <Badge
                        tone={
                          it.status === "done"
                            ? "success"
                            : it.status === "blocked"
                            ? "warning"
                            : it.status === "failed"
                            ? "danger"
                            : "info"
                        }
                      >
                        {it.status === "done"
                          ? "완료"
                          : it.status === "blocked"
                          ? "차단됨"
                          : it.status === "failed"
                          ? `실패(${it.exit_code ?? "?"})`
                          : it.status === "running"
                          ? "실행 중"
                          : "대기"}
                      </Badge>
                      <span className="rounded bg-slate-200/70 px-1.5 py-0.5 font-mono text-[10px] text-slate-600">
                        {it.requested_by}
                      </span>
                    </div>
                    <span className="font-mono text-[10px] text-slate-400">
                      {it.created_at.replace("T", " ").slice(5, 16)}
                    </span>
                  </div>
                  <p className="mt-1.5 break-all font-mono text-xs font-semibold text-slate-900">
                    $ {it.command}
                  </p>
                  {it.stdout && (
                    <pre className="mt-1.5 max-h-36 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-slate-900 p-2.5 font-mono text-[11px] leading-relaxed text-slate-100">
                      {it.stdout}
                    </pre>
                  )}
                  {it.stderr && (
                    <pre className="mt-1.5 max-h-28 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-rose-200 bg-rose-50 p-2 font-mono text-[11px] text-rose-700">
                      {it.stderr}
                    </pre>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}
