import { AlertTriangle, CheckCircle2, X } from "lucide-react";

export type ToastTab = "feed" | "agy" | "office" | "automations" | "usage" | "artifacts" | "settings";

export interface FloatingToast {
  id: number;
  title: string;
  subtitle: string;
  targetTab: ToastTab;
  messageId?: number;
  variant?: "success" | "error";
}

interface ToastProps {
  toast: FloatingToast | null;
  onSelect: (toast: FloatingToast) => void;
  onDismiss: () => void;
  onPauseChange?: (paused: boolean) => void;
}

export function Toast({ toast, onSelect, onDismiss, onPauseChange }: ToastProps) {
  if (!toast) return null;
  const isError = toast.variant === "error";

  return (
    <div
      key={toast.id}
      onMouseEnter={() => onPauseChange?.(true)}
      onMouseLeave={() => onPauseChange?.(false)}
      className={`animate-toast-in fixed left-1/2 top-[calc(0.75rem+env(safe-area-inset-top))] z-[60] w-[min(92vw,420px)] overflow-hidden rounded-card border bg-white/95 shadow-elevated backdrop-blur-md ${
        isError ? "border-rose-200" : "border-slate-200/80"
      }`}
    >
      <div className="flex items-start gap-3 px-4 py-3">
        <button
          type="button"
          onClick={() => onSelect(toast)}
          className="flex min-w-0 flex-1 items-start gap-3 text-left"
        >
          {isError ? (
            <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-rose-500" />
          ) : (
            <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-emerald-500" />
          )}
          <div className="min-w-0">
            <p className="text-body-sm font-semibold text-slate-900">{toast.title}</p>
            <p className="mt-0.5 line-clamp-3 break-words text-xs text-slate-500">{toast.subtitle}</p>
          </div>
        </button>
        <button
          type="button"
          onClick={onDismiss}
          aria-label="알림 닫기"
          className="-mr-1.5 -mt-1 flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-slate-400 transition hover:bg-slate-100 hover:text-slate-700"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      <div className="h-0.5 w-full bg-slate-100">
        <div
          className={`animate-toast-progress h-full ${
            isError ? "bg-rose-500" : "bg-emerald-500"
          }`}
        />
      </div>
    </div>
  );
}
