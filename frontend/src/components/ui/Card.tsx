import { HTMLAttributes, ReactNode } from "react";

interface CardProps extends HTMLAttributes<HTMLElement> {
  as?: "div" | "section" | "aside";
  padded?: boolean;
  children: ReactNode;
}

export function Card({
  as: Tag = "div",
  padded = false,
  className = "",
  children,
  ...rest
}: CardProps) {
  return (
    <Tag
      className={`ui-card ${padded ? "p-5" : ""} ${className}`.trim()}
      {...rest}
    >
      {children}
    </Tag>
  );
}

interface CardHeaderProps {
  icon?: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  action?: ReactNode;
  bordered?: boolean;
  className?: string;
}

export function CardHeader({
  icon,
  title,
  subtitle,
  action,
  bordered = true,
  className = "",
}: CardHeaderProps) {
  return (
    <div
      className={`flex flex-wrap items-center justify-between gap-2 ${
        bordered ? "border-b border-slate-100 px-5 py-4" : "mb-4"
      } ${className}`.trim()}
    >
      <div className="flex min-w-0 items-center gap-2.5">
        {icon && (
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-slate-100 text-slate-700">
            {icon}
          </span>
        )}
        <div className="min-w-0">
          <h2 className="ui-section-title">{title}</h2>
          {subtitle && <p className="mt-0.5 text-xs text-slate-500">{subtitle}</p>}
        </div>
      </div>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  );
}
