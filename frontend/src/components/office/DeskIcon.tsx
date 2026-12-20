interface DeskIconProps {
  className?: string;
}

/** Minimal flat 2D linear desk + monitor SVG (no robot/3D illustrations). */
export function DeskIcon({ className = "h-6 w-12 text-slate-700" }: DeskIconProps) {
  return (
    <svg
      viewBox="0 0 48 24"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="14" y="2" width="20" height="12" rx="1.5" />
      <line x1="24" y1="14" x2="24" y2="18" />
      <line x1="6" y1="18" x2="42" y2="18" />
      <line x1="10" y1="18" x2="10" y2="23" />
      <line x1="38" y1="18" x2="38" y2="23" />
    </svg>
  );
}
