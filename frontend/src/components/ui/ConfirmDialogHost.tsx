import { useEffect, useState } from "react";
import { AlertTriangle, Clock, X } from "lucide-react";
import {
  ConfirmRequest,
  resolveCurrentConfirm,
  subscribeConfirmDialog,
} from "../../lib/confirm";
import { Button } from "./Button";

export function ConfirmDialogHost() {
  const [req, setReq] = useState<ConfirmRequest | null>(null);

  useEffect(() => {
    return subscribeConfirmDialog(setReq);
  }, []);

  useEffect(() => {
    if (!req) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        resolveCurrentConfirm(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [req]);

  if (!req) return null;

  return (
    <div
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) resolveCurrentConfirm(false);
      }}
      className="fixed inset-0 z-[65] flex items-end justify-center bg-slate-950/45 p-0 backdrop-blur-sm sm:items-center sm:p-4"
      role="alertdialog"
      aria-modal="true"
      aria-label={req.title ?? "확인"}
    >
      <div className="animate-modal-in w-full max-w-sm rounded-t-modal border border-slate-200/80 bg-surface p-5 pb-[calc(1.25rem+env(safe-area-inset-bottom))] shadow-elevated sm:rounded-modal sm:p-6">
        <div className="mb-3 flex items-start justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <span
              className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${
                req.danger
                  ? "bg-rose-50 text-rose-600 ring-1 ring-rose-200/70"
                  : "bg-slate-100 text-slate-700"
              }`}
            >
              <AlertTriangle className="h-4 w-4" />
            </span>
            <h3 className="text-base font-bold tracking-[-0.015em] text-slate-900">
              {req.title ?? "삭제 확인"}
            </h3>
          </div>
          <button
            type="button"
            onClick={() => resolveCurrentConfirm(false)}
            aria-label="닫기"
            className="-mr-1.5 -mt-1 flex h-9 w-9 items-center justify-center rounded-xl text-slate-400 transition hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <p className="whitespace-pre-line break-words text-body-sm leading-relaxed text-slate-600">
          {req.message}
        </p>

        <div className="mt-5 space-y-2">
          <div className="grid grid-cols-2 gap-2">
            <Button
              variant="secondary"
              size="lg"
              onClick={() => resolveCurrentConfirm(false)}
              className="w-full"
            >
              취소
            </Button>
            <Button
              variant={req.danger ? "danger" : "primary"}
              size="lg"
              onClick={() => resolveCurrentConfirm(true, false)}
              className="w-full"
            >
              {req.confirmLabel ?? "확인"}
            </Button>
          </div>
          {req.allowAutoConfirm !== false && (
            <Button
              variant="secondary"
              size="md"
              onClick={() => resolveCurrentConfirm(true, true)}
              className="w-full border-slate-200 bg-slate-50/80 text-slate-700 hover:bg-slate-100"
            >
              <Clock className="h-3.5 w-3.5 text-slate-500" />
              5분간 자동 확인
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
