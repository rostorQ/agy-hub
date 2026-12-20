import { ChangeEvent, DragEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  ChevronRight,
  Download,
  FileCode2,
  FilePlus2,
  FileText,
  Folder,
  FolderPlus,
  Home,
  Image as ImageIcon,
  Loader2,
  Pencil,
  RefreshCw,
  Save,
  Search,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import {
  WorkspaceEntry,
  workspaceFilesApi,
} from "../lib/workspaceFilesApi";
import { confirmAction } from "../lib/confirm";
import { Modal } from "./ui/Modal";

interface WorkspaceFileBrowserProps {
  refreshSignal: number;
  onNotify?: (title: string, subtitle: string, variant?: "success" | "error") => void;
}

const TEXT_EXTS = new Set([
  ".md", ".markdown", ".txt", ".json", ".yml", ".yaml", ".toml", ".ini", ".env",
  ".py", ".js", ".ts", ".tsx", ".jsx", ".css", ".scss", ".html", ".htm", ".xml",
  ".sh", ".bash", ".zsh", ".sql", ".csv", ".tsv", ".log", ".conf", ".cfg",
]);

function isEditableFile(entry: WorkspaceEntry): boolean {
  if (entry.is_dir) return false;
  if (entry.mime_type.startsWith("text/")) return true;
  if (entry.mime_type.includes("json") || entry.mime_type.includes("javascript") || entry.mime_type.includes("xml")) {
    return true;
  }
  const dot = entry.name.lastIndexOf(".");
  if (dot >= 0 && TEXT_EXTS.has(entry.name.slice(dot).toLowerCase())) return true;
  return entry.name === "Dockerfile" || entry.name === "Makefile" || entry.name === ".gitignore";
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatEpoch(sec: number): string {
  const dt = new Date(sec * 1000);
  if (Number.isNaN(dt.getTime())) return "";
  const mo = String(dt.getMonth() + 1).padStart(2, "0");
  const dd = String(dt.getDate()).padStart(2, "0");
  const hh = String(dt.getHours()).padStart(2, "0");
  const mm = String(dt.getMinutes()).padStart(2, "0");
  return `${mo}.${dd} ${hh}:${mm}`;
}

const WS_PATH_STORAGE_KEY = "agy_hub_ws_browser_path";

export function WorkspaceFileBrowser({ refreshSignal, onNotify }: WorkspaceFileBrowserProps) {
  const [curPath, setCurPath] = useState(() => {
    try {
      return window.sessionStorage.getItem(WS_PATH_STORAGE_KEY) || "";
    } catch {
      return "";
    }
  });
  const [rootLabel, setRootLabel] = useState("/workspace");
  const [items, setItems] = useState<WorkspaceEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);

  // Inline editor modal state
  const [editing, setEditing] = useState<{ path: string; name: string; content: string; orig: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [imagePreview, setImagePreview] = useState<{ name: string; url: string } | null>(null);

  // Unified name prompt modal (replaces window.prompt for mkdir / new file / rename)
  const [nameDialog, setNameDialog] = useState<{
    mode: "mkdir" | "newfile" | "rename";
    title: string;
    placeholder: string;
    value: string;
    entry?: WorkspaceEntry;
  } | null>(null);
  const [submittingName, setSubmittingName] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const loadSeqRef = useRef(0);

  const loadDir = useCallback(
    async (targetPath: string) => {
      const seq = ++loadSeqRef.current;
      setLoading(true);
      try {
        const res = await workspaceFilesApi.list(targetPath);
        if (seq !== loadSeqRef.current) return;
        setCurPath(res.path);
        try {
          window.sessionStorage.setItem(WS_PATH_STORAGE_KEY, res.path);
        } catch {
          // ignore
        }
        setRootLabel(res.root);
        setItems(res.items);
      } catch (err) {
        if (seq !== loadSeqRef.current) return;
        onNotify?.("폴더 로드 실패", err instanceof Error ? err.message : String(err), "error");
      } finally {
        if (seq === loadSeqRef.current) setLoading(false);
      }
    },
    [onNotify]
  );

  useEffect(() => {
    void loadDir(curPath);
  }, [loadDir, refreshSignal]);

  const breadcrumbs = useMemo(() => {
    if (!curPath) return [];
    const parts = curPath.split("/").filter(Boolean);
    return parts.map((name, idx) => ({
      name,
      path: parts.slice(0, idx + 1).join("/"),
    }));
  }, [curPath]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return items;
    return items.filter((it) => it.name.toLowerCase().includes(q));
  }, [items, search]);

  const joinPath = (name: string) => (curPath ? `${curPath}/${name}` : name);

  const goParent = () => {
    if (!curPath) return;
    const parts = curPath.split("/").filter(Boolean);
    parts.pop();
    void loadDir(parts.join("/"));
  };

  const handleOpenEntry = async (entry: WorkspaceEntry) => {
    if (entry.is_dir) {
      void loadDir(entry.path);
      return;
    }
    if (entry.mime_type.startsWith("image/")) {
      setImagePreview({ name: entry.name, url: workspaceFilesApi.downloadUrl(entry.path) });
      return;
    }
    if (isEditableFile(entry)) {
      try {
        const data = await workspaceFilesApi.read(entry.path);
        setEditing({ path: data.path, name: data.name, content: data.content, orig: data.content });
      } catch (err) {
        onNotify?.("파일 열기 실패", err instanceof Error ? err.message : String(err), "error");
      }
      return;
    }
    window.open(workspaceFilesApi.downloadUrl(entry.path), "_blank", "noopener,noreferrer");
  };

  const handleSaveEditor = async () => {
    if (!editing || saving) return;
    setSaving(true);
    try {
      await workspaceFilesApi.write(editing.path, editing.content);
      setEditing((prev) => (prev ? { ...prev, orig: prev.content } : null));
      onNotify?.("저장 완료", editing.path);
      void loadDir(curPath);
    } catch (err) {
      onNotify?.("저장 실패", err instanceof Error ? err.message : String(err), "error");
    } finally {
      setSaving(false);
    }
  };

  const handleCloseEditor = async () => {
    if (!editing) return;
    if (editing.content !== editing.orig) {
      const ok = await confirmAction({
        title: "저장하지 않은 변경사항",
        message: `"${editing.name}"의 수정 내용이 저장되지 않았습니다. 저장하지 않고 닫을까요?`,
        confirmLabel: "저장 안 하고 닫기",
        danger: true,
        allowAutoConfirm: false,
      });
      if (!ok) return;
    }
    setEditing(null);
  };

  const handleMkdir = () => {
    setNameDialog({
      mode: "mkdir",
      title: "새 폴더 만들기",
      placeholder: "예: reports",
      value: "",
    });
  };

  const handleNewFile = () => {
    setNameDialog({
      mode: "newfile",
      title: "새 파일 만들기",
      placeholder: "예: notes.md",
      value: "",
    });
  };

  const handleRename = (entry: WorkspaceEntry) => {
    setNameDialog({
      mode: "rename",
      title: "이름 변경",
      placeholder: "새 이름을 입력하세요",
      value: entry.name,
      entry,
    });
  };

  const handleSubmitNameDialog = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!nameDialog || submittingName) return;
    const trimmed = nameDialog.value.trim();
    if (!trimmed) return;
    setSubmittingName(true);
    try {
      if (nameDialog.mode === "mkdir") {
        await workspaceFilesApi.mkdir(joinPath(trimmed));
        onNotify?.("폴더 생성됨", trimmed);
        setNameDialog(null);
        void loadDir(curPath);
      } else if (nameDialog.mode === "newfile") {
        const filePath = joinPath(trimmed);
        await workspaceFilesApi.write(filePath, "");
        setNameDialog(null);
        await loadDir(curPath);
        setEditing({ path: filePath, name: trimmed, content: "", orig: "" });
      } else if (nameDialog.mode === "rename" && nameDialog.entry) {
        if (trimmed === nameDialog.entry.name) {
          setNameDialog(null);
          return;
        }
        const parts = nameDialog.entry.path.split("/");
        parts.pop();
        const newPath = parts.length > 0 ? `${parts.join("/")}/${trimmed}` : trimmed;
        await workspaceFilesApi.rename(nameDialog.entry.path, newPath);
        onNotify?.("이름 변경됨", `${nameDialog.entry.name} → ${trimmed}`);
        setNameDialog(null);
        void loadDir(curPath);
      }
    } catch (err) {
      onNotify?.("작업 실패", err instanceof Error ? err.message : String(err), "error");
    } finally {
      setSubmittingName(false);
    }
  };

  const handleDelete = async (entry: WorkspaceEntry) => {
    const ok = await confirmAction({
      title: entry.is_dir ? "폴더 삭제" : "파일 삭제",
      message: `"${entry.name}"${entry.is_dir ? " 폴더와 하위 항목 전체" : ""}를 삭제할까요?`,
      confirmLabel: "삭제",
    });
    if (!ok) return;
    try {
      await workspaceFilesApi.deleteItem(entry.path);
      onNotify?.("삭제 완료", entry.name);
      void loadDir(curPath);
    } catch (err) {
      onNotify?.("삭제 실패", err instanceof Error ? err.message : String(err), "error");
    }
  };

  const uploadFiles = async (files: File[]) => {
    if (files.length === 0 || uploading) return;
    setUploading(true);
    let okCount = 0;
    try {
      for (const f of files) {
        try {
          await workspaceFilesApi.upload(curPath, f);
          okCount += 1;
        } catch (err) {
          onNotify?.("업로드 실패", `${f.name}: ${err instanceof Error ? err.message : String(err)}`, "error");
        }
      }
      if (okCount > 0) {
        onNotify?.("업로드 완료", `${okCount}개 파일을 ${curPath || "/workspace"}에 저장했습니다.`);
        void loadDir(curPath);
      }
    } finally {
      setUploading(false);
    }
  };

  const handleFileInput = (e: ChangeEvent<HTMLInputElement>) => {
    const list = Array.from(e.target.files ?? []);
    e.target.value = "";
    void uploadFiles(list);
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
    const list = Array.from(e.dataTransfer?.files ?? []);
    void uploadFiles(list);
  };

  return (
    <div
      onDragOver={(e) => {
        if (e.dataTransfer?.types?.includes("Files")) {
          e.preventDefault();
          if (!dragging) setDragging(true);
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={handleDrop}
      className="relative space-y-3"
    >
      {dragging && (
        <div className="pointer-events-none absolute inset-0 z-20 flex flex-col items-center justify-center gap-1.5 rounded-2xl border-2 border-dashed border-sky-500 bg-sky-50/90 text-sky-800 backdrop-blur-[1px]">
          <Upload className="h-6 w-6 text-sky-600" />
          <span className="text-sm font-semibold">여기에 파일을 놓아 {curPath || "/workspace"}에 업로드</span>
        </div>
      )}

      {/* Toolbar & Breadcrumbs */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-slate-200 bg-white px-3.5 py-2.5 shadow-sm">
        <div className="flex min-w-0 flex-wrap items-center gap-1 text-xs">
          <button
            type="button"
            onClick={() => void loadDir("")}
            className="inline-flex items-center gap-1 rounded-lg px-2 py-1 font-semibold text-slate-700 hover:bg-slate-100"
            title={rootLabel}
          >
            <Home className="h-3.5 w-3.5" />
            <span>workspace</span>
          </button>
          {breadcrumbs.map((b) => (
            <span key={b.path} className="inline-flex items-center gap-1">
              <ChevronRight className="h-3.5 w-3.5 text-slate-400" />
              <button
                type="button"
                onClick={() => void loadDir(b.path)}
                className="max-w-[140px] truncate rounded-lg px-1.5 py-1 font-medium text-slate-700 hover:bg-slate-100"
              >
                {b.name}
              </button>
            </span>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <input ref={fileInputRef} type="file" multiple onChange={handleFileInput} className="hidden" />
          {curPath && (
            <button
              type="button"
              onClick={goParent}
              className="inline-flex h-8 items-center gap-1 rounded-xl border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              <ArrowUp className="h-3.5 w-3.5" /> 상위
            </button>
          )}
          <button
            type="button"
            onClick={() => void handleMkdir()}
            className="inline-flex h-8 items-center gap-1 rounded-xl border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            <FolderPlus className="h-3.5 w-3.5" /> 새 폴더
          </button>
          <button
            type="button"
            onClick={() => void handleNewFile()}
            className="inline-flex h-8 items-center gap-1 rounded-xl border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            <FilePlus2 className="h-3.5 w-3.5" /> 새 파일
          </button>
          <button
            type="button"
            disabled={uploading}
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex h-8 items-center gap-1 rounded-xl bg-slate-900 px-3 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
          >
            {uploading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}
            업로드
          </button>
          <button
            type="button"
            onClick={() => void loadDir(curPath)}
            aria-label="새로고침"
            className="inline-flex h-8 w-8 items-center justify-center rounded-xl border border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          </button>
        </div>
      </div>

      {/* Search */}
      <div className="relative max-w-xs">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
        <input
          type="text"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="현재 폴더 내 검색..."
          className="ui-input h-9 w-full pl-8 pr-8 text-[16px] md:text-xs"
        />
        {search && (
          <button
            type="button"
            onClick={() => setSearch("")}
            className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-1 text-slate-400 hover:text-slate-700"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      {/* File list table */}
      <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
        {loading && items.length === 0 ? (
          <div className="p-8 text-center text-xs text-slate-400">불러오는 중...</div>
        ) : filtered.length === 0 ? (
          <div className="p-10 text-center text-xs text-slate-400">
            {items.length === 0
              ? "비어 있는 폴더입니다. 파일을 드래그 앤 드롭하거나 새 폴더/파일을 만들어 보세요."
              : "검색 조건에 맞는 항목이 없습니다."}
          </div>
        ) : (
          <div className="divide-y divide-slate-100">
            {filtered.map((entry) => {
              const isImg = entry.mime_type.startsWith("image/");
              const editable = isEditableFile(entry);
              return (
                <div
                  key={entry.path}
                  className="flex items-center justify-between gap-2 px-3.5 py-2.5 text-xs transition hover:bg-slate-50/80"
                >
                  <button
                    type="button"
                    onClick={() => void handleOpenEntry(entry)}
                    className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                  >
                    {entry.is_dir ? (
                      <Folder className="h-4 w-4 shrink-0 text-amber-500" />
                    ) : isImg ? (
                      <ImageIcon className="h-4 w-4 shrink-0 text-sky-500" />
                    ) : editable ? (
                      <FileCode2 className="h-4 w-4 shrink-0 text-indigo-500" />
                    ) : (
                      <FileText className="h-4 w-4 shrink-0 text-slate-400" />
                    )}
                    <span className="truncate font-medium text-slate-900">{entry.name}</span>
                  </button>

                  <div className="flex shrink-0 items-center gap-3 text-slate-400">
                    <span className="hidden font-mono text-[11px] tabular-nums sm:inline">
                      {entry.is_dir ? "폴더" : formatBytes(entry.size)}
                    </span>
                    <span className="hidden font-mono text-[11px] tabular-nums md:inline">
                      {formatEpoch(entry.modified_epoch)}
                    </span>
                    <div className="flex items-center gap-1">
                      {!entry.is_dir && (
                        <a
                          href={workspaceFilesApi.downloadUrl(entry.path)}
                          download={entry.name}
                          title="다운로드"
                          className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900"
                        >
                          <Download className="h-3.5 w-3.5" />
                        </a>
                      )}
                      <button
                        type="button"
                        onClick={() => void handleRename(entry)}
                        title="이름 변경"
                        className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDelete(entry)}
                        title="삭제"
                        className="rounded-lg p-1.5 text-slate-500 hover:bg-rose-50 hover:text-rose-600"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Name Input Modal (mkdir / newfile / rename) */}
      <Modal
        open={Boolean(nameDialog)}
        title={nameDialog?.title ?? ""}
        onClose={() => setNameDialog(null)}
        maxWidth="sm"
        disableClose={submittingName}
      >
        <form onSubmit={handleSubmitNameDialog} className="space-y-4">
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-slate-600">
              대상 경로: <span className="font-mono text-slate-800">{curPath ? `/${curPath}` : rootLabel}</span>
            </label>
            <input
              type="text"
              required
              value={nameDialog?.value ?? ""}
              onChange={(e) =>
                setNameDialog((prev) => (prev ? { ...prev, value: e.target.value } : null))
              }
              placeholder={nameDialog?.placeholder ?? ""}
              className="w-full rounded-xl border border-slate-200 px-3 py-2 text-[16px] outline-none focus:border-[#2563EB] md:text-sm"
            />
          </div>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              disabled={submittingName}
              onClick={() => setNameDialog(null)}
              className="rounded-xl border border-slate-200 px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              취소
            </button>
            <button
              type="submit"
              disabled={submittingName || !(nameDialog?.value ?? "").trim()}
              className="rounded-xl bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
            >
              {submittingName ? "처리 중..." : "확인"}
            </button>
          </div>
        </form>
      </Modal>

      {/* Inline Text/Code Editor Modal */}
      <Modal
        open={Boolean(editing)}
        title={editing?.name ?? ""}
        titleExtra={
          editing && editing.content !== editing.orig ? (
            <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800">
              수정됨
            </span>
          ) : undefined
        }
        onClose={() => void handleCloseEditor()}
        maxWidth="xl"
        disableClose={saving}
      >
        {editing && (
          <div className="flex h-[min(65dvh,640px)] flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="truncate font-mono text-[11px] text-slate-500">{editing.path}</p>
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleSaveEditor()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
              >
                {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
                저장 (Ctrl+S)
              </button>
            </div>
            <textarea
              value={editing.content}
              onChange={(e) => setEditing((prev) => (prev ? { ...prev, content: e.target.value } : null))}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
                  e.preventDefault();
                  void handleSaveEditor();
                }
              }}
              spellCheck={false}
              className="flex-1 resize-none rounded-xl border border-slate-200 bg-slate-50 p-4 font-mono text-[16px] leading-relaxed text-slate-900 focus:border-[#2563EB] focus:bg-white focus:outline-none md:text-xs"
            />
          </div>
        )}
      </Modal>

      {/* Image Preview Modal */}
      <Modal
        open={Boolean(imagePreview)}
        title={imagePreview?.name ?? ""}
        onClose={() => setImagePreview(null)}
        maxWidth="xl"
      >
        {imagePreview && (
          <div className="flex max-h-[75vh] items-center justify-center rounded-xl bg-slate-100 p-3">
            <img
              src={imagePreview.url}
              alt={imagePreview.name}
              className="max-h-[70vh] max-w-full rounded object-contain"
            />
          </div>
        )}
      </Modal>
    </div>
  );
}
