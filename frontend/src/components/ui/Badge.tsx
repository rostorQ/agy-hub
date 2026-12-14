import { ReactNode } from "react";

export type BadgeTone = "neutral" | "info" | "success" | "warning" | "danger" | "violet";
export type BadgeShape = "tag" | "pill";

interface BadgeProps {
  tone?: BadgeTone;
  shape?: BadgeShape;
  dot?: boolean;
  pulseDot?: boolean;
  className?: string;
  children: ReactNode;
}

const TONE_CLASSES: Record<BadgeTone, string> = {
  neutral: "bg-slate-100 text-slate-600 ring-slate-200/80",
  info: "bg-sky-50 text-sky-700 ring-sky-200/80",
  success: "bg-emerald-50 text-emerald-700 ring-emerald-200/80",
  warning: "bg-amber-50 text-amber-700 ring-amber-200/80",
  danger: "bg-rose-50 text-rose-700 ring-rose-200/80",
  violet: "bg-violet-50 text-violet-700 ring-violet-200/80",
};

const DOT_CLASSES: Record<BadgeTone, string> = {
  neutral: "bg-slate-400",
  info: "bg-sky-500",
  success: "bg-emerald-500",
  warning: "bg-amber-500",
  danger: "bg-rose-500",
  violet: "bg-violet-500",
};

export function Badge({
  tone = "neutral",
  shape = "tag",
  dot = false,
  pulseDot = false,
  className = "",
  children,
}: BadgeProps) {
  const shapeCls = shape === "pill" ? "rounded-full px-2.5" : "rounded-badge px-2";
  return (
    <span
      className={`inline-flex items-center gap-1 py-0.5 text-caption font-medium ring-1 ${shapeCls} ${TONE_CLASSES[tone]} ${className}`.trim()}
    >
      {dot && (
        <span
          className={`h-1.5 w-1.5 shrink-0 rounded-full ${DOT_CLASSES[tone]} ${
            pulseDot ? "animate-pulse" : ""
          }`.trim()}
        />
      )}
      {children}
    </span>
  );
}
