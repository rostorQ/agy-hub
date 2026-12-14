import { useCallback, useEffect, useRef, useState } from "react";
import { Delete, Loader2, Lock, ShieldAlert } from "lucide-react";
import { ApiError, AuthStatus, verifyPin } from "../lib/api";

interface PinLockScreenProps {
  status: AuthStatus;
  notice?: string | null;
  onUnlocked: () => void;
  onRefreshStatus: () => void;
}

function formatCountdown(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  if (mins > 0) {
    return `${mins}분 ${secs.toString().padStart(2, "0")}초`;
  }
  return `${secs}초`;
}

export function PinLockScreen({
  status,
  notice,
  onUnlocked,
  onRefreshStatus,
}: PinLockScreenProps) {
  const targetLength = status.pin_length || status.min_pin_length;

  const [pin, setPin] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [shake, setShake] = useState(false);
  const [countdown, setCountdown] = useState(status.retry_after_seconds);
  const submittingRef = useRef(false);

  useEffect(() => {
    setCountdown(status.retry_after_seconds);
  }, [status.retry_after_seconds]);

  useEffect(() => {
    if (countdown <= 0) return;
    const timer = window.setInterval(() => {
      setCountdown((prev) => {
        if (prev <= 1) {
          window.clearInterval(timer);
          onRefreshStatus();
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [countdown, onRefreshStatus]);

  const isLocked = status.locked || countdown > 0;
  const isDisabled = !status.pin_configured || isLocked || submitting;

  const triggerShake = () => {
    setShake(true);
    try {
      if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
        navigator.vibrate([60, 40, 60]);
      }
    } catch {
      // 진동 API 미지원 또는 권한 차단 환경에서는 무시
    }
    window.setTimeout(() => setShake(false), 380);
  };

  const submitPin = useCallback(
    async (candidate: string) => {
      if (submittingRef.current || !status.pin_configured || isLocked) return;
      submittingRef.current = true;
      setSubmitting(true);
      setErrorMsg(null);
      try {
        await verifyPin(candidate);
        setPin("");
        onUnlocked();
      } catch (err) {
        setPin("");
        triggerShake();
        if (err instanceof ApiError) {
          setErrorMsg(err.message);
          if (err.locked && err.retryAfterSeconds) {
            setCountdown(err.retryAfterSeconds);
          }
        } else {
          setErrorMsg("서버와 연결할 수 없습니다.");
        }
      } finally {
        submittingRef.current = false;
        setSubmitting(false);
      }
    },
    [isLocked, onUnlocked, status.pin_configured]
  );

  const appendDigit = useCallback(
    (digit: string) => {
      if (isDisabled || submittingRef.current) return;
      setErrorMsg(null);
      setPin((prev) => (prev.length < targetLength ? prev + digit : prev));
    },
    [isDisabled, targetLength]
  );

  useEffect(() => {
    if (
      pin.length === targetLength &&
      !submittingRef.current &&
      status.pin_configured &&
      !isLocked
    ) {
      void submitPin(pin);
    }
  }, [isLocked, pin, status.pin_configured, submitPin, targetLength]);

  const backspace = useCallback(() => {
    if (isDisabled) return;
    setErrorMsg(null);
    setPin((prev) => prev.slice(0, -1));
  }, [isDisabled]);

  const clearPin = useCallback(() => {
    if (isDisabled) return;
    setErrorMsg(null);
    setPin("");
  }, [isDisabled]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (/^[0-9]$/.test(e.key)) {
        e.preventDefault();
        appendDigit(e.key);
      } else if (e.key === "Backspace") {
        e.preventDefault();
        backspace();
      } else if (e.key === "Escape") {
        e.preventDefault();
        clearPin();
      } else if (e.key === "Enter" && pin.length >= status.min_pin_length) {
        e.preventDefault();
        void submitPin(pin);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [appendDigit, backspace, clearPin, pin, status.min_pin_length, submitPin]);

  return (
    <div className="flex min-h-[100dvh] flex-col items-center justify-center bg-canvas bg-[radial-gradient(ellipse_at_top,_rgba(99,102,241,0.08),_transparent_55%)] px-4 pt-[calc(1.5rem+env(safe-area-inset-top))] pb-[calc(1.5rem+env(safe-area-inset-bottom))]">
      <div className="w-full max-w-sm rounded-modal border border-slate-200/80 bg-white/95 p-7 shadow-elevated backdrop-blur-sm">
        <div className="mb-6 flex flex-col items-center text-center">
          <div className="mb-3.5 flex h-12 w-12 items-center justify-center rounded-2xl bg-slate-900 text-white shadow-md ring-4 ring-slate-900/5">
            {submitting ? (
              <Loader2 className="h-5 w-5 animate-spin" />
            ) : (
              <Lock className="h-5 w-5" />
            )}
          </div>
          <h1 className="text-xl font-bold tracking-[-0.02em] text-slate-900">
            {status.app_name}
          </h1>
          <p className="mt-1 text-xs text-slate-500">
            PIN {targetLength}자리를 입력하면 자동으로 입장합니다
          </p>
        </div>

        {!status.pin_configured ? (
          <div className="rounded-2xl border border-amber-200 bg-amber-50 p-4 text-left text-xs leading-relaxed text-amber-900">
            <div className="mb-1.5 flex items-center gap-2 font-semibold text-amber-800">
              <ShieldAlert className="h-4 w-4 shrink-0" />
              초기 PIN이 설정되지 않았습니다
            </div>
            <p className="text-amber-800/90">
              보안을 위해 외부 웹에서 PIN을 최초 생성할 수 없습니다. 서버에서 아래 명령어로 PIN을 먼저 설정하세요.
            </p>
            <pre className="mt-2.5 overflow-x-auto rounded-lg border border-amber-200 bg-surface p-2.5 font-mono text-caption text-slate-800">
              docker compose run --rm set-pin
            </pre>
          </div>
        ) : (
          <>
            {notice && !errorMsg && (
              <div className="mb-3 rounded-xl border border-amber-200 bg-amber-50/90 px-3.5 py-2 text-center text-xs font-medium text-amber-800">
                {notice}
              </div>
            )}

            <div
              className={`mb-4 flex min-h-[3.5rem] items-center justify-center gap-3 rounded-2xl border bg-slate-50/80 px-4 transition-colors ${
                shake
                  ? "animate-shake border-rose-300 bg-rose-50/60"
                  : "border-slate-200/80"
              }`}
              aria-label="PIN 입력 상태"
            >
              {Array.from({ length: targetLength }).map((_, idx) => {
                const filled = idx < pin.length;
                return (
                  <span
                    key={idx}
                    className={`h-3 w-3 rounded-full transition-all duration-150 ${
                      filled
                        ? "scale-110 bg-slate-900 ring-4 ring-slate-900/10"
                        : "bg-slate-300/90"
                    }`}
                  />
                );
              })}
            </div>

            <div className="mb-5 flex min-h-[3.25rem] items-center justify-center">
              {isLocked ? (
                <div className="w-full rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-center text-xs text-rose-700">
                  <p className="font-semibold">보안 잠금 활성화됨</p>
                  <p className="mt-0.5 tabular-nums">
                    {formatCountdown(countdown)} 후 다시 시도할 수 있습니다.
                  </p>
                </div>
              ) : errorMsg ? (
                <div className="w-full rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-center text-xs font-medium text-rose-700">
                  {errorMsg}
                </div>
              ) : submitting ? (
                <p className="text-center text-xs font-medium text-slate-600">
                  PIN 확인 중...
                </p>
              ) : (
                <p className="text-center text-xs text-slate-500">
                  키패드 터치 또는 숫자 키 입력
                </p>
              )}
            </div>

            <div className="grid grid-cols-3 gap-2.5">
              {["1", "2", "3", "4", "5", "6", "7", "8", "9"].map((digit) => (
                <button
                  key={digit}
                  type="button"
                  disabled={isDisabled}
                  onClick={() => appendDigit(digit)}
                  className="flex h-14 items-center justify-center rounded-2xl border border-slate-200/90 bg-white text-[21px] font-semibold tabular-nums text-slate-900 shadow-[0_1px_2px_rgba(15,23,42,0.05)] transition active:scale-95 active:bg-slate-100 hover:border-slate-300 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-45"
                >
                  {digit}
                </button>
              ))}

              <button
                type="button"
                disabled={isDisabled || pin.length === 0}
                onClick={clearPin}
                className="flex h-14 items-center justify-center rounded-2xl border border-slate-200/80 bg-slate-50 text-xs font-semibold text-slate-600 transition active:scale-95 hover:border-slate-300 hover:bg-slate-100 hover:text-slate-900 disabled:cursor-not-allowed disabled:opacity-45"
              >
                초기화
              </button>

              <button
                type="button"
                disabled={isDisabled}
                onClick={() => appendDigit("0")}
                className="flex h-14 items-center justify-center rounded-2xl border border-slate-200/90 bg-white text-[21px] font-semibold tabular-nums text-slate-900 shadow-[0_1px_2px_rgba(15,23,42,0.05)] transition active:scale-95 active:bg-slate-100 hover:border-slate-300 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-45"
              >
                0
              </button>

              <button
                type="button"
                disabled={isDisabled || pin.length === 0}
                onClick={backspace}
                aria-label="지우기"
                className="flex h-14 items-center justify-center rounded-2xl border border-slate-200/80 bg-slate-50 text-slate-700 transition active:scale-95 hover:border-slate-300 hover:bg-slate-100 hover:text-slate-900 disabled:cursor-not-allowed disabled:opacity-45"
              >
                <Delete className="h-5 w-5" />
              </button>
            </div>
          </>
        )}
      </div>

      <p className="mt-6 font-mono text-caption tracking-tight text-slate-500">
        Protected by Argon2id PIN &amp; Rate Limiting
      </p>
    </div>
  );
}
