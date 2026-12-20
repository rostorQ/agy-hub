import { useCallback, useEffect, useState } from "react";
import { CheckCircle2, Mail, PlugZap, RefreshCw, Save, ShieldCheck } from "lucide-react";
import { queueApi } from "../../lib/queueApi";

interface EmailBridgeViewProps {
  onOpenOrderDetails: (orderId: string) => void;
  onRefresh: () => void;
  onNotify: (title: string, subtitle: string, variant?: "success" | "error") => void;
}

const MAIL_PRESETS = [
  { label: "Gmail", imapHost: "imap.gmail.com", imapPort: 993, smtpHost: "smtp.gmail.com", smtpPort: 465 },
  { label: "네이버", imapHost: "imap.naver.com", imapPort: 993, smtpHost: "smtp.naver.com", smtpPort: 465 },
  { label: "Outlook", imapHost: "outlook.office365.com", imapPort: 993, smtpHost: "smtp.office365.com", smtpPort: 587 },
] as const;

export function EmailBridgeView({ onOpenOrderDetails, onRefresh, onNotify }: EmailBridgeViewProps) {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [syncing, setSyncing] = useState(false);

  // Config form state
  const [enabled, setEnabled] = useState(false);
  const [imapHost, setImapHost] = useState("imap.gmail.com");
  const [imapPort, setImapPort] = useState(993);
  const [smtpHost, setSmtpHost] = useState("");
  const [smtpPort, setSmtpPort] = useState(465);
  const [sendOnDispatch, setSendOnDispatch] = useState(true);
  const [user, setUser] = useState("");
  const [password, setPassword] = useState("");
  const [hasPassword, setHasPassword] = useState(false);
  const [draftsFolder, setDraftsFolder] = useState("");
  const [inboxFolder, setInboxFolder] = useState("INBOX");

  // Live status state
  const [configured, setConfigured] = useState(false);
  const [detectedDraftsFolder, setDetectedDraftsFolder] = useState("(자동 감지)");
  const [draftsCount, setDraftsCount] = useState(0);
  const [resolvedSmtpHost, setResolvedSmtpHost] = useState("");
  const [deliveries, setDeliveries] = useState<
    Array<{
      id: string;
      order_id: string;
      direction: string;
      external_ref: string;
      status: string;
      created_at: string;
    }>
  >([]);

  const loadStatus = useCallback(async () => {
    try {
      const st = await queueApi.getEmailBridgeStatus();
      setEnabled(st.enabled);
      setConfigured(st.configured);
      setImapHost(st.imap_host || "imap.gmail.com");
      setImapPort(st.imap_port || 993);
      setSmtpHost(st.smtp_host || "");
      setResolvedSmtpHost(st.resolved_smtp_host || "");
      setSmtpPort(st.smtp_port || 465);
      setSendOnDispatch(st.send_on_dispatch ?? true);
      setUser(st.imap_user || "");
      setHasPassword(Boolean(st.has_password));
      setDraftsFolder(st.drafts_folder_raw ?? "");
      setDetectedDraftsFolder(st.drafts_folder || "(자동 감지)");
      setInboxFolder(st.inbox_folder || "INBOX");
      setDraftsCount(st.drafts_count ?? 0);
      setDeliveries(st.recent_deliveries ?? []);
    } catch (err) {
      onNotify("이메일 브릿지 조회 실패", err instanceof Error ? err.message : String(err), "error");
    } finally {
      setLoading(false);
    }
  }, [onNotify]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      await queueApi.updateEmailBridgeConfig({
        enabled,
        imap_host: imapHost.trim(),
        imap_port: Number(imapPort) || 993,
        smtp_host: smtpHost.trim(),
        smtp_port: Number(smtpPort) || 465,
        send_on_dispatch: sendOnDispatch,
        user: user.trim(),
        password: password.trim() || undefined,
        drafts_folder: draftsFolder.trim(),
        inbox_folder: inboxFolder.trim() || "INBOX",
      });
      setPassword("");
      onNotify("이메일 브릿지 설정 저장됨", "재시작 없이 즉시 반영되었습니다.");
      await loadStatus();
    } catch (err) {
      onNotify("설정 저장 실패", err instanceof Error ? err.message : String(err), "error");
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    try {
      // Save current form values first if user typed a new password or host
      if (password.trim() || user.trim()) {
        await queueApi.updateEmailBridgeConfig({
          enabled,
          imap_host: imapHost.trim(),
          imap_port: Number(imapPort) || 993,
          smtp_host: smtpHost.trim(),
          smtp_port: Number(smtpPort) || 465,
          send_on_dispatch: sendOnDispatch,
          user: user.trim(),
          password: password.trim() || undefined,
          drafts_folder: draftsFolder.trim(),
          inbox_folder: inboxFolder.trim() || "INBOX",
        });
        setPassword("");
      }
      const res = await queueApi.testEmailBridge();
      if (res.ok) {
        onNotify(
          "IMAP 연결 성공",
          `임시보관함: ${res.drafts_folder} (${res.drafts_count ?? 0}건) · SMTP: ${res.smtp_host}`
        );
        await loadStatus();
      } else {
        onNotify("IMAP 연결 실패", res.error || "계정 또는 앱 비밀번호를 확인해 주세요.", "error");
      }
    } catch (err) {
      onNotify("연결 테스트 오류", err instanceof Error ? err.message : String(err), "error");
    } finally {
      setTesting(false);
    }
  };

  const handleSync = async () => {
    setSyncing(true);
    try {
      const res = await queueApi.syncEmailBridge();
      if (!res.configured) {
        onNotify("이메일 브릿지 미설정", "좌측 설정에서 활성화 및 메일 계정·앱 비밀번호를 저장해 주세요.", "error");
      } else {
        onNotify(
          "임시보관함 동기화 완료",
          `메일지시 접수 ${res.created_from_inbox}건 · 임시보관함 답변 반영 ${res.completed_from_drafts}건`
        );
        onRefresh();
        await loadStatus();
      }
    } catch (err) {
      onNotify("동기화 실패", err instanceof Error ? err.message : String(err), "error");
    } finally {
      setSyncing(false);
    }
  };

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      {/* Left: Email Bridge Settings Form */}
      <form
        onSubmit={handleSave}
        className="min-w-0 space-y-4 rounded-2xl border border-amber-200/80 bg-white p-4 shadow-sm"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-amber-50 text-amber-700">
              <Mail className="h-4 w-4" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-bold text-slate-900">이메일 브릿지 설정</h2>
                <span
                  className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                    configured
                      ? "bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200"
                      : "bg-slate-100 text-slate-600"
                  }`}
                >
                  {configured ? "연동 활성" : enabled ? "정보 부족" : "비활성"}
                </span>
              </div>
              <p className="text-[11px] text-slate-500">
                작업 요청 시 SMTP 메일 발송 · 임시보관함 개수 증가 감지 → 답변 반영 후 메일 자동 삭제
              </p>
            </div>
          </div>

          <label className="inline-flex cursor-pointer items-center gap-2 rounded-full border border-slate-200 bg-slate-50 px-3 py-1 text-xs font-semibold text-slate-700">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
              className="h-3.5 w-3.5 accent-amber-600"
            />
            {enabled ? "사용 중" : "꺼짐"}
          </label>
        </div>

        {/* Quick Provider Presets */}
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] font-medium text-slate-500">빠른 서버 프리셋:</span>
          {MAIL_PRESETS.map((p) => (
            <button
              key={p.label}
              type="button"
              onClick={() => {
                setImapHost(p.imapHost);
                setImapPort(p.imapPort);
                setSmtpHost(p.smtpHost);
                setSmtpPort(p.smtpPort);
              }}
              className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:border-amber-400 hover:bg-amber-50"
            >
              {p.label}
            </button>
          ))}
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-1 sm:col-span-2">
            <label className="text-[11px] font-semibold text-slate-600">이메일 계정</label>
            <input
              type="email"
              value={user}
              onChange={(e) => setUser(e.target.value)}
              placeholder="your-account@gmail.com"
              className="w-full rounded-xl border border-slate-200 px-3 py-2 text-[16px] text-slate-900 outline-none focus:border-amber-500 md:text-xs"
            />
          </div>

          <div className="space-y-1 sm:col-span-2">
            <div className="flex items-center justify-between">
              <label className="text-[11px] font-semibold text-slate-600">
                앱 비밀번호 (2단계 인증 발급 키)
              </label>
              {hasPassword && (
                <span className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-700">
                  <ShieldCheck className="h-3 w-3" /> 저장됨 (변경 시에만 입력)
                </span>
              )}
            </div>
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={hasPassword ? "•••••••••••• (유지하려면 비워두세요)" : "앱 비밀번호 입력"}
              className="w-full rounded-xl border border-slate-200 px-3 py-2 text-[16px] text-slate-900 outline-none focus:border-amber-500 md:text-xs"
            />
          </div>

          <div className="space-y-1">
            <label className="text-[11px] font-semibold text-slate-600">IMAP 호스트</label>
            <input
              type="text"
              value={imapHost}
              onChange={(e) => setImapHost(e.target.value)}
              placeholder="imap.gmail.com"
              className="w-full rounded-xl border border-slate-200 px-3 py-2 font-mono text-[16px] text-slate-800 outline-none focus:border-amber-500 md:text-xs"
            />
          </div>
          <div className="space-y-1">
            <label className="text-[11px] font-semibold text-slate-600">IMAP 포트</label>
            <input
              type="number"
              value={imapPort}
              onChange={(e) => setImapPort(Number(e.target.value) || 993)}
              className="w-full rounded-xl border border-slate-200 px-3 py-2 font-mono text-[16px] text-slate-800 outline-none focus:border-amber-500 md:text-xs"
            />
          </div>

          <div className="space-y-1">
            <label className="text-[11px] font-semibold text-slate-600">
              SMTP 호스트 <span className="font-normal text-slate-400">(비우면 {resolvedSmtpHost || "자동"})</span>
            </label>
            <input
              type="text"
              value={smtpHost}
              onChange={(e) => setSmtpHost(e.target.value)}
              placeholder="smtp.gmail.com"
              className="w-full rounded-xl border border-slate-200 px-3 py-2 font-mono text-[16px] text-slate-800 outline-none focus:border-amber-500 md:text-xs"
            />
          </div>
          <div className="space-y-1">
            <label className="text-[11px] font-semibold text-slate-600">SMTP 포트 (465 SSL / 587 TLS)</label>
            <input
              type="number"
              value={smtpPort}
              onChange={(e) => setSmtpPort(Number(e.target.value) || 465)}
              className="w-full rounded-xl border border-slate-200 px-3 py-2 font-mono text-[16px] text-slate-800 outline-none focus:border-amber-500 md:text-xs"
            />
          </div>

          <div className="space-y-1">
            <label className="text-[11px] font-semibold text-slate-600">임시보관함 폴더</label>
            <input
              type="text"
              value={draftsFolder}
              onChange={(e) => setDraftsFolder(e.target.value)}
              placeholder="비우면 자동 감지"
              className="w-full rounded-xl border border-slate-200 px-3 py-2 font-mono text-[16px] text-slate-800 outline-none focus:border-amber-500 md:text-xs"
            />
          </div>
          <div className="space-y-1">
            <label className="text-[11px] font-semibold text-slate-600">받은편지함 폴더</label>
            <input
              type="text"
              value={inboxFolder}
              onChange={(e) => setInboxFolder(e.target.value)}
              placeholder="INBOX"
              className="w-full rounded-xl border border-slate-200 px-3 py-2 font-mono text-[16px] text-slate-800 outline-none focus:border-amber-500 md:text-xs"
            />
          </div>
        </div>

        <label className="flex cursor-pointer items-center gap-2 rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2 text-xs text-slate-700">
          <input
            type="checkbox"
            checked={sendOnDispatch}
            onChange={(e) => setSendOnDispatch(e.target.checked)}
            className="h-3.5 w-3.5 accent-amber-600"
          />
          <span>이메일브릿지 에이전트에게 작업 지시 시 역할 지침을 담아 SMTP 메일 자동 발송</span>
        </label>

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-slate-100 pt-3">
          <button
            type="button"
            disabled={testing || loading}
            onClick={() => void handleTest()}
            className="inline-flex items-center gap-1.5 rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2 text-xs font-semibold text-amber-900 hover:bg-amber-100 disabled:opacity-50"
          >
            <PlugZap className="h-3.5 w-3.5" />
            {testing ? "테스트 중..." : "연결 테스트"}
          </button>
          <button
            type="submit"
            disabled={saving || loading}
            className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
          >
            <Save className="h-3.5 w-3.5" />
            {saving ? "저장 중..." : "설정 저장"}
          </button>
        </div>
      </form>

      {/* Right: Sync Monitor, Recent History & Format Guide */}
      <div className="min-w-0 space-y-4">
        <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-bold text-slate-900">임시보관함 감시 · 송수신 이력</h3>
              <p className="text-[11px] text-slate-500">
                감시 폴더: <code>{detectedDraftsFolder}</code> · 현재 추적 개수:{" "}
                <b className="font-mono text-slate-800">{draftsCount}건</b> (30초 주기 자동 감지)
              </p>
            </div>
            <button
              type="button"
              disabled={syncing}
              onClick={() => void handleSync()}
              className="inline-flex items-center gap-1.5 rounded-xl border border-amber-200 bg-amber-50 px-3 py-1.5 text-xs font-semibold text-amber-900 hover:bg-amber-100 disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${syncing ? "animate-spin" : ""}`} />
              {syncing ? "동기화 중..." : "지금 동기화"}
            </button>
          </div>

          <div className="mt-3">
            {deliveries.length === 0 ? (
              <div className="rounded-xl border border-dashed border-slate-200 p-6 text-center text-xs text-slate-400">
                아직 이메일 브릿지 송수신 기록이 없습니다. 좌측에서 메일 계정을 연동한 뒤 <code>이메일브릿지</code> 에이전트에게 작업을 지시해 보세요.
              </div>
            ) : (
              <div className="max-h-[340px] space-y-1.5 overflow-auto pr-0.5">
                {deliveries.map((d) => (
                  <button
                    key={d.id}
                    type="button"
                    onClick={() => onOpenOrderDetails(d.order_id)}
                    className="flex w-full items-center justify-between gap-2 rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2 text-left transition hover:border-amber-400 hover:bg-white"
                  >
                    <div className="min-w-0">
                      <p className="truncate font-mono text-[11px] font-semibold text-slate-800">
                        {d.order_id} · {d.external_ref}
                      </p>
                      <p className="mt-0.5 font-mono text-[10px] text-slate-400">{d.created_at}</p>
                    </div>
                    <span className="shrink-0 rounded-full bg-amber-50 px-2 py-0.5 text-[10px] font-semibold text-amber-800 ring-1 ring-amber-200/70">
                      {d.status === "cleaned_up"
                        ? "반영·메일삭제완료"
                        : d.status.startsWith("draft_answered")
                        ? "임시보관함 답변저장"
                        : d.status === "email_sent"
                        ? "메일 발송됨"
                        : d.status === "email_queued_local"
                        ? "발송대기(미설정)"
                        : d.direction === "inbound"
                        ? "메일지시 수신"
                        : "초안대기"}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>

        <div className="rounded-2xl border border-slate-200 bg-white p-4 text-xs text-slate-700 shadow-sm">
          <div className="flex items-center gap-1.5 font-bold text-slate-900">
            <CheckCircle2 className="h-4 w-4 text-emerald-600" />
            이메일 브릿지 동작 규칙
          </div>
          <ol className="mt-2 list-decimal space-y-1 pl-4 text-[11.5px] leading-relaxed text-slate-600">
            <li>
              <b>지시 발송(SMTP)</b>: AI Hub에서 <code>이메일브릿지</code> 에이전트에게 지시하면 역할별 수행 지침을 본문에 자동 동봉해 메일을 발송합니다.
            </li>
            <li>
              <b>답변 수집(임시보관함)</b>: 상대가 임시보관함(Drafts)에 답변 초안을 저장해 개수가 늘어나면, AI Hub가 답변을 읽어 산출물·후속 연계에 반영합니다.
            </li>
            <li>
              <b>자동 정리</b>: 반영 완료 직후 지시메일과 임시메일을 자동으로 삭제해 메일함을 깔끔하게 유지합니다.
            </li>
          </ol>
          <pre className="mt-2.5 overflow-x-auto rounded-xl bg-[#0f172a] p-3 font-mono text-[11px] text-slate-100">
{`작업명: 강남역 OO식당 예약 확인
워크대상: @pickle
내일 오후 7시 2인 창가석 가능 여부 확인해 주세요.`}
          </pre>
        </div>
      </div>
    </div>
  );
}
