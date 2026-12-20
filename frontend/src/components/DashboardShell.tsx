import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Command,
  FolderOpen,
  Gauge,
  Inbox,
  LayoutGrid,
  Lock,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
  Search,
  Settings,
  ShieldCheck,
  Terminal,
  WifiOff,
  X,
  Zap,
} from "lucide-react";
import {
  ApiError,
  DashboardSummary,
  getDashboardSummary,
  lockSession,
} from "../lib/api";
import { registerServiceWorker } from "../lib/push";
import { AgyConsoleView } from "./AgyConsoleView";
import { ArtifactsView } from "./ArtifactsView";
import { AutomationsView } from "./AutomationsView";
import { CommandItem, CommandPalette } from "./CommandPalette";
import { FeedView } from "./FeedView";
import { OfficeCommandCenterView } from "./OfficeCommandCenterView";
import { SettingsSection, SettingsView, SidebarCountMode } from "./SettingsView";
import { UsageView } from "./UsageView";
import { FloatingToast, Toast } from "./ui";

interface DashboardShellProps {
  onLocked: () => void;
}

type ActiveTab = "feed" | "agy" | "office" | "automations" | "usage" | "artifacts" | "settings";

const TAB_LABELS: Record<ActiveTab, string> = {
  feed: "알림함",
  agy: "Agy 콘솔",
  office: "오피스",
  automations: "자동화",
  usage: "사용량",
  artifacts: "파일함",
  settings: "설정",
};

export function DashboardShell({ onLocked }: DashboardShellProps) {
  const [activeTab, setActiveTab] = useState<ActiveTab>("feed");
  const [selectedTopic, setSelectedTopic] = useState("all");
  const [globalSearch, setGlobalSearch] = useState("");
  const [summary, setSummary] = useState<DashboardSummary | null>(null);
  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator !== "undefined" ? navigator.onLine : true
  );
  const [sseConnected, setSseConnected] = useState(false);
  const [sseDisconnectedBanner, setSseDisconnectedBanner] = useState(false);
  const [sseNonce, setSseNonce] = useState(0);
  const [locking, setLocking] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [feedSignal, setFeedSignal] = useState(0);
  const [feedResetSignal, setFeedResetSignal] = useState(0);
  const [agySignal, setAgySignal] = useState(0);
  const [officeSignal, setOfficeSignal] = useState(0);
  const [automationSignal, setAutomationSignal] = useState(0);
  const [artifactsSignal, setArtifactsSignal] = useState(0);
  const [settingsSignal, setSettingsSignal] = useState(0);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("general");
  const [sidebarCountMode, setSidebarCountMode] = useState<SidebarCountMode>(() => {
    try {
      return window.localStorage.getItem("agy_hub_sidebar_count_mode") === "total"
        ? "total"
        : "unread";
    } catch {
      return "unread";
    }
  });
  const [initialMessageId, setInitialMessageId] = useState<number | null>(null);
  const [pendingAgyContinue, setPendingAgyContinue] = useState<{
    worker: string;
    conversationId: string;
  } | null>(null);
  const [toast, setToast] = useState<FloatingToast | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [keyboardOpen, setKeyboardOpen] = useState(false);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const toastPausedRef = useRef(false);
  const [officePendingCount, setOfficePendingCount] = useState(0);

  const openOfficeTab = useCallback((sub?: string) => {
    try {
      const url = new URL(window.location.href);
      url.searchParams.set("tab", "office");
      if (sub) {
        url.searchParams.set("sub", sub);
      }
      window.history.replaceState({}, "", url.pathname + url.search);
    } catch {
      // ignore
    }
    setActiveTab("office");
    setOfficeSignal((n) => n + 1);
  }, []);
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    try {
      const saved = window.localStorage.getItem("agy_hub_sidebar_collapsed_v1");
      if (saved === "1") return true;
      if (saved === "0") return false;
      return window.innerWidth < 1280;
    } catch {
      return false;
    }
  });
  const toggleSidebarCollapsed = useCallback(() => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem("agy_hub_sidebar_collapsed_v1", next ? "1" : "0");
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  // Shortcut '[' to toggle desktop sidebar collapse when not typing
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.key !== "[") return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if ((e.target as HTMLElement | null)?.isContentEditable) return;
      e.preventDefault();
      toggleSidebarCollapsed();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggleSidebarCollapsed]);

  const refreshTimerRef = useRef<number | null>(null);
  const esRef = useRef<EventSource | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const reconnectAttemptRef = useRef(0);
  const summarySeqRef = useRef(0);
  const lockingRef = useRef(false);
  const activeTabRef = useRef<ActiveTab>(activeTab);

  useEffect(() => {
    activeTabRef.current = activeTab;
    try {
      const url = new URL(window.location.href);
      if (url.searchParams.get("tab") !== activeTab) {
        url.searchParams.set("tab", activeTab);
        window.history.replaceState({}, "", url.pathname + url.search);
      }
    } catch {
      // ignore
    }
  }, [activeTab]);

  // Hide mobile fixed bottom nav when virtual keyboard is open (iOS Safari / Android)
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const update = () => {
      const activeTag = document.activeElement?.tagName;
      const isInputFocused =
        activeTag === "INPUT" || activeTag === "TEXTAREA" || activeTag === "SELECT";
      const heightDiff = window.innerHeight - vv.height;
      setKeyboardOpen(isInputFocused && heightDiff > 150);
    };
    vv.addEventListener("resize", update);
    window.addEventListener("focusin", update);
    window.addEventListener("focusout", update);
    return () => {
      vv.removeEventListener("resize", update);
      window.removeEventListener("focusin", update);
      window.removeEventListener("focusout", update);
    };
  }, []);

  const scheduleToastDismiss = useCallback((ms = 4500) => {
    if (toastTimerRef.current) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      if (!toastPausedRef.current) {
        setToast(null);
      }
    }, ms);
  }, []);

  const showToast = useCallback(
    (next: Omit<FloatingToast, "id">) => {
      setToast({ ...next, id: Date.now() });
      scheduleToastDismiss(next.variant === "error" ? 6500 : 4500);
    },
    [scheduleToastDismiss]
  );

  const handleToastPauseChange = useCallback(
    (paused: boolean) => {
      toastPausedRef.current = paused;
      if (paused && toastTimerRef.current) {
        window.clearTimeout(toastTimerRef.current);
        toastTimerRef.current = null;
      } else if (!paused) {
        scheduleToastDismiss(2500);
      }
    },
    [scheduleToastDismiss]
  );

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) {
        window.clearTimeout(toastTimerRef.current);
      }
      if (refreshTimerRef.current) {
        window.clearTimeout(refreshTimerRef.current);
      }
      if (reconnectTimerRef.current) {
        window.clearTimeout(reconnectTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!isOnline) {
      setSseDisconnectedBanner(true);
      return;
    }
    if (sseConnected) {
      setSseDisconnectedBanner(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setSseDisconnectedBanner(true);
    }, 5000);
    return () => window.clearTimeout(timer);
  }, [isOnline, sseConnected]);

  const notifyFeed = useCallback(
    (title: string, subtitle: string, variant: "success" | "error" = "success") => {
      showToast({ title, subtitle, targetTab: "feed", variant });
    },
    [showToast]
  );

  const notifyAgy = useCallback(
    (title: string, subtitle: string, variant: "success" | "error" = "success") => {
      showToast({ title, subtitle, targetTab: "agy", variant });
    },
    [showToast]
  );

  const notifyOffice = useCallback(
    (title: string, subtitle: string, variant: "success" | "error" = "success") => {
      showToast({ title, subtitle, targetTab: "office", variant });
    },
    [showToast]
  );

  const notifyAutomations = useCallback(
    (title: string, subtitle: string, variant: "success" | "error" = "success") => {
      showToast({ title, subtitle, targetTab: "automations", variant });
    },
    [showToast]
  );

  const notifyArtifacts = useCallback(
    (title: string, subtitle: string, variant: "success" | "error" = "success") => {
      showToast({ title, subtitle, targetTab: "artifacts", variant });
    },
    [showToast]
  );

  const notifySettings = useCallback(
    (title: string, subtitle: string, variant: "success" | "error" = "success") => {
      showToast({ title, subtitle, targetTab: "settings", variant });
    },
    [showToast]
  );

  const handleContinueInAgy = useCallback((worker: string, conversationId: string) => {
    setPendingAgyContinue({ worker, conversationId });
    setActiveTab("agy");
  }, []);

  const handlePendingAgyContinueConsumed = useCallback(() => {
    setPendingAgyContinue(null);
    const url = new URL(window.location.href);
    if (url.searchParams.has("worker") || url.searchParams.has("conv")) {
      url.searchParams.delete("worker");
      url.searchParams.delete("conv");
      url.searchParams.delete("tab");
      window.history.replaceState({}, "", url.pathname + url.search);
    }
  }, []);

  const loadSummary = useCallback(async () => {
    const seq = ++summarySeqRef.current;
    try {
      const res = await getDashboardSummary();
      if (seq === summarySeqRef.current) {
        setSummary(res);
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onLocked();
      }
    }
  }, [onLocked]);

  const handleTopicsChanged = useCallback(() => {
    void loadSummary();
  }, [loadSummary]);

  const handleInitialMessageConsumed = useCallback(() => {
    setInitialMessageId(null);
    const url = new URL(window.location.href);
    if (url.searchParams.has("msg")) {
      url.searchParams.delete("msg");
      window.history.replaceState({}, "", url.pathname + url.search);
    }
  }, []);

  useEffect(() => {
    void loadSummary();
    void registerServiceWorker().catch(() => {});

    const params = new URLSearchParams(window.location.search);
    const msgParam = params.get("msg");
    const tabParam = params.get("tab");
    const workerParam = params.get("worker");
    const convParam = params.get("conv");
    if (msgParam && /^\d+$/.test(msgParam)) {
      setActiveTab("feed");
      setInitialMessageId(Number(msgParam));
    } else if (
      tabParam === "agy" ||
      tabParam === "office" ||
      tabParam === "automations" ||
      tabParam === "usage" ||
      tabParam === "artifacts" ||
      tabParam === "settings"
    ) {
      setActiveTab(tabParam);
      if (tabParam === "settings" && params.get("section") === "security") {
        setSettingsSection("security");
      }
      if (tabParam === "agy" && (workerParam || convParam)) {
        setPendingAgyContinue({
          worker: workerParam || "",
          conversationId: convParam || "",
        });
      }
    }
  }, [loadSummary]);

  // '/' shortcut focuses the top command/search bar (or opens Cmd+K palette on narrow screens)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      e.preventDefault();
      const input = searchInputRef.current;
      if (input && input.offsetParent !== null) {
        input.focus();
      } else {
        setPaletteOpen(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // Persistent SSE stream for real-time feed, Agy updates, and floating toast
  useEffect(() => {
    if (!isOnline) {
      setSseConnected(false);
      return;
    }

    const es = new EventSource("/api/events");
    esRef.current = es;

    es.addEventListener("connected", () => {
      setSseConnected(true);
      reconnectAttemptRef.current = 0;
      if (reconnectTimerRef.current) {
        window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
    });

    es.onerror = () => {
      setSseConnected(false);
      void loadSummary();
      if (
        es.readyState === EventSource.CLOSED &&
        (typeof navigator === "undefined" || navigator.onLine) &&
        reconnectTimerRef.current === null
      ) {
        const delay = Math.min(30_000, 2000 * Math.pow(2, reconnectAttemptRef.current));
        reconnectAttemptRef.current += 1;
        reconnectTimerRef.current = window.setTimeout(() => {
          reconnectTimerRef.current = null;
          setSseNonce((n) => n + 1);
        }, delay);
      }
    };

    const onMessageCreated = (ev: MessageEvent) => {
      setFeedSignal((n) => n + 1);
      void loadSummary();
      try {
        const msg = JSON.parse(ev.data) as {
          id?: number;
          title?: string;
          topic_name?: string;
        };
        if (msg.title) {
          showToast({
            title: msg.title,
            subtitle: `${msg.topic_name ?? "새 푸시"} · 방금 도착`,
            targetTab: "feed",
            messageId: msg.id,
          });
        }
      } catch {
        // Ignore malformed toast payload
      }
    };

    const onFeedEvent = () => {
      setFeedSignal((n) => n + 1);
      void loadSummary();
    };

    const onAgyEvent = (ev: MessageEvent) => {
      setAgySignal((n) => n + 1);
      void loadSummary();
      try {
        const job = JSON.parse(ev.data) as { status?: string; target_worker?: string };
        if (job.status === "done") {
          showToast({
            title: "Agy 작업이 완료되었습니다",
            subtitle: `${job.target_worker ?? "agy"} · 결과를 확인하세요`,
            targetTab: "agy",
          });
        }
      } catch {
        // Ignore
      }
    };

    es.addEventListener("message.created", onMessageCreated as EventListener);
    es.addEventListener("message.updated", onFeedEvent);
    es.addEventListener("message.deleted", onFeedEvent);
    es.addEventListener("messages.marked_read", onFeedEvent);
    es.addEventListener("topic.created", onFeedEvent);
    es.addEventListener("topic.updated", onFeedEvent);
    es.addEventListener("topic.deleted", onFeedEvent);

    const onOfficeEvent = (ev: MessageEvent) => {
      setOfficeSignal((n) => n + 1);
      try {
        const data = JSON.parse(ev.data) as { state?: string; message?: string; agent_id?: string; reason?: string };
        if (ev.type === "office.killed") {
          showToast({
            title: "오피스 긴급 정지(Kill Switch)",
            subtitle: `실행 중인 작업이 중단되었습니다 (${data.reason ?? "operator"})`,
            targetTab: "office",
            variant: "error",
          });
        } else if (ev.type === "office.budget_exceeded") {
          showToast({
            title: "에이전트 일일 한도 초과",
            subtitle: `${data.agent_id ?? "agent"} 실행이 가드레일에 의해 차단되었습니다.`,
            targetTab: "office",
            variant: "error",
          });
        } else if (ev.type === "office.input_required" || data.state === "input-required") {
          showToast({
            title: "오피스 결재 대기",
            subtitle: data.message ?? "결재함에서 초안을 확인해 주세요.",
            targetTab: "office",
          });
        }
      } catch {
        // Ignore
      }
    };

    es.addEventListener("agy.job.created", onAgyEvent as EventListener);
    es.addEventListener("agy.job.updated", onAgyEvent as EventListener);
    es.addEventListener("agy.job.deleted", onAgyEvent as EventListener);
    es.addEventListener("office.updated", onOfficeEvent as EventListener);
    es.addEventListener("office.task_state", onOfficeEvent as EventListener);
    es.addEventListener("office.artifact_created", onOfficeEvent as EventListener);
    es.addEventListener("office.input_required", onOfficeEvent as EventListener);
    es.addEventListener("office.paused", onOfficeEvent as EventListener);
    es.addEventListener("office.budget_exceeded", onOfficeEvent as EventListener);
    es.addEventListener("office.killed", onOfficeEvent as EventListener);
    es.addEventListener("office.director_dispatched", onOfficeEvent as EventListener);
    es.addEventListener("queue.created", onOfficeEvent as EventListener);
    es.addEventListener("queue.claimed", onOfficeEvent as EventListener);
    es.addEventListener("queue.completed", onOfficeEvent as EventListener);
    es.addEventListener("queue.unlocked", onOfficeEvent as EventListener);
    es.addEventListener("queue.requeued", onOfficeEvent as EventListener);
    es.addEventListener("queue.dead", onOfficeEvent as EventListener);
    es.addEventListener("queue.quality_rejected", onOfficeEvent as EventListener);
    es.addEventListener("queue.delegated", onOfficeEvent as EventListener);
    es.addEventListener("queue.updated", onOfficeEvent as EventListener);
    es.addEventListener("automation.updated", () => {
      setAutomationSignal((n) => n + 1);
    });

    return () => {
      es.close();
      if (esRef.current === es) {
        esRef.current = null;
      }
      if (reconnectTimerRef.current) {
        window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
    };
  }, [isOnline, loadSummary, showToast, sseNonce]);

  // Service Worker message bridge for zero-reload push updates & notification clicks
  useEffect(() => {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
    const onSwMessage = (event: MessageEvent) => {
      const msg = event.data as
        | { type?: string; url?: string; messageId?: number | string | null }
        | undefined;
      if (!msg || !msg.type) return;

      if (msg.type === "PUSH_RECEIVED" || msg.type === "MESSAGE_MARKED_READ") {
        setFeedSignal((n) => n + 1);
        void loadSummary();
        return;
      }

      if (msg.type === "NOTIFICATION_CLICK") {
        setFeedSignal((n) => n + 1);
        void loadSummary();
        const rawId = msg.messageId;
        if (rawId !== null && rawId !== undefined && /^\d+$/.test(String(rawId))) {
          setActiveTab("feed");
          setInitialMessageId(Number(rawId));
          return;
        }
        if (typeof msg.url === "string" && msg.url) {
          try {
            const parsed = new URL(msg.url, window.location.origin);
            const msgParam = parsed.searchParams.get("msg");
            const tabParam = parsed.searchParams.get("tab");
            const workerParam = parsed.searchParams.get("worker");
            const convParam = parsed.searchParams.get("conv");
            if (msgParam && /^\d+$/.test(msgParam)) {
              setActiveTab("feed");
              setInitialMessageId(Number(msgParam));
            } else if (tabParam === "agy") {
              setActiveTab("agy");
              if (workerParam || convParam) {
                setPendingAgyContinue({
                  worker: workerParam || "",
                  conversationId: convParam || "",
                });
              }
            } else if (
              tabParam === "artifacts" ||
              tabParam === "settings" ||
              tabParam === "office" ||
              tabParam === "usage"
            ) {
              setActiveTab(tabParam);
            }
          } catch {
            // Ignore invalid URL
          }
        }
      }
    };
    navigator.serviceWorker.addEventListener("message", onSwMessage);
    return () => {
      navigator.serviceWorker.removeEventListener("message", onSwMessage);
    };
  }, [loadSummary]);

  const handleLock = useCallback(async () => {
    if (lockingRef.current) return;
    lockingRef.current = true;
    setLocking(true);
    try {
      await lockSession();
    } catch {
      // Ignore lock error and force local lock screen transition
    } finally {
      lockingRef.current = false;
      setLocking(false);
      onLocked();
    }
  }, [onLocked]);

  const handleGlobalRefresh = useCallback(() => {
    if (refreshTimerRef.current) {
      window.clearTimeout(refreshTimerRef.current);
    }
    setRefreshing(true);
    void loadSummary();
    setFeedSignal((n) => n + 1);
    setAgySignal((n) => n + 1);
    setOfficeSignal((n) => n + 1);
    setAutomationSignal((n) => n + 1);
    setArtifactsSignal((n) => n + 1);
    setSettingsSignal((n) => n + 1);
    refreshTimerRef.current = window.setTimeout(() => {
      setRefreshing(false);
      refreshTimerRef.current = null;
    }, 600);
  }, [loadSummary]);

  const handleTabSelect = useCallback(
    (tab: ActiveTab) => {
      if (tab === activeTab) {
        window.scrollTo({ top: 0, behavior: "smooth" });
        if (tab === "feed") {
          setFeedResetSignal((n) => n + 1);
        } else if (tab === "settings" && settingsSection === "security") {
          setSettingsSection("general");
        }
        return;
      }
      setActiveTab(tab);
      if (tab === "settings") {
        setSettingsSection("general");
      }
    },
    [activeTab, settingsSection]
  );

  // Network online/offline and tab visibility recovery for PWA / mobile sleep
  useEffect(() => {
    const onOffline = () => {
      setIsOnline(false);
      setSseConnected(false);
      setSseDisconnectedBanner(true);
      if (reconnectTimerRef.current) {
        window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
    };

    const onOnline = () => {
      setIsOnline(true);
      reconnectAttemptRef.current = 0;
      setSseNonce((n) => n + 1);
      handleGlobalRefresh();
      showToast({
        title: "네트워크 복구됨",
        subtitle: "실시간 연결과 데이터를 다시 동기화합니다.",
        targetTab: activeTabRef.current,
      });
    };

    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") return;
      if (typeof navigator !== "undefined" && !navigator.onLine) return;
      void loadSummary();
      setFeedSignal((n) => n + 1);
      setAgySignal((n) => n + 1);
      setOfficeSignal((n) => n + 1);
      setAutomationSignal((n) => n + 1);
      if (!esRef.current || esRef.current.readyState !== EventSource.OPEN) {
        reconnectAttemptRef.current = 0;
        setSseNonce((n) => n + 1);
      }
    };

    window.addEventListener("offline", onOffline);
    window.addEventListener("online", onOnline);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("online", onOnline);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [handleGlobalRefresh, loadSummary, showToast]);

  // Ctrl/Cmd + K opens the global command palette (works even while typing)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const paletteItems = useMemo<CommandItem[]>(() => {
    const goFeedTopic = (slug: string) => {
      setSelectedTopic(slug);
      setGlobalSearch("");
      setActiveTab("feed");
      setFeedResetSignal((n) => n + 1);
    };
    const items: CommandItem[] = [
      {
        id: "nav-feed",
        group: "이동",
        label: "알림함",
        hint: "탭",
        keywords: "feed inbox 알림",
        icon: <Inbox className="h-4 w-4" />,
        run: () => goFeedTopic("all"),
      },
      {
        id: "nav-agy",
        group: "이동",
        label: "Agy 콘솔",
        hint: "탭",
        keywords: "agy console terminal 명령",
        icon: <Terminal className="h-4 w-4" />,
        run: () => setActiveTab("agy"),
      },
      {
        id: "nav-office",
        group: "이동",
        label: "AI 오피스 (Command Center)",
        hint: "탭",
        keywords: "office command center 에이전트 오피스",
        icon: <LayoutGrid className="h-4 w-4" />,
        run: () => openOfficeTab("office"),
      },
      {
        id: "nav-office-queue",
        group: "이동",
        label: "AI 오피스 › 공용 큐 (Work Orders)",
        hint: "서브탭",
        keywords: "queue work order 공용 큐 작업지시서 dag",
        icon: <Inbox className="h-4 w-4" />,
        run: () => openOfficeTab("queue"),
      },
      {
        id: "nav-office-db-bridge",
        group: "이동",
        label: "AI 오피스 › DB 브릿지 (외부 AI 조회)",
        hint: "서브탭",
        keywords: "db bridge postgres sql 피클 마누스 뮤즈 버드 브릿지",
        icon: <Inbox className="h-4 w-4" />,
        run: () => openOfficeTab("db_bridge"),
      },
      {
        id: "nav-office-approvals",
        group: "이동",
        label: "AI 오피스 › 결재함",
        hint: "서브탭",
        keywords: "approval 결재 승인",
        icon: <ShieldCheck className="h-4 w-4" />,
        run: () => openOfficeTab("approvals"),
      },
      {
        id: "nav-automations",
        group: "이동",
        label: "자동화 (스케줄·배치 관리)",
        hint: "탭",
        keywords: "automation cron schedule 자동화 스케줄 반복 예약",
        icon: <Zap className="h-4 w-4" />,
        run: () => setActiveTab("automations"),
      },
      {
        id: "nav-usage",
        group: "이동",
        label: "사용량",
        hint: "탭",
        keywords: "usage quota limit 잔여 한도 사용량 리셋",
        icon: <Gauge className="h-4 w-4" />,
        run: () => setActiveTab("usage"),
      },
      {
        id: "nav-artifacts",
        group: "이동",
        label: "파일함",
        hint: "탭",
        keywords: "files artifacts 아티팩트",
        icon: <FolderOpen className="h-4 w-4" />,
        run: () => setActiveTab("artifacts"),
      },
      {
        id: "nav-settings",
        group: "이동",
        label: "설정",
        hint: "탭",
        keywords: "settings 알림 규칙 push",
        icon: <Settings className="h-4 w-4" />,
        run: () => {
          setActiveTab("settings");
          setSettingsSection("general");
        },
      },
      {
        id: "nav-security",
        group: "이동",
        label: "설정 › 보안 (PIN·API 키)",
        keywords: "security pin api key 비밀번호 키 로그",
        icon: <ShieldCheck className="h-4 w-4" />,
        run: () => {
          setActiveTab("settings");
          setSettingsSection("security");
        },
      },
      ...(summary?.topics ?? []).map<CommandItem>((t) => ({
        id: `topic-${t.slug}`,
        group: "토픽",
        label: t.name,
        hint: t.unread_count > 0 ? `안 읽음 ${t.unread_count}` : t.slug,
        keywords: `topic ${t.slug}`,
        icon: (
          <span className="h-2.5 w-2.5 rounded-full" style={{ backgroundColor: t.color }} />
        ),
        run: () => goFeedTopic(t.slug),
      })),
      {
        id: "act-refresh",
        group: "작업",
        label: "전체 새로고침",
        keywords: "refresh reload 동기화",
        icon: <RefreshCw className="h-4 w-4" />,
        run: () => handleGlobalRefresh(),
      },
      {
        id: "act-lock",
        group: "작업",
        label: "지금 잠금",
        keywords: "lock 로그아웃 logout",
        icon: <Lock className="h-4 w-4" />,
        run: () => void handleLock(),
      },
    ];
    return items;
  }, [summary?.topics, handleGlobalRefresh, handleLock]);

  const buildPaletteQueryItem = useCallback(
    (query: string): CommandItem => ({
      id: "search-feed",
      group: "검색",
      label: `알림에서 "${query}" 검색`,
      hint: "Enter",
      icon: <Search className="h-4 w-4" />,
      run: () => {
        setSelectedTopic("all");
        setGlobalSearch(query);
        setActiveTab("feed");
        setFeedResetSignal((n) => n + 1);
      },
    }),
    []
  );

  const handleSidebarCountModeChange = useCallback((next: SidebarCountMode) => {
    setSidebarCountMode(next);
    try {
      window.localStorage.setItem("agy_hub_sidebar_count_mode", next);
    } catch {
      // Ignore storage restrictions
    }
  }, []);

  const unreadTotal = summary?.stats.unread_messages ?? 0;
  const totalMessages = summary?.stats.total_messages ?? 0;
  const sidebarFeedBadge = sidebarCountMode === "total" ? totalMessages : unreadTotal;
  const activeAgyJobs = summary?.stats.active_agy_jobs ?? 0;

  useEffect(() => {
    const appName = summary?.app_name ?? "Agy Hub";
    document.title = unreadTotal > 0 ? `(${unreadTotal}) ${appName}` : appName;

    const nav = navigator as Navigator & {
      setAppBadge?: (contents?: number) => Promise<void>;
      clearAppBadge?: () => Promise<void>;
    };
    if (unreadTotal > 0 && typeof nav.setAppBadge === "function") {
      void nav.setAppBadge(unreadTotal).catch(() => {});
    } else if (unreadTotal === 0 && typeof nav.clearAppBadge === "function") {
      void nav.clearAppBadge().catch(() => {});
    }
  }, [unreadTotal, summary?.app_name]);

  return (
    <div className="flex min-h-[100dvh] bg-canvas text-slate-900 md:h-[100dvh] md:overflow-hidden">
      <Toast
        toast={toast}
        onSelect={(item) => {
          setActiveTab(item.targetTab);
          if (item.messageId) setInitialMessageId(item.messageId);
          setToast(null);
        }}
        onDismiss={() => setToast(null)}
        onPauseChange={handleToastPauseChange}
      />

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        items={paletteItems}
        buildQueryItem={buildPaletteQueryItem}
      />

      {/* Left Collapsible Light Sidebar (Desktop md+: 220px <-> 64px icon rail) */}
      <aside
        className={`hidden shrink-0 flex-col justify-between border-r border-slate-200/80 bg-white/90 backdrop-blur-md transition-[width] duration-150 md:flex md:h-[100dvh] ${
          sidebarCollapsed ? "w-16" : "w-[220px]"
        }`}
      >
        <div className={`flex flex-col overflow-y-auto ${sidebarCollapsed ? "items-center p-2.5" : "p-3.5"}`}>
          {/* Brand Header + Collapse + Quick Refresh */}
          <div className={`mb-3 flex items-center gap-1.5 ${sidebarCollapsed ? "flex-col" : "justify-between px-1"}`}>
            <div className="flex min-w-0 items-center gap-2">
              <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-slate-900 text-xs font-bold text-white shadow-sm ring-2 ring-slate-900/5">
                A
              </div>
              {!sidebarCollapsed && (
                <span className="truncate text-[14px] font-bold tracking-[-0.02em] text-slate-900">
                  {summary?.app_name ?? "Agy Hub"}
                </span>
              )}
            </div>
            <div className={`flex shrink-0 items-center ${sidebarCollapsed ? "flex-col gap-1" : "gap-1"}`}>
              <span
                className={`h-2 w-2 rounded-full ${
                  !isOnline
                    ? "bg-rose-500 ring-4 ring-rose-500/15"
                    : sseConnected
                    ? "bg-emerald-500 ring-4 ring-emerald-500/15"
                    : "bg-amber-400"
                }`}
                title={
                  !isOnline
                    ? "오프라인"
                    : sseConnected
                    ? "실시간 SSE 연결됨"
                    : "재연결 중"
                }
              />
              {!sidebarCollapsed && (
                <button
                  type="button"
                  onClick={() => setPaletteOpen(true)}
                  className="flex h-7 w-7 items-center justify-center rounded-lg text-slate-500 transition hover:bg-slate-100 hover:text-slate-900"
                  title="명령 팔레트 (Ctrl+K)"
                  aria-label="명령 팔레트 열기"
                >
                  <Command className="h-3.5 w-3.5" />
                </button>
              )}
              {!sidebarCollapsed && (
                <button
                  type="button"
                  disabled={refreshing}
                  onClick={handleGlobalRefresh}
                  className="flex h-7 w-7 items-center justify-center rounded-lg text-slate-500 transition hover:bg-slate-100 hover:text-slate-900 disabled:opacity-50"
                  title="전체 새로고침"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
                </button>
              )}
              <button
                type="button"
                onClick={toggleSidebarCollapsed}
                className="flex h-7 w-7 items-center justify-center rounded-lg text-slate-500 transition hover:bg-slate-100 hover:text-slate-900"
                title={sidebarCollapsed ? "사이드바 펼치기 ([)" : "사이드바 접기 ([)"}
                aria-label={sidebarCollapsed ? "사이드바 펼치기" : "사이드바 접기"}
              >
                {sidebarCollapsed ? <PanelLeftOpen className="h-3.5 w-3.5" /> : <PanelLeftClose className="h-3.5 w-3.5" />}
              </button>
            </div>
          </div>

          {sidebarCollapsed ? (
            <nav className="mt-1 flex flex-col items-center gap-1.5" aria-label="주 메뉴">
              {(
                [
                  { id: "feed", label: "알림함", icon: Inbox, badge: sidebarFeedBadge, badgeCls: "bg-slate-900 text-white" },
                  { id: "agy", label: "Agy 콘솔", icon: Terminal, badge: activeAgyJobs, badgeCls: "bg-sky-500 text-white" },
                  { id: "office", label: "오피스", icon: LayoutGrid, badge: officePendingCount, badgeCls: "bg-amber-500 text-white" },
                  { id: "automations", label: "자동화", icon: Zap, badge: 0, badgeCls: "" },
                  { id: "usage", label: "사용량", icon: Gauge, badge: 0, badgeCls: "" },
                  { id: "artifacts", label: "파일함", icon: FolderOpen, badge: 0, badgeCls: "" },
                  { id: "settings", label: "설정", icon: Settings, badge: 0, badgeCls: "" },
                ] as const
              ).map((item) => {
                const Icon = item.icon;
                const active = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    title={item.label}
                    aria-label={item.label}
                    onClick={() => {
                      if (item.id === "settings") setSettingsSection("general");
                      setActiveTab(item.id);
                    }}
                    className={`relative flex h-10 w-10 items-center justify-center rounded-xl transition ${
                      active
                        ? "bg-slate-900 text-white shadow-sm"
                        : "text-slate-500 hover:bg-slate-100 hover:text-slate-900"
                    }`}
                  >
                    <Icon className="h-4 w-4" />
                    {item.badge > 0 && (
                      <span
                        className={`absolute -right-0.5 -top-0.5 rounded-full px-1 font-mono text-[9px] font-bold leading-4 ${item.badgeCls}`}
                      >
                        {item.badge}
                      </span>
                    )}
                  </button>
                );
              })}
            </nav>
          ) : (
            <>
          {/* Sidebar Feed Search ('/' shortcut) */}
          <div className="relative mb-5">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
            <input
              ref={searchInputRef}
              type="text"
              value={globalSearch}
              onChange={(e) => {
                setGlobalSearch(e.target.value);
                if (activeTab !== "feed") setActiveTab("feed");
              }}
              placeholder="알림 검색 ('/')"
              className="ui-input h-9 w-full bg-slate-50/70 pl-8 pr-8 text-xs focus:bg-white"
            />
            {globalSearch ? (
              <button
                type="button"
                onClick={() => setGlobalSearch("")}
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:text-slate-700"
                title="검색어 지우기"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            ) : (
              <kbd className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 rounded border border-slate-200 bg-surface px-1.5 py-0.5 font-mono text-2xs text-slate-400 shadow-sm">
                /
              </kbd>
            )}
          </div>

          {/* Menu */}
          <p className="mb-2 px-2.5 text-2xs font-semibold uppercase tracking-[0.08em] text-slate-400">
            메뉴
          </p>
          <nav className="flex flex-col gap-1" aria-label="주 메뉴">
            <button
              type="button"
              onClick={() => setActiveTab("feed")}
              className={`flex items-center justify-between rounded-control px-3 py-2 text-body-sm transition ${
                activeTab === "feed"
                  ? "bg-slate-900/[0.06] font-semibold text-slate-900"
                  : "font-medium text-slate-600 hover:bg-slate-100/80 hover:text-slate-900"
              }`}
            >
              <span className="flex items-center gap-2.5">
                <Inbox
                  className={`h-4 w-4 ${
                    activeTab === "feed" ? "text-slate-900" : "text-slate-400"
                  }`}
                />
                알림함
              </span>
              {sidebarFeedBadge > 0 && (
                <span className="rounded-full bg-slate-900 px-2 py-0.5 font-mono text-2xs font-semibold tabular-nums text-white">
                  {sidebarFeedBadge}
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={() => setActiveTab("agy")}
              className={`flex items-center justify-between rounded-control px-3 py-2 text-body-sm transition ${
                activeTab === "agy"
                  ? "bg-slate-900/[0.06] font-semibold text-slate-900"
                  : "font-medium text-slate-600 hover:bg-slate-100/80 hover:text-slate-900"
              }`}
            >
              <span className="flex items-center gap-2.5">
                <Terminal
                  className={`h-4 w-4 ${
                    activeTab === "agy" ? "text-slate-900" : "text-slate-400"
                  }`}
                />
                Agy 콘솔
              </span>
              {activeAgyJobs > 0 && (
                <span className="rounded-full bg-sky-100 px-2 py-0.5 font-mono text-2xs font-semibold tabular-nums text-sky-700">
                  {activeAgyJobs}
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={() => setActiveTab("office")}
              className={`flex items-center justify-between rounded-control px-3 py-2 text-body-sm transition ${
                activeTab === "office"
                  ? "bg-slate-900/[0.06] font-semibold text-slate-900"
                  : "font-medium text-slate-600 hover:bg-slate-100/80 hover:text-slate-900"
              }`}
            >
              <span className="flex items-center gap-2.5">
                <LayoutGrid
                  className={`h-4 w-4 ${
                    activeTab === "office" ? "text-slate-900" : "text-slate-400"
                  }`}
                />
                오피스
              </span>
              {officePendingCount > 0 && (
                <span className="rounded-full bg-amber-500 px-2 py-0.5 font-mono text-2xs font-semibold tabular-nums text-white">
                  {officePendingCount}
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={() => setActiveTab("automations")}
              className={`flex items-center gap-2.5 rounded-control px-3 py-2 text-body-sm transition ${
                activeTab === "automations"
                  ? "bg-slate-900/[0.06] font-semibold text-slate-900"
                  : "font-medium text-slate-600 hover:bg-slate-100/80 hover:text-slate-900"
              }`}
            >
              <Zap
                className={`h-4 w-4 ${
                  activeTab === "automations" ? "text-slate-900" : "text-slate-400"
                }`}
              />
              자동화
            </button>

            <button
              type="button"
              onClick={() => setActiveTab("usage")}
              className={`flex items-center gap-2.5 rounded-control px-3 py-2 text-body-sm transition ${
                activeTab === "usage"
                  ? "bg-slate-900/[0.06] font-semibold text-slate-900"
                  : "font-medium text-slate-600 hover:bg-slate-100/80 hover:text-slate-900"
              }`}
            >
              <Gauge
                className={`h-4 w-4 ${
                  activeTab === "usage" ? "text-slate-900" : "text-slate-400"
                }`}
              />
              사용량
            </button>

            <button
              type="button"
              onClick={() => setActiveTab("artifacts")}
              className={`flex items-center gap-2.5 rounded-control px-3 py-2 text-body-sm transition ${
                activeTab === "artifacts"
                  ? "bg-slate-900/[0.06] font-semibold text-slate-900"
                  : "font-medium text-slate-600 hover:bg-slate-100/80 hover:text-slate-900"
              }`}
            >
              <FolderOpen
                className={`h-4 w-4 ${
                  activeTab === "artifacts" ? "text-slate-900" : "text-slate-400"
                }`}
              />
              파일함
            </button>

            <button
              type="button"
              onClick={() => {
                setActiveTab("settings");
                setSettingsSection("general");
              }}
              className={`flex items-center gap-2.5 rounded-control px-3 py-2 text-body-sm transition ${
                activeTab === "settings" && settingsSection === "general"
                  ? "bg-slate-900/[0.06] font-semibold text-slate-900"
                  : activeTab === "settings"
                  ? "font-semibold text-slate-900 hover:bg-slate-100/80"
                  : "font-medium text-slate-600 hover:bg-slate-100/80 hover:text-slate-900"
              }`}
            >
              <Settings
                className={`h-4 w-4 ${
                  activeTab === "settings" ? "text-slate-900" : "text-slate-400"
                }`}
              />
              설정
            </button>

            {activeTab === "settings" && (
              <div className="ml-4 mt-0.5 border-l border-slate-200 pl-2.5">
                <button
                  type="button"
                  onClick={() => setSettingsSection("security")}
                  className={`flex w-full items-center gap-2 rounded-control px-2.5 py-1.5 text-xs transition ${
                    settingsSection === "security"
                      ? "bg-slate-900/[0.06] font-semibold text-slate-900"
                      : "font-medium text-slate-600 hover:bg-slate-100/80 hover:text-slate-900"
                  }`}
                >
                  <ShieldCheck
                    className={`h-3.5 w-3.5 ${
                      settingsSection === "security" ? "text-slate-900" : "text-slate-400"
                    }`}
                  />
                  보안
                </button>
              </div>
            )}
          </nav>

          {/* Push Topics shown only when in Feed tab (clean IA) */}
          {summary && activeTab === "feed" && (
            <div className="mt-6">
              <p className="mb-1.5 px-2.5 text-2xs font-semibold uppercase tracking-[0.08em] text-slate-400">
                토픽
              </p>
              <div className="space-y-0.5">
                <button
                  type="button"
                  onClick={() => setSelectedTopic("all")}
                  className={`flex w-full items-center justify-between rounded-xl px-3 py-1.5 text-xs transition ${
                    selectedTopic === "all"
                      ? "bg-slate-900/[0.06] font-semibold text-slate-900"
                      : "font-medium text-slate-600 hover:bg-slate-100/80 hover:text-slate-900"
                  }`}
                >
                  <span>전체 알림</span>
                  <span className="font-mono text-caption tabular-nums text-slate-400">
                    {sidebarFeedBadge}
                  </span>
                </button>
                {summary.topics.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setSelectedTopic(t.slug)}
                    className={`flex w-full items-center justify-between rounded-xl px-3 py-1.5 text-xs transition ${
                      selectedTopic === t.slug
                        ? "bg-slate-900/[0.06] font-semibold text-slate-900"
                        : "font-medium text-slate-600 hover:bg-slate-100/80 hover:text-slate-900"
                    }`}
                  >
                    <span className="flex items-center gap-2 truncate">
                      <span
                        className="h-2 w-2 shrink-0 rounded-full"
                        style={{ backgroundColor: t.color }}
                      />
                      <span className="truncate">{t.name}</span>
                    </span>
                    <span className="font-mono text-caption tabular-nums text-slate-400">
                      {sidebarCountMode === "total" ? t.total_count : t.unread_count}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}
            </>
          )}
        </div>

        {/* Bottom Workspace Status Footer + Lock Action */}
        <div className={`space-y-2 border-t border-slate-200/80 ${sidebarCollapsed ? "p-2" : "p-3.5"}`}>
          {!sidebarCollapsed && (
          <div className="rounded-xl border border-slate-200/80 bg-slate-50/80 px-3 py-2.5">
            <div className="flex items-center justify-between gap-2">
              <p className="truncate text-xs font-semibold text-slate-800">
                {summary ? `OCI ${summary.arch}` : "연결 중..."}
              </p>
              <span
                className={`inline-flex items-center gap-1 text-[10px] font-semibold ${
                  !isOnline
                    ? "text-rose-600"
                    : sseConnected
                    ? "text-emerald-600"
                    : "text-amber-600"
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    !isOnline
                      ? "bg-rose-500"
                      : sseConnected
                      ? "bg-emerald-500"
                      : "bg-amber-400"
                  }`}
                />
                {!isOnline ? "오프라인" : sseConnected ? "실시간" : "재연결 중"}
              </span>
            </div>
            <p className="mt-1 truncate text-caption tabular-nums text-slate-500">
              {summary
                ? `푸시 ${summary.stats.total_messages} · 기기 ${summary.stats.push_devices} · 키 ${summary.stats.active_api_keys}`
                : "Asia/Seoul"}
            </p>
          </div>
          )}
          <button
            type="button"
            disabled={locking}
            onClick={() => void handleLock()}
            title="화면 잠금"
            className="flex h-9 w-full items-center justify-center gap-1.5 rounded-control border border-slate-200/90 bg-surface text-xs font-medium text-slate-700 shadow-sm transition hover:border-rose-300 hover:bg-rose-50 hover:text-rose-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Lock className="h-3.5 w-3.5" />
            {!sidebarCollapsed && (locking ? "잠금 중..." : "화면 잠금")}
          </button>
        </div>
      </aside>

      {/* Right Main Column (independent vertical scroll on md+) */}
      <div className="flex min-w-0 flex-1 flex-col pb-[calc(4.5rem+env(safe-area-inset-bottom))] md:h-[100dvh] md:overflow-y-auto md:pb-0">
        {/* Compact Mobile-Only Utility Bar with Safe Area Top */}
        <header className="sticky top-0 z-20 border-b border-slate-200/80 bg-white/90 pt-[env(safe-area-inset-top)] backdrop-blur-md md:hidden">
          <div className="flex h-12 items-center justify-between gap-2 px-4">
            <div className="flex min-w-0 items-center gap-2 text-xs">
              <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-slate-900 text-caption font-bold text-white shadow-sm">
                A
              </div>
              <span className="truncate text-body-sm font-bold tracking-[-0.015em] text-slate-900">
                {activeTab === "settings" && settingsSection === "security"
                  ? "설정 · 보안"
                  : TAB_LABELS[activeTab]}
              </span>
              <span
                className={`h-2 w-2 shrink-0 rounded-full ${
                  !isOnline
                    ? "bg-rose-500"
                    : sseConnected
                    ? "bg-emerald-500"
                    : "bg-amber-400"
                }`}
                title={!isOnline ? "오프라인" : sseConnected ? "실시간 연결됨" : "재연결 중"}
              />
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setPaletteOpen(true)}
                className="flex h-9 w-9 items-center justify-center rounded-xl border border-slate-200 bg-surface text-slate-700 transition hover:bg-slate-50"
                title="명령 팔레트 (Ctrl+K)"
                aria-label="명령 팔레트 열기"
              >
                <Command className="h-4 w-4" />
              </button>
              <button
                type="button"
                disabled={refreshing}
                onClick={handleGlobalRefresh}
                className="flex h-9 w-9 items-center justify-center rounded-xl border border-slate-200 bg-surface text-slate-700 transition hover:bg-slate-50 disabled:opacity-50"
                title="전체 새로고침"
                aria-label="전체 새로고침"
              >
                <RefreshCw className={`h-4 w-4 ${refreshing ? "animate-spin" : ""}`} />
              </button>
              <button
                type="button"
                disabled={locking}
                onClick={() => void handleLock()}
                className="flex h-9 items-center gap-1.5 rounded-xl border border-slate-200 bg-surface px-2.5 text-xs font-medium text-slate-800 transition hover:bg-slate-50 disabled:opacity-50"
              >
                <Lock className="h-3.5 w-3.5" /> {locking ? "잠금 중" : "잠금"}
              </button>
            </div>
          </div>
        </header>

        {sseDisconnectedBanner && (
          <div
            className={`border-b px-4 py-2 text-xs lg:px-7 ${
              !isOnline
                ? "border-rose-200 bg-rose-50/90 text-rose-800"
                : "border-amber-200 bg-amber-50/90 text-amber-800"
            }`}
          >
            <div className="mx-auto flex max-w-[1360px] flex-wrap items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 font-medium">
                <WifiOff
                  className={`h-3.5 w-3.5 shrink-0 ${
                    !isOnline ? "text-rose-600" : "text-amber-600"
                  }`}
                />
                {!isOnline
                  ? "오프라인 상태입니다. 네트워크가 복구되면 자동으로 재연결됩니다."
                  : "실시간 연결이 잠시 끊겼습니다. 자동 재연결을 시도하고 있습니다."}
              </span>
              <button
                type="button"
                disabled={!isOnline}
                onClick={() => {
                  reconnectAttemptRef.current = 0;
                  setSseNonce((n) => n + 1);
                  handleGlobalRefresh();
                }}
                className="inline-flex items-center gap-1 rounded-lg border border-amber-300 bg-surface px-2.5 py-1 text-caption font-semibold text-amber-900 shadow-sm transition hover:bg-amber-100/60 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <RefreshCw className="h-3 w-3" /> 지금 재연결
              </button>
            </div>
          </div>
        )}

        {/* Main Workspace Canvas (expanded width for productivity views) */}
        <main
          className={`mx-auto w-full flex-1 px-2.5 py-2.5 md:px-5 md:py-4 lg:px-6 ${
            activeTab === "office" || activeTab === "artifacts" ? "max-w-none" : "max-w-[1600px]"
          }`}
        >
          {activeTab === "feed" && (
            <FeedView
              topics={summary?.topics ?? []}
              selectedTopic={selectedTopic}
              onSelectTopic={setSelectedTopic}
              onTopicsChanged={handleTopicsChanged}
              refreshSignal={feedSignal}
              resetDetailSignal={feedResetSignal}
              initialMessageId={initialMessageId}
              onInitialMessageConsumed={handleInitialMessageConsumed}
              externalSearch={globalSearch}
              onExternalSearchChange={setGlobalSearch}
              totalUnread={unreadTotal}
              onContinueInAgy={handleContinueInAgy}
              onNotify={notifyFeed}
            />
          )}
          {activeTab === "agy" && (
            <AgyConsoleView
              refreshSignal={agySignal}
              pendingContinue={pendingAgyContinue}
              onPendingContinueConsumed={handlePendingAgyContinueConsumed}
              onJobsChanged={handleTopicsChanged}
              onOpenOffice={openOfficeTab}
              onNotify={notifyAgy}
            />
          )}
          {activeTab === "office" && (
            <OfficeCommandCenterView
              refreshSignal={officeSignal}
              onPendingCountChange={setOfficePendingCount}
              onNotify={notifyOffice}
            />
          )}
          {activeTab === "automations" && (
            <AutomationsView
              refreshSignal={automationSignal}
              onNotify={notifyAutomations}
            />
          )}
          {activeTab === "usage" && <UsageView refreshSignal={agySignal} />}
          {activeTab === "artifacts" && (
            <ArtifactsView refreshSignal={artifactsSignal} onNotify={notifyArtifacts} />
          )}
          {activeTab === "settings" && (
            <SettingsView
              topics={summary?.topics ?? []}
              onTopicsChanged={handleTopicsChanged}
              refreshSignal={settingsSignal}
              section={settingsSection}
              onSectionChange={setSettingsSection}
              sidebarCountMode={sidebarCountMode}
              onSidebarCountModeChange={handleSidebarCountModeChange}
              onNotify={notifySettings}
            />
          )}
        </main>
      </div>

      {/* Android / Mobile Bottom Nav (Clean Light) */}
      <nav
        className={`fixed inset-x-0 bottom-0 z-30 border-t border-slate-200/80 bg-white/95 pb-[env(safe-area-inset-bottom)] backdrop-blur-md md:hidden ${
          keyboardOpen ? "hidden" : ""
        }`}
      >
        <div className="grid h-16 grid-cols-7">
          <button
            type="button"
            onClick={() => handleTabSelect("feed")}
            className={`flex flex-col items-center justify-center gap-0.5 text-[10px] transition ${
              activeTab === "feed" ? "font-semibold text-slate-900" : "font-medium text-slate-500"
            }`}
          >
            <span
              className={`relative flex h-7 w-11 items-center justify-center rounded-full transition ${
                activeTab === "feed" ? "bg-slate-900/[0.08] text-slate-900" : ""
              }`}
            >
              <Inbox className="h-5 w-5" />
              {unreadTotal > 0 && (
                <span className="absolute right-0 top-0 rounded-full bg-slate-900 px-1.5 font-mono text-[9px] font-bold leading-4 tabular-nums text-white">
                  {unreadTotal > 99 ? "99+" : unreadTotal}
                </span>
              )}
            </span>
            알림
          </button>
          <button
            type="button"
            onClick={() => handleTabSelect("agy")}
            className={`flex flex-col items-center justify-center gap-0.5 text-[10px] transition ${
              activeTab === "agy" ? "font-semibold text-slate-900" : "font-medium text-slate-500"
            }`}
          >
            <span
              className={`relative flex h-7 w-11 items-center justify-center rounded-full transition ${
                activeTab === "agy" ? "bg-slate-900/[0.08] text-slate-900" : ""
              }`}
            >
              <Terminal className="h-5 w-5" />
              {activeAgyJobs > 0 && (
                <span className="absolute right-0.5 top-0 rounded-full bg-sky-500 px-1.5 font-mono text-[9px] font-bold leading-4 tabular-nums text-white">
                  {activeAgyJobs}
                </span>
              )}
            </span>
            Agy
          </button>
          <button
            type="button"
            onClick={() => handleTabSelect("office")}
            className={`flex flex-col items-center justify-center gap-0.5 text-[10px] transition ${
              activeTab === "office" ? "font-semibold text-slate-900" : "font-medium text-slate-500"
            }`}
          >
            <span
              className={`relative flex h-7 w-11 items-center justify-center rounded-full transition ${
                activeTab === "office" ? "bg-slate-900/[0.08] text-slate-900" : ""
              }`}
            >
              <LayoutGrid className="h-5 w-5" />
              {officePendingCount > 0 && (
                <span className="absolute right-0.5 top-0 rounded-full bg-amber-500 px-1.5 font-mono text-[9px] font-bold leading-4 tabular-nums text-white">
                  {officePendingCount}
                </span>
              )}
            </span>
            오피스
          </button>
          <button
            type="button"
            onClick={() => handleTabSelect("automations")}
            className={`flex flex-col items-center justify-center gap-0.5 text-[10px] transition ${
              activeTab === "automations" ? "font-semibold text-slate-900" : "font-medium text-slate-500"
            }`}
          >
            <span
              className={`flex h-7 w-10 items-center justify-center rounded-full transition ${
                activeTab === "automations" ? "bg-slate-900/[0.08] text-slate-900" : ""
              }`}
            >
              <Zap className="h-5 w-5" />
            </span>
            자동화
          </button>
          <button
            type="button"
            onClick={() => handleTabSelect("usage")}
            className={`flex flex-col items-center justify-center gap-0.5 text-[10px] transition ${
              activeTab === "usage" ? "font-semibold text-slate-900" : "font-medium text-slate-500"
            }`}
          >
            <span
              className={`flex h-7 w-11 items-center justify-center rounded-full transition ${
                activeTab === "usage" ? "bg-slate-900/[0.08] text-slate-900" : ""
              }`}
            >
              <Gauge className="h-5 w-5" />
            </span>
            사용량
          </button>
          <button
            type="button"
            onClick={() => handleTabSelect("artifacts")}
            className={`flex flex-col items-center justify-center gap-0.5 text-[10px] transition ${
              activeTab === "artifacts"
                ? "font-semibold text-slate-900"
                : "font-medium text-slate-500"
            }`}
          >
            <span
              className={`flex h-7 w-11 items-center justify-center rounded-full transition ${
                activeTab === "artifacts" ? "bg-slate-900/[0.08] text-slate-900" : ""
              }`}
            >
              <FolderOpen className="h-5 w-5" />
            </span>
            파일
          </button>
          <button
            type="button"
            onClick={() => handleTabSelect("settings")}
            className={`flex flex-col items-center justify-center gap-0.5 text-[10px] transition ${
              activeTab === "settings"
                ? "font-semibold text-slate-900"
                : "font-medium text-slate-500"
            }`}
          >
            <span
              className={`flex h-7 w-11 items-center justify-center rounded-full transition ${
                activeTab === "settings" ? "bg-slate-900/[0.08] text-slate-900" : ""
              }`}
            >
              <Settings className="h-5 w-5" />
            </span>
            설정
          </button>
        </div>
      </nav>
    </div>
  );
}
