import { FormEvent, useCallback, useEffect, useState } from "react";
import { Play, RefreshCw, ShieldAlert, Terminal } from "lucide-react";
import {
  execOpsCommand,
  isAbortError,
  listOpsCommands,
  OpsCommandItem,
} from "../lib/api";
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
  { label: "디스크 용량", cmd: "df -h / /opt/stacks" },
];

export function HostOpsModal({ open, onClose, onNotify }: HostOpsModalProps) {
  const [agentOnline, setAgentOnline] = useState(false);
  const [items, setItems] = useState<OpsCommandItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [command, setCommand] = useState("");
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError(null);
    try {
      const res = await listOpsCommands(15, signal);
      if (signal?.aborted) return;
      setAgentOnline(Boolean(res.agent_online));
      setItems(Array.isArray(res.items) ? res.items : []);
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

  const runCommand = async (rawCmd: string) => {
    const clean = rawCmd.trim();
    if (!clean || running) return;
    setRunning(true);
    setError(null);
    try {
      const res = await execOpsCommand({ command: clean, wait: true, timeout: 30 });
      setCommand("");
      void load();
      if (res.status === "done") {
        onNotify("호스트 명령 완료", `#${res.id} (exit 0)`);
      } else if (res.status === "queued" || res.status === "running") {
        onNotify("호스트 명령 대기 중", "브릿지가 실행 중입니다. 잠시 후 새로고침하세요.");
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

  return (
    <Modal open={open} title="호스트 · 도커 명령 실행" onClose={onClose} maxWidth="lg">
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Badge
              tone={agentOnline ? "success" : "neutral"}
              shape="pill"
              dot
              pulseDot={agentOnline}
            >
              {agentOnline ? "호스트 브릿지 온라인" : "호스트 브릿지 오프라인"}
            </Badge>
            <span className="inline-flex items-center gap-1 rounded-md bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-800">
              <ShieldAlert className="h-3 w-3" /> 삭제·파괴 명령 자동 차단
            </span>
          </div>
          <Button
            variant="secondary"
            size="sm"
            disabled={loading}
            onClick={() => void load()}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            새로고침
          </Button>
        </div>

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
            placeholder="예: docker ps, docker logs agy-hub --tail 30"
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
              실행 이력이 없습니다. 호스트에서 <code className="font-mono">worker/host_ops_bridge.py</code>를 실행해 연결하세요.
            </div>
          ) : (
            <div className="max-h-[42vh] space-y-2 overflow-y-auto pr-0.5">
              {items.map((it) => (
                <div
                  key={it.id}
                  className="rounded-xl border border-slate-200/80 bg-slate-50/70 p-3 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="font-mono text-2xs text-slate-400">#{it.id}</span>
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
