import {
  FormEvent,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  ReactNode,
  TouchEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  Archive,
  ArrowLeft,
  ArrowUp,
  Check,
  CheckCheck,
  CheckCircle2,
  CheckSquare,
  Copy,
  CornerDownRight,
  ExternalLink,
  Inbox,
  Mail,
  MailOpen,
  MoreVertical,
  Paperclip,
  Pin,
  Plus,
  RotateCcw,
  Search,
  Send,
  Share2,
  Trash2,
  X,
} from "lucide-react";
import {
  bulkArchiveMessages,
  bulkDeleteMessages,
  bulkMarkMessagesRead,
  createTopic,
  deleteMessage,
  deleteMessagesByTopic,
  getMessage,
  isAbortError,
  listMessages,
  markAllMessagesRead,
  patchMessage,
  PushMessage,
  sendManualPush,
  TopicSummary,
} from "../lib/api";
import { RichBody } from "./RichBody";
import { FilePreviewModal, PreviewFile } from "./FilePreviewModal";
import { confirmAction } from "../lib/confirm";
import {
  AlertBanner,
  Badge,
  Button,
  Card,
  EmptyState,
  Modal,
  SegmentedTabs,
} from "./ui";

interface FeedViewProps {
  topics: TopicSummary[];
  selectedTopic: string;
  onSelectTopic: (slug: string) => void;
  onTopicsChanged: () => void;
  refreshSignal: number;
  resetDetailSignal?: number;
  initialMessageId?: number | null;
  onInitialMessageConsumed: () => void;
  externalSearch: string;
  onExternalSearchChange: (val: string) => void;
  totalUnread: number;
  onContinueInAgy: (worker: string, conversationId: string) => void;
  onNotify: (title: string, subtitle: string, variant?: "success" | "error") => void;
}

const PAGE_SIZE = 50;

const TOPIC_COLOR_PRESETS = [
  "#171717",
  "#6366f1",
  "#0ea5e9",
  "#10b981",
  "#f59e0b",
  "#ef4444",
];

function suggestTopicSlug(name: string): string {
  const ascii = name
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  if (ascii.length >= 2) return ascii.slice(0, 32);
  const trimmed = name.trim();
  if (!trimmed) return "";
  let hash = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    hash = (hash * 31 + trimmed.charCodeAt(i)) >>> 0;
  }
  return `topic-${hash.toString(36).slice(0, 5)}`;
}

function extractAgyContinue(
  msg: PushMessage
): { worker: string; conversationId: string } | null {
  let worker = "";
  let conversationId = "";

  if (msg.url && msg.url.includes("tab=agy")) {
    const queryStr = msg.url.split("?")[1] ?? "";
    const params = new URLSearchParams(queryStr);
    worker = params.get("worker") ?? "";
    conversationId = params.get("conv") ?? "";
    return { worker: worker || "any", conversationId };
  }

  if (msg.source.startsWith("agy:")) {
    worker = msg.source.slice(4).trim();
    return { worker: worker || "any", conversationId: "" };
  }

  return null;
}

function formatRelativeTime(isoStr: string, nowMs: number): string {
  const ts = new Date(isoStr).getTime();
  if (!Number.isFinite(ts)) {
    return isoStr.slice(5, 16).replace("T", " ");
  }
  const diffSec = Math.floor((nowMs - ts) / 1000);
  if (diffSec < 45) return "방금 전";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}분 전`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}시간 전`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay === 1) return "어제";
  if (diffDay < 7) return `${diffDay}일 전`;
  return isoStr.slice(5, 10);
}

function highlightText(text: string, query: string): ReactNode {
  const q = query.trim();
  if (!q) return text;
  const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (!escaped) return text;
  const regex = new RegExp(`(${escaped})`, "gi");
  const parts = text.split(regex);
  if (parts.length <= 1) return text;
  const lowerQ = q.toLowerCase();
  return parts.map((part, i) =>
    part.toLowerCase() === lowerQ ? (
      <mark key={i} className="rounded bg-amber-200/80 px-0.5 text-slate-900">
        {part}
      </mark>
    ) : (
      part
    )
  );
}

function toPlainPreview(body: string): string {
  const s = body
    .replace(/\r/g, "")
    .replace(/```[a-zA-Z0-9_-]*\n?/g, "")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, (_, alt: string) => `[${alt || "이미지"}]`)
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^\s*\|?(?:\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?\s*$/gm, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^\s{0,3}(?:#{1,6}|>+)\s*/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "• ")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/(?<!\w)[*_~]+|[*_~]+(?!\w)/g, "")
    .replace(/\s*\|\s*/g, " · ")
    .replace(/(?:\s*·\s*)+/g, " · ")
    .replace(/\s+/g, " ")
    .replace(/^[\s·]+|[\s·]+$/g, "");
  return s || "(본문 없음)";
}

function priorityBadge(priority: string) {
  if (priority === "high") {
    return <Badge tone="danger">긴급</Badge>;
  }
  if (priority === "low") {
    return <Badge tone="neutral">낮음</Badge>;
  }
  return null;
}

export function FeedView({
  topics,
  selectedTopic,
  onSelectTopic,
  onTopicsChanged,
  refreshSignal,
  resetDetailSignal = 0,
  initialMessageId,
  onInitialMessageConsumed,
  externalSearch,
  onExternalSearchChange,
  totalUnread,
  onContinueInAgy,
  onNotify,
}: FeedViewProps) {
  const [messages, setMessages] = useState<PushMessage[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [feedError, setFeedError] = useState<string | null>(null);
  const [filterMode, setFilterMode] = useState<"all" | "unread" | "urgent" | "pinned" | "archived">("all");
  const [selectedMsg, setSelectedMsg] = useState<PushMessage | null>(null);
  const [copiedBody, setCopiedBody] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [pendingNewCount, setPendingNewCount] = useState(0);
  const [swipeState, setSwipeState] = useState<{ id: number; dx: number } | null>(null);
  const [markingAllRead, setMarkingAllRead] = useState(false);
  const [creatingTopic, setCreatingTopic] = useState(false);
  const [busyMessageIds, setBusyMessageIds] = useState<Set<number>>(() => new Set());
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<number>>(() => new Set());
  const [bulkActionBusy, setBulkActionBusy] = useState<"delete" | "read" | "archive" | null>(null);
  const [previewFile, setPreviewFile] = useState<PreviewFile | null>(null);
  const [showBulkDeleteConfirm, setShowBulkDeleteConfirm] = useState(false);
  const [showMobileFilterMenu, setShowMobileFilterMenu] = useState(false);
  const [showDetailActionMenu, setShowDetailActionMenu] = useState(false);

  const busyMessageIdsRef = useRef<Set<number>>(new Set());
  const mobileMenuRef = useRef<HTMLDivElement | null>(null);
  const detailMenuRef = useRef<HTMLDivElement | null>(null);
  const lastAnchorIdRef = useRef<number | null>(null);
  const keyboardCursorIdRef = useRef<number | null>(null);
  const loadAbortRef = useRef<AbortController | null>(null);
  const loadSeqRef = useRef(0);
  const topMsgIdRef = useRef<number | null>(null);
  const prevFilterKeyRef = useRef<string>("");
  const touchStartXRef = useRef(0);
  const touchStartYRef = useRef(0);
  const swipeAxisRef = useRef<"x" | "y" | null>(null);
  const didSwipeRef = useRef(false);
  const longPressTimerRef = useRef<number | null>(null);
  const didLongPressRef = useRef(false);
  const pushedHistoryRef = useRef(false);
  const selectedMsgRef = useRef<PushMessage | null>(null);
  selectedMsgRef.current = selectedMsg;

  const [showComposer, setShowComposer] = useState(false);
  const [compTopic, setCompTopic] = useState("general");
  const [compTitle, setCompTitle] = useState("");
  const [compBody, setCompBody] = useState("");
  const [compFormat, setCompFormat] = useState<"markdown" | "json" | "text">("markdown");
  const [compPriority, setCompPriority] = useState<"low" | "normal" | "high">("normal");
  const [compSending, setCompSending] = useState(false);
  const [compError, setCompError] = useState<string | null>(null);

  const [showTopicModal, setShowTopicModal] = useState(false);
  const [deletingAgyAll, setDeletingAgyAll] = useState(false);
  const [newSlug, setNewSlug] = useState("");
  const [newName, setNewName] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [newColor, setNewColor] = useState("#10b981");
  const [topicError, setTopicError] = useState<string | null>(null);

  useEffect(() => {
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 60_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    const onScroll = () => {
      if (window.scrollY < 120) {
        setPendingNewCount(0);
      }
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  useEffect(() => {
    return () => {
      loadAbortRef.current?.abort();
      if (longPressTimerRef.current) {
        window.clearTimeout(longPressTimerRef.current);
      }
    };
  }, []);

  const setMessageBusy = useCallback((id: number, busy: boolean) => {
    const next = new Set(busyMessageIdsRef.current);
    if (busy) {
      next.add(id);
    } else {
      next.delete(id);
    }
    busyMessageIdsRef.current = next;
    setBusyMessageIds(next);
  }, []);

  const loadMessages = useCallback(async () => {
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    const seq = ++loadSeqRef.current;

    setLoading(true);
    setFeedError(null);
    const filterKey = `${selectedTopic}::${filterMode}::${externalSearch.trim()}`;
    const isSameFilter = prevFilterKeyRef.current === filterKey;
    if (!isSameFilter) {
      prevFilterKeyRef.current = filterKey;
      topMsgIdRef.current = null;
      setPendingNewCount(0);
    }
    try {
      const res = await listMessages(
        {
          topic: selectedTopic,
          q: externalSearch.trim() || undefined,
          unread_only: filterMode === "unread",
          pinned_only: filterMode === "pinned",
          archived: filterMode === "archived",
          priority: filterMode === "urgent" ? "high" : undefined,
          limit: PAGE_SIZE,
          offset: 0,
        },
        controller.signal
      );
      if (seq !== loadSeqRef.current) return;
      const items = Array.isArray(res.items) ? res.items : [];
      if (isSameFilter && topMsgIdRef.current !== null && items.length > 0) {
        const newCount = items.filter((m) => m.id > topMsgIdRef.current!).length;
        if (newCount > 0 && window.scrollY > 240) {
          setPendingNewCount((prev) => prev + newCount);
        }
      }
      topMsgIdRef.current = items[0]?.id ?? null;
      setMessages(items);
      setTotal(typeof res.total === "number" ? res.total : items.length);
    } catch (err) {
      if (isAbortError(err) || seq !== loadSeqRef.current) return;
      setFeedError(err instanceof Error ? err.message : "메시지 목록을 불러오지 못했습니다.");
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [selectedTopic, externalSearch, filterMode]);

  const handleLoadMore = async () => {
    if (loadingMore || messages.length >= total) return;
    setLoadingMore(true);
    setFeedError(null);
    try {
      const res = await listMessages({
        topic: selectedTopic,
        q: externalSearch.trim() || undefined,
        unread_only: filterMode === "unread",
        pinned_only: filterMode === "pinned",
        archived: filterMode === "archived",
          priority: filterMode === "urgent" ? "high" : undefined,
        limit: PAGE_SIZE,
        offset: messages.length,
      });
      setTotal(res.total);
      setMessages((prev) => {
        const seen = new Set(prev.map((m) => m.id));
        const next = res.items.filter((m) => !seen.has(m.id));
        return [...prev, ...next];
      });
    } catch (err) {
      setFeedError(err instanceof Error ? err.message : "이전 알림을 불러오지 못했습니다.");
    } finally {
      setLoadingMore(false);
    }
  };

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadMessages();
    }, 150);
    return () => window.clearTimeout(timer);
  }, [loadMessages, refreshSignal]);

  const openDetailState = useCallback((msg: PushMessage) => {
    if (
      typeof window !== "undefined" &&
      window.innerWidth < 1024 &&
      !pushedHistoryRef.current
    ) {
      window.history.pushState({ agyFeedDetail: msg.id }, "");
      pushedHistoryRef.current = true;
    }
    setSelectedMsg(msg);
  }, []);

  const closeDetailMessage = useCallback(() => {
    setSelectedMsg(null);
    if (pushedHistoryRef.current && typeof window !== "undefined") {
      pushedHistoryRef.current = false;
      window.history.back();
    }
  }, []);

  useEffect(() => {
    const onPopState = () => {
      if (selectedMsgRef.current) {
        pushedHistoryRef.current = false;
        setSelectedMsg(null);
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  useEffect(() => {
    if (resetDetailSignal > 0 && selectedMsgRef.current) {
      closeDetailMessage();
    }
  }, [resetDetailSignal, closeDetailMessage]);

  // One-shot deep-link handling for Android Web Push clicks (?msg=<id>)
  useEffect(() => {
    if (!initialMessageId) return;
    let active = true;
    void (async () => {
      try {
        const msg = await getMessage(initialMessageId);
        if (!active) return;
        openDetailState(msg);
        if (!msg.is_read) {
          const updated = await patchMessage(msg.id, { is_read: true });
          if (!active) return;
          setSelectedMsg(updated);
          onTopicsChanged();
        }
      } catch (err) {
        if (active) {
          setFeedError(err instanceof Error ? err.message : "알림 메시지를 찾을 수 없습니다.");
        }
      } finally {
        if (active) {
          onInitialMessageConsumed();
        }
      }
    })();
    return () => {
      active = false;
    };
  }, [initialMessageId, onInitialMessageConsumed, onTopicsChanged, openDetailState]);

  const handleOpenMessage = useCallback(
    async (msg: PushMessage) => {
      setCopiedBody(false);
      if (msg.is_read) {
        openDetailState(msg);
        return;
      }
      const optimistic = { ...msg, is_read: true };
      openDetailState(optimistic);
      setMessages((prev) => prev.map((m) => (m.id === msg.id ? optimistic : m)));
      try {
        const updated = await patchMessage(msg.id, { is_read: true });
        setSelectedMsg((cur) => (cur?.id === updated.id ? updated : cur));
        setMessages((prev) => prev.map((m) => (m.id === updated.id ? updated : m)));
        onTopicsChanged();
      } catch (err) {
        setSelectedMsg((cur) => (cur?.id === msg.id ? msg : cur));
        setMessages((prev) => prev.map((m) => (m.id === msg.id ? msg : m)));
        setFeedError(err instanceof Error ? err.message : "읽음 처리에 실패했습니다.");
      }
    },
    [onTopicsChanged, openDetailState]
  );

  const isSelecting = selectionMode || selectedIds.size > 0;
  const selectedMessages = messages.filter((m) => selectedIds.has(m.id));
  const selectedUnreadIds = selectedMessages.filter((m) => !m.is_read).map((m) => m.id);
  const selectedPinnedCount = selectedMessages.filter((m) => m.is_pinned).length;
  const allVisibleSelected = messages.length > 0 && messages.every((m) => selectedIds.has(m.id));

  const clearSelection = useCallback(() => {
    setSelectionMode(false);
    setSelectedIds(new Set());
    setShowBulkDeleteConfirm(false);
    keyboardCursorIdRef.current = null;
  }, []);

  useEffect(() => {
    clearSelection();
    lastAnchorIdRef.current = null;
  }, [selectedTopic, filterMode, externalSearch, clearSelection]);

  useEffect(() => {
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      const validIds = new Set(messages.map((m) => m.id));
      let changed = false;
      const next = new Set<number>();
      prev.forEach((id) => {
        if (validIds.has(id)) {
          next.add(id);
        } else {
          changed = true;
        }
      });
      return changed ? next : prev;
    });
  }, [messages]);

  const toggleMessageSelection = useCallback((msgId: number) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(msgId)) {
        next.delete(msgId);
      } else {
        next.add(msgId);
      }
      return next;
    });
    lastAnchorIdRef.current = msgId;
    keyboardCursorIdRef.current = msgId;
  }, []);

  const selectRangeTo = useCallback(
    (targetMsgId: number, replaceExisting = false) => {
      const targetIdx = messages.findIndex((m) => m.id === targetMsgId);
      if (targetIdx < 0) return;
      const anchorIdx =
        lastAnchorIdRef.current !== null
          ? messages.findIndex((m) => m.id === lastAnchorIdRef.current)
          : -1;
      if (anchorIdx < 0) {
        lastAnchorIdRef.current = targetMsgId;
        keyboardCursorIdRef.current = targetMsgId;
        setSelectedIds((prev) => {
          const next = replaceExisting ? new Set<number>() : new Set(prev);
          next.add(targetMsgId);
          return next;
        });
        return;
      }
      const start = Math.min(anchorIdx, targetIdx);
      const end = Math.max(anchorIdx, targetIdx);
      keyboardCursorIdRef.current = targetMsgId;
      setSelectedIds((prev) => {
        const next = replaceExisting ? new Set<number>() : new Set(prev);
        for (let i = start; i <= end; i += 1) {
          next.add(messages[i].id);
        }
        return next;
      });
    },
    [messages]
  );

  const handleToggleSelectAll = useCallback(() => {
    if (allVisibleSelected) {
      setSelectedIds(new Set());
      keyboardCursorIdRef.current = null;
    } else {
      setSelectedIds(new Set(messages.map((m) => m.id)));
      if (messages[0]) {
        lastAnchorIdRef.current = messages[0].id;
        keyboardCursorIdRef.current = messages[messages.length - 1]?.id ?? messages[0].id;
      }
    }
  }, [allVisibleSelected, messages]);

  // PC keyboard navigation: j / ArrowDown (next), k / ArrowUp (previous), Shift+j/k (range select), Delete (bulk delete), Escape (cancel/close)
  useEffect(() => {
    if (
      showComposer ||
      showTopicModal ||
      showBulkDeleteConfirm ||
      previewFile !== null ||
      showMobileFilterMenu ||
      showDetailActionMenu
    ) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        target?.isContentEditable
      ) {
        return;
      }
      if (e.key === "Escape") {
        if (isSelecting) {
          e.preventDefault();
          clearSelection();
          return;
        }
        if (selectedMsg) {
          e.preventDefault();
          closeDetailMessage();
          return;
        }
      }
      if ((e.key === "Delete" || e.key === "Backspace") && selectedIds.size > 0 && !bulkActionBusy) {
        e.preventDefault();
        setShowBulkDeleteConfirm(true);
        return;
      }
      if (messages.length === 0) return;

      const lowerKey = e.key.toLowerCase();
      const isNext = lowerKey === "j" || e.key === "ArrowDown";
      const isPrev = lowerKey === "k" || e.key === "ArrowUp";
      if (!isNext && !isPrev) return;

      e.preventDefault();
      if (e.shiftKey) {
        const cursorId =
          keyboardCursorIdRef.current ?? lastAnchorIdRef.current ?? selectedMsg?.id ?? null;
        const curIdx = cursorId !== null ? messages.findIndex((m) => m.id === cursorId) : -1;
        if (lastAnchorIdRef.current === null) {
          const fallbackAnchor = curIdx >= 0 ? messages[curIdx] : messages[isNext ? 0 : messages.length - 1];
          if (fallbackAnchor) {
            lastAnchorIdRef.current = fallbackAnchor.id;
          }
        }
        const nextIdx = isNext
          ? curIdx < 0
            ? 0
            : Math.min(curIdx + 1, messages.length - 1)
          : curIdx < 0
          ? messages.length - 1
          : Math.max(curIdx - 1, 0);
        const nextMsg = messages[nextIdx];
        if (nextMsg) {
          selectRangeTo(nextMsg.id, true);
        }
        return;
      }

      const curIdx = selectedMsg
        ? messages.findIndex((m) => m.id === selectedMsg.id)
        : -1;
      const nextIdx = isNext
        ? curIdx < 0
          ? 0
          : Math.min(curIdx + 1, messages.length - 1)
        : curIdx < 0
        ? messages.length - 1
        : Math.max(curIdx - 1, 0);
      const nextMsg = messages[nextIdx];
      if (nextMsg && nextMsg.id !== selectedMsg?.id) {
        lastAnchorIdRef.current = nextMsg.id;
        keyboardCursorIdRef.current = nextMsg.id;
        void handleOpenMessage(nextMsg);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    messages,
    selectedMsg,
    showComposer,
    showTopicModal,
    showBulkDeleteConfirm,
    previewFile,
    showMobileFilterMenu,
    showDetailActionMenu,
    isSelecting,
    selectedIds.size,
    bulkActionBusy,
    handleOpenMessage,
    closeDetailMessage,
    clearSelection,
    selectRangeTo,
  ]);

  const handleToggleRead = async (msg: PushMessage) => {
    if (busyMessageIdsRef.current.has(msg.id)) return;
    setMessageBusy(msg.id, true);
    setFeedError(null);
    const nextRead = !msg.is_read;
    const optimistic = { ...msg, is_read: nextRead };
    setSelectedMsg((cur) => (cur?.id === msg.id ? optimistic : cur));
    setMessages((prev) => prev.map((m) => (m.id === msg.id ? optimistic : m)));
    try {
      const updated = await patchMessage(msg.id, { is_read: nextRead });
      setSelectedMsg((cur) => (cur?.id === updated.id ? updated : cur));
      setMessages((prev) => prev.map((m) => (m.id === updated.id ? updated : m)));
      onTopicsChanged();
      onNotify(
        nextRead ? "읽음으로 표시됨" : "안 읽음으로 표시됨",
        msg.title
      );
    } catch (err) {
      setSelectedMsg((cur) => (cur?.id === msg.id ? msg : cur));
      setMessages((prev) => prev.map((m) => (m.id === msg.id ? msg : m)));
      const errMsg = err instanceof Error ? err.message : "읽음 상태 변경에 실패했습니다.";
      setFeedError(errMsg);
      onNotify("읽음 상태 변경 실패", errMsg, "error");
    } finally {
      setMessageBusy(msg.id, false);
    }
  };

  const canShare = typeof navigator !== "undefined" && typeof navigator.share === "function";

  const handleShare = async (msg: PushMessage) => {
    try {
      await navigator.share({
        title: msg.title,
        text: msg.body.slice(0, 1500) || msg.title,
        ...(msg.url && /^https?:\/\//.test(msg.url) ? { url: msg.url } : {}),
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      onNotify("공유 실패", "공유를 완료하지 못했습니다.", "error");
    }
  };

  const handleCopyBody = async (msg: PushMessage) => {
    try {
      await navigator.clipboard.writeText(msg.body || msg.title);
      setCopiedBody(true);
      onNotify("본문 복사 완료", "메시지 마크다운 원문이 클립보드에 복사되었습니다.");
      window.setTimeout(() => setCopiedBody(false), 1600);
    } catch {
      setFeedError("클립보드 복사에 실패했습니다.");
    }
  };

  const handleTogglePin = async (msg: PushMessage) => {
    if (busyMessageIdsRef.current.has(msg.id)) return;
    setMessageBusy(msg.id, true);
    setFeedError(null);
    const nextPinned = !msg.is_pinned;
    const optimistic = { ...msg, is_pinned: nextPinned };
    setSelectedMsg((cur) => (cur?.id === msg.id ? optimistic : cur));
    setMessages((prev) => prev.map((m) => (m.id === msg.id ? optimistic : m)));
    try {
      const updated = await patchMessage(msg.id, { is_pinned: nextPinned });
      setSelectedMsg((cur) => (cur?.id === updated.id ? updated : cur));
      setMessages((prev) => prev.map((m) => (m.id === updated.id ? updated : m)));
      onNotify(nextPinned ? "상단 고정됨" : "고정 해제됨", msg.title);
    } catch (err) {
      setSelectedMsg((cur) => (cur?.id === msg.id ? msg : cur));
      setMessages((prev) => prev.map((m) => (m.id === msg.id ? msg : m)));
      const errMsg = err instanceof Error ? err.message : "고정 상태 변경에 실패했습니다.";
      setFeedError(errMsg);
      onNotify("고정 상태 변경 실패", errMsg, "error");
    } finally {
      setMessageBusy(msg.id, false);
    }
  };

  const handleToggleArchive = async (msg: PushMessage) => {
    if (busyMessageIdsRef.current.has(msg.id)) return;
    setMessageBusy(msg.id, true);
    setFeedError(null);
    const prevMessages = messages;
    const prevTotal = total;
    const prevSelected = selectedMsg;
    if (selectedMsg?.id === msg.id) {
      closeDetailMessage();
    }
    setMessages((prev) => prev.filter((m) => m.id !== msg.id));
    setTotal((n) => Math.max(0, n - 1));
    try {
      await patchMessage(msg.id, { is_archived: !msg.is_archived });
      onTopicsChanged();
      onNotify(
        msg.is_archived ? "보관 해제됨" : "보관함으로 이동",
        msg.title
      );
    } catch (err) {
      setMessages(prevMessages);
      setTotal(prevTotal);
      setSelectedMsg(prevSelected);
      const errMsg = err instanceof Error ? err.message : "보관 처리에 실패했습니다.";
      setFeedError(errMsg);
      onNotify("보관 처리 실패", errMsg, "error");
    } finally {
      setMessageBusy(msg.id, false);
    }
  };

  const handleDeleteAgyAll = async () => {
    if (deletingAgyAll) return;
    const agyTopic = topics.find((t) => t.slug.toLowerCase() === "agy");
    const agyCount = agyTopic?.total_count ?? 0;
    const ok = await confirmAction({
      title: "Agy 알림 전체 삭제",
      message:
        agyCount > 0
          ? `알림함에 도착한 Agy 토픽 알림 ${agyCount}건을 모두 영구 삭제할까요?`
          : "알림함에 도착한 Agy 토픽 알림을 모두 영구 삭제할까요?",
      confirmLabel: "전체 삭제",
      danger: true,
    });
    if (!ok) return;
    setDeletingAgyAll(true);
    setFeedError(null);
    try {
      const res = await deleteMessagesByTopic("agy");
      if (selectedMsg?.topic_slug.toLowerCase() === "agy") {
        closeDetailMessage();
      }
      onTopicsChanged();
      await loadMessages();
      onNotify("Agy 알림 전체 삭제됨", `총 ${res.deleted}건이 삭제되었습니다.`);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : "Agy 알림 삭제에 실패했습니다.";
      setFeedError(errMsg);
      onNotify("Agy 알림 삭제 실패", errMsg, "error");
    } finally {
      setDeletingAgyAll(false);
    }
  };

  const handleDelete = async (msg: PushMessage) => {
    if (busyMessageIdsRef.current.has(msg.id)) return;
    const ok = await confirmAction({
      title: "알림 삭제",
      message: `"${msg.title}" 알림을 삭제할까요?`,
      confirmLabel: "삭제",
    });
    if (!ok) return;
    setMessageBusy(msg.id, true);
    setFeedError(null);
    const prevMessages = messages;
    const prevTotal = total;
    const prevSelected = selectedMsg;
    if (selectedMsg?.id === msg.id) {
      closeDetailMessage();
    }
    setMessages((prev) => prev.filter((m) => m.id !== msg.id));
    setTotal((n) => Math.max(0, n - 1));
    try {
      await deleteMessage(msg.id);
      onTopicsChanged();
      onNotify("알림 삭제됨", msg.title);
    } catch (err) {
      setMessages(prevMessages);
      setTotal(prevTotal);
      setSelectedMsg(prevSelected);
      const errMsg = err instanceof Error ? err.message : "메시지 삭제에 실패했습니다.";
      setFeedError(errMsg);
      onNotify("메시지 삭제 실패", errMsg, "error");
    } finally {
      setMessageBusy(msg.id, false);
    }
  };

  const handleBulkDelete = async () => {
    if (bulkActionBusy || selectedIds.size === 0) return;
    const idsToDelete = Array.from(selectedIds);
    const idSet = new Set(idsToDelete);
    const prevMessages = messages;
    const prevTotal = total;
    const prevSelected = selectedMsg;
    const prevSelectedIds = new Set(selectedIds);

    setBulkActionBusy("delete");
    setFeedError(null);
    setMessages((prev) => prev.filter((m) => !idSet.has(m.id)));
    setTotal((n) => Math.max(0, n - idsToDelete.length));
    if (selectedMsg && idSet.has(selectedMsg.id)) {
      setSelectedMsg(null);
    }
    clearSelection();

    try {
      const res = await bulkDeleteMessages(idsToDelete);
      onTopicsChanged();
      if (prevMessages.length === idsToDelete.length && prevTotal > idsToDelete.length) {
        void loadMessages();
      }
      onNotify("일괄 삭제 완료", `${res.deleted}건의 알림을 삭제했습니다.`);
    } catch (err) {
      setMessages(prevMessages);
      setTotal(prevTotal);
      setSelectedMsg(prevSelected);
      setSelectedIds(prevSelectedIds);
      setSelectionMode(true);
      const errMsg = err instanceof Error ? err.message : "일괄 삭제에 실패했습니다.";
      setFeedError(errMsg);
      onNotify("일괄 삭제 실패", errMsg, "error");
    } finally {
      setBulkActionBusy(null);
    }
  };

  const handleBulkArchive = async () => {
    if (bulkActionBusy || selectedIds.size === 0) return;
    const ids = Array.from(selectedIds);
    const idSet = new Set(ids);
    const restoring = filterMode === "archived";
    const prevMessages = messages;
    const prevTotal = total;
    const prevSelected = selectedMsg;
    const prevSelectedIds = new Set(selectedIds);

    setBulkActionBusy("archive");
    setFeedError(null);
    setMessages((prev) => prev.filter((m) => !idSet.has(m.id)));
    setTotal((n) => Math.max(0, n - ids.length));
    if (selectedMsg && idSet.has(selectedMsg.id)) setSelectedMsg(null);
    clearSelection();

    try {
      await bulkArchiveMessages(ids, !restoring);
      onTopicsChanged();
      if (prevMessages.length === ids.length && prevTotal > ids.length) {
        void loadMessages();
      }
      onNotify(
        restoring ? "일괄 보관 해제" : "일괄 보관 완료",
        `${ids.length}건의 알림을 ${restoring ? "목록으로 복원" : "보관함으로 이동"}했습니다.`
      );
    } catch (err) {
      setMessages(prevMessages);
      setTotal(prevTotal);
      setSelectedMsg(prevSelected);
      setSelectedIds(prevSelectedIds);
      setSelectionMode(true);
      const errMsg = err instanceof Error ? err.message : "일괄 보관 처리에 실패했습니다.";
      setFeedError(errMsg);
      onNotify("일괄 보관 실패", errMsg, "error");
    } finally {
      setBulkActionBusy(null);
    }
  };

  const handleBulkMarkRead = async () => {
    if (bulkActionBusy || selectedUnreadIds.length === 0) return;
    const idsToMark = [...selectedUnreadIds];
    const idSet = new Set(idsToMark);
    const prevMessages = messages;
    const prevTotal = total;
    const prevSelected = selectedMsg;
    const prevSelectedIds = new Set(selectedIds);

    setBulkActionBusy("read");
    setFeedError(null);
    if (filterMode === "unread") {
      setMessages((prev) => prev.filter((m) => !idSet.has(m.id)));
      setTotal((n) => Math.max(0, n - idsToMark.length));
    } else {
      setMessages((prev) =>
        prev.map((m) => (idSet.has(m.id) ? { ...m, is_read: true } : m))
      );
    }
    setSelectedMsg((cur) =>
      cur && idSet.has(cur.id) ? { ...cur, is_read: true } : cur
    );

    try {
      await bulkMarkMessagesRead(idsToMark, true);
      clearSelection();
      onTopicsChanged();
      if (filterMode === "unread" && prevMessages.length === idsToMark.length && prevTotal > idsToMark.length) {
        void loadMessages();
      }
      onNotify("일괄 읽음 처리", `${idsToMark.length}건의 알림을 읽음으로 표시했습니다.`);
    } catch (err) {
      setMessages(prevMessages);
      setTotal(prevTotal);
      setSelectedMsg(prevSelected);
      setSelectedIds(prevSelectedIds);
      setSelectionMode(true);
      const errMsg = err instanceof Error ? err.message : "일괄 읽음 처리에 실패했습니다.";
      setFeedError(errMsg);
      onNotify("일괄 읽음 실패", errMsg, "error");
    } finally {
      setBulkActionBusy(null);
    }
  };

  const handleMarkAllRead = async () => {
    if (markingAllRead || unreadBadgeCount === 0) return;
    setMarkingAllRead(true);
    setFeedError(null);
    const prevMessages = messages;
    const prevTotal = total;
    const prevSelected = selectedMsg;

    if (filterMode === "unread") {
      setMessages([]);
      setTotal(0);
    } else {
      setMessages((prev) => prev.map((m) => (m.is_read ? m : { ...m, is_read: true })));
    }
    setSelectedMsg((cur) => (cur && !cur.is_read ? { ...cur, is_read: true } : cur));

    try {
      await markAllMessagesRead(selectedTopic);
      onTopicsChanged();
      void loadMessages();
      onNotify(
        "모두 읽음 처리",
        currentTopicObj
          ? `${currentTopicObj.name} 토픽을 모두 읽음 처리했습니다.`
          : "전체 알림을 읽음 처리했습니다."
      );
    } catch (err) {
      setMessages(prevMessages);
      setTotal(prevTotal);
      setSelectedMsg(prevSelected);
      const errMsg = err instanceof Error ? err.message : "모두 읽음 처리에 실패했습니다.";
      setFeedError(errMsg);
      onNotify("모두 읽음 실패", errMsg, "error");
    } finally {
      setMarkingAllRead(false);
    }
  };

  const submitManualPush = async () => {
    if (compSending) return;
    setCompError(null);
    if (!compTitle.trim()) {
      setCompError("제목을 입력해 주세요.");
      return;
    }
    if (compFormat === "json" && compBody.trim()) {
      try {
        JSON.parse(compBody);
      } catch {
        setCompError("유효한 JSON 형식이 아닙니다. 중괄호와 따옴표를 확인하세요.");
        return;
      }
    }
    setCompSending(true);
    try {
      const res = await sendManualPush({
        topic: compTopic,
        title: compTitle.trim(),
        body: compBody,
        format: compFormat,
        priority: compPriority,
        notify: true,
      });
      setCompTitle("");
      setCompBody("");
      setCompError(null);
      setShowComposer(false);
      openDetailState(res.message);
      void loadMessages();
      onTopicsChanged();
      onNotify("푸시 발송 완료", res.message.title);
    } catch (err) {
      setCompError(err instanceof Error ? err.message : "푸시 발송에 실패했습니다.");
    } finally {
      setCompSending(false);
    }
  };

  const handleSendManualPush = async (e: FormEvent) => {
    e.preventDefault();
    await submitManualPush();
  };

  const handleComposerKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      void submitManualPush();
    }
  };

  const handleCreateTopic = async (e: FormEvent) => {
    e.preventDefault();
    if (creatingTopic) return;
    setTopicError(null);
    const createdName = newName.trim();
    const createdSlug = newSlug.trim().toLowerCase();
    if (!createdName || !createdSlug) return;
    setCreatingTopic(true);
    try {
      await createTopic({
        slug: createdSlug,
        name: createdName,
        color: newColor,
      });
      setNewSlug("");
      setNewName("");
      setSlugTouched(false);
      setShowTopicModal(false);
      onTopicsChanged();
      onNotify("토픽 생성 완료", `${createdName} 토픽이 추가되었습니다.`);
    } catch (err) {
      setTopicError(err instanceof Error ? err.message : "토픽 생성 실패");
    } finally {
      setCreatingTopic(false);
    }
  };

  const handleResetFilters = () => {
    setFilterMode("all");
    onSelectTopic("all");
    onExternalSearchChange("");
  };

  const currentTopicObj = topics.find((t) => t.slug === selectedTopic);
  const unreadBadgeCount = currentTopicObj ? currentTopicObj.unread_count : totalUnread;
  const hasActiveFilters =
    filterMode !== "all" || selectedTopic !== "all" || externalSearch.trim() !== "";
  const selectedAgyContinue = selectedMsg ? extractAgyContinue(selectedMsg) : null;

  const clearLongPressTimer = () => {
    if (longPressTimerRef.current) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  };

  const handleRowTouchStart = (msgId: number, e: TouchEvent<HTMLDivElement>) => {
    clearLongPressTimer();
    didLongPressRef.current = false;
    if (isSelecting) return;
    const touch = e.touches[0];
    if (!touch) return;
    // Preserve Android/iOS system back gesture along screen edges
    if (touch.clientX < 28 || touch.clientX > window.innerWidth - 28) {
      swipeAxisRef.current = "y";
      return;
    }
    touchStartXRef.current = touch.clientX;
    touchStartYRef.current = touch.clientY;
    swipeAxisRef.current = null;
    didSwipeRef.current = false;
    setSwipeState({ id: msgId, dx: 0 });

    longPressTimerRef.current = window.setTimeout(() => {
      longPressTimerRef.current = null;
      didLongPressRef.current = true;
      swipeAxisRef.current = null;
      setSwipeState(null);
      try {
        if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
          navigator.vibrate(25);
        }
      } catch {
        // Ignore
      }
      toggleMessageSelection(msgId);
      window.setTimeout(() => {
        didLongPressRef.current = false;
      }, 350);
    }, 480);
  };

  const handleRowTouchMove = (msgId: number, e: TouchEvent<HTMLDivElement>) => {
    if (isSelecting) return;
    const touch = e.touches[0];
    if (!touch) return;
    const dx = touch.clientX - touchStartXRef.current;
    const dy = touch.clientY - touchStartYRef.current;

    if (Math.abs(dx) > 10 || Math.abs(dy) > 10) {
      clearLongPressTimer();
    }

    if (swipeAxisRef.current === null) {
      if (Math.abs(dx) < 12 && Math.abs(dy) < 12) return;
      swipeAxisRef.current = Math.abs(dx) > Math.abs(dy) * 1.3 ? "x" : "y";
    }

    if (swipeAxisRef.current === "x") {
      const clamped = Math.max(-88, Math.min(88, dx));
      setSwipeState({ id: msgId, dx: clamped });
    }
  };

  const handleRowTouchEnd = (msg: PushMessage) => {
    clearLongPressTimer();
    if (isSelecting || didLongPressRef.current) return;
    const dx = swipeState?.id === msg.id ? swipeState.dx : 0;
    const wasHorizontal = swipeAxisRef.current === "x" && Math.abs(dx) > 12;
    swipeAxisRef.current = null;
    setSwipeState(null);

    if (wasHorizontal) {
      didSwipeRef.current = true;
      window.setTimeout(() => {
        didSwipeRef.current = false;
      }, 250);
    }

    if (busyMessageIdsRef.current.has(msg.id)) return;
    if (dx >= 64) {
      void handleToggleArchive(msg);
    } else if (dx <= -64) {
      void handleDelete(msg);
    }
  };

  useEffect(() => {
    if (!showMobileFilterMenu) return;
    const onPointerDown = (e: MouseEvent) => {
      if (mobileMenuRef.current && !mobileMenuRef.current.contains(e.target as Node)) {
        setShowMobileFilterMenu(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setShowMobileFilterMenu(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [showMobileFilterMenu]);

  useEffect(() => {
    setShowDetailActionMenu(false);
  }, [selectedMsg?.id]);

  useEffect(() => {
    if (!showDetailActionMenu) return;
    const onPointerDown = (e: MouseEvent) => {
      if (detailMenuRef.current && !detailMenuRef.current.contains(e.target as Node)) {
        setShowDetailActionMenu(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setShowDetailActionMenu(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [showDetailActionMenu]);

  const scrollToTopFeed = () => {
    setPendingNewCount(0);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const FILTER_LABELS: Record<"all" | "unread" | "urgent" | "pinned" | "archived", string> = {
    all: "전체",
    unread: "안 읽음",
    urgent: "긴급",
    pinned: "고정됨",
    archived: "보관함",
  };

  return (
    <div className="space-y-2.5 md:space-y-5">
      {/* Page Title Header + Primary Action (Desktop md+ only; mobile uses compact card header) */}
      <div className="hidden flex-col gap-3 md:flex md:flex-row md:items-center md:justify-between">
        <div className="flex flex-wrap items-center gap-2.5">
          <h1 className="ui-page-title">{currentTopicObj ? currentTopicObj.name : "전체 알림"}</h1>
          <Badge tone="info" shape="pill" className="text-xs tabular-nums">
            총 {total}건
          </Badge>
          {unreadBadgeCount > 0 && (
            <Badge tone="success" shape="pill" className="text-xs tabular-nums">
              안 읽음 {unreadBadgeCount}
            </Badge>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {(selectedTopic === "all" || selectedTopic === "agy") && (
            <Button
              variant="danger"
              disabled={deletingAgyAll || (topics.find((t) => t.slug.toLowerCase() === "agy")?.total_count ?? 0) === 0}
              loading={deletingAgyAll}
              onClick={() => void handleDeleteAgyAll()}
              className="tabular-nums"
              title="Agy 토픽으로 도착한 알림을 모두 삭제합니다"
            >
              {!deletingAgyAll && <Trash2 className="h-3.5 w-3.5" />}
              {deletingAgyAll
                ? "삭제 중..."
                : `Agy 전체 삭제${
                    (topics.find((t) => t.slug.toLowerCase() === "agy")?.total_count ?? 0) > 0
                      ? ` (${topics.find((t) => t.slug.toLowerCase() === "agy")?.total_count})`
                      : ""
                  }`}
            </Button>
          )}
          <Button
            variant="secondary"
            disabled={unreadBadgeCount === 0 || markingAllRead}
            loading={markingAllRead}
            onClick={() => void handleMarkAllRead()}
            className="tabular-nums"
          >
            {!markingAllRead && <CheckCheck className="h-3.5 w-3.5 text-slate-500" />}
            {markingAllRead
              ? "처리 중..."
              : unreadBadgeCount > 0
              ? currentTopicObj
                ? `${currentTopicObj.name} 모두 읽음 (${unreadBadgeCount})`
                : `모두 읽음 (${unreadBadgeCount})`
              : "모두 읽음"}
          </Button>
          <Button
            variant="secondary"
            onClick={() => {
              setTopicError(null);
              setSlugTouched(false);
              setShowTopicModal(true);
            }}
          >
            <Plus className="h-3.5 w-3.5 text-slate-500" /> 토픽 추가
          </Button>
          <Button
            variant="primary"
            onClick={() => {
              setCompTopic(selectedTopic === "all" ? "general" : selectedTopic);
              setCompError(null);
              setShowComposer(true);
            }}
          >
            <Plus className="h-3.5 w-3.5" /> 알림 작성
          </Button>
        </div>
      </div>

      {/* Desktop Segmented Sub-Tab Strip + Mobile Compact Search */}
      <div className="flex flex-col gap-2 md:flex-row md:items-center md:justify-between">
        <div className="hidden min-w-0 flex-wrap items-center gap-2 md:flex">
          <SegmentedTabs
            value={filterMode}
            onChange={setFilterMode}
            options={[
              { value: "all", label: "전체" },
              { value: "unread", label: "안 읽음" },
              { value: "urgent", label: "긴급" },
              { value: "pinned", label: "고정됨" },
              { value: "archived", label: "보관함" },
            ]}
          />

          {hasActiveFilters && (
            <Button
              variant="secondary"
              size="sm"
              onClick={handleResetFilters}
              className="text-slate-600"
            >
              <RotateCcw className="h-3 w-3" /> 필터 초기화
            </Button>
          )}
        </div>

        {/* Mobile compact search input (hidden while reading a detail message) */}
        {!selectedMsg && (
          <div className="relative md:hidden">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={externalSearch}
              onChange={(e) => onExternalSearchChange(e.target.value)}
              placeholder="제목·본문·태그 검색..."
              className="ui-input h-9 w-full pl-8 pr-9 text-[16px]"
            />
            {externalSearch && (
              <button
                type="button"
                onClick={() => onExternalSearchChange("")}
                aria-label="검색어 지우기"
                className="absolute right-0.5 top-1/2 flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-700"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        )}
      </div>

      {pendingNewCount > 0 && !selectedMsg && (
        <div className="sticky top-14 z-20 flex justify-center md:top-3">
          <button
            type="button"
            onClick={scrollToTopFeed}
            className="animate-modal-in inline-flex items-center gap-1.5 rounded-full bg-slate-900 px-4 py-2 text-xs font-semibold text-white shadow-elevated transition hover:bg-slate-800 active:scale-95"
          >
            <ArrowUp className="h-3.5 w-3.5" />
            새 알림 {pendingNewCount}건 도착 · 맨 위로
          </button>
        </div>
      )}

      {feedError && (
        <AlertBanner
          tone="error"
          message={feedError}
          onRetry={() => void loadMessages()}
          onDismiss={() => setFeedError(null)}
        />
      )}

      {/* Master-Detail Card Layout (compact 4:8 on xl+, 5:7 on lg) */}
      <div className="grid items-start gap-4 lg:grid-cols-12 lg:gap-5">
        {/* Left Compact List Card (independent desktop scroll) */}
        <Card
          className={`min-w-0 lg:col-span-5 lg:max-h-[calc(100dvh-7.5rem)] lg:overflow-y-auto xl:col-span-4 ${
            selectedMsg ? "hidden lg:block" : "block"
          }`}
        >
          {isSelecting ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-t-card border-b border-indigo-200/80 bg-indigo-50/80 px-3 py-2">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={messages.length === 0 || bulkActionBusy !== null}
                  onClick={handleToggleSelectAll}
                  className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-indigo-200 bg-white px-2 text-2xs font-medium text-slate-700 transition hover:bg-indigo-50 disabled:cursor-not-allowed disabled:opacity-45"
                >
                  <span
                    className={`flex h-3.5 w-3.5 items-center justify-center rounded-[3px] border ${
                      allVisibleSelected
                        ? "border-slate-900 bg-slate-900 text-white"
                        : "border-slate-300 bg-white"
                    }`}
                  >
                    {allVisibleSelected && <Check className="h-2.5 w-2.5" />}
                  </span>
                  {allVisibleSelected ? "전체 해제" : "전체 선택"}
                </button>
                <span className="text-xs font-semibold tabular-nums text-indigo-950">
                  {selectedIds.size}건 선택
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                {(selectedTopic === "all" || selectedTopic === "agy") &&
                  (topics.find((t) => t.slug.toLowerCase() === "agy")?.total_count ?? 0) > 0 && (
                    <button
                      type="button"
                      disabled={deletingAgyAll}
                      onClick={() => void handleDeleteAgyAll()}
                      className="inline-flex h-7 items-center gap-1 rounded-lg border border-rose-200 bg-rose-50 px-2 text-2xs font-medium text-rose-700 hover:bg-rose-100 disabled:opacity-50 md:hidden"
                      title="Agy 토픽 알림 전체 삭제"
                    >
                      <Trash2 className="h-3 w-3" /> Agy 비우기
                    </button>
                  )}
                <Button
                  variant="secondary"
                  size="xs"
                  disabled={selectedUnreadIds.length === 0 || bulkActionBusy !== null}
                  loading={bulkActionBusy === "read"}
                  onClick={() => void handleBulkMarkRead()}
                >
                  {bulkActionBusy !== "read" && <MailOpen className="h-3 w-3" />}
                  읽음
                </Button>
                <Button
                  variant="secondary"
                  size="xs"
                  disabled={selectedIds.size === 0 || bulkActionBusy !== null}
                  loading={bulkActionBusy === "archive"}
                  onClick={() => void handleBulkArchive()}
                >
                  {bulkActionBusy !== "archive" && <Archive className="h-3 w-3" />}
                  {filterMode === "archived" ? "해제" : "보관"}
                </Button>
                <Button
                  variant="danger"
                  size="xs"
                  disabled={selectedIds.size === 0 || bulkActionBusy !== null}
                  loading={bulkActionBusy === "delete"}
                  onClick={() => {
                    void (async () => {
                      const ok = await confirmAction({
                        title: "선택한 알림 삭제",
                        message:
                          selectedPinnedCount > 0
                            ? `선택한 알림 ${selectedIds.size}건(고정됨 ${selectedPinnedCount}건 포함)을 영구 삭제할까요?`
                            : `선택한 알림 ${selectedIds.size}건을 영구 삭제할까요?`,
                        confirmLabel: `${selectedIds.size}건 삭제`,
                      });
                      if (ok) await handleBulkDelete();
                    })();
                  }}
                >
                  {bulkActionBusy !== "delete" && <Trash2 className="h-3 w-3" />}
                  삭제
                </Button>
                <Button
                  variant="ghost"
                  size="xs"
                  disabled={bulkActionBusy !== null}
                  onClick={clearSelection}
                >
                  취소
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex items-center justify-between rounded-t-card border-b border-slate-100 px-3.5 py-2">
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="truncate text-xs font-semibold tracking-[-0.01em] text-slate-900">
                  {currentTopicObj ? currentTopicObj.name : "알림 목록"}
                </span>
                <span className="font-mono text-2xs tabular-nums text-slate-500">
                  {messages.length}/{total}
                </span>
                {filterMode !== "all" && (
                  <span className="rounded-full bg-slate-900 px-2 py-0.5 text-[10px] font-medium text-white md:hidden">
                    {FILTER_LABELS[filterMode]}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-1.5">
                {(selectedTopic === "all" || selectedTopic === "agy") &&
                  (topics.find((t) => t.slug.toLowerCase() === "agy")?.total_count ?? 0) > 0 && (
                    <button
                      type="button"
                      disabled={deletingAgyAll}
                      onClick={() => void handleDeleteAgyAll()}
                      className="inline-flex h-7 items-center gap-1 rounded-lg border border-rose-200 bg-rose-50 px-2 text-2xs font-medium text-rose-700 hover:bg-rose-100 disabled:opacity-50 md:hidden"
                      title="Agy 토픽 알림 전체 삭제"
                    >
                      <Trash2 className="h-3 w-3" /> Agy 비우기
                    </button>
                  )}
                {loading ? (
                  <span className="text-2xs text-slate-500">동기화 중...</span>
                ) : (
                  <span className="hidden font-mono text-2xs text-slate-400 xl:inline">
                    Shift 다중선택 · j/k
                  </span>
                )}
                <button
                  type="button"
                  disabled={messages.length === 0}
                  onClick={() => setSelectionMode(true)}
                  className="inline-flex h-7 items-center gap-1 rounded-lg border border-slate-200 bg-surface px-2 text-2xs font-medium text-slate-600 transition hover:border-slate-300 hover:bg-slate-50 hover:text-slate-900 disabled:cursor-not-allowed disabled:opacity-45"
                  title="여러 알림 선택 (Shift+클릭으로도 바로 선택 가능)"
                >
                  <CheckSquare className="h-3 w-3" /> 선택
                </button>
                {/* Mobile 3-dot filter menu */}
                <div ref={mobileMenuRef} className="relative md:hidden">
                  <button
                    type="button"
                    onClick={() => setShowMobileFilterMenu((v) => !v)}
                    aria-label="알림 필터 메뉴"
                    aria-expanded={showMobileFilterMenu}
                    className={`flex h-8 w-8 items-center justify-center rounded-lg border transition ${
                      showMobileFilterMenu || filterMode !== "all"
                        ? "border-slate-900 bg-slate-900 text-white"
                        : "border-slate-200 bg-surface text-slate-600 hover:bg-slate-50"
                    }`}
                  >
                    <MoreVertical className="h-4 w-4" />
                  </button>
                  {showMobileFilterMenu && (
                    <div
                      role="menu"
                      className="animate-modal-in absolute right-0 top-full z-[35] mt-1.5 w-44 rounded-xl border border-slate-200/90 bg-white p-1.5 shadow-elevated"
                    >
                      {(["all", "unread", "urgent", "pinned", "archived"] as const).map((mode) => {
                        const active = filterMode === mode;
                        return (
                          <button
                            key={mode}
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setFilterMode(mode);
                              setShowMobileFilterMenu(false);
                            }}
                            className={`flex min-h-[40px] w-full items-center justify-between rounded-lg px-2.5 text-left text-xs font-medium transition ${
                              active
                                ? "bg-slate-900 text-white"
                                : "text-slate-700 hover:bg-slate-100"
                            }`}
                          >
                            <span>{FILTER_LABELS[mode]}</span>
                            <span className="flex items-center gap-1.5">
                              {mode === "unread" && unreadBadgeCount > 0 && (
                                <span
                                  className={`rounded-full px-1.5 font-mono text-2xs tabular-nums ${
                                    active
                                      ? "bg-white/20 text-white"
                                      : "bg-slate-100 text-slate-600"
                                  }`}
                                >
                                  {unreadBadgeCount}
                                </span>
                              )}
                              {active && <Check className="h-3.5 w-3.5" />}
                            </span>
                          </button>
                        );
                      })}
                      {hasActiveFilters && (
                        <>
                          <div className="my-1 border-t border-slate-100" />
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              handleResetFilters();
                              setShowMobileFilterMenu(false);
                            }}
                            className="flex min-h-[38px] w-full items-center gap-1.5 rounded-lg px-2.5 text-left text-xs font-medium text-rose-600 transition hover:bg-rose-50"
                          >
                            <RotateCcw className="h-3.5 w-3.5" /> 필터 초기화
                          </button>
                        </>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {loading && messages.length === 0 ? (
            <div className="divide-y divide-slate-100">
              {[0, 1, 2, 3, 4].map((idx) => (
                <div key={idx} className="animate-pulse space-y-1.5 px-3 py-2.5">
                  <div className="flex items-center justify-between gap-4">
                    <div className="h-3.5 w-2/3 rounded bg-slate-200/80" />
                    <div className="h-3 w-12 rounded bg-slate-100" />
                  </div>
                  <div className="h-3 w-5/6 rounded bg-slate-100" />
                </div>
              ))}
            </div>
          ) : !loading && messages.length === 0 ? (
            <EmptyState
              icon={<Inbox className="h-5 w-5" />}
              title="표시할 알림이 없습니다"
              description={
                hasActiveFilters
                  ? "현재 적용된 필터 또는 검색 조건에 맞는 알림이 없습니다."
                  : "상단 [알림 작성] 또는 외부 API(POST /api/push)로 알림을 보내보세요."
              }
              action={
                hasActiveFilters ? (
                  <Button variant="secondary" size="sm" onClick={handleResetFilters}>
                    <RotateCcw className="h-3 w-3" /> 필터 초기화
                  </Button>
                ) : undefined
              }
              className="border-0 bg-transparent"
            />
          ) : (
            <>
              <div className={`divide-y divide-slate-200/80 ${isSelecting ? "select-none" : ""}`}>
                {messages.map((msg) => {
                  const isSelected = selectedMsg?.id === msg.id;
                  const isChecked = selectedIds.has(msg.id);
                  const isHigh = msg.priority === "high";
                  const dx = swipeState?.id === msg.id ? swipeState.dx : 0;
                  const searchQuery = externalSearch.trim();
                  const previewText = toPlainPreview(msg.body);

                  const rowSurface = isChecked
                    ? "border-l-indigo-600 bg-indigo-50/80 hover:bg-indigo-50"
                    : isSelected
                    ? "border-l-slate-950 bg-slate-100"
                    : !msg.is_read && isHigh
                    ? "border-l-rose-600 bg-rose-50/60 hover:bg-rose-50/90"
                    : msg.is_read && isHigh
                    ? "border-l-rose-300 bg-rose-50/20 hover:bg-rose-50/40"
                    : !msg.is_read
                    ? "border-l-blue-600 bg-white hover:bg-blue-50/35"
                    : "border-l-transparent bg-slate-50/75 hover:bg-slate-100/80";

                  return (
                    <div key={msg.id} className="relative overflow-hidden">
                      {dx !== 0 && (
                        <div className="pointer-events-none absolute inset-0 flex items-center justify-between px-4 text-xs font-semibold">
                          <span
                            className={`inline-flex items-center gap-1.5 text-amber-700 transition-opacity ${
                              dx > 20 ? "opacity-100" : "opacity-0"
                            }`}
                          >
                            <Archive className="h-4 w-4" />
                            {msg.is_archived ? "보관 해제" : "보관"}
                          </span>
                          <span
                            className={`inline-flex items-center gap-1.5 text-rose-600 transition-opacity ${
                              dx < -20 ? "opacity-100" : "opacity-0"
                            }`}
                          >
                            <Trash2 className="h-4 w-4" /> 삭제
                          </span>
                        </div>
                      )}

                      <div
                        role="button"
                        tabIndex={0}
                        aria-selected={isSelecting ? isChecked : isSelected}
                        onMouseDown={(e) => {
                          if (e.shiftKey) {
                            e.preventDefault();
                          }
                        }}
                        onTouchStart={(e) => handleRowTouchStart(msg.id, e)}
                        onTouchMove={(e) => handleRowTouchMove(msg.id, e)}
                        onTouchEnd={() => handleRowTouchEnd(msg)}
                        onTouchCancel={() => {
                          clearLongPressTimer();
                          swipeAxisRef.current = null;
                          setSwipeState(null);
                        }}
                        onContextMenu={(e) => {
                          if (isSelecting || didLongPressRef.current) e.preventDefault();
                        }}
                        onClick={(e: ReactMouseEvent<HTMLDivElement>) => {
                          if (didSwipeRef.current || didLongPressRef.current) return;
                          if (e.shiftKey) {
                            e.preventDefault();
                            window.getSelection()?.removeAllRanges();
                            selectRangeTo(msg.id);
                            return;
                          }
                          if (e.ctrlKey || e.metaKey || isSelecting) {
                            e.preventDefault();
                            toggleMessageSelection(msg.id);
                            return;
                          }
                          lastAnchorIdRef.current = msg.id;
                          keyboardCursorIdRef.current = msg.id;
                          void handleOpenMessage(msg);
                        }}
                        onKeyDown={(e) => {
                          if (e.target !== e.currentTarget) return;
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            if (e.shiftKey) {
                              selectRangeTo(msg.id);
                            } else if (isSelecting) {
                              toggleMessageSelection(msg.id);
                            } else {
                              lastAnchorIdRef.current = msg.id;
                              keyboardCursorIdRef.current = msg.id;
                              void handleOpenMessage(msg);
                            }
                          }
                        }}
                        style={
                          dx !== 0
                            ? { transform: `translateX(${dx}px)` }
                            : undefined
                        }
                        className={`group relative flex w-full cursor-pointer touch-pan-y items-start gap-2.5 border-l-[3px] px-3 py-2.5 text-left ${
                          dx !== 0 ? "transition-none" : "transition"
                        } ${rowSurface}`}
                      >
                        <div className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center">
                          {isSelecting ? (
                            <span
                              className={`flex h-4 w-4 items-center justify-center rounded-[4px] border transition ${
                                isChecked
                                  ? "border-slate-900 bg-slate-900 text-white"
                                  : "border-slate-300 bg-white"
                              }`}
                              aria-label={isChecked ? "선택됨" : "선택 안 됨"}
                            >
                              {isChecked && <Check className="h-3 w-3" />}
                            </span>
                          ) : msg.is_read ? (
                            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500/80" />
                          ) : (
                            <span
                              className={`h-2 w-2 rounded-full ring-[3px] ${
                                isHigh
                                  ? "bg-rose-600 ring-rose-600/15"
                                  : "bg-indigo-600 ring-indigo-600/15"
                              }`}
                              aria-label="읽지 않음"
                            />
                          )}
                        </div>

                        <div className="min-w-0 flex-1">
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex min-w-0 flex-1 items-center gap-1.5">
                              <p
                                className={`truncate text-[14px] leading-snug ${
                                  msg.is_read
                                    ? "font-medium text-slate-500"
                                    : "font-bold text-slate-950"
                                }`}
                              >
                                {highlightText(msg.title, searchQuery)}
                              </p>
                              {msg.is_pinned && (
                                <Pin
                                  className="h-3 w-3 shrink-0 text-amber-600"
                                  aria-label="고정됨"
                                />
                              )}
                            </div>
                            <div className="flex shrink-0 items-center gap-1.5">
                              {msg.priority === "high" && (
                                <span className="rounded bg-rose-600 px-1.5 py-0.5 text-2xs font-bold leading-none text-white shadow-sm">
                                  긴급
                                </span>
                              )}
                              {msg.priority === "low" && (
                                <span className="rounded bg-slate-200/80 px-1.5 py-0.5 text-2xs font-medium leading-none text-slate-600">
                                  낮음
                                </span>
                              )}
                              <span
                                title={msg.created_at.replace("T", " ")}
                                className="font-mono text-2xs font-medium tabular-nums text-slate-600"
                              >
                                {formatRelativeTime(msg.created_at, nowMs)}
                              </span>
                            </div>
                          </div>

                          <div className="mt-1 flex items-center justify-between gap-2">
                            <div className="flex min-w-0 flex-1 items-center gap-1.5">
                              <span
                                className="shrink-0 rounded px-1.5 py-0.5 text-2xs font-medium leading-none ring-1 ring-inset"
                                style={{
                                  backgroundColor: `${msg.topic_color}14`,
                                  color: msg.topic_color,
                                  borderColor: `${msg.topic_color}33`,
                                }}
                              >
                                {msg.topic_name}
                              </span>
                              <p
                                className={`min-w-0 flex-1 truncate text-caption ${
                                  msg.is_read ? "text-slate-500" : "text-slate-600"
                                }`}
                              >
                                {highlightText(previewText, searchQuery)}
                              </p>
                            </div>

                            {/* Desktop quick hover actions */}
                            {!isSelecting && (
                              <div className="hidden shrink-0 items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 md:flex">
                                <button
                                  type="button"
                                  disabled={busyMessageIds.has(msg.id)}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void handleToggleRead(msg);
                                  }}
                                  className="rounded-md border border-slate-200 bg-surface p-0.5 text-slate-500 shadow-sm transition hover:border-slate-300 hover:bg-slate-50 hover:text-slate-900 disabled:cursor-not-allowed disabled:opacity-45"
                                  title={msg.is_read ? "안 읽음으로 표시" : "읽음으로 표시"}
                                >
                                  {msg.is_read ? (
                                    <Mail className="h-3 w-3" />
                                  ) : (
                                    <MailOpen className="h-3 w-3" />
                                  )}
                                </button>
                                <button
                                  type="button"
                                  disabled={busyMessageIds.has(msg.id)}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void handleToggleArchive(msg);
                                  }}
                                  className="rounded-md border border-slate-200 bg-surface p-0.5 text-slate-500 shadow-sm transition hover:border-slate-300 hover:bg-slate-50 hover:text-slate-900 disabled:cursor-not-allowed disabled:opacity-45"
                                  title={msg.is_archived ? "보관 해제" : "보관"}
                                >
                                  <Archive className="h-3 w-3" />
                                </button>
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
              {messages.length < total && (
                <div className="border-t border-slate-100 p-3">
                  <Button
                    variant="subtle"
                    disabled={loadingMore}
                    loading={loadingMore}
                    onClick={() => void handleLoadMore()}
                    className="w-full tabular-nums"
                  >
                    {loadingMore
                      ? "불러오는 중..."
                      : `이전 알림 더 보기 (${messages.length} / ${total})`}
                  </Button>
                </div>
              )}
            </>
          )}
        </Card>

        {/* Sticky Right Detail Card */}
        <div
          className={`min-w-0 lg:sticky lg:top-6 lg:col-span-7 xl:col-span-8 lg:max-h-[calc(100dvh-3rem)] lg:overflow-y-auto ${
            selectedMsg ? "block pb-4 lg:pb-0" : "hidden lg:block"
          }`}
        >
          {!selectedMsg ? (
            <EmptyState
              title="왼쪽 목록에서 알림을 선택하세요"
              description="마크다운 표, 코드 블록, JSON 카드, 이미지 첨부가 넓고 깔끔하게 표시됩니다."
              className="min-h-[380px]"
            />
          ) : (
            <Card className="p-4 sm:p-6">
              <div className="mb-4 flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-4">
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={closeDetailMessage}
                    className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-slate-200 bg-surface text-slate-600 active:bg-slate-100 lg:hidden"
                    aria-label="목록으로 돌아가기"
                  >
                    <ArrowLeft className="h-4 w-4" />
                  </button>
                  <span
                    className="rounded-md px-2 py-0.5 text-xs font-medium"
                    style={{
                      backgroundColor: `${selectedMsg.topic_color}18`,
                      color: selectedMsg.topic_color,
                    }}
                  >
                    {selectedMsg.topic_name}
                  </span>
                  {priorityBadge(selectedMsg.priority)}
                  <span
                    title={selectedMsg.created_at.replace("T", " ")}
                    className="font-mono text-xs tabular-nums text-slate-500"
                  >
                    {selectedMsg.created_at.replace("T", " ")}
                  </span>
                </div>

                {/* Mobile/Tablet 3-dot Detail Action Menu */}
                <div ref={detailMenuRef} className="relative shrink-0 lg:hidden">
                  <button
                    type="button"
                    onClick={() => setShowDetailActionMenu((v) => !v)}
                    aria-label="알림 작업 메뉴"
                    aria-expanded={showDetailActionMenu}
                    className={`flex h-9 w-9 items-center justify-center rounded-xl border transition ${
                      showDetailActionMenu
                        ? "border-slate-900 bg-slate-900 text-white"
                        : "border-slate-200 bg-surface text-slate-600 active:bg-slate-100"
                    }`}
                  >
                    <MoreVertical className="h-4 w-4" />
                  </button>
                  {showDetailActionMenu && (
                    <div
                      role="menu"
                      className="animate-modal-in absolute right-0 top-full z-[35] mt-1.5 w-44 rounded-xl border border-slate-200/90 bg-white p-1.5 shadow-elevated"
                    >
                      <button
                        type="button"
                        role="menuitem"
                        disabled={busyMessageIds.has(selectedMsg.id)}
                        onClick={() => {
                          setShowDetailActionMenu(false);
                          void handleToggleRead(selectedMsg);
                        }}
                        className="flex min-h-[40px] w-full items-center gap-2 rounded-lg px-2.5 text-left text-xs font-medium text-slate-700 transition hover:bg-slate-100 disabled:opacity-45"
                      >
                        {selectedMsg.is_read ? (
                          <Mail className="h-3.5 w-3.5 text-slate-500" />
                        ) : (
                          <MailOpen className="h-3.5 w-3.5 text-sky-600" />
                        )}
                        {selectedMsg.is_read ? "안 읽음으로 표시" : "읽음으로 표시"}
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setShowDetailActionMenu(false);
                          void handleCopyBody(selectedMsg);
                        }}
                        className="flex min-h-[40px] w-full items-center gap-2 rounded-lg px-2.5 text-left text-xs font-medium text-slate-700 transition hover:bg-slate-100"
                      >
                        {copiedBody ? (
                          <Check className="h-3.5 w-3.5 text-emerald-600" />
                        ) : (
                          <Copy className="h-3.5 w-3.5 text-slate-500" />
                        )}
                        {copiedBody ? "복사됨" : "본문 복사"}
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        disabled={busyMessageIds.has(selectedMsg.id)}
                        onClick={() => {
                          setShowDetailActionMenu(false);
                          void handleTogglePin(selectedMsg);
                        }}
                        className="flex min-h-[40px] w-full items-center gap-2 rounded-lg px-2.5 text-left text-xs font-medium text-slate-700 transition hover:bg-slate-100 disabled:opacity-45"
                      >
                        <Pin
                          className={`h-3.5 w-3.5 ${
                            selectedMsg.is_pinned ? "text-amber-600" : "text-slate-500"
                          }`}
                        />
                        {selectedMsg.is_pinned ? "고정 해제" : "상단 고정"}
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        disabled={busyMessageIds.has(selectedMsg.id)}
                        onClick={() => {
                          setShowDetailActionMenu(false);
                          void handleToggleArchive(selectedMsg);
                        }}
                        className="flex min-h-[40px] w-full items-center gap-2 rounded-lg px-2.5 text-left text-xs font-medium text-slate-700 transition hover:bg-slate-100 disabled:opacity-45"
                      >
                        <Archive className="h-3.5 w-3.5 text-slate-500" />
                        {selectedMsg.is_archived ? "보관 해제" : "보관"}
                      </button>
                      <div className="my-1 border-t border-slate-100" />
                      <button
                        type="button"
                        role="menuitem"
                        disabled={busyMessageIds.has(selectedMsg.id)}
                        onClick={() => {
                          setShowDetailActionMenu(false);
                          void handleDelete(selectedMsg);
                        }}
                        className="flex min-h-[40px] w-full items-center gap-2 rounded-lg px-2.5 text-left text-xs font-medium text-rose-600 transition hover:bg-rose-50 disabled:opacity-45"
                      >
                        <Trash2 className="h-3.5 w-3.5" /> 삭제
                      </button>
                    </div>
                  )}
                </div>

                <div className="hidden items-center gap-1.5 lg:flex">
                  <button
                    type="button"
                    disabled={busyMessageIds.has(selectedMsg.id)}
                    onClick={() => void handleToggleRead(selectedMsg)}
                    className={`rounded-lg border p-2 transition disabled:cursor-not-allowed disabled:opacity-45 ${
                      !selectedMsg.is_read
                        ? "border-sky-200 bg-sky-50 text-sky-700"
                        : "border-slate-200 bg-white text-slate-500 hover:bg-slate-50 hover:text-slate-900"
                    }`}
                    title={selectedMsg.is_read ? "안 읽음으로 표시" : "읽음으로 표시"}
                  >
                    {selectedMsg.is_read ? (
                      <Mail className="h-4 w-4" />
                    ) : (
                      <MailOpen className="h-4 w-4" />
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleCopyBody(selectedMsg)}
                    className="rounded-lg border border-slate-200 bg-white p-2 text-slate-500 transition hover:bg-slate-50 hover:text-slate-900"
                    title="본문 원문 복사"
                  >
                    {copiedBody ? (
                      <Check className="h-4 w-4 text-emerald-600" />
                    ) : (
                      <Copy className="h-4 w-4" />
                    )}
                  </button>
                  <button
                    type="button"
                    disabled={busyMessageIds.has(selectedMsg.id)}
                    onClick={() => void handleTogglePin(selectedMsg)}
                    className={`rounded-lg border p-2 transition disabled:cursor-not-allowed disabled:opacity-45 ${
                      selectedMsg.is_pinned
                        ? "border-amber-200 bg-amber-50 text-amber-700"
                        : "border-slate-200 bg-white text-slate-500 hover:bg-slate-50 hover:text-slate-900"
                    }`}
                    title="상단 고정"
                  >
                    <Pin className="h-4 w-4" />
                  </button>
                  <button
                    type="button"
                    disabled={busyMessageIds.has(selectedMsg.id)}
                    onClick={() => void handleToggleArchive(selectedMsg)}
                    className="rounded-lg border border-slate-200 bg-white p-2 text-slate-500 transition hover:bg-slate-50 hover:text-slate-900 disabled:cursor-not-allowed disabled:opacity-45"
                    title={selectedMsg.is_archived ? "보관 해제" : "보관"}
                  >
                    <Archive className="h-4 w-4" />
                  </button>
                  <button
                    type="button"
                    disabled={busyMessageIds.has(selectedMsg.id)}
                    onClick={() => void handleDelete(selectedMsg)}
                    className="rounded-lg border border-slate-200 bg-white p-2 text-slate-500 transition hover:border-rose-200 hover:bg-rose-50 hover:text-rose-600 disabled:cursor-not-allowed disabled:opacity-45"
                    title="삭제"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              </div>

              <h2 className="break-words text-[20px] font-extrabold leading-snug tracking-[-0.025em] text-slate-950 sm:text-[22px]">
                {selectedMsg.title}
              </h2>

              <div className="mb-5 mt-2.5 flex flex-wrap items-center gap-2 text-xs text-slate-600">
                <span className="break-all">출처: {selectedMsg.source}</span>
                {selectedMsg.tags.map((tag) => (
                  <button
                    key={tag}
                    type="button"
                    onClick={() => {
                      onExternalSearchChange(tag);
                      closeDetailMessage();
                    }}
                    title={`#${tag} 태그로 검색`}
                    className="max-w-full break-all rounded-md bg-slate-100 px-2 py-0.5 font-mono text-caption text-slate-600 transition hover:bg-slate-200 hover:text-slate-900"
                  >
                    #{tag}
                  </button>
                ))}
                {selectedAgyContinue && (
                  <button
                    type="button"
                    onClick={() =>
                      onContinueInAgy(
                        selectedAgyContinue.worker,
                        selectedAgyContinue.conversationId
                      )
                    }
                    className="inline-flex items-center gap-1 rounded-lg bg-violet-50 px-2.5 py-1 text-[11px] font-semibold text-violet-700 ring-1 ring-violet-200/80 transition hover:bg-violet-100"
                  >
                    <CornerDownRight className="h-3 w-3" /> Agy에서 이어하기
                  </button>
                )}
                {canShare && (
                  <button
                    type="button"
                    onClick={() => void handleShare(selectedMsg)}
                    className="inline-flex items-center gap-1 rounded-lg bg-slate-100 px-2.5 py-1 text-[11px] font-semibold text-slate-700 ring-1 ring-slate-200/80 transition hover:bg-slate-200"
                  >
                    <Share2 className="h-3 w-3" /> 공유
                  </button>
                )}
                {selectedMsg.url && !selectedMsg.url.startsWith("/?tab=agy") && (
                  <a
                    href={selectedMsg.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 font-medium text-indigo-700 underline decoration-indigo-300 underline-offset-2 hover:text-indigo-900 hover:decoration-indigo-600"
                  >
                    링크 열기 <ExternalLink className="h-3 w-3" />
                  </a>
                )}
              </div>

              <RichBody
                body={selectedMsg.body}
                format={selectedMsg.format}
                onOpenFile={(f) => {
                  const matchedAtt = selectedMsg.attachments.find(
                    (att) => att.name.toLowerCase() === f.name.toLowerCase()
                  );
                  if (matchedAtt) {
                    setPreviewFile({
                      name: matchedAtt.name,
                      url: matchedAtt.url,
                      mime_type: matchedAtt.mime_type,
                    });
                  } else {
                    setPreviewFile(f);
                  }
                }}
              />

              {selectedMsg.attachments.length > 0 && (
                <div className="mt-6 border-t border-slate-100 pt-4">
                  <p className="mb-2.5 flex items-center gap-1.5 text-xs font-medium text-slate-500">
                    <Paperclip className="h-3.5 w-3.5" /> 첨부파일 ({selectedMsg.attachments.length})
                  </p>
                  <div className="grid gap-2.5 sm:grid-cols-2">
                    {selectedMsg.attachments.map((att, idx) => {
                      const isImg = att.mime_type?.startsWith("image/");
                      return (
                        <button
                          type="button"
                          key={`${att.url}-${idx}`}
                          onClick={() =>
                            setPreviewFile({
                              name: att.name,
                              url: att.url,
                              mime_type: att.mime_type,
                            })
                          }
                          className="flex flex-col gap-2 rounded-xl border border-slate-200/90 bg-slate-50/70 p-2.5 text-left text-xs text-slate-800 transition hover:border-slate-300 hover:bg-slate-50"
                        >
                          {isImg && (
                            <img
                              src={att.url}
                              alt={att.name}
                              loading="lazy"
                              decoding="async"
                              className="max-h-48 w-full rounded-lg object-cover"
                            />
                          )}
                          <span className="truncate font-medium">{att.name}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </Card>
          )}
        </div>
      </div>

      {/* Mobile Thumb-Friendly Floating Compose Button (FAB) */}
      {!selectedMsg && !showComposer && !showTopicModal && !isSelecting && (
        <button
          type="button"
          onClick={() => {
            setCompTopic(selectedTopic === "all" ? "general" : selectedTopic);
            setCompError(null);
            setShowComposer(true);
          }}
          aria-label="새 알림 작성"
          className="fixed bottom-[calc(4.75rem+env(safe-area-inset-bottom))] right-4 z-20 flex h-14 w-14 items-center justify-center rounded-full bg-slate-900 text-white shadow-elevated transition hover:bg-slate-800 active:scale-95 md:hidden"
        >
          <Plus className="h-6 w-6" />
        </button>
      )}

      {/* Composer Modal */}
      <Modal
        open={showComposer}
        title="알림 직접 보내기"
        onClose={() => setShowComposer(false)}
        disableClose={compSending}
        maxWidth="lg"
      >
        <form onSubmit={(e) => void handleSendManualPush(e)} className="space-y-3">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <select
              value={compTopic}
              onChange={(e) => setCompTopic(e.target.value)}
              className="ui-input h-10 px-3 text-[16px] text-slate-800 md:text-xs"
            >
              {topics.length === 0 ? (
                <option value="general">일반 (general)</option>
              ) : (
                topics.map((t) => (
                  <option key={t.id} value={t.slug}>
                    {t.name}
                  </option>
                ))
              )}
            </select>
            <select
              value={compFormat}
              onChange={(e) => {
                setCompFormat(e.target.value as "markdown" | "json" | "text");
                setCompError(null);
              }}
              className="ui-input h-10 px-3 text-[16px] text-slate-800 md:text-xs"
            >
              <option value="markdown">Markdown</option>
              <option value="json">JSON 카드</option>
              <option value="text">일반 텍스트</option>
            </select>
            <select
              value={compPriority}
              onChange={(e) => setCompPriority(e.target.value as "low" | "normal" | "high")}
              className="ui-input h-10 px-3 text-[16px] text-slate-800 md:text-xs"
            >
              <option value="normal">보통</option>
              <option value="high">긴급</option>
              <option value="low">낮음(무음)</option>
            </select>
          </div>
          <input
            type="text"
            required
            placeholder="제목"
            value={compTitle}
            onChange={(e) => setCompTitle(e.target.value)}
            className="ui-input h-10 w-full px-3.5 text-[16px] sm:text-sm"
          />
          <textarea
            rows={5}
            placeholder="마크다운 표, 코드블록, JSON 등을 자유롭게 입력하세요... (Ctrl+Enter로 전송)"
            value={compBody}
            onChange={(e) => setCompBody(e.target.value)}
            onKeyDown={handleComposerKeyDown}
            className="ui-input w-full p-3.5 text-[16px] leading-relaxed sm:text-sm"
          />
          {compError && <AlertBanner tone="error" message={compError} />}
          <div className="flex justify-end gap-2">
            <Button
              variant="secondary"
              disabled={compSending}
              onClick={() => setShowComposer(false)}
            >
              취소
            </Button>
            <Button type="submit" variant="primary" loading={compSending} className="px-4">
              {!compSending && <Send className="h-3.5 w-3.5" />}
              {compSending ? "전송 중..." : "저장 & 알림 발송"}
            </Button>
          </div>
        </form>
      </Modal>

      {/* New Topic Modal */}
      <Modal
        open={showTopicModal}
        title="새 토픽 추가"
        onClose={() => setShowTopicModal(false)}
        disableClose={creatingTopic}
        maxWidth="sm"
      >
        <form onSubmit={(e) => void handleCreateTopic(e)} className="space-y-3">
          <input
            type="text"
            required
            placeholder="표시 이름 (예: 주식 리포트)"
            value={newName}
            onChange={(e) => {
              const val = e.target.value;
              setNewName(val);
              if (!slugTouched) {
                setNewSlug(suggestTopicSlug(val));
              }
            }}
            className="ui-input h-10 w-full px-3.5 text-[16px] sm:text-sm"
          />
          <input
            type="text"
            required
            placeholder="영문 slug (예: stock-report)"
            value={newSlug}
            onChange={(e) => {
              setSlugTouched(true);
              setNewSlug(e.target.value);
            }}
            className="ui-input h-10 w-full px-3.5 font-mono text-[16px] sm:text-sm"
          />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <label className="text-xs font-medium text-slate-600">색상</label>
              <div className="flex items-center gap-2">
                {TOPIC_COLOR_PRESETS.map((hex) => (
                  <button
                    key={hex}
                    type="button"
                    onClick={() => setNewColor(hex)}
                    aria-label={`색상 ${hex}`}
                    className={`h-8 w-8 rounded-full transition ${
                      newColor.toLowerCase() === hex
                        ? "ring-2 ring-slate-900 ring-offset-2"
                        : "ring-1 ring-slate-300 hover:scale-105"
                    }`}
                    style={{ backgroundColor: hex }}
                  />
                ))}
              </div>
            </div>
            <input
              type="color"
              value={newColor}
              onChange={(e) => setNewColor(e.target.value)}
              className="h-9 w-12 cursor-pointer rounded-lg border border-slate-200 bg-surface p-0.5"
            />
          </div>
          {topicError && <p className="text-xs text-rose-600">{topicError}</p>}
          <Button
            type="submit"
            variant="primary"
            size="lg"
            loading={creatingTopic}
            disabled={!newName.trim() || !newSlug.trim()}
            className="w-full"
          >
            {creatingTopic ? "생성 중..." : "토픽 생성"}
          </Button>
        </form>
      </Modal>

      <FilePreviewModal
        file={previewFile}
        onClose={() => setPreviewFile(null)}
        onNotify={onNotify}
      />

      {/* Bulk Delete Confirmation Modal */}
      <Modal
        open={showBulkDeleteConfirm}
        title="선택한 알림 삭제"
        onClose={() => setShowBulkDeleteConfirm(false)}
        disableClose={bulkActionBusy === "delete"}
        maxWidth="sm"
      >
        <div className="space-y-4">
          <p className="text-xs leading-relaxed text-slate-700">
            선택한 알림 <strong className="font-semibold text-slate-900">{selectedIds.size}건</strong>을
            영구적으로 삭제할까요? 삭제 후에는 되돌릴 수 없습니다.
          </p>
          {selectedPinnedCount > 0 && (
            <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
              고정된(Pin) 알림 <strong>{selectedPinnedCount}건</strong>이 포함되어 있습니다.
            </div>
          )}
          <div className="flex justify-end gap-2">
            <Button
              variant="secondary"
              disabled={bulkActionBusy === "delete"}
              onClick={() => setShowBulkDeleteConfirm(false)}
            >
              취소
            </Button>
            <Button
              variant="danger"
              loading={bulkActionBusy === "delete"}
              onClick={() => void handleBulkDelete()}
            >
              {bulkActionBusy === "delete" ? "삭제 중..." : `${selectedIds.size}건 삭제`}
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
