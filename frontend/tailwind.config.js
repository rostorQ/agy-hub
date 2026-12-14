/** @type {import('tailwindcss').Config} */
export default {
  content: ["./index.html", "./src/**/*.{js,ts,jsx,tsx}"],
  theme: {
    extend: {
      fontFamily: {
        sans: [
          "Pretendard Variable",
          "Pretendard",
          "-apple-system",
          "BlinkMacSystemFont",
          "system-ui",
          "Roboto",
          "Helvetica Neue",
          "Segoe UI",
          "Apple SD Gothic Neo",
          "Noto Sans KR",
          "Malgun Gothic",
          "sans-serif",
        ],
        mono: [
          "JetBrains Mono",
          "ui-monospace",
          "SFMono-Regular",
          "Menlo",
          "Monaco",
          "Consolas",
          "monospace",
        ],
      },
      colors: {
        canvas: "var(--bg-canvas)",
        surface: "var(--bg-surface)",
        subtle: "var(--bg-subtle)",
      },
      borderRadius: {
        badge: "var(--radius-badge)",
        control: "var(--radius-control)",
        card: "var(--radius-card)",
        modal: "var(--radius-modal)",
      },
      fontSize: {
        "2xs": ["var(--fs-2xs)", { lineHeight: "1rem" }],
        caption: ["var(--fs-caption)", { lineHeight: "1rem" }],
        "body-sm": ["var(--fs-body-sm)", { lineHeight: "1.25rem" }],
        "body-read": ["var(--fs-body-read)", { lineHeight: "1.75" }],
        "page-title": ["var(--fs-page-title)", { lineHeight: "1.3", letterSpacing: "-0.025em" }],
      },
      boxShadow: {
        btn: "var(--shadow-btn-primary)",
        card: "var(--shadow-card)",
        "card-hover": "var(--shadow-card-hover)",
        elevated: "var(--shadow-elevated)",
      },
      keyframes: {
        shake: {
          "0%, 100%": { transform: "translateX(0)" },
          "20%, 60%": { transform: "translateX(-8px)" },
          "40%, 80%": { transform: "translateX(8px)" },
        },
        toastProgress: {
          "0%": { width: "100%" },
          "100%": { width: "0%" },
        },
        toastSlideIn: {
          "0%": { opacity: "0", transform: "translate(-50%, -10px)" },
          "100%": { opacity: "1", transform: "translate(-50%, 0)" },
        },
        modalIn: {
          "0%": { opacity: "0", transform: "scale(0.97) translateY(6px)" },
          "100%": { opacity: "1", transform: "scale(1) translateY(0)" },
        },
      },
      animation: {
        shake: "shake 0.35s ease-in-out",
        "toast-progress": "toastProgress 4.5s linear forwards",
        "toast-in": "toastSlideIn 0.22s ease-out forwards",
        "modal-in": "modalIn 0.18s cubic-bezier(0.16, 1, 0.3, 1) forwards",
      },
    },
  },
  plugins: [],
};
