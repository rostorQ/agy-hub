import { useEffect, useState } from "react";
import { Check, Copy, Download, ExternalLink, Loader2, Trash2 } from "lucide-react";
import { fetchTextPreview, isAbortError, signFileUrl } from "../lib/api";
import { resolveWorkspaceFileUrl, RichBody } from "./RichBody";
import { confirmAction } from "../lib/confirm";
import { AlertBanner, Button, Modal } from "./ui";

export interface PreviewFile {
  name: string;
  url: string;
  mime_type?: string;
  size?: number;
}

interface FilePreviewModalProps {
  file: PreviewFile | null;
  onClose: () => void;
  onDelete?: (file: PreviewFile) => Promise<void> | void;
  deleting?: boolean;
  onNotify?: (title: string, subtitle: string, variant?: "success" | "error") => void;
}

function previewKind(
  file: PreviewFile
): "image" | "html" | "pdf" | "markdown" | "json" | "text" | "other" {
  const name = file.name.toLowerCase();
  const mime = (file.mime_type ?? "").toLowerCase();
  if (mime.startsWith("image/") || /\.(png|jpe?g|gif|webp|svg|bmp|ico)$/.test(name)) {
    return "image";
  }
  if (name.endsWith(".html") || name.endsWith(".htm") || mime === "text/html") {
    return "html";
  }
  if (name.endsWith(".pdf") || mime === "application/pdf") {
    return "pdf";
  }
  if (name.endsWith(".md") || name.endsWith(".markdown") || mime === "text/markdown") {
    return "markdown";
  }
  if (name.endsWith(".json") || mime === "application/json") return "json";
  if (
    mime.startsWith("text/") ||
    /\.(txt|log|csv|tsv|yaml|yml|toml|ini|py|js|ts|tsx|jsx|sh|ps1|sql|css|xml)$/.test(name)
  ) {
    return "text";
  }
  return "other";
}

export function FilePreviewModal({
  file,
  onClose,
  onDelete,
  deleting = false,
  onNotify,
}: FilePreviewModalProps) {
  const [text, setText] = useState<string>("");
  const [truncated, setTruncated] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [htmlViewMode, setHtmlViewMode] = useState<"render" | "source">("render");
  const [signedUrl, setSignedUrl] = useState<string | null>(null);

  const kind = file ? previewKind(file) : "other";
  const resolvedUrl = file ? resolveWorkspaceFileUrl(file.url) ?? file.url : "";
  const externalUrl = signedUrl ?? resolvedUrl;

  useEffect(() => {
    setSignedUrl(null);
    if (!file || !/^\/api\/files\/(?:artifact|upload)\//i.test(resolvedUrl)) {
      return;
    }
    const controller = new AbortController();
    void (async () => {
      try {
        const res = await signFileUrl(resolvedUrl, controller.signal);
        if (!controller.signal.aborted && res.url) {
          setSignedUrl(res.url);
        }
      } catch {
        // Fallback to resolvedUrl with session cookie
      }
    })();
    return () => controller.abort();
  }, [file, resolvedUrl]);

  useEffect(() => {
    setText("");
    setTruncated(false);
    setError(null);
    setCopied(false);
    setHtmlViewMode("render");
    if (!file || kind === "image" || kind === "pdf" || kind === "other") {
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    void (async () => {
      try {
        const limit = kind === "html" ? 500_000 : 200_000;
        const res = await fetchTextPreview(resolvedUrl, limit, controller.signal);
        setText(res.text);
        setTruncated(res.truncated);
      } catch (err) {
        if (isAbortError(err)) return;
        setError(err instanceof Error ? err.message : "미리보기를 불러오지 못했습니다.");
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    })();
    return () => controller.abort();
  }, [file, kind, resolvedUrl]);

  const handleCopyLink = async () => {
    if (!file) return;
    try {
      const abs = new URL(externalUrl, window.location.origin).toString();
      await navigator.clipboard.writeText(abs);
      setCopied(true);
      onNotify?.("링크 복사 완료", file.name);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      onNotify?.("링크 복사 실패", "클립보드 권한을 확인해 주세요.", "error");
    }
  };

  const handleDelete = async () => {
    if (!file || !onDelete || deleting) return;
    const ok = await confirmAction({
      title: "파일 영구 삭제",
      message: `"${file.name}" 파일을 영구 삭제할까요?`,
      confirmLabel: "삭제",
    });
    if (!ok) return;
    await onDelete(file);
  };

  let prettyJson = text;
  if (kind === "json" && text && !truncated) {
    try {
      prettyJson = JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      prettyJson = text;
    }
  }

  return (
    <Modal
      open={file !== null}
      title={file?.name ?? "파일 미리보기"}
      onClose={onClose}
      disableClose={deleting}
      maxWidth="full"
    >
      {file && (
        <div className="space-y-3">
          <div className="max-h-[65vh] overflow-auto rounded-control border border-slate-200/80 bg-slate-50/60 sm:max-h-[78vh]">
            {kind === "image" ? (
              <img
                src={resolvedUrl}
                alt={file.name}
                className="mx-auto max-h-[62vh] w-auto max-w-full object-contain sm:max-h-[76vh]"
              />
            ) : kind === "pdf" ? (
              <iframe
                src={externalUrl}
                title={file.name}
                className="h-[62vh] w-full bg-white sm:h-[76vh]"
              />
            ) : kind === "other" ? (
              <p className="p-6 text-center text-xs text-slate-500">
                이 형식은 미리보기를 지원하지 않습니다. 아래 버튼으로 열거나 다운로드하세요.
              </p>
            ) : loading ? (
              <div className="flex items-center justify-center gap-2 p-8 text-xs text-slate-500">
                <Loader2 className="h-4 w-4 animate-spin" /> 불러오는 중...
              </div>
            ) : error ? (
              <div className="p-3">
                <AlertBanner tone="error" message={error} />
              </div>
            ) : kind === "html" ? (
              htmlViewMode === "render" ? (
                <iframe
                  srcDoc={text}
                  title={file.name}
                  sandbox="allow-scripts"
                  className="h-[62vh] w-full bg-white sm:h-[76vh]"
                />
              ) : (
                <pre className="whitespace-pre-wrap break-words p-4 font-mono text-xs leading-relaxed text-slate-800">
                  {text}
                </pre>
              )
            ) : kind === "markdown" ? (
              <div className="p-4">
                <RichBody body={text} format="markdown" />
              </div>
            ) : (
              <pre className="whitespace-pre-wrap break-words p-4 font-mono text-xs leading-relaxed text-slate-800">
                {kind === "json" ? prettyJson : text}
              </pre>
            )}
          </div>
          {truncated && (
            <p className="text-caption text-amber-700">
              파일이 커서 앞부분만 표시했습니다. 전체는 다운로드해서 확인하세요.
            </p>
          )}

          <div className="flex flex-wrap items-center justify-end gap-2">
            {onDelete && (
              <Button
                variant="danger"
                loading={deleting}
                onClick={() => void handleDelete()}
                className="mr-auto"
              >
                {!deleting && <Trash2 className="h-3.5 w-3.5" />} 삭제
              </Button>
            )}
            {kind === "html" && !loading && !error && (
              <Button
                variant="secondary"
                onClick={() => setHtmlViewMode((m) => (m === "render" ? "source" : "render"))}
              >
                {htmlViewMode === "render" ? "소스 보기" : "화면 보기"}
              </Button>
            )}
            <Button variant="secondary" onClick={() => void handleCopyLink()}>
              {copied ? (
                <Check className="h-3.5 w-3.5 text-emerald-600" />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )}
              링크 복사
            </Button>
            <a
              href={externalUrl}
              download={file.name}
              className="inline-flex h-9 items-center justify-center gap-1.5 rounded-control border border-slate-200/90 bg-surface px-3.5 text-xs font-medium text-slate-700 shadow-sm transition hover:border-slate-300 hover:bg-slate-50"
            >
              <Download className="h-3.5 w-3.5" /> 다운로드
            </a>
            <a
              href={externalUrl}
              target="_blank"
              rel="noopener"
              className="inline-flex h-9 items-center justify-center gap-1.5 rounded-control border border-slate-200/90 bg-surface px-3.5 text-xs font-medium text-slate-700 shadow-sm transition hover:border-slate-300 hover:bg-slate-50"
            >
              <ExternalLink className="h-3.5 w-3.5" /> 새 탭
            </a>
          </div>
        </div>
      )}
    </Modal>
  );
}
