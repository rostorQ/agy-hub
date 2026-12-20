import { useEffect, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Check, Copy, X } from "lucide-react";

const PREVIEWABLE_FILE_EXT_RE =
  /\.(?:html?|md|markdown|pdf|png|jpe?g|webp|gif|svg|bmp|ico|csv|tsv|json|txt|log|xml|yaml|yml|py|js|ts|tsx|jsx|css|sh|ps1|sql|zip|xlsx|docx|pptx)$/i;

function encodePathSegments(rel: string): string {
  return rel
    .replace(/^\/+/, "")
    .split("/")
    .filter((seg) => seg && seg !== "." && seg !== "..")
    .map((seg) => {
      try {
        return encodeURIComponent(decodeURIComponent(seg));
      } catch {
        return encodeURIComponent(seg);
      }
    })
    .join("/");
}

export function resolveWorkspaceFileUrl(raw?: string): string | undefined {
  if (!raw) return raw;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("#")) return trimmed;

  // Already a Hub file API link
  if (/^\/api\/files\/(?:artifact|upload)\//i.test(trimmed)) {
    return trimmed.split("#")[0];
  }

  // External / special schemes (keep as-is, except file://)
  if (/^(?:https?:|mailto:|tel:|data:|blob:)/i.test(trimmed)) {
    return trimmed;
  }

  const withoutHash = trimmed.split("#")[0].split("?")[0].trim();
  const withoutFileScheme = withoutHash.replace(/^file:\/\//i, "");

  // 1. Any path containing /workspace/(_work|_artifacts|_uploads)/<rel>
  const workMatch = withoutFileScheme.match(/(?:^|\/)workspace\/(?:_work|_artifacts|_uploads)\/(.+)$/i);
  if (workMatch) {
    const encoded = encodePathSegments(workMatch[1]);
    return encoded ? `/api/files/artifact/${encoded}` : trimmed;
  }

  // 2. Any path containing /workspace/<rel> ending with a file extension
  const wsMatch = withoutFileScheme.match(/(?:^|\/)workspace\/(.+)$/i);
  if (wsMatch && PREVIEWABLE_FILE_EXT_RE.test(wsMatch[1])) {
    const encoded = encodePathSegments(wsMatch[1]);
    return encoded ? `/api/files/artifact/${encoded}` : trimmed;
  }

  // 3. Relative path like ./_work/report.html, _work/report.html, ./report.html, report.html
  const strippedRel = withoutFileScheme.replace(/^\.\//, "").replace(/^(?:_work|_artifacts|_uploads)\//i, "");
  if (strippedRel && !strippedRel.startsWith("/") && PREVIEWABLE_FILE_EXT_RE.test(strippedRel)) {
    const encoded = encodePathSegments(strippedRel);
    return encoded ? `/api/files/artifact/${encoded}` : trimmed;
  }

  return trimmed;
}

function isHubFileUrl(url?: string): boolean {
  return Boolean(url && /^\/api\/files\/(?:artifact|upload)\//i.test(url));
}

function extractFileNameFromUrl(url: string): string {
  const clean = url.split("?")[0].split("#")[0];
  const last = clean.split("/").pop() || "file";
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

interface RichBodyProps {
  body: string;
  format: "markdown" | "json" | "text";
  onOpenFile?: (file: { name: string; url: string }) => void;
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // Clipboard API unavailable
    }
  };

  return (
    <button
      type="button"
      onClick={() => void handleCopy()}
      className="inline-flex items-center gap-1 rounded-lg border border-slate-200/90 bg-surface px-2.5 py-1 text-caption font-medium text-slate-600 shadow-sm transition hover:border-slate-300 hover:bg-slate-50 hover:text-slate-900"
    >
      {copied ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
      {copied ? "복사됨" : "복사"}
    </button>
  );
}

interface CollapsibleBlockProps {
  raw: string;
  languageLabel?: string;
  copyText?: string;
  isMono?: boolean;
}

function CollapsibleBlock({
  raw,
  languageLabel,
  copyText,
  isMono = true,
}: CollapsibleBlockProps) {
  const lineCount = (raw || "").split("\n").length;
  const isLong = lineCount > 25 || (raw || "").length > 1600;
  const [expanded, setExpanded] = useState(false);

  return (
    <div className="relative overflow-hidden rounded-control border border-slate-200/90 bg-slate-50/70">
      {languageLabel !== undefined ? (
        <div className="flex items-center justify-between border-b border-slate-200/80 bg-slate-100/80 px-3.5 py-2">
          <span className="font-mono text-caption font-medium text-slate-500">
            {languageLabel || "code"} {isLong ? `(${lineCount}줄)` : ""}
          </span>
          <div className="flex items-center gap-1.5">
            {isLong && (
              <button
                type="button"
                onClick={() => setExpanded((v) => !v)}
                className="rounded-md border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-600 hover:bg-slate-50"
              >
                {expanded ? "접기" : "전체 펼치기"}
              </button>
            )}
            {copyText !== undefined && <CopyButton text={copyText} />}
          </div>
        </div>
      ) : (
        copyText !== undefined && (
          <div className="absolute right-2.5 top-2.5 z-10 flex items-center gap-1.5">
            {isLong && (
              <button
                type="button"
                onClick={() => setExpanded((v) => !v)}
                className="rounded-md border border-slate-200 bg-white/95 px-2 py-1 text-[11px] font-medium text-slate-600 shadow-sm hover:bg-slate-50"
              >
                {expanded ? "접기" : `펼치기 (${lineCount}줄)`}
              </button>
            )}
            <CopyButton text={copyText} />
          </div>
        )
      )}

      <div className={`relative ${isLong && !expanded ? "max-h-72 overflow-hidden" : ""}`}>
        <pre
          className={
            isMono
              ? "overflow-x-auto p-3.5 font-mono text-[12.5px] leading-[1.65] text-slate-800"
              : "whitespace-pre-wrap break-words p-4 font-sans text-body-read text-slate-800"
          }
        >
          {isMono ? <code>{raw}</code> : raw}
        </pre>
        {isLong && !expanded && (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 flex items-end justify-center bg-gradient-to-t from-slate-100 via-slate-100/80 to-transparent pb-2 pt-10">
            <button
              type="button"
              onClick={() => setExpanded(true)}
              className="pointer-events-auto rounded-full border border-slate-300 bg-white px-3 py-1 text-[11px] font-semibold text-slate-700 shadow-sm hover:bg-slate-50"
            >
              전체 내용 펼치기 ({lineCount}줄)
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

export function RichBody({ body, format, onOpenFile }: RichBodyProps) {
  const [lightboxSrc, setLightboxSrc] = useState<string | null>(null);

  useEffect(() => {
    if (!lightboxSrc) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setLightboxSrc(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [lightboxSrc]);

  if (!body.trim()) {
    return <p className="text-sm italic text-slate-400">(본문 없음)</p>;
  }

  if (format === "text") {
    return <CollapsibleBlock raw={body} isMono={false} />;
  }

  if (format === "json") {
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(body);
    } catch {
      parsed = null;
    }

    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const entries = Object.entries(parsed as Record<string, unknown>);
      const pretty = JSON.stringify(parsed, null, 2);
      return (
        <div className="space-y-3">
          <div className="grid gap-2.5 sm:grid-cols-2">
            {entries.map(([k, v]) => (
              <div
                key={k}
                className="rounded-xl border border-slate-200/80 bg-slate-50/80 px-3.5 py-2.5"
              >
                <p className="font-mono text-2xs font-semibold uppercase tracking-wider text-slate-400">
                  {k}
                </p>
                <p className="mt-1 break-all font-mono text-xs font-medium text-slate-900">
                  {typeof v === "object" && v !== null ? JSON.stringify(v) : String(v)}
                </p>
              </div>
            ))}
          </div>
          <CollapsibleBlock raw={pretty} copyText={pretty} />
        </div>
      );
    }

    const fallback = parsed !== null ? JSON.stringify(parsed, null, 2) : body;
    return <CollapsibleBlock raw={fallback} copyText={fallback} />;
  }

  return (
    <>
      <div className="markdown-body">
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            urlTransform={(url) => {
              const trimmed = url.trim();
              if (/^file:\/\//i.test(trimmed)) {
                return resolveWorkspaceFileUrl(trimmed) ?? "";
              }
              if (/^(?:javascript|vbscript|data):/i.test(trimmed)) {
                return "";
              }
              return trimmed;
            }}
            components={{
              a: ({ href, children }) => {
                const resolvedHref = resolveWorkspaceFileUrl(href);
                const canPreviewInApp = Boolean(onOpenFile && resolvedHref && isHubFileUrl(resolvedHref));
                return (
                  <a
                    href={resolvedHref}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={
                      canPreviewInApp
                        ? (e) => {
                            if (e.metaKey || e.ctrlKey || e.shiftKey) return;
                            e.preventDefault();
                            onOpenFile?.({
                              name: extractFileNameFromUrl(resolvedHref!),
                              url: resolvedHref!,
                            });
                          }
                        : undefined
                    }
                  >
                    {children}
                  </a>
                );
              },
              table: ({ children }) => (
                <div className="md-table-wrap">
                  <table>{children}</table>
                </div>
              ),
              img: ({ src, alt }) => {
                const resolvedSrc = resolveWorkspaceFileUrl(src);
                return (
                  <img
                    src={resolvedSrc}
                    alt={alt ?? "image"}
                    loading="lazy"
                    decoding="async"
                    onClick={() => resolvedSrc && setLightboxSrc(resolvedSrc)}
                    className="my-2 max-h-96 cursor-zoom-in rounded-xl border border-slate-200/90 object-contain shadow-sm transition hover:opacity-95"
                  />
                );
              },
              pre: ({ children }) => <div className="my-3">{children}</div>,
              code: ({ className, children }) => {
                const raw = String(children).replace(/\n$/, "");
                const isBlock = Boolean(className) || raw.includes("\n");
                if (!isBlock) {
                  return <code>{children}</code>;
                }
                return (
                  <CollapsibleBlock
                    raw={raw}
                    languageLabel={className?.replace("language-", "") || "code"}
                    copyText={raw}
                  />
                );
              },
            }}
          >
            {body}
          </ReactMarkdown>
      </div>

      {lightboxSrc && (
        <div
          onClick={() => setLightboxSrc(null)}
          className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-950/75 p-4 backdrop-blur-sm"
        >
          <button
            type="button"
            onClick={() => setLightboxSrc(null)}
            className="absolute right-4 top-4 rounded-full bg-white p-2 text-slate-700 shadow-lg transition hover:bg-slate-100"
          >
            <X className="h-5 w-5" />
          </button>
          <img
            src={lightboxSrc}
            alt="expanded"
            onClick={(e) => e.stopPropagation()}
            className="max-h-[90vh] max-w-[95vw] rounded-2xl bg-white object-contain shadow-2xl"
          />
        </div>
      )}
    </>
  );
}
