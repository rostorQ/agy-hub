import { useCallback, useEffect, useRef, useState } from "react";
import { AuthStatus, getAuthStatus, UNAUTHORIZED_EVENT } from "./lib/api";
import { PinLockScreen } from "./components/PinLockScreen";
import { DashboardShell } from "./components/DashboardShell";
import { Button, ConfirmDialogHost } from "./components/ui";

export default function App() {
  const [status, setStatus] = useState<AuthStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [sessionExpiredNotice, setSessionExpiredNotice] = useState<string | null>(null);
  const unauthorizedInFlightRef = useRef(false);

  const fetchStatus = useCallback(async () => {
    setLoadError(null);
    setRetrying(true);
    try {
      const data = await getAuthStatus();
      setStatus(data);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "서버 상태를 확인하지 못했습니다.");
    } finally {
      setRetrying(false);
    }
  }, []);

  useEffect(() => {
    void fetchStatus();
  }, [fetchStatus]);

  useEffect(() => {
    const onUnauthorized = () => {
      if (unauthorizedInFlightRef.current) return;
      unauthorizedInFlightRef.current = true;
      setSessionExpiredNotice("세션이 만료되었습니다. PIN을 다시 입력해 주세요.");
      setStatus((prev) => (prev ? { ...prev, authenticated: false } : prev));
      void fetchStatus().finally(() => {
        unauthorizedInFlightRef.current = false;
      });
    };
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
  }, [fetchStatus]);

  const handleLocked = useCallback(() => {
    setSessionExpiredNotice(null);
    setStatus((prev) => (prev ? { ...prev, authenticated: false } : prev));
    void fetchStatus();
  }, [fetchStatus]);

  const handleUnlocked = useCallback(() => {
    setSessionExpiredNotice(null);
    void fetchStatus();
  }, [fetchStatus]);

  if (loadError && !status) {
    return (
      <div className="flex min-h-[100dvh] flex-col items-center justify-center bg-canvas px-4 pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] text-center">
        <div className="w-full max-w-sm rounded-modal border border-slate-200/80 bg-surface p-7 shadow-card">
          <div className="mx-auto mb-3 flex h-10 w-10 items-center justify-center rounded-2xl bg-rose-50 text-sm font-bold text-rose-600 ring-1 ring-rose-200/80">
            !
          </div>
          <p className="text-sm font-semibold text-rose-700">{loadError}</p>
          <Button
            variant="primary"
            loading={retrying}
            onClick={() => void fetchStatus()}
            className="mt-4"
          >
            {retrying ? "확인 중..." : "다시 시도"}
          </Button>
        </div>
      </div>
    );
  }

  if (!status) {
    return (
      <div className="flex min-h-[100dvh] flex-col items-center justify-center gap-3 bg-canvas px-4 pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]">
        <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-slate-900 text-sm font-bold text-white shadow-md ring-4 ring-slate-900/5">
          A
        </div>
        <div className="flex items-center gap-2 text-xs font-medium text-slate-500">
          <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-slate-300 border-t-slate-800" />
          연결 상태를 확인하는 중...
        </div>
      </div>
    );
  }

  if (!status.authenticated) {
    return (
      <PinLockScreen
        status={status}
        notice={sessionExpiredNotice}
        onUnlocked={handleUnlocked}
        onRefreshStatus={() => void fetchStatus()}
      />
    );
  }

  return (
    <>
      <DashboardShell onLocked={handleLocked} />
      <ConfirmDialogHost />
    </>
  );
}
