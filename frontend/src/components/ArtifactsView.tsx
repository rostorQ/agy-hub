import { ChangeEvent, TouchEvent, useCallback, useEffect, useRef, useState } from "react";
import {
  Check,
  ExternalLink,
  FileCode2,
  FileText,
  FolderOpen,
  Image as ImageIcon,
  Loader2,
  RefreshCw,
  Search,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import {
  ArtifactItem,
  deleteArtifact,
  deleteUpload,
  isAbortError,
  listArtifacts,
  uploadFile,
} from "../lib/api";
import { confirmAction } from "../lib/confirm";
import { FilePreviewModal } from "./FilePreviewModal";
import { WorkspaceFileBrowser } from "./WorkspaceFileBrowser";
import { AlertBanner, Button, EmptyState, SegmentedTabs } from "./ui";

interface ArtifactsViewProps {
  refreshSignal: number;
  onNotify?: (title: string, subtitle: string, variant?: "success" | "error") => void;
}

type TypeFilter = "all" | "image" | "doc";

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function ArtifactsView({ refreshSignal, onNotify }: ArtifactsViewProps) {
  const [viewMode, setViewMode] = useState<"explorer" | "artifacts">("explorer");
  const [items, setItems] = useState<ArtifactItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [typeFilter, setTypeFilter] = useState<TypeFilter>("all");
  const [search, setSearch] = useState("");
  const [previewItem, setPreviewItem] = useState<ArtifactItem | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const loadAbortRef = useRef<AbortController | null>(null);
  const loadSeqRef = useRef(0);
  const longPressTimerRef = useRef<number | null>(null);
  const didLongPressRef = useRef(false);
  const touchStartRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });

  const itemKey = (item: ArtifactItem) => `${item.source ?? "artifact"}:${item.rel_path}`;
  const isSelecting = selectedKeys.size > 0;

  const clearLongPressTimer = () => {
    if (longPressTimerRef.current) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  };

  useEffect(() => {
    return () => {
      loadAbortRef.current?.abort();
      clearLongPressTimer();
    };
  }, []);

  const load = useCallback(async () => {
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    const seq = ++loadSeqRef.current;

    setLoading(true);
    setError(null);
    try {
      const res = await listArtifacts(100, controller.signal);
      if (seq !== loadSeqRef.current) return;
      setItems(Array.isArray(res.items) ? res.items : []);
    } catch (err) {
      if (isAbortError(err) || seq !== loadSeqRef.current) return;
      const msg = err instanceof Error ? err.message : "아티팩트 목록을 불러오지 못했습니다.";
      setError(msg);
      onNotify?.("파일함 불러오기 실패", msg, "error");
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [onNotify]);

  useEffect(() => {
    void load();
  }, [load, refreshSignal]);

  const handleUploadFiles = async (e: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = "";
    if (files.length === 0 || uploading) return;
    setUploading(true);
    let okCount = 0;
    try {
      for (const f of files) {
        try {
          await uploadFile(f);
          okCount += 1;
        } catch (err) {
          onNotify?.(
            "업로드 실패",
            `${f.name}: ${err instanceof Error ? err.message : "업로드 오류"}`,
            "error"
          );
        }
      }
      if (okCount > 0) {
        onNotify?.(
          "파일 업로드 완료",
          okCount === 1 ? files[0].name : `${okCount}개 파일을 업로드했습니다.`
        );
        void load();
      }
    } finally {
      setUploading(false);
    }
  };

  const toggleSelectItem = (key: string) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const handleBulkDelete = async () => {
    if (bulkDeleting || selectedKeys.size === 0) return;
    const targets = items.filter((it) => selectedKeys.has(itemKey(it)));
    if (targets.length === 0) return;

    const ok = await confirmAction({
      title: "선택한 파일 영구 삭제",
      message: `선택한 파일 ${targets.length}개를 영구 삭제할까요?`,
      confirmLabel: `${targets.length}개 삭제`,
    });
    if (!ok) return;

    setBulkDeleting(true);
    let deletedCount = 0;
    const deletedSet = new Set<string>();
    try {
      for (const target of targets) {
        try {
          if (target.source === "upload") {
            await deleteUpload(target.rel_path);
          } else {
            await deleteArtifact(target.rel_path);
          }
          deletedCount += 1;
          deletedSet.add(itemKey(target));
        } catch {
          // Continue deleting remaining files
        }
      }
      if (deletedSet.size > 0) {
        setItems((prev) => prev.filter((it) => !deletedSet.has(itemKey(it))));
        setSelectedKeys((prev) => {
          const next = new Set(prev);
          for (const k of deletedSet) next.delete(k);
          return next;
        });
        onNotify?.("파일 삭제됨", `${deletedCount}개 파일을 삭제했습니다.`);
      } else {
        onNotify?.("파일 삭제 실패", "선택한 파일을 삭제하지 못했습니다.", "error");
      }
    } finally {
      setBulkDeleting(false);
    }
  };

  const handleItemTouchStart = (key: string, e: TouchEvent<HTMLButtonElement>) => {
    clearLongPressTimer();
    didLongPressRef.current = false;
    if (isSelecting) return;
    const touch = e.touches[0];
    if (!touch) return;
    touchStartRef.current = { x: touch.clientX, y: touch.clientY };
    longPressTimerRef.current = window.setTimeout(() => {
      longPressTimerRef.current = null;
      didLongPressRef.current = true;
      try {
        if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
          navigator.vibrate(25);
        }
      } catch {
        // Ignore
      }
      toggleSelectItem(key);
      window.setTimeout(() => {
        didLongPressRef.current = false;
      }, 350);
    }, 480);
  };

  const handleItemTouchMove = (e: TouchEvent<HTMLButtonElement>) => {
    const touch = e.touches[0];
    if (!touch) return;
    if (
      Math.abs(touch.clientX - touchStartRef.current.x) > 10 ||
      Math.abs(touch.clientY - touchStartRef.current.y) > 10
    ) {
      clearLongPressTimer();
    }
  };

  const handleDeleteArtifact = async (item: { name: string; url: string }) => {
    const target = items.find((i) => i.url === item.url);
    if (!target || deleting) return;
    setDeleting(true);
    try {
      if (target.source === "upload") {
        await deleteUpload(target.rel_path);
      } else {
        await deleteArtifact(target.rel_path);
      }
      setItems((prev) =>
        prev.filter((i) => !(i.rel_path === target.rel_path && i.source === target.source))
      );
      setPreviewItem(null);
      onNotify?.("파일 삭제됨", target.name);
    } catch (err) {
      onNotify?.(
        "파일 삭제 실패",
        err instanceof Error ? err.message : "파일을 삭제하지 못했습니다.",
        "error"
      );
    } finally {
      setDeleting(false);
    }
  };

  const filtered = items.filter((item) => {
    const isImg = item.mime_type.startsWith("image/");
    if (typeFilter === "image" && !isImg) return false;
    if (typeFilter === "doc" && isImg) return false;
    if (search.trim()) {
      const q = search.trim().toLowerCase();
      return (
        item.name.toLowerCase().includes(q) ||
        item.rel_path.toLowerCase().includes(q)
      );
    }
    return true;
  });

  return (
    <div className="space-y-2.5 md:space-y-5">
      {/* Page Title Header + Explorer / Artifacts Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h1 className="ui-page-title hidden md:block">파일함</h1>
          <SegmentedTabs
            size="sm"
            value={viewMode}
            onChange={(v) => setViewMode(v as "explorer" | "artifacts")}
            options={[
              { value: "explorer", label: "워크스페이스 탐색기" },
              { value: "artifacts", label: `아티팩트 (${items.length})` },
            ]}
          />
        </div>

        {viewMode === "artifacts" && (
        <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            onChange={(e) => void handleUploadFiles(e)}
            className="hidden"
          />
          <Button
            variant="primary"
            size="sm"
            disabled={uploading}
            onClick={() => fileInputRef.current?.click()}
          >
            {uploading ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Upload className="h-3.5 w-3.5" />
            )}
            {uploading ? "업로드 중..." : "업로드"}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            disabled={loading}
            onClick={() => void load()}
            aria-label="새로고침"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            <span className="hidden sm:inline">새로고침</span>
          </Button>
        </div>
        )}
      </div>

      {viewMode === "explorer" ? (
        <WorkspaceFileBrowser refreshSignal={refreshSignal} onNotify={onNotify} />
      ) : (
        <>
      {/* Segmented Filter + Search */}
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
        <SegmentedTabs
          value={typeFilter}
          onChange={setTypeFilter}
          options={[
            { value: "all", label: "전체" },
            { value: "image", label: "이미지" },
            { value: "doc", label: "문서·HTML" },
          ]}
        />

        <div className="relative sm:w-64">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="파일명 검색..."
            className="ui-input h-9 w-full pl-8 pr-8 text-[16px] shadow-sm md:text-xs"
          />
          {search && (
            <button
              type="button"
              onClick={() => setSearch("")}
              aria-label="검색어 지우기"
              className="absolute right-0.5 top-1/2 flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-700"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {error && <AlertBanner tone="error" message={error} onRetry={() => void load()} />}

      {/* Selection Bar (only visible after long-press / multi-select) */}
      {isSelecting && (
        <div className="flex items-center justify-between gap-2 rounded-card border border-indigo-200 bg-indigo-50/90 px-3 py-2 shadow-sm">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                if (selectedKeys.size >= filtered.length) {
                  setSelectedKeys(new Set());
                } else {
                  setSelectedKeys(new Set(filtered.map(itemKey)));
                }
              }}
              className="rounded-lg border border-indigo-200 bg-white px-2 py-1 text-2xs font-semibold text-indigo-800 hover:bg-indigo-50"
            >
              {selectedKeys.size >= filtered.length ? "전체 해제" : "전체 선택"}
            </button>
            <span className="text-xs font-semibold tabular-nums text-indigo-950">
              {selectedKeys.size}개 선택
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <Button
              variant="danger"
              size="xs"
              loading={bulkDeleting}
              disabled={bulkDeleting}
              onClick={() => void handleBulkDelete()}
            >
              {!bulkDeleting && <Trash2 className="h-3 w-3" />}
              삭제
            </Button>
            <Button
              variant="ghost"
              size="xs"
              disabled={bulkDeleting}
              onClick={() => setSelectedKeys(new Set())}
            >
              취소
            </Button>
          </div>
        </div>
      )}

      {loading && items.length === 0 ? (
        <div className="grid gap-2 sm:grid-cols-2 sm:gap-4 lg:grid-cols-3 xl:grid-cols-4">
          {[0, 1, 2, 3].map((idx) => (
            <div
              key={idx}
              className="ui-card flex animate-pulse items-center gap-3 overflow-hidden p-2.5 sm:flex-col sm:items-stretch sm:gap-0 sm:p-0"
            >
              <div className="h-11 w-11 shrink-0 rounded-lg bg-slate-100 sm:h-36 sm:w-full sm:rounded-none" />
              <div className="flex-1 space-y-2 sm:p-3.5">
                <div className="h-3.5 w-3/4 rounded bg-slate-200/80" />
                <div className="h-3 w-1/2 rounded bg-slate-100" />
              </div>
            </div>
          ))}
        </div>
      ) : !loading && !error && filtered.length === 0 ? (
        <EmptyState
          icon={<FolderOpen className="h-5 w-5" />}
          title="표시할 파일이 없습니다"
          description={
            <>
              <code className="font-mono">/workspace/_work/</code>에 업로드하거나 Agy가 생성한
              HTML·리포트·이미지가 여기에 표시됩니다.
            </>
          }
        />
      ) : (
        <div className="grid gap-1.5 sm:grid-cols-2 sm:gap-4 lg:grid-cols-3 xl:grid-cols-4">
          {filtered.map((item) => {
            const isImg = item.mime_type.startsWith("image/");
            const isText =
              item.mime_type.startsWith("text/") ||
              item.name.endsWith(".md") ||
              item.name.endsWith(".json");
            const ext = item.name.includes(".") ? item.name.split(".").pop() : "file";
            const key = itemKey(item);
            const isChecked = selectedKeys.has(key);
            return (
              <button
                key={key}
                type="button"
                onTouchStart={(e) => handleItemTouchStart(key, e)}
                onTouchMove={handleItemTouchMove}
                onTouchEnd={clearLongPressTimer}
                onTouchCancel={clearLongPressTimer}
                onContextMenu={(e) => {
                  if (isSelecting || didLongPressRef.current) e.preventDefault();
                }}
                onClick={(e) => {
                  if (didLongPressRef.current) return;
                  if (isSelecting || e.ctrlKey || e.metaKey || e.shiftKey) {
                    e.preventDefault();
                    toggleSelectItem(key);
                    return;
                  }
                  setPreviewItem(item);
                }}
                className={`ui-card group relative flex select-none flex-row items-center gap-3 overflow-hidden p-2.5 text-left transition duration-200 sm:flex-col sm:items-stretch sm:gap-0 sm:p-0 sm:hover:-translate-y-0.5 ${
                  isChecked
                    ? "border-indigo-500 bg-indigo-50/70 ring-2 ring-indigo-500/20"
                    : "hover:border-slate-300 hover:shadow-card-hover"
                }`}
              >
                {isSelecting && (
                  <span
                    className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full border transition sm:absolute sm:left-2.5 sm:top-2.5 sm:z-10 ${
                      isChecked
                        ? "border-indigo-600 bg-indigo-600 text-white"
                        : "border-slate-300 bg-white/90 text-transparent"
                    }`}
                  >
                    <Check className="h-3 w-3" />
                  </span>
                )}
                {isImg ? (
                  <div className="h-11 w-11 shrink-0 overflow-hidden rounded-lg border border-slate-100 bg-slate-50 sm:h-36 sm:w-full sm:rounded-none sm:border-0 sm:border-b">
                    <img
                      src={item.url}
                      alt={item.name}
                      loading="lazy"
                      decoding="async"
                      className="h-full w-full object-cover transition duration-300 group-hover:scale-105"
                    />
                  </div>
                ) : (
                  <div className="flex h-11 w-11 shrink-0 flex-col items-center justify-center gap-0.5 rounded-lg border border-slate-200/70 bg-gradient-to-br from-slate-50 to-slate-100/70 text-slate-400 sm:h-36 sm:w-full sm:gap-2 sm:rounded-none sm:border-0 sm:border-b sm:border-slate-100">
                    {isText ? (
                      <FileText className="h-4 w-4 text-slate-600 sm:h-8 sm:w-8" />
                    ) : (
                      <FileCode2 className="h-4 w-4 text-slate-400 sm:h-8 sm:w-8" />
                    )}
                    <span className="font-mono text-[9px] font-semibold uppercase leading-none text-slate-500 sm:rounded-md sm:border sm:border-slate-200/90 sm:bg-surface sm:px-2 sm:py-0.5 sm:text-2xs sm:font-normal sm:shadow-sm">
                      {ext}
                    </span>
                  </div>
                )}

                <div className="flex min-w-0 flex-1 flex-col justify-between sm:p-3.5">
                  <div className="flex items-center justify-between gap-2">
                    <p className="truncate text-xs font-semibold text-slate-900 sm:text-body-sm">
                      {item.name}
                    </p>
                    <ExternalLink className="h-3.5 w-3.5 shrink-0 text-slate-400 transition group-hover:text-slate-900" />
                  </div>
                  <div className="mt-0.5 flex items-center justify-between gap-2 text-[11px] text-slate-400 sm:mt-2 sm:text-caption">
                    <span className="inline-flex min-w-0 items-center gap-1">
                      {isImg && <ImageIcon className="h-3 w-3 shrink-0" />}
                      <span className="truncate">{item.rel_path}</span>
                    </span>
                    <span className="shrink-0 font-mono tabular-nums">{formatSize(item.size)}</span>
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      )}

      <FilePreviewModal
        file={previewItem}
        onClose={() => setPreviewItem(null)}
        onDelete={handleDeleteArtifact}
        deleting={deleting}
        onNotify={onNotify}
      />
        </>
      )}
    </div>
  );
}
