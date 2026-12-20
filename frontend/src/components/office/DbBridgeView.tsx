import { useEffect, useMemo, useState } from "react";
import { Check, Copy, Database, ExternalLink, Mail, RefreshCw, Terminal } from "lucide-react";
import { OfficeAgent } from "../../lib/officeApi";
import { queueApi, QueueStatusInfo, WorkOrder } from "../../lib/queueApi";
import { AgentLogo } from "./AgentLogo";

interface DbBridgeViewProps {
  agents: OfficeAgent[];
  workOrders: WorkOrder[];
  queueStatusInfo: QueueStatusInfo | null;
  selectedSlug: string;
  onSelectSlug: (slug: string) => void;
  onOpenOrderDetails: (orderId: string) => void;
  onRefresh: () => void;
  onNotify: (title: string, subtitle: string, variant?: "success" | "error") => void;
}

interface BridgePresetMeta {
  slug: string;
  name: string;
  workerId: string;
  tier: "oauth_free" | "standard" | "premium";
  scope: string;
  caution: string;
  sampleAnswer: string;
}

const BUILTIN_BRIDGE_AGENTS: BridgePresetMeta[] = [
  {
    slug: "pickle",
    name: "피클 (Pickle)",
    workerId: "pickle-bot",
    tier: "premium",
    scope: "전화 · 식당/병원 예약 · 일정 조율",
    caution: "전화 발신·예약 확정은 되돌리기 어려우므로 최종 확정 전 HITL 결재를 권장합니다.",
    sampleAnswer: "## 예약 확인 결과\\n- **매장**: 강남역 OO식당\\n- **일시**: 내일 오후 7:00 (2인 창가석)\\n- **상태**: 예약 가능 확인 완료",
  },
  {
    slug: "adot_all",
    name: "에이닷올 (SKT)",
    workerId: "adot-all-bot",
    tier: "premium",
    scope: "전화 대신 걸기 · 공공 증명서 · KTX 예매",
    caution: "본인인증·결제가 필요한 작업은 비밀번호/세션 공유 금지 및 사용자 확인 필수.",
    sampleAnswer: "## 에이닷올 처리 결과\\n- **조회**: 서울→부산 KTX 오전 편성 확인 완료\\n- **상태**: 예매 직전 확인 대기",
  },
  {
    slug: "eum_cube",
    name: "이음큐브 (KT)",
    workerId: "eum-cube-bot",
    tier: "standard",
    scope: "혜택알리미 · 생활정보 · 요금/지원금 조회",
    caution: "조회 결과만 요약해 기록하고 개인정보 원문은 마스킹하세요.",
    sampleAnswer: "## 혜택알리미 조회 결과\\n- **적용 가능 혜택**: 통신비 환급 대상 1건\\n- **신청 기한**: 이번 달 말일까지",
  },
  {
    slug: "instinct",
    name: "인스팅트 (Instinct)",
    workerId: "instinct-bot",
    tier: "premium",
    scope: "문자 · 전화 선제 대행 · 리마인드",
    caution: "외부 발신 전 수신자·본문 사전 검토 필수.",
    sampleAnswer: "## 선제 대행 완료 보고\\n- **처리 내용**: 미팅 일정 재확인 문자 발송 및 참석 회신 수신 완료",
  },
  {
    slug: "bird",
    name: "버드 (네이버)",
    workerId: "bird-connector",
    tier: "standard",
    scope: "네이버 쇼핑 · 예약 · 지도 · 캘린더 · 메일",
    caution: "결제·예약 확정·메일 발송은 결재 옵션(HITL)을 켜고 사용하세요.",
    sampleAnswer: "## 네이버 조회 결과\\n- **쇼핑 최저가**: 42,900원 (무료배송)\\n- **캘린더**: 내일 오후 2~4시 가능",
  },
  {
    slug: "muse",
    name: "뮤즈 (Meta)",
    workerId: "muse-worker",
    tier: "standard",
    scope: "Zapier · 외부 앱 커넥터 · 백그라운드 VM",
    caution: "장시간 자동화 작업은 주기적 heartbeat로 리스를 연장하세요.",
    sampleAnswer: "## 자동화 실행 완료\\n- **처리 건수**: 신규 12건 정상 반영\\n- **오류**: 없음",
  },
  {
    slug: "manus",
    name: "마누스 (Manus)",
    workerId: "manus-worker",
    tier: "premium",
    scope: "클라우드 자율 리서치 · 보고서 생성 · 예약 트리거",
    caution: "10분 초과 작업은 /heartbeat 호출로 타임아웃 회수를 방지하세요.",
    sampleAnswer: "## 클라우드 자율 리서치 완료\\n### 요약\\n경쟁사 3곳 가격·기능 비교 분석 완료.",
  },
  {
    slug: "general",
    name: "공통/내부 (general)",
    workerId: "agy-1",
    tier: "oauth_free",
    scope: "공통 · 리서치(research) · 작성(writer) · 개발(code) · 운영(ops)",
    caution: "OAuth 무료 티어가 1순위로 선점하며 실패 시 상위 티어로 자동 승격됩니다.",
    sampleAnswer: "## 작업 완료 보고\\n- **요약**: 요청하신 분석 및 보고서 작성을 완료했습니다.",
  },
];

const DB_CFG_KEY = "agy_hub_db_bridge_cfg_v1";

function loadDbCfg() {
  try {
    const raw = window.localStorage.getItem(DB_CFG_KEY);
    if (raw) return JSON.parse(raw) as { host: string; port: string; db: string; user: string };
  } catch {
    // ignore
  }
  return {
    host: window.location.hostname || "100.x.y.z",
    port: "7432",
    db: "work_queue",
    user: "queue_worker",
  };
}

export function DbBridgeView({
  agents,
  workOrders,
  queueStatusInfo,
  selectedSlug,
  onSelectSlug,
  onOpenOrderDetails,
  onRefresh,
  onNotify,
}: DbBridgeViewProps) {
  const [cfg, setCfg] = useState(loadDbCfg);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [emailStatus, setEmailStatus] = useState<{
    enabled: boolean;
    configured: boolean;
    imap_host: string;
    imap_user: string;
    drafts_folder: string;
    recent_deliveries: Array<{
      id: string;
      order_id: string;
      direction: string;
      external_ref: string;
      status: string;
      created_at: string;
    }>;
  } | null>(null);
  const [syncingEmail, setSyncingEmail] = useState(false);

  const loadEmailStatus = async () => {
    try {
      const st = await queueApi.getEmailBridgeStatus();
      setEmailStatus(st);
    } catch {
      // ignore if unauthorized or offline
    }
  };

  useEffect(() => {
    void loadEmailStatus();
  }, [workOrders.length]);

  const handleSyncEmail = async () => {
    setSyncingEmail(true);
    try {
      const res = await queueApi.syncEmailBridge();
      if (!res.configured) {
        onNotify("이메일 브릿지 미설정", ".env에 EMAIL_BRIDGE_ENABLED=true 및 IMAP 정보를 입력해 주세요.", "error");
      } else {
        onNotify(
          "임시보관함 동기화 완료",
          `수신 초안 생성 ${res.created_from_inbox}건 · 답변 완료 수집 ${res.completed_from_drafts}건`
        );
        onRefresh();
        await loadEmailStatus();
      }
    } catch (err) {
      onNotify("이메일 동기화 실패", err instanceof Error ? err.message : String(err), "error");
    } finally {
      setSyncingEmail(false);
    }
  };

  const updateCfg = (patch: Partial<typeof cfg>) => {
    setCfg((prev) => {
      const next = { ...prev, ...patch };
      try {
        window.localStorage.setItem(DB_CFG_KEY, JSON.stringify(next));
      } catch {
        // ignore
      }
      return next;
    });
  };

  // Merge built-in external agents + any custom DB브릿지 agents deployed by user
  const allBridges = useMemo<BridgePresetMeta[]>(() => {
    const known = new Set(BUILTIN_BRIDGE_AGENTS.map((b) => b.slug));
    const extras: BridgePresetMeta[] = [];
    for (const a of agents) {
      if (a.conn_type === "DB브릿지" || a.conn_type === "브릿지" || a.conn_type === "커넥터") {
        const rawSlug = (a.preset_key || a.id).toLowerCase();
        const slug = rawSlug === "adotall" ? "adot_all" : rawSlug === "eumcube" ? "eum_cube" : rawSlug;
        if (!known.has(slug)) {
          known.add(slug);
          extras.push({
            slug,
            name: a.name,
            workerId: `${slug}-bot`,
            tier: "standard",
            scope: a.role,
            caution: "외부 에이전트 전용 최소권한 계정(queue_worker)으로 접속하세요.",
            sampleAnswer: `## ${a.name} 처리 완료\\n- 요청하신 작업을 정상적으로 완료했습니다.`,
          });
        }
      }
    }
    return [...BUILTIN_BRIDGE_AGENTS, ...extras];
  }, [agents]);

  const activeBridge = useMemo(
    () => allBridges.find((b) => b.slug === selectedSlug) ?? allBridges[0],
    [allBridges, selectedSlug]
  );

  const slugOrders = useMemo(
    () => workOrders.filter((o) => o.role_tag.toLowerCase() === activeBridge.slug.toLowerCase()),
    [workOrders, activeBridge.slug]
  );

  const sampleOrderId = slugOrders.find((o) => o.status === "pending" || o.status === "working")?.id ?? "wo_a1b2c3d4";
  const hubOrigin = typeof window !== "undefined" ? window.location.origin : "http://100.x.y.z:7400";

  const snippets = useMemo(() => {
    const ag = activeBridge;
    return [
      {
        id: "sql",
        title: "PostgreSQL 조회 · 선점 · 답변 (마누스·뮤즈·스크립트용)",
        badge: "PostgreSQL",
        code: `-- 1) 작업 1건 안전 선점 (role_tag='${ag.slug}')
SELECT id, title, prompt, input_files_json, lease_token
FROM claim_next_work_order('${ag.workerId}', '${ag.slug}', '${ag.tier}', 600);

-- 2) 답변 기록 (완료·산출물·후속 엣지 자동 연계)
SELECT id, status, completed_at
FROM submit_work_order_answer('${sampleOrderId}', '${ag.workerId}', E'${ag.sampleAnswer}', '');`,
      },
      {
        id: "curl",
        title: "HTTP REST API (선점 · 완료)",
        badge: "REST API",
        code: `# 선점
curl -X POST ${hubOrigin}/api/queue/claim \\
  -H "Authorization: Bearer <AGY_WORKER_API_KEY>" -H "Content-Type: application/json" \\
  -d '{"agent_id":"${ag.workerId}","role_tags":["${ag.slug}"],"max_cost_tier":"${ag.tier}","lease_seconds":600}'

# 답변 완료
curl -X POST ${hubOrigin}/api/queue/orders/${sampleOrderId}/complete \\
  -H "Authorization: Bearer <AGY_WORKER_API_KEY>" -H "Content-Type: application/json" \\
  -d '{"agent_id":"${ag.workerId}","result_markdown":"${ag.sampleAnswer}"}'`,
      },
    ];
  }, [activeBridge, sampleOrderId, hubOrigin]);

  const copyCode = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      onNotify("복사 완료", `${activeBridge.name} 쿼리/가이드가 클립보드에 복사되었습니다.`);
      window.setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1800);
    } catch {
      onNotify("복사 실패", "브라우저 클립보드 권한을 확인해 주세요.", "error");
    }
  };

  return (
    <div className="space-y-4">
      {/* Compact Top DB Connection Summary (collapsible config inputs) */}
      <details className="rounded-2xl border border-slate-200 bg-white shadow-sm">
        <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-2 px-4 py-2.5 hover:bg-slate-50">
          <div className="flex flex-wrap items-center gap-2">
            <Database className="h-4 w-4 text-[#2563EB]" />
            <h2 className="text-xs font-bold text-slate-900">DB · 이메일 브릿지 연결 설정</h2>
            {queueStatusInfo && (
              <span
                className={`rounded-full px-2 py-0.5 font-mono text-[11px] font-semibold ${
                  queueStatusInfo.backend === "postgresql"
                    ? "bg-emerald-50 text-emerald-700"
                    : "bg-slate-100 text-slate-600"
                }`}
              >
                {queueStatusInfo.backend === "postgresql" ? "PostgreSQL (7테이블)" : "SQLite queue.db"}
              </span>
            )}
            <span className="font-mono text-[11px] text-slate-400">
              {cfg.user}@{cfg.host}:{cfg.port}/{cfg.db}
            </span>
          </div>
          <button
            type="button"
            onClick={(e) => {
              e.preventDefault();
              onRefresh();
            }}
            className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-600 hover:bg-slate-50"
          >
            <RefreshCw className="h-3.5 w-3.5" /> 새로고침
          </button>
        </summary>

        <div className="grid grid-cols-2 gap-2 border-t border-slate-100 p-3 md:grid-cols-4">
          <div className="space-y-1">
            <label className="text-[11px] font-medium text-slate-500">DB 호스트 (Tailscale/서버 IP)</label>
            <input
              type="text"
              value={cfg.host}
              onChange={(e) => updateCfg({ host: e.target.value })}
              className="w-full rounded-xl border border-slate-200 px-2.5 py-1.5 font-mono text-[16px] text-slate-800 outline-none focus:border-[#2563EB] md:text-xs"
            />
          </div>
          <div className="space-y-1">
            <label className="text-[11px] font-medium text-slate-500">포트</label>
            <input
              type="text"
              value={cfg.port}
              onChange={(e) => updateCfg({ port: e.target.value })}
              className="w-full rounded-xl border border-slate-200 px-2.5 py-1.5 font-mono text-[16px] text-slate-800 outline-none focus:border-[#2563EB] md:text-xs"
            />
          </div>
          <div className="space-y-1">
            <label className="text-[11px] font-medium text-slate-500">DB 이름</label>
            <input
              type="text"
              value={cfg.db}
              onChange={(e) => updateCfg({ db: e.target.value })}
              className="w-full rounded-xl border border-slate-200 px-2.5 py-1.5 font-mono text-[16px] text-slate-800 outline-none focus:border-[#2563EB] md:text-xs"
            />
          </div>
          <div className="space-y-1">
            <label className="text-[11px] font-medium text-slate-500">최소권한 계정</label>
            <input
              type="text"
              value={cfg.user}
              onChange={(e) => updateCfg({ user: e.target.value })}
              className="w-full rounded-xl border border-slate-200 px-2.5 py-1.5 font-mono text-[16px] text-slate-800 outline-none focus:border-[#2563EB] md:text-xs"
            />
          </div>
        </div>
      </details>

      {/* Agent Role_Tag Pills */}
      <div className="flex flex-wrap gap-1.5">
        {allBridges.map((ag) => {
          const active = ag.slug === activeBridge.slug;
          const pendingCnt = workOrders.filter(
            (o) => o.role_tag.toLowerCase() === ag.slug.toLowerCase() && (o.status === "pending" || o.status === "working")
          ).length;
          return (
            <button
              key={ag.slug}
              type="button"
              onClick={() => onSelectSlug(ag.slug)}
              className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold transition ${
                active
                  ? "bg-[#2563EB] text-white shadow-sm"
                  : "border border-slate-200 bg-white text-slate-700 hover:border-[#2563EB]"
              }`}
            >
              <AgentLogo presetKey={ag.slug} name={ag.name} size="xs" />
              <span>{ag.name}</span>
              <span
                className={`rounded-full px-1.5 py-0.5 font-mono text-[11px] ${
                  active ? "bg-white/20 text-white" : "bg-slate-100 text-slate-500"
                }`}
              >
                @{ag.slug}
              </span>
              {pendingCnt > 0 && (
                <span className="rounded-full bg-amber-500 px-1.5 py-0.5 font-mono text-[11px] font-bold text-white">
                  {pendingCnt}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* Balanced 2-Column Workspace: Left Live Queue + Right Email Bridge & Collapsible DB Snippets */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {/* Left: Live DB Orders for this role_tag */}
        <div className="min-w-0 space-y-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-sm font-bold text-slate-900">{activeBridge.name} 대기열</h3>
              <p className="text-[11px] text-slate-500">
                <code>role_tag = &apos;{activeBridge.slug}&apos;</code> 실시간 DB 레코드 ({slugOrders.length}건)
              </p>
            </div>
          </div>

          <div className="rounded-xl bg-amber-50 px-3 py-2 text-[11px] text-amber-800">
            <b>주의:</b> {activeBridge.caution}
          </div>

          {slugOrders.length === 0 ? (
            <div className="rounded-xl border border-dashed border-slate-200 p-6 text-center text-xs text-slate-400">
              현재 <code>@{activeBridge.slug}</code> 앞으로 들어온 작업이 없습니다. Agy 콘솔이나 오피스 작업 큐에서 이 에이전트를 선택해 지시하면 여기에 즉시 표시됩니다.
            </div>
          ) : (
            <div className="max-h-[540px] space-y-2 overflow-auto pr-0.5">
              {slugOrders.map((o) => (
                <button
                  key={o.id}
                  type="button"
                  onClick={() => onOpenOrderDetails(o.id)}
                  className="w-full rounded-xl border border-slate-200 bg-slate-50/60 p-3 text-left transition hover:border-[#2563EB] hover:bg-white"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-[11px] font-bold text-slate-700">{o.id}</span>
                    <span className="rounded-full bg-white px-2 py-0.5 text-[11px] font-semibold text-slate-700 ring-1 ring-slate-200">
                      {o.status}
                    </span>
                  </div>
                  <p className="mt-1 truncate text-xs font-semibold text-slate-900">{o.title}</p>
                  <p className="mt-0.5 line-clamp-2 text-[11px] text-slate-500">{o.prompt}</p>
                  {o.result_markdown && (
                    <p className="mt-1 line-clamp-1 text-[11px] font-medium text-emerald-700">
                      답변 수신됨 · 클릭해 상세 보기
                    </p>
                  )}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Right: Email Bridge + Collapsible Direct DB/API Snippets */}
        <div className="min-w-0 space-y-4">
          {/* Email Bridge Card (moved here so 50/50 split has zero dead space) */}
          <div className="rounded-2xl border border-amber-200/80 bg-white p-4 shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-amber-50 text-amber-700">
                  <Mail className="h-4 w-4" />
                </div>
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <h3 className="text-sm font-bold text-slate-900">이메일 브릿지</h3>
                    <span
                      className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                        emailStatus?.configured
                          ? "bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200"
                          : "bg-slate-100 text-slate-600"
                      }`}
                    >
                      {emailStatus?.configured ? `IMAP 연동됨` : "IMAP 미설정"}
                    </span>
                  </div>
                  <p className="truncate text-[11px] text-slate-500">
                    메일 발송/수신 → 임시보관함(<code>{emailStatus?.drafts_folder || "Drafts"}</code>) 답변 감지 · 자동 삭제
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={syncingEmail}
                onClick={() => void handleSyncEmail()}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-amber-200 bg-amber-50 px-3 py-1.5 text-xs font-semibold text-amber-900 hover:bg-amber-100 disabled:opacity-50"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${syncingEmail ? "animate-spin" : ""}`} />
                {syncingEmail ? "동기화 중..." : "동기화"}
              </button>
            </div>

            <div className="mt-3 space-y-2.5">
              <div className="min-w-0 rounded-xl border border-slate-200 bg-slate-50/70 p-2.5 text-xs">
                <p className="font-semibold text-slate-800">
                  최근 이메일 브릿지 이력 ({emailStatus?.recent_deliveries?.length ?? 0}건)
                </p>
                {!emailStatus?.recent_deliveries?.length ? (
                  <p className="mt-1.5 text-[11px] text-slate-400">
                    이메일브릿지 에이전트에게 지시하거나 <code>작업명:</code> / <code>워크대상:</code> 메일을 보내면 여기에 표시됩니다.
                  </p>
                ) : (
                  <div className="mt-1.5 max-h-44 space-y-1.5 overflow-auto">
                    {emailStatus.recent_deliveries.slice(0, 8).map((d) => (
                      <button
                        key={d.id}
                        type="button"
                        onClick={() => onOpenOrderDetails(d.order_id)}
                        className="flex w-full items-center justify-between gap-2 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-left hover:border-amber-400"
                      >
                        <span className="min-w-0 truncate font-mono text-[11px] text-slate-700">
                          {d.order_id} · {d.external_ref}
                        </span>
                        <span className="shrink-0 rounded bg-amber-50 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800">
                          {d.status === "cleaned_up"
                            ? "반영·메일삭제완료"
                            : d.status.startsWith("draft_answered")
                            ? "임시보관함 답변저장"
                            : d.status === "email_sent"
                            ? "메일 발송됨"
                            : d.status === "email_queued_local"
                            ? "발송대기(SMTP미설정)"
                            : d.direction === "inbound"
                            ? "메일지시 수신"
                            : "초안대기"}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
              <details className="rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2 text-xs text-slate-700">
                <summary className="cursor-pointer font-semibold text-slate-800">메일 지시 형식 보기</summary>
                <pre className="mt-2 overflow-x-auto rounded-lg bg-[#0f172a] p-2.5 font-mono text-[11px] text-slate-100">
{`작업명: 강남역 OO식당 예약 확인
워크대상: @pickle
내일 오후 7시 2인 창가석 가능 여부 확인해 주세요.`}
                </pre>
              </details>
            </div>
          </div>

          <details className="rounded-2xl border border-slate-200 bg-white shadow-sm">
            <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-4 py-3 text-xs font-bold text-slate-800 hover:bg-slate-50">
              <span className="flex items-center gap-2">
                <Terminal className="h-3.5 w-3.5 text-slate-500" />
                직접 DB / REST API 연동 스니펫 펼치기 ({activeBridge.name} · @{activeBridge.slug})
              </span>
              <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600">
                이메일 브릿지는 메일에 역할 지침이 자동 동봉됩니다
              </span>
            </summary>
            <div className="space-y-3 border-t border-slate-100 p-3">
              {snippets.map((s) => (
                <div key={s.id} className="overflow-hidden rounded-xl border border-slate-200 bg-white">
                  <div className="flex items-center justify-between gap-2 border-b border-slate-100 bg-slate-50/80 px-3 py-2">
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-bold text-slate-800">{s.title}</span>
                      <span className="rounded-full bg-white px-2 py-0.5 font-mono text-[11px] font-semibold text-slate-600 ring-1 ring-slate-200">
                        {s.badge}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => void copyCode(s.id, s.code)}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:border-[#2563EB] hover:text-[#2563EB]"
                    >
                      {copiedId === s.id ? (
                        <>
                          <Check className="h-3 w-3 text-emerald-600" /> 복사됨
                        </>
                      ) : (
                        <>
                          <Copy className="h-3 w-3" /> 복사
                        </>
                      )}
                    </button>
                  </div>
                  <pre className="max-h-56 overflow-auto bg-[#0f172a] p-3 font-mono text-[11.5px] leading-relaxed text-slate-100">
                    <code>{s.code}</code>
                  </pre>
                </div>
              ))}
              <p className="flex items-center gap-1.5 px-1 text-[11px] text-slate-500">
                <ExternalLink className="h-3 w-3" />
                외부 에이전트가 DB에 답변을 기록하면 PostgreSQL 트리거(`NOTIFY queue_events`)가 AI Hub 결재함·산출물에 자동 반영합니다.
              </p>
            </div>
          </details>
        </div>
      </div>
    </div>
  );
}
