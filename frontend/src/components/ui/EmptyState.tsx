import { ReactNode } from "react";

interface EmptyStateProps {
  icon?: ReactNode;
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  compact?: boolean;
  className?: string;
}

export function EmptyState({
  icon,
  title,
  description,
  action,
  compact = false,
  className = "",
}: EmptyStateProps) {
  return (
    <div
      className={`flex flex-col items-center justify-center border border-dashed border-slate-300/80 text-center ${
        compact
          ? "rounded-control bg-slate-50/70 px-4 py-6"
          : "rounded-card bg-white/70 p-10"
      } ${className}`.trim()}
    >
      {icon && (
        <div
          className={
            compact
              ? "mb-1.5 text-slate-400"
              : "mb-2.5 flex h-10 w-10 items-center justify-center rounded-full bg-slate-100 text-slate-400"
          }
        >
          {icon}
        </div>
      )}
      <p className={`${compact ? "text-xs" : "text-sm"} font-semibold text-slate-700`}>{title}</p>
      {description && (
        <p className={`mt-1 ${compact ? "text-caption" : "text-xs"} text-slate-500`}>
          {description}
        </p>
      )}
      {action && <div className="mt-3">{action}</div>}
    </div>
  );
}
