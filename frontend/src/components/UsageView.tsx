import { useCallback, useEffect, useRef, useState } from "react";
import { Bot, Gauge, RefreshCw } from "lucide-react";
import { AgyWorkerUsageSummary, isAbortError, listAgyWorkersUsage } from "../lib/api";
import { formatModelCompact, formatModelDisplay } from "../lib/models";
import { AlertBanner, Badge, Button, Card, EmptyState, ModelGroupIcon } from "./ui";

interface UsageViewProps {
  refreshSignal: number;
}

function formatResetCountdown(
  resetIso: string | null,
  nowMs: number
): { relative: string; exact: string } | null {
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

function formatUpdatedTime(iso: string): string {
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return "";
  const hh = String(dt.getHours()).padStart(2, "0");
  const mm = String(dt.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function UsageView({ refreshSignal }: UsageViewProps) {
  const [items, setItems] = useState<AgyWorkerUsageSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const loadAbortRef = useRef<AbortController | null>(null);
  const loadSeqRef = useRef(0);

  useEffect(() => {
    return () => {
      loadAbortRef.current?.abort();
    };
  }, []);

  const loadUsage = useCallback(async (isManual = false) => {
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    const seq = ++loadSeqRef.current;

    if (isManual) setRefreshing(true);
    setError(null);
    try {
      const res = await listAgyWorkersUsage(controller.signal);
      if (seq !== loadSeqRef.current) return;
      setItems(Array.isArray(res.items) ? res.items : []);
      setNowMs(Date.now());
    } catch (err) {
      if (isAbortError(err) || seq !== loadSeqRef.current) return;
      setError(err instanceof Error ? err.message : "사용량 정보를 불러오지 못했습니다.");
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadUsage(false);
  }, [loadUsage, refreshSignal]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      setNowMs(Date.now());
      void loadUsage(false);
    }, 60_000);
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        setNowMs(Date.now());
        void loadUsage(false);
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [loadUsage]);

  const liveCount = items.filter((it) => it.source === "cli").length;

  return (
    <div className="space-y-2 md:space-y-5">
      {/* Header */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="ui-page-title hidden md:block">사용량</h1>
          <Badge tone={liveCount > 0 ? "success" : "neutral"} shape="pill" dot={liveCount > 0}>
            {items.length === 0
              ? "등록된 워커 없음"
              : liveCount > 0
              ? `실시간 연동 ${liveCount}/${items.length}대`
              : `워커 ${items.length}대`}
          </Badge>
        </div>
        <Button
          variant="secondary"
          size="sm"
          disabled={refreshing}
          onClick={() => void loadUsage(true)}
          aria-label="새로고침"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
          <span className="hidden sm:inline">새로고침</span>
        </Button>
      </div>

      {error && (
        <AlertBanner
          tone="error"
          message={error}
          onRetry={() => void loadUsage(true)}
          onDismiss={() => setError(null)}
        />
      )}

      {loading && items.length === 0 ? (
        <div className="grid gap-2 sm:gap-4 lg:grid-cols-2">
          {[1, 2].map((n) => (
            <Card key={n} className="space-y-2 p-3 sm:space-y-3 sm:p-5">
              <div className="h-4 w-32 animate-pulse rounded bg-slate-200/80" />
              <div className="h-28 animate-pulse rounded-xl bg-slate-100 sm:h-36" />
            </Card>
          ))}
        </div>
      ) : items.length === 0 ? (
        <EmptyState
          icon={<Gauge className="h-5 w-5" />}
          title="연결된 Agy 워커가 없습니다"
          description="워커(agy_bridge.py)를 실행하면 각 워커의 모델별 잔여 한도와 리셋 일정이 자동으로 표시됩니다."
        />
      ) : (
        <div className="grid gap-2 sm:gap-4 lg:grid-cols-2">
          {items.map((worker) => (
            <Card
              key={worker.worker_id}
              className="space-y-2 p-2.5 sm:space-y-3.5 sm:p-5"
            >
              {/* Worker Identity Header (1-line compact on mobile) */}
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2 sm:gap-2.5">
                  <div
                    className={`hidden h-9 w-9 shrink-0 items-center justify-center rounded-xl sm:flex ${
                      worker.online
                        ? "bg-emerald-50 text-emerald-600 ring-1 ring-emerald-200/70"
                        : "bg-slate-100 text-slate-400"
                    }`}
                  >
                    <Bot className="h-4 w-4" />
                  </div>
                  <span
                    className={`h-2 w-2 shrink-0 rounded-full sm:hidden ${
                      worker.online ? "bg-emerald-500" : "bg-slate-300"
                    }`}
                    title={worker.online ? "온라인" : "오프라인"}
                  />
                  <div className="flex min-w-0 items-center gap-1.5 sm:block">
                    <div className="flex items-center gap-1.5">
                      <h2 className="truncate text-xs font-bold text-slate-900 sm:text-sm">
                        {worker.display_name}
                      </h2>
                      <span
                        className={`hidden h-2 w-2 shrink-0 rounded-full sm:inline-block ${
                          worker.online ? "bg-emerald-500" : "bg-slate-300"
                        }`}
                        title={worker.online ? "온라인" : "오프라인"}
                      />
                    </div>
                    <p
                      className="truncate text-[11px] text-slate-500 sm:text-xs"
                      title={worker.model ? formatModelDisplay(worker.model) : worker.worker_id}
                    >
                      <span className="sm:hidden">
                        {worker.model ? formatModelCompact(worker.model) : "기본"}
                      </span>
                      <span className="hidden sm:inline">
                        {worker.model
                          ? formatModelDisplay(worker.model)
                          : `${worker.worker_id} · 기본 모델`}
                      </span>
                    </p>
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-1.5 sm:flex-col sm:items-end sm:gap-1">
                  <Badge tone={worker.source === "cli" ? "success" : "neutral"}>
                    {worker.source === "cli" ? "실시간" : "집계"}
                  </Badge>
                  {worker.updated_at && (
                    <span className="font-mono text-[10px] tabular-nums text-slate-400">
                      {formatUpdatedTime(worker.updated_at)}
                    </span>
                  )}
                </div>
              </div>

              {/* Quota Table (Ultra-compact 1-line rows on mobile) */}
              <div className="rounded-xl border border-slate-200/80 bg-slate-50/70 px-2.5 py-1 sm:px-3.5 sm:py-2.5">
                <div className="hidden items-center justify-between border-b border-slate-200/80 pb-2 text-xs font-medium text-slate-500 sm:flex">
                  <span>모델별 잔여 한도</span>
                  <span>리셋 일정</span>
                </div>

                <div className="divide-y divide-dashed divide-slate-200/90">
                  {worker.buckets.map((b) => {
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
                        key={`${worker.worker_id}-${b.group}-${b.window}`}
                        className="flex items-center justify-between gap-2 py-1.5 sm:gap-3 sm:py-2.5 sm:last:pb-1"
                      >
                        <div className="flex min-w-0 flex-1 items-center justify-between gap-2 sm:block">
                          <div className="flex min-w-0 items-center gap-1 sm:gap-1.5">
                            <ModelGroupIcon
                              group={b.group}
                              className="h-3.5 w-3.5 shrink-0 sm:h-4 sm:w-4"
                            />
                            <span className="truncate text-[11px] font-bold text-slate-800 sm:text-body-sm">
                              {b.group}
                            </span>
                            <span className="shrink-0 rounded bg-slate-200/80 px-1 py-0.5 text-[9px] font-medium leading-none text-slate-600 sm:px-1.5 sm:text-[10px]">
                              {b.window}
                            </span>
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5 sm:mt-1.5 sm:gap-2.5">
                            <div className="h-1.5 w-14 overflow-hidden rounded-full bg-slate-200/90 sm:w-28">
                              <div
                                className={`h-full rounded-full transition-all ${barColor}`}
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                            <span
                              className={`w-10 text-right font-mono text-[11px] font-bold tabular-nums sm:w-auto sm:text-left sm:text-body-sm ${pctTextColor}`}
                            >
                              {Number.isInteger(pct) ? `${pct}%` : `${pct.toFixed(1)}%`}
                            </span>
                          </div>
                        </div>

                        <div
                          className="w-[74px] shrink-0 text-right sm:w-auto"
                          title={resetInfo ? `${resetInfo.relative} (${resetInfo.exact})` : "미사용"}
                        >
                          {resetInfo ? (
                            <>
                              <p className="truncate text-[11px] font-semibold text-slate-800 sm:text-xs">
                                {resetInfo.relative}
                              </p>
                              <p className="hidden font-mono text-[10px] tabular-nums text-slate-500 sm:block">
                                {resetInfo.exact}
                              </p>
                            </>
                          ) : (
                            <p className="text-[11px] font-medium text-slate-400 sm:text-xs">
                              미사용
                            </p>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              {worker.source === "jobs" && (
                <p className="hidden text-[11px] text-slate-400 sm:block">
                  실제 <code className="font-mono">agy usage</code> 한도를 표시하려면 이 워커의{" "}
                  <code className="font-mono">agy_bridge.py</code>를 최신 버전으로 재시작하세요.
                </p>
              )}
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
