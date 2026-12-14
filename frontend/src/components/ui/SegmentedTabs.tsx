export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
}

interface SegmentedTabsProps<T extends string> {
  options: ReadonlyArray<SegmentedOption<T>>;
  value: T;
  onChange: (value: T) => void;
  size?: "sm" | "md";
  className?: string;
}

export function SegmentedTabs<T extends string>({
  options,
  value,
  onChange,
  size = "md",
  className = "",
}: SegmentedTabsProps<T>) {
  const itemCls = size === "sm" ? "px-2.5 py-1" : "px-3 py-1.5";
  return (
    <div
      className={`inline-flex flex-wrap items-center self-start rounded-control bg-slate-200/60 p-1 ${className}`.trim()}
    >
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            onClick={() => onChange(opt.value)}
            className={`min-h-[36px] rounded-lg text-xs transition sm:min-h-0 ${itemCls} ${
              active
                ? "bg-surface font-semibold text-slate-900 shadow-sm"
                : "font-medium text-slate-600 hover:text-slate-900"
            }`}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}
