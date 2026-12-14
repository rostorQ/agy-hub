import { ButtonHTMLAttributes, ReactNode } from "react";
import { Loader2 } from "lucide-react";

export type ButtonVariant =
  | "primary"
  | "secondary"
  | "subtle"
  | "danger"
  | "danger-outline"
  | "ghost"
  | "icon";
export type ButtonSize = "xs" | "sm" | "md" | "lg";

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  children?: ReactNode;
}

const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary:
    "bg-slate-900 font-semibold text-white shadow-btn hover:bg-slate-800 active:scale-[0.98]",
  secondary:
    "border border-slate-200/90 bg-surface font-medium text-slate-700 shadow-sm hover:border-slate-300 hover:bg-slate-50 hover:text-slate-900",
  subtle:
    "border border-slate-200/90 bg-slate-50/80 font-medium text-slate-700 hover:border-slate-300 hover:bg-slate-100 hover:text-slate-900",
  danger:
    "border border-rose-200 bg-rose-50 font-medium text-rose-700 hover:bg-rose-100",
  "danger-outline":
    "border border-slate-200/90 bg-surface font-medium text-slate-700 shadow-sm hover:border-rose-300 hover:bg-rose-50 hover:text-rose-700",
  ghost: "font-medium text-slate-500 hover:bg-slate-100 hover:text-slate-900",
  icon: "border border-slate-200 bg-surface text-slate-500 shadow-sm hover:border-slate-300 hover:bg-slate-50 hover:text-slate-900",
};

const SIZE_CLASSES: Record<ButtonSize, string> = {
  xs: "h-7 px-2.5 text-caption rounded-lg",
  sm: "h-8 px-2.5 text-caption rounded-lg",
  md: "h-9 px-3.5 text-xs rounded-control",
  lg: "h-10 px-4 text-xs rounded-control",
};

const ICON_SIZE_CLASSES: Record<ButtonSize, string> = {
  xs: "h-7 w-7 rounded-lg",
  sm: "h-8 w-8 rounded-lg",
  md: "h-9 w-9 rounded-control",
  lg: "h-10 w-10 rounded-control",
};

export function Button({
  variant = "secondary",
  size = "md",
  loading = false,
  disabled,
  type = "button",
  className = "",
  children,
  ...rest
}: ButtonProps) {
  const sizeCls =
    variant === "icon" && !children ? ICON_SIZE_CLASSES[size] : SIZE_CLASSES[size];

  return (
    <button
      type={type}
      disabled={disabled || loading}
      className={`inline-flex items-center justify-center gap-1.5 transition disabled:cursor-not-allowed disabled:opacity-45 ${VARIANT_CLASSES[variant]} ${sizeCls} ${className}`.trim()}
      {...rest}
    >
      {loading && <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />}
      {children}
    </button>
  );
}
