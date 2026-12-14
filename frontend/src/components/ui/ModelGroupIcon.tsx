import { useId } from "react";

interface ModelGroupIconProps {
  group: string;
  className?: string;
}

/** Compact inline SVG brand marks for Gemini and Claude/GPT quota rows */
export function ModelGroupIcon({ group, className = "h-3.5 w-3.5 shrink-0" }: ModelGroupIconProps) {
  const gradId = useId();
  const low = group.toLowerCase();

  if (low.includes("gemini")) {
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
        className={className}
      >
        <defs>
          <linearGradient id={gradId} x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#4285F4" />
            <stop offset="55%" stopColor="#7C5CFF" />
            <stop offset="100%" stopColor="#22C1C3" />
          </linearGradient>
        </defs>
        <path
          d="M12 2C12.7 7.2 16.8 11.3 22 12C16.8 12.7 12.7 16.8 12 22C11.3 16.8 7.2 12.7 2 12C7.2 11.3 11.3 7.2 12 2Z"
          fill={`url(#${gradId})`}
        />
      </svg>
    );
  }

  if (low.includes("claude") || low.includes("gpt")) {
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
        className={className}
      >
        <path
          d="M12 2.2V21.8M2.2 12H21.8M5.1 5.1L18.9 18.9M18.9 5.1L5.1 18.9"
          stroke="#D97757"
          strokeWidth="2.4"
          strokeLinecap="round"
        />
        <circle cx="12" cy="12" r="2.2" fill="#D97757" />
      </svg>
    );
  }

  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" className={className}>
      <circle cx="12" cy="12" r="6" fill="#94A3B8" />
    </svg>
  );
}
