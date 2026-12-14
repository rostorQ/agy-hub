import { ReactNode } from "react";
import { RotateCcw, X } from "lucide-react";

export type AlertTone = "error" | "warning" | "success" | "info";

interface AlertBannerProps {
  tone?: AlertTone;
  message: ReactNode;
  onRetry?: () => void;
  retryLabel?: string;
  onDismiss?: () => void;
  className?: string;
}

const TONE_CLASSES: Record<AlertTone, string> = {
  error: "border-rose-200 bg-rose-50 text-rose-700",
  warning: "border-amber-200 bg-amber-50 text-amber-800",
  success: "border-emerald-200 bg-emerald-50 text-emerald-700",
  info: "border-sky-200 bg-sky-50 text-sky-800",
};

const RETRY_CLASSES: Record<AlertTone, string> = {
  error: "border-rose-200 text-rose-700 hover:bg-rose-100/60",
  warning: "border-amber-300 text-amber-900 hover:bg-amber-100/60",
  success: "border-emerald-200 text-emerald-700 hover:bg-emerald-100/60",
  info: "border-sky-200 text-sky-800 hover:bg-sky-100/60",
};

const DISMISS_CLASSES: Record<AlertTone, string> = {
  error: "text-rose-500 hover:bg-rose-100",
  warning: "text-amber-600 hover:bg-amber-100",
  success: "text-emerald-600 hover:bg-emerald-100",
  info: "text-sky-600 hover:bg-sky-100",
};

export function AlertBanner({
  tone = "error",
  message,
  onRetry,
  retryLabel = "다시 시도",
  onDismiss,
  className = "",
}: AlertBannerProps) {
  return (
    <div
      className={`flex flex-wrap items-center justify-between gap-2 rounded-control border px-3.5 py-2.5 text-xs font-medium ${TONE_CLASSES[tone]} ${className}`.trim()}
    >
      <span className="min-w-0 flex-1">{message}</span>
      {(onRetry || onDismiss) && (
        <div className="flex shrink-0 items-center gap-1.5">
          {onRetry && (
            <button
              type="button"
              onClick={onRetry}
              className={`inline-flex min-h-[36px] items-center gap-1 rounded-lg border bg-surface px-3 py-1.5 text-caption font-semibold shadow-sm transition ${RETRY_CLASSES[tone]}`}
            >
              <RotateCcw className="h-3 w-3" /> {retryLabel}
            </button>
          )}
          {onDismiss && (
            <button
              type="button"
              onClick={onDismiss}
              aria-label="닫기"
              className={`-mr-1.5 flex h-9 w-9 items-center justify-center rounded-lg transition ${DISMISS_CLASSES[tone]}`}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      )}
    </div>
  );
}
