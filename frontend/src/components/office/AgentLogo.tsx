import React from "react";

interface AgentLogoProps {
  presetKey?: string;
  connType?: string;
  endpoint?: string;
  name?: string;
  size?: "xs" | "sm" | "md" | "lg";
  className?: string;
}

type BrandKey =
  | "gemini"
  | "pickle"
  | "adot_all"
  | "eum_cube"
  | "instinct"
  | "bird"
  | "muse"
  | "manus"
  | "email_bridge"
  | "custom";

function resolveBrand(presetKey = "", connType = "", endpoint = "", name = ""): BrandKey {
  const key = presetKey.trim().toLowerCase();
  const ep = endpoint.trim().toLowerCase();
  const nm = name.trim().toLowerCase();

  if (key === "pickle" || nm.includes("피클")) return "pickle";
  if (key === "adot_all" || key === "adotall" || nm.includes("에이닷")) return "adot_all";
  if (key === "eum_cube" || key === "eumcube" || nm.includes("이음큐브")) return "eum_cube";
  if (key === "instinct" || nm.includes("인스팅트")) return "instinct";
  if (key === "bird" || nm.includes("버드") || nm.includes("네이버")) return "bird";
  if (key === "muse" || nm.includes("뮤즈") || nm.includes("meta")) return "muse";
  if (key === "manus" || nm.includes("마누스")) return "manus";
  if (key === "email_bridge" || connType === "이메일브릿지" || ep.startsWith("mailto:")) return "email_bridge";
  if (key === "gemini" || ep.startsWith("peer://") || nm.includes("agy-") || nm.includes("gemini")) return "gemini";
  return "custom";
}

const SIZE_CLS: Record<NonNullable<AgentLogoProps["size"]>, string> = {
  xs: "h-4 w-4 rounded-[5px]",
  sm: "h-5 w-5 rounded-md",
  md: "h-7 w-7 rounded-lg",
  lg: "h-9 w-9 rounded-xl",
};

const ICON_PX: Record<NonNullable<AgentLogoProps["size"]>, number> = {
  xs: 11,
  sm: 13,
  md: 17,
  lg: 21,
};

export const AgentLogo: React.FC<AgentLogoProps> = ({
  presetKey,
  connType,
  endpoint,
  name,
  size = "md",
  className = "",
}) => {
  const brand = resolveBrand(presetKey, connType, endpoint, name);
  const px = ICON_PX[size];
  const box = `${SIZE_CLS[size]} inline-flex shrink-0 items-center justify-center shadow-xs ${className}`;

  switch (brand) {
    case "gemini":
      return (
        <span
          className={`${box} bg-gradient-to-br from-[#EEF4FF] via-[#F3EEFF] to-[#FCEFF4] ring-1 ring-indigo-200/80`}
          title="Gemini / Agy Peer"
        >
          <svg width={px} height={px} viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <defs>
              <linearGradient id="agy-gem-g" x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stopColor="#4285F4" />
                <stop offset="55%" stopColor="#9B72CB" />
                <stop offset="100%" stopColor="#D96570" />
              </linearGradient>
            </defs>
            <path
              d="M12 2C12.7 7.4 16.6 11.3 22 12C16.6 12.7 12.7 16.6 12 22C11.3 16.6 7.4 12.7 2 12C7.4 11.3 11.3 7.4 12 2Z"
              fill="url(#agy-gem-g)"
            />
          </svg>
        </span>
      );

    case "pickle":
      return (
        <span
          className={`${box} bg-gradient-to-br from-[#10B981] to-[#059669] text-white`}
          title="피클 (Pickle)"
        >
          <svg width={px} height={px} viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path
              d="M17.5 4.5C13.5 4.5 7 8.5 5.5 14.5C5 16.8 6.4 19 8.7 19.3C14.8 20 19.5 13.5 19.5 7.5C19.5 5.8 18.7 4.5 17.5 4.5Z"
              fill="currentColor"
              fillOpacity="0.92"
            />
            <circle cx="11" cy="14" r="1.1" fill="#059669" />
            <circle cx="14.5" cy="10.5" r="1.1" fill="#059669" />
            <circle cx="15" cy="14.5" r="0.9" fill="#059669" />
          </svg>
        </span>
      );

    case "adot_all":
      return (
        <span
          className={`${box} bg-gradient-to-br from-[#3617CE] to-[#0099FF] text-white`}
          title="에이닷올 (SKT A.)"
        >
          <svg width={px} height={px} viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path
              d="M10.2 5L4.5 19H7.7L8.9 15.8H13.5L14.7 19H17.9L12.2 5H10.2ZM9.8 13.2L11.2 9.1L12.6 13.2H9.8Z"
              fill="currentColor"
            />
            <circle cx="19.2" cy="17.4" r="2.1" fill="#38BDF8" />
          </svg>
        </span>
      );

    case "eum_cube":
      return (
        <span
          className={`${box} bg-gradient-to-br from-[#E6002D] to-[#FF6B4A] text-white`}
          title="이음큐브 (KT)"
        >
          <svg width={px} height={px} viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path d="M12 3L20 7.5V16.5L12 21L4 16.5V7.5L12 3Z" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
            <path d="M12 12L20 7.5M12 12L4 7.5M12 12V21" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
          </svg>
        </span>
      );

    case "instinct":
      return (
        <span
          className={`${box} bg-gradient-to-br from-[#F59E0B] to-[#EA580C] text-white`}
          title="인스팅트 (Instinct)"
        >
          <svg width={px} height={px} viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path
              d="M13.5 2.5L5.5 13.2H11.5L10.3 21.5L18.5 10.8H12.5L13.5 2.5Z"
              fill="currentColor"
            />
          </svg>
        </span>
      );

    case "bird":
      return (
        <span
          className={`${box} bg-[#03C75A] text-white`}
          title="버드 (네이버)"
        >
          <svg width={px} height={px} viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path d="M5.5 5H9.6L14.5 12.6V5H18.5V19H14.4L9.5 11.4V19H5.5V5Z" fill="currentColor" />
          </svg>
        </span>
      );

    case "muse":
      return (
        <span
          className={`${box} bg-gradient-to-br from-[#0668E1] to-[#00A3FF] text-white`}
          title="뮤즈 (Meta)"
        >
          <svg width={px} height={px} viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path
              d="M4.2 14.5C4.2 10.4 6.5 7 9.1 7C10.9 7 12.1 8.5 13 10.3C13.9 8.5 15.1 7 16.9 7C19.5 7 21.8 10.4 21.8 14.5C21.8 16.6 20.5 17.8 18.8 17.8C17.2 17.8 16.1 16.6 14.8 14.4L13 11.4L11.2 14.4C9.9 16.6 8.8 17.8 7.2 17.8C5.5 17.8 4.2 16.6 4.2 14.5Z"
              stroke="currentColor"
              strokeWidth="2.1"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </span>
      );

    case "manus":
      return (
        <span
          className={`${box} bg-slate-900 text-white`}
          title="마누스 (Manus)"
        >
          <svg width={px} height={px} viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path
              d="M4.5 18.5V5.5H7.8L12 12.4L16.2 5.5H19.5V18.5H16.6V10.6L12.9 16.5H11.1L7.4 10.6V18.5H4.5Z"
              fill="currentColor"
            />
          </svg>
        </span>
      );

    case "email_bridge":
      return (
        <span
          className={`${box} bg-gradient-to-br from-[#F59E0B] to-[#EF4444] text-white`}
          title="이메일 브릿지"
        >
          <svg width={px} height={px} viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <rect x="3" y="5.5" width="18" height="13" rx="2.2" stroke="currentColor" strokeWidth="2" />
            <path d="M4.5 7.5L12 13L19.5 7.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </span>
      );

    default:
      return (
        <span
          className={`${box} bg-gradient-to-br from-[#0D9488] to-[#2563EB] text-white`}
          title="커스텀 A2A/MCP"
        >
          <svg width={px} height={px} viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <circle cx="12" cy="12" r="3" fill="currentColor" />
            <circle cx="5.5" cy="7" r="2" fill="currentColor" fillOpacity="0.85" />
            <circle cx="18.5" cy="7" r="2" fill="currentColor" fillOpacity="0.85" />
            <circle cx="12" cy="19.5" r="2" fill="currentColor" fillOpacity="0.85" />
            <path d="M7.2 8.2L9.8 10.3M16.8 8.2L14.2 10.3M12 15V17.5" stroke="currentColor" strokeWidth="1.6" />
          </svg>
        </span>
      );
  }
};
