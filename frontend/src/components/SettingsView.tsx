import { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Bell,
  Check,
  CheckCircle2,
  Copy,
  Database,
  Download,
  Filter,
  Info,
  KeyRound,
  Loader2,
  Lock,
  Moon,
  Pencil,
  Plus,
  RefreshCw,
  Send,
  ShieldCheck,
  Smartphone,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import {
  ApiKeyItem,
  AuthLogItem,
  changePin,
  cleanupMessages,
  clearPushLogs,
  createRule,
  deleteRule,
  getPushLogs,
  listRules,
  MessageRule,
  MessageRuleAction,
  PushDeliveryLog,
  setRuleActive,
  createApiKey,
  CreatedApiKey,
  deleteApiKey,
  deleteTopic,
  getAuthLogs,
  getPushConfig,
  listApiKeys,
  PushConfig,
  PushVibrateMode,
  sendTestWebPush,
  TopicSummary,
  unsubscribePush,
  updateDnd,
  updatePushStyle,
  updateTopic,
} from "../lib/api";
import {
  getCurrentPushEndpoint,
  getNotificationPermission,
  getServiceWorkerStatus,
  isPushSupported,
  subscribeCurrentDevice,
  unsubscribeCurrentBrowserPush,
} from "../lib/push";
import { usePwaInstall } from "../lib/pwa";
import { confirmAction } from "../lib/confirm";
import {
  AlertBanner,
  Badge,
  Button,
  Card,
  CardHeader,
  EmptyState,
  Modal,
  SegmentedTabs,
  ToggleSwitch,
} from "./ui";

const TOPIC_COLOR_PRESETS = [
  "#171717",
  "#6366f1",
  "#2563eb",
  "#0ea5e9",
  "#10b981",
  "#f59e0b",
  "#ef4444",
  "#ec4899",
];

type SnippetLang = "curl" | "python" | "powershell";

export type SettingsSection = "general" | "security";
export type SidebarCountMode = "unread" | "total";

interface SettingsViewProps {
  topics: TopicSummary[];
  onTopicsChanged: () => void;
  refreshSignal: number;
  section: SettingsSection;
  onSectionChange: (next: SettingsSection) => void;
  sidebarCountMode: SidebarCountMode;
  onSidebarCountModeChange: (next: SidebarCountMode) => void;
  onNotify: (title: string, subtitle: string, variant?: "success" | "error") => void;
}

export function SettingsView({
  topics,
  onTopicsChanged,
  refreshSignal,
  section,
  onSectionChange,
  sidebarCountMode,
  onSidebarCountModeChange,
  onNotify,
}: SettingsViewProps) {
  const [initialLoading, setInitialLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pushConfig, setPushConfig] = useState<PushConfig | null>(null);
  const [currentEndpoint, setCurrentEndpoint] = useState<string | null>(null);
  const [notifPermission, setNotifPermission] = useState<NotificationPermission | "unsupported">(
    () => getNotificationPermission()
  );
  const [swStatus, setSwStatus] = useState<"active" | "registering" | "none" | "unsupported">(
    "none"
  );
  const [deviceLabel, setDeviceLabel] = useState("내 안드로이드 폰");
  const [pushMsg, setPushMsg] = useState<{ type: "ok" | "err"; text: string } | null>(null);
  const [pushBusy, setPushBusy] = useState(false);
  const [pushStep, setPushStep] = useState<string | null>(null);
  const [pushLogs, setPushLogs] = useState<PushDeliveryLog[]>([]);
  const [pushLogsBusy, setPushLogsBusy] = useState(false);

  const [dndEnabled, setDndEnabled] = useState(false);
  const [dndStart, setDndStart] = useState("23:00");
  const [dndEnd, setDndEnd] = useState("07:00");
  const [dndBypassHigh, setDndBypassHigh] = useState(true);
  const [dndSaving, setDndSaving] = useState(false);
  const [dndSaved, setDndSaved] = useState(false);
  const [vibrateMode, setVibrateMode] = useState<PushVibrateMode>("default");
  const [pushSilent, setPushSilent] = useState(false);
  const [pushPrivacy, setPushPrivacy] = useState(false);
  const [styleSaving, setStyleSaving] = useState(false);
  const [styleSaved, setStyleSaved] = useState(false);
  const dndTimerRef = useRef<number | null>(null);
  const dndRef = useRef({
    dnd_enabled: false,
    dnd_start: "23:00",
    dnd_end: "07:00",
    dnd_bypass_high: true,
  });
  const dndSaveSeqRef = useRef(0);

  const [keys, setKeys] = useState<ApiKeyItem[]>([]);
  const [keyName, setKeyName] = useState("");
  const [keyScopePush, setKeyScopePush] = useState(true);
  const [keyScopeWorker, setKeyScopeWorker] = useState(false);
  const [creatingKey, setCreatingKey] = useState(false);
  const [deletingKeyIds, setDeletingKeyIds] = useState<Set<number>>(() => new Set());
  const [deletingDeviceIds, setDeletingDeviceIds] = useState<Set<number>>(() => new Set());
  const [busyTopicIds, setBusyTopicIds] = useState<Set<number>>(() => new Set());
  const [deletedTopicIds, setDeletedTopicIds] = useState<Set<number>>(() => new Set());
  const [keyError, setKeyError] = useState<string | null>(null);
  const [createdKey, setCreatedKey] = useState<CreatedApiKey | null>(null);
  const [copiedKey, setCopiedKey] = useState(false);
  const [copiedSnippet, setCopiedSnippet] = useState<"curl" | "worker" | null>(null);
  const [snippetLang, setSnippetLang] = useState<SnippetLang>("curl");
  const [snippetTopic, setSnippetTopic] = useState("system");

  const [topicActionErr, setTopicActionErr] = useState<string | null>(null);
  const [topicOverrides, setTopicOverrides] = useState<Record<number, boolean>>({});
  const [editingTopic, setEditingTopic] = useState<TopicSummary | null>(null);
  const [editTopicName, setEditTopicName] = useState("");
  const [editTopicColor, setEditTopicColor] = useState("#6366f1");
  const [topicEditErr, setTopicEditErr] = useState<string | null>(null);
  const [savingTopicEdit, setSavingTopicEdit] = useState(false);
  const [cleaningUp, setCleaningUp] = useState(false);
  const [rules, setRules] = useState<MessageRule[]>([]);
  const [ruleKeyword, setRuleKeyword] = useState("");
  const [ruleTopic, setRuleTopic] = useState("");
  const [ruleAction, setRuleAction] = useState<MessageRuleAction>("mute_push");
  const [ruleSaving, setRuleSaving] = useState(false);
  const [busyRuleIds, setBusyRuleIds] = useState<Set<number>>(() => new Set());
  const [ruleError, setRuleError] = useState<string | null>(null);

  const deletingKeyIdsRef = useRef<Set<number>>(new Set());
  const deletingDeviceIdsRef = useRef<Set<number>>(new Set());
  const busyTopicIdsRef = useRef<Set<number>>(new Set());

  const [logs, setLogs] = useState<AuthLogItem[]>([]);
  const [currentPin, setCurrentPin] = useState("");
  const [newPin, setNewPin] = useState("");
  const [confirmPin, setConfirmPin] = useState("");
  const [pinMsg, setPinMsg] = useState<{ type: "ok" | "err"; text: string } | null>(null);
  const [pinSaving, setPinSaving] = useState(false);

  const updateSetState = useCallback(
    <K extends number>(
      ref: { current: Set<K> },
      setter: (next: Set<K>) => void,
      id: K,
      active: boolean
    ) => {
      const next = new Set(ref.current);
      if (active) next.add(id);
      else next.delete(id);
      ref.current = next;
      setter(next);
    },
    []
  );

  useEffect(() => {
    setTopicOverrides({});
    setDeletedTopicIds(new Set());
  }, [topics]);

  const loadSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
      if (dndTimerRef.current) {
        window.clearTimeout(dndTimerRef.current);
      }
    };
  }, []);

  const loadAll = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoadError(null);
    try {
      const [pCfg, keyRes, logRes, ep, sw, ruleRes, pushLogRes] = await Promise.all([
        getPushConfig(),
        listApiKeys(),
        getAuthLogs(25),
        getCurrentPushEndpoint(),
        getServiceWorkerStatus(),
        listRules().catch(() => ({ items: [] as MessageRule[] })),
        getPushLogs(20).catch(() => ({ items: [] as PushDeliveryLog[] })),
      ]);
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setRules(Array.isArray(ruleRes.items) ? ruleRes.items : []);
      setPushLogs(Array.isArray(pushLogRes.items) ? pushLogRes.items : []);
      setPushConfig(pCfg);
      dndRef.current = {
        dnd_enabled: pCfg.dnd_enabled,
        dnd_start: pCfg.dnd_start,
        dnd_end: pCfg.dnd_end,
        dnd_bypass_high: pCfg.dnd_bypass_high,
      };
      setDndEnabled(pCfg.dnd_enabled);
      setDndStart(pCfg.dnd_start);
      setDndEnd(pCfg.dnd_end);
      setDndBypassHigh(pCfg.dnd_bypass_high);
      setVibrateMode(pCfg.vibrate_mode ?? "default");
      setPushSilent(Boolean(pCfg.silent));
      setPushPrivacy(Boolean(pCfg.privacy_mode));
      setKeys(Array.isArray(keyRes.items) ? keyRes.items : []);
      setLogs(Array.isArray(logRes.items) ? logRes.items : []);
      setCurrentEndpoint(ep);
      setSwStatus(sw);
      setNotifPermission(getNotificationPermission());
    } catch (err) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setLoadError(err instanceof Error ? err.message : "설정 정보를 불러오지 못했습니다.");
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) {
        setInitialLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll, refreshSignal]);

  useEffect(() => {
    let active = true;
    const syncPushEnv = () => {
      if (document.visibilityState !== "visible") return;
      setNotifPermission(getNotificationPermission());
      void getServiceWorkerStatus().then((st) => {
        if (active) setSwStatus(st);
      });
      void getCurrentPushEndpoint().then((ep) => {
        if (active) setCurrentEndpoint(ep);
      });
    };
    document.addEventListener("visibilitychange", syncPushEnv);
    return () => {
      active = false;
      document.removeEventListener("visibilitychange", syncPushEnv);
    };
  }, []);

  const handleEnablePush = async () => {
    if (pushBusy) return;
    setPushBusy(true);
    setPushStep("설정 불러오는 중...");
    setPushMsg(null);
    try {
      const cfg = pushConfig ?? (await getPushConfig());
      if (!pushConfig) setPushConfig(cfg);
      const ep = await subscribeCurrentDevice(cfg.vapid_public_key, deviceLabel, setPushStep);
      setCurrentEndpoint(ep);
      setNotifPermission(getNotificationPermission());
      setSwStatus(await getServiceWorkerStatus());
      const okMsg = "이 기기의 푸시 알림이 활성화되었습니다!";
      setPushMsg({ type: "ok", text: okMsg });
      onNotify("푸시 알림 연결됨", `${deviceLabel.trim() || "이 기기"} 알림이 등록되었습니다.`);
      void loadAll();
    } catch (err) {
      setNotifPermission(getNotificationPermission());
      setSwStatus(await getServiceWorkerStatus());
      const errText = err instanceof Error ? err.message : "푸시 알림 구독에 실패했습니다.";
      setPushMsg({
        type: "err",
        text: errText,
      });
      onNotify("푸시 알림 등록 실패", errText, "error");
    } finally {
      setPushBusy(false);
      setPushStep(null);
    }
  };

  const handleDisableCurrentPush = async () => {
    if (pushBusy) return;
    const ok = await confirmAction({
      title: "푸시 알림 해제",
      message: "이 기기의 브라우저 푸시 알림 구독을 해제할까요?",
      confirmLabel: "해제",
    });
    if (!ok) return;
    setPushBusy(true);
    setPushMsg(null);
    try {
      const currentSub = pushConfig?.subscriptions.find((s) => s.endpoint === currentEndpoint);
      await unsubscribeCurrentBrowserPush();
      if (currentSub) {
        await unsubscribePush(currentSub.id);
      }
      setCurrentEndpoint(null);
      setPushMsg({ type: "ok", text: "이 기기의 푸시 알림 수신이 꺼졌습니다." });
      onNotify("이 기기 알림 꺼짐", "브라우저와 서버에서 알림 구독을 해제했습니다.");
      void loadAll();
    } catch (err) {
      setPushMsg({
        type: "err",
        text: err instanceof Error ? err.message : "이 기기 알림 해제에 실패했습니다.",
      });
    } finally {
      setPushBusy(false);
    }
  };

  const handleRefreshPushLogs = async () => {
    if (pushLogsBusy) return;
    setPushLogsBusy(true);
    try {
      const res = await getPushLogs(20);
      setPushLogs(res.items);
    } catch (err) {
      onNotify(
        "전송 로그 조회 실패",
        err instanceof Error ? err.message : "로그를 불러오지 못했습니다.",
        "error"
      );
    } finally {
      setPushLogsBusy(false);
    }
  };

  const handleClearPushLogs = async () => {
    if (pushLogsBusy || pushLogs.length === 0) return;
    const ok = await confirmAction({
      title: "전송 로그 비우기",
      message: "푸시 전송 로그를 모두 비울까요?",
      confirmLabel: "비우기",
    });
    if (!ok) return;
    setPushLogsBusy(true);
    try {
      await clearPushLogs();
      setPushLogs([]);
      onNotify("전송 로그 비움", "푸시 전송 로그를 삭제했습니다.");
    } catch (err) {
      onNotify(
        "로그 삭제 실패",
        err instanceof Error ? err.message : "로그를 삭제하지 못했습니다.",
        "error"
      );
    } finally {
      setPushLogsBusy(false);
    }
  };

  const handleTestPush = async () => {
    if (pushBusy) return;
    setPushBusy(true);
    setPushMsg(null);
    try {
      const res = await sendTestWebPush();
      if (res.skipped_dnd) {
        const msgText = "현재 방해금지 시간이라 테스트 알림이 건너뛰어졌습니다.";
        setPushMsg({ type: "ok", text: msgText });
        onNotify("방해금지 시간 안내", msgText);
      } else if (res.sent === 0 && (res.failed ?? 0) > 0) {
        const detail = res.errors?.[0] ? ` (${res.errors[0]})` : "";
        const errText = `테스트 알림 발송에 실패했습니다 (실패: ${res.failed}대, 만료 정리: ${res.removed}대)${detail}`;
        setPushMsg({ type: "err", text: errText });
        onNotify("테스트 알림 발송 실패", errText, "error");
      } else if (res.sent === 0) {
        const warnText =
          "등록된 기기가 없어 발송되지 않았습니다. 먼저 [이 기기 알림 켜기]를 눌러 기기를 등록하세요.";
        setPushMsg({ type: "err", text: warnText });
      } else {
        const failPart = (res.failed ?? 0) > 0 ? `, 실패: ${res.failed}대` : "";
        const summaryText = `테스트 알림 발송 완료 (전송: ${res.sent}대${failPart}, 만료 정리: ${res.removed}대)`;
        setPushMsg({ type: "ok", text: summaryText });
        onNotify("테스트 알림 발송됨", summaryText);
      }
      void loadAll();
    } catch (err) {
      setPushMsg({
        type: "err",
        text: err instanceof Error ? err.message : "테스트 알림 발송 실패",
      });
    } finally {
      setPushBusy(false);
    }
  };

  const handleUnsubscribeDevice = async (subId: number, label: string, endpoint: string) => {
    if (deletingDeviceIdsRef.current.has(subId)) return;
    const ok = await confirmAction({
      title: "기기 구독 해제",
      message: `"${label}" 기기의 푸시 알림 구독을 해제할까요?`,
      confirmLabel: "해제",
    });
    if (!ok) return;
    updateSetState(deletingDeviceIdsRef, setDeletingDeviceIds, subId, true);
    setPushMsg(null);
    const prevConfig = pushConfig;
    const prevEndpoint = currentEndpoint;
    setPushConfig((prev) =>
      prev
        ? {
            ...prev,
            subscriptions: prev.subscriptions.filter((sub) => sub.id !== subId),
          }
        : prev
    );
    try {
      if (currentEndpoint && endpoint === currentEndpoint) {
        await unsubscribeCurrentBrowserPush();
        setCurrentEndpoint(null);
      }
      await unsubscribePush(subId);
      void loadAll();
      onNotify("기기 알림 해제됨", `${label} 기기의 구독이 해제되었습니다.`);
    } catch (err) {
      setPushConfig(prevConfig);
      setCurrentEndpoint(prevEndpoint);
      const msg = err instanceof Error ? err.message : "기기 해제에 실패했습니다.";
      setPushMsg({ type: "err", text: msg });
      onNotify("기기 해제 실패", msg, "error");
    } finally {
      updateSetState(deletingDeviceIdsRef, setDeletingDeviceIds, subId, false);
    }
  };

  const persistDnd = async (next: {
    dnd_enabled: boolean;
    dnd_start: string;
    dnd_end: string;
    dnd_bypass_high: boolean;
  }) => {
    if (dndTimerRef.current) {
      window.clearTimeout(dndTimerRef.current);
      dndTimerRef.current = null;
    }
    const prev = { ...dndRef.current };
    dndRef.current = { ...next };
    const seq = ++dndSaveSeqRef.current;

    setDndEnabled(next.dnd_enabled);
    setDndStart(next.dnd_start);
    setDndEnd(next.dnd_end);
    setDndBypassHigh(next.dnd_bypass_high);
    setDndSaving(true);
    setPushMsg(null);
    try {
      await updateDnd(next);
      if (seq === dndSaveSeqRef.current) {
        setDndSaved(true);
        window.setTimeout(() => setDndSaved(false), 1800);
      }
    } catch (err) {
      if (seq === dndSaveSeqRef.current) {
        dndRef.current = prev;
        setDndEnabled(prev.dnd_enabled);
        setDndStart(prev.dnd_start);
        setDndEnd(prev.dnd_end);
        setDndBypassHigh(prev.dnd_bypass_high);
      }
      const msg = err instanceof Error ? err.message : "방해금지 설정 저장에 실패했습니다.";
      setPushMsg({ type: "err", text: msg });
      onNotify("방해금지 저장 실패", msg, "error");
    } finally {
      if (seq === dndSaveSeqRef.current) {
        setDndSaving(false);
      }
    }
  };

  const scheduleDndTimeSave = (nextStart: string, nextEnd: string) => {
    setDndStart(nextStart);
    setDndEnd(nextEnd);
    dndRef.current = {
      ...dndRef.current,
      dnd_start: nextStart,
      dnd_end: nextEnd,
    };
    if (dndTimerRef.current) {
      window.clearTimeout(dndTimerRef.current);
    }
    dndTimerRef.current = window.setTimeout(() => {
      void persistDnd({ ...dndRef.current });
    }, 400);
  };

  const handleCreateKey = async (e: FormEvent) => {
    e.preventDefault();
    if (creatingKey) return;
    setKeyError(null);
    if (!keyName.trim()) return;
    const scopes: string[] = [];
    if (keyScopePush) scopes.push("push:write");
    if (keyScopeWorker) scopes.push("agy:worker");
    if (scopes.length === 0) {
      setKeyError("권한(push:write 또는 agy:worker)을 하나 이상 선택해 주세요.");
      return;
    }

    setCreatingKey(true);
    try {
      const created = await createApiKey(keyName.trim(), scopes);
      setCreatedKey(created);
      setKeyName("");
      onNotify("API 키 발급 완료", `${created.name} 키가 생성되었습니다.`);
      void loadAll();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "API 키 발급에 실패했습니다.";
      setKeyError(msg);
      onNotify("API 키 발급 실패", msg, "error");
    } finally {
      setCreatingKey(false);
    }
  };

  const handleDeleteKey = async (keyId: number, name: string) => {
    if (deletingKeyIdsRef.current.has(keyId)) return;
    const ok = await confirmAction({
      title: "API 키 영구 폐기",
      message: `API 키 "${name}"을(를) 영구 폐기할까요?`,
      confirmLabel: "폐기",
    });
    if (!ok) return;
    updateSetState(deletingKeyIdsRef, setDeletingKeyIds, keyId, true);
    setKeyError(null);
    const prevKeys = keys;
    setKeys((prev) => prev.filter((k) => k.id !== keyId));
    try {
      await deleteApiKey(keyId);
      onNotify("API 키 폐기됨", `${name} 키가 영구 폐기되었습니다.`);
      void loadAll();
    } catch (err) {
      setKeys(prevKeys);
      const msg = err instanceof Error ? err.message : "API 키 폐기에 실패했습니다.";
      setKeyError(msg);
      onNotify("API 키 폐기 실패", msg, "error");
    } finally {
      updateSetState(deletingKeyIdsRef, setDeletingKeyIds, keyId, false);
    }
  };

  const handleCopyKey = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(true);
      onNotify("API 키 복사 완료", "발급된 키가 클립보드에 복사되었습니다.");
      window.setTimeout(() => setCopiedKey(false), 1600);
    } catch {
      setKeyError("클립보드 복사에 실패했습니다. 직접 선택해 복사해 주세요.");
    }
  };

  const handleCopySnippet = async (kind: "curl" | "worker", value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedSnippet(kind);
      onNotify(
        kind === "worker" ? ".env.agy 설정 복사 완료" : "푸시 예제 복사 완료",
        "클립보드에 복사되었습니다."
      );
      window.setTimeout(() => setCopiedSnippet(null), 1600);
    } catch {
      setKeyError("클립보드 복사에 실패했습니다. 직접 선택해 복사해 주세요.");
    }
  };

  const handleToggleTopicNotify = async (t: TopicSummary) => {
    if (busyTopicIdsRef.current.has(t.id)) return;
    updateSetState(busyTopicIdsRef, setBusyTopicIds, t.id, true);
    setTopicActionErr(null);
    const current = topicOverrides[t.id] ?? t.notify_enabled;
    const next = !current;
    setTopicOverrides((prev) => ({ ...prev, [t.id]: next }));
    try {
      await updateTopic(t.id, { notify_enabled: next });
      onTopicsChanged();
      onNotify(next ? "토픽 알림 켜짐" : "토픽 알림 꺼짐", t.name);
    } catch (err) {
      setTopicOverrides((prev) => {
        const copy = { ...prev };
        delete copy[t.id];
        return copy;
      });
      const msg = err instanceof Error ? err.message : "토픽 알림 변경에 실패했습니다.";
      setTopicActionErr(msg);
      onNotify("토픽 알림 변경 실패", msg, "error");
    } finally {
      updateSetState(busyTopicIdsRef, setBusyTopicIds, t.id, false);
    }
  };

  const handleDeleteTopic = async (t: TopicSummary) => {
    if (busyTopicIdsRef.current.has(t.id)) return;
    const ok = await confirmAction({
      title: "토픽 삭제",
      message: `토픽 "${t.name}"과 포함된 모든 메시지를 삭제할까요?`,
      confirmLabel: "삭제",
    });
    if (!ok) return;
    updateSetState(busyTopicIdsRef, setBusyTopicIds, t.id, true);
    setTopicActionErr(null);
    setDeletedTopicIds((prev) => {
      const next = new Set(prev);
      next.add(t.id);
      return next;
    });
    try {
      await deleteTopic(t.id);
      onTopicsChanged();
      onNotify("토픽 삭제됨", `${t.name} 토픽이 삭제되었습니다.`);
    } catch (err) {
      setDeletedTopicIds((prev) => {
        const next = new Set(prev);
        next.delete(t.id);
        return next;
      });
      const msg = err instanceof Error ? err.message : "토픽 삭제에 실패했습니다.";
      setTopicActionErr(msg);
      onNotify("토픽 삭제 실패", msg, "error");
    } finally {
      updateSetState(busyTopicIdsRef, setBusyTopicIds, t.id, false);
    }
  };

  const handleOpenTopicEdit = (topic: TopicSummary) => {
    setEditingTopic(topic);
    setEditTopicName(topic.name);
    setEditTopicColor(topic.color || "#6366f1");
    setTopicEditErr(null);
    setTopicActionErr(null);
  };

  const handleSaveTopicEdit = async (e: FormEvent) => {
    e.preventDefault();
    if (!editingTopic || savingTopicEdit) return;
    const cleanName = editTopicName.trim();
    if (!cleanName) return;
    setSavingTopicEdit(true);
    setTopicEditErr(null);
    setTopicActionErr(null);
    try {
      await updateTopic(editingTopic.id, {
        name: cleanName,
        color: editTopicColor,
      });
      onTopicsChanged();
      onNotify("토픽 수정됨", `${cleanName} 설정이 저장되었습니다.`);
      setEditingTopic(null);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "토픽 수정에 실패했습니다.";
      setTopicEditErr(msg);
      onNotify("토픽 수정 실패", msg, "error");
    } finally {
      setSavingTopicEdit(false);
    }
  };

  const handleCreateRule = async (e: FormEvent) => {
    e.preventDefault();
    if (ruleSaving) return;
    const keyword = ruleKeyword.trim();
    if (!keyword) {
      setRuleError("키워드를 입력해 주세요.");
      return;
    }
    setRuleSaving(true);
    setRuleError(null);
    try {
      const created = await createRule({
        keyword,
        topic_slug: ruleTopic,
        action: ruleAction,
      });
      setRules((prev) => [created, ...prev]);
      setRuleKeyword("");
      onNotify("자동 규칙 추가됨", `"${created.keyword}" 조건이 적용됩니다.`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "규칙을 추가하지 못했습니다.";
      setRuleError(msg);
      onNotify("규칙 추가 실패", msg, "error");
    } finally {
      setRuleSaving(false);
    }
  };

  const setRuleBusy = (id: number, busy: boolean) => {
    setBusyRuleIds((prev) => {
      const next = new Set(prev);
      if (busy) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const handleToggleRule = async (rule: MessageRule) => {
    if (busyRuleIds.has(rule.id)) return;
    setRuleBusy(rule.id, true);
    setRuleError(null);
    const next = !rule.is_active;
    setRules((prev) => prev.map((r) => (r.id === rule.id ? { ...r, is_active: next } : r)));
    try {
      const updated = await setRuleActive(rule.id, next);
      setRules((prev) => prev.map((r) => (r.id === rule.id ? updated : r)));
    } catch (err) {
      setRules((prev) => prev.map((r) => (r.id === rule.id ? rule : r)));
      const msg = err instanceof Error ? err.message : "규칙 상태를 변경하지 못했습니다.";
      setRuleError(msg);
      onNotify("규칙 변경 실패", msg, "error");
    } finally {
      setRuleBusy(rule.id, false);
    }
  };

  const handleDeleteRule = async (rule: MessageRule) => {
    if (busyRuleIds.has(rule.id)) return;
    const ok = await confirmAction({
      title: "자동 규칙 삭제",
      message: `"${rule.keyword}" 규칙을 삭제할까요?`,
      confirmLabel: "삭제",
    });
    if (!ok) return;
    setRuleBusy(rule.id, true);
    setRuleError(null);
    const prevRules = rules;
    setRules((prev) => prev.filter((r) => r.id !== rule.id));
    try {
      await deleteRule(rule.id);
      onNotify("규칙 삭제됨", rule.keyword);
    } catch (err) {
      setRules(prevRules);
      const msg = err instanceof Error ? err.message : "규칙을 삭제하지 못했습니다.";
      setRuleError(msg);
      onNotify("규칙 삭제 실패", msg, "error");
    } finally {
      setRuleBusy(rule.id, false);
    }
  };

  const previewVibration = (mode: PushVibrateMode) => {
    try {
      if (typeof navigator === "undefined" || typeof navigator.vibrate !== "function") return;
      if (mode === "short") navigator.vibrate([100]);
      else if (mode === "strong") navigator.vibrate([220, 100, 220, 100, 280]);
      else if (mode === "default" || mode === "high_only") navigator.vibrate([140, 80, 140]);
    } catch {
      // Ignore unsupported vibrate
    }
  };

  const persistPushStyle = async (next: {
    vibrate_mode: PushVibrateMode;
    silent: boolean;
    privacy_mode: boolean;
  }) => {
    const prev = { vibrate_mode: vibrateMode, silent: pushSilent, privacy_mode: pushPrivacy };
    setVibrateMode(next.vibrate_mode);
    setPushSilent(next.silent);
    setPushPrivacy(next.privacy_mode);
    setStyleSaving(true);
    setStyleSaved(false);
    try {
      await updatePushStyle(next);
      setStyleSaved(true);
      window.setTimeout(() => setStyleSaved(false), 1800);
    } catch (err) {
      setVibrateMode(prev.vibrate_mode);
      setPushSilent(prev.silent);
      setPushPrivacy(prev.privacy_mode);
      onNotify(
        "알림 스타일 저장 실패",
        err instanceof Error ? err.message : "설정을 저장하지 못했습니다.",
        "error"
      );
    } finally {
      setStyleSaving(false);
    }
  };

  const handleCleanupOldMessages = async () => {
    if (cleaningUp) return;
    const ok = await confirmAction({
      title: "오래된 알림 정리",
      message:
        "30일 이상 지난 읽은·보관 알림을 정리할까요?\n(고정된 알림과 안 읽은 알림은 유지됩니다.)",
      confirmLabel: "정리",
    });
    if (!ok) return;
    setCleaningUp(true);
    try {
      const res = await cleanupMessages(30, false);
      onTopicsChanged();
      onNotify(
        "저장소 정리 완료",
        res.deleted > 0
          ? `30일 지난 읽은 알림 ${res.deleted}건을 삭제했습니다.`
          : "정리할 오래된 알림이 없습니다."
      );
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "오래된 알림 정리에 실패했습니다.");
    } finally {
      setCleaningUp(false);
    }
  };

  const vibrateError = () => {
    try {
      if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
        navigator.vibrate([60, 40, 60]);
      }
    } catch {
      // 진동 API 미지원 또는 권한 차단 환경에서는 무시
    }
  };

  const handleChangePin = async (e: FormEvent) => {
    e.preventDefault();
    if (pinSaving) return;
    setPinMsg(null);
    if (newPin !== confirmPin) {
      vibrateError();
      setPinMsg({ type: "err", text: "새 PIN 확인이 일치하지 않습니다." });
      return;
    }
    setPinSaving(true);
    try {
      const res = await changePin(currentPin, newPin);
      setCurrentPin("");
      setNewPin("");
      setConfirmPin("");
      setPinMsg({ type: "ok", text: res.message });
    } catch (err) {
      vibrateError();
      setPinMsg({
        type: "err",
        text: err instanceof Error ? err.message : "PIN 변경에 실패했습니다.",
      });
    } finally {
      setPinSaving(false);
    }
  };

  const origin = typeof window !== "undefined" ? window.location.origin : "https://your-domain";
  const { isStandalone, canInstall, isIos, promptInstall } = usePwaInstall();
  const pushSupported = isPushSupported();
  const isCurrentDeviceRegistered = Boolean(
    currentEndpoint && pushConfig?.subscriptions.some((sub) => sub.endpoint === currentEndpoint)
  );
  const canCreateKey = Boolean(keyName.trim() && (keyScopePush || keyScopeWorker));
  const pinLengthValid = newPin.length >= 6 && newPin.length <= 12;
  const pinMismatch = confirmPin.length > 0 && newPin !== confirmPin;
  const pinMatched = pinLengthValid && confirmPin === newPin;
  const canSubmitPin = Boolean(currentPin.length > 0 && pinMatched && !pinSaving);

  return (
    <div className="space-y-4 md:space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="hidden md:block">
          <h1 className="ui-page-title">{section === "security" ? "보안" : "설정"}</h1>
          <p className="mt-1 text-xs text-slate-500">
            {section === "security"
              ? "API 키 발급·폐기, PIN 변경 및 최근 인증 감사 이력을 관리합니다."
              : "웹 푸시 알림, 방해금지 규칙, 토픽별 알림 및 저장소를 관리합니다."}
          </p>
        </div>

        <div className="md:hidden">
          <SegmentedTabs
            value={section}
            onChange={onSectionChange}
            options={[
              { value: "general", label: "설정" },
              { value: "security", label: "보안" },
            ]}
          />
        </div>
      </div>

      {loadError && (
        <AlertBanner
          tone="error"
          message={loadError}
          onRetry={() => void loadAll()}
          onDismiss={() => setLoadError(null)}
        />
      )}

      {section === "general" ? (
        <div className="grid items-start gap-4 md:gap-6 lg:grid-cols-2">
          <div className="min-w-0 space-y-4 md:space-y-6">
          {/* 1. Android / Web Push Notifications & DND */}
          <Card as="section" padded className="min-w-0">
          <CardHeader
            bordered={false}
            icon={<Smartphone className="h-4 w-4" />}
            title="안드로이드 / 웹 푸시 알림"
            action={
              !pushSupported ? (
                <Badge tone="warning" shape="pill">미지원</Badge>
              ) : notifPermission === "denied" ? (
                <Badge tone="danger" shape="pill">권한 차단됨</Badge>
              ) : isCurrentDeviceRegistered ? (
                <Badge tone="success" shape="pill" dot>연결됨</Badge>
              ) : (
                <Badge tone="neutral" shape="pill" dot>미연결</Badge>
              )
            }
          />

          {!isStandalone && (
            <div className="mb-3.5 flex flex-wrap items-center justify-between gap-2 rounded-control border border-slate-200/80 bg-slate-50/75 px-3.5 py-2.5 text-xs">
              <div className="min-w-0">
                <p className="font-semibold text-slate-800">홈 화면 앱 설치 (PWA)</p>
                <p className="mt-0.5 text-caption text-slate-500">
                  {canInstall
                    ? "브라우저 설치 프롬프트를 바로 열 수 있습니다."
                    : isIos
                    ? "Safari 하단 공유(↑) → [홈 화면에 추가]를 선택하세요."
                    : "Chrome 메뉴(⋮) → [앱 설치 / 홈 화면에 추가] (HTTPS 필수)"}
                </p>
              </div>
              {canInstall ? (
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() =>
                    void promptInstall().then((outcome) => {
                      if (outcome === "accepted") {
                        onNotify("PWA 앱 설치됨", "홈 화면에서 Agy Hub를 앱처럼 실행할 수 있습니다.");
                      }
                    })
                  }
                  className="shrink-0 px-3"
                >
                  <Download className="h-3.5 w-3.5" /> 앱 설치 (PWA)
                </Button>
              ) : null}
            </div>
          )}

          <div className="mb-3 flex flex-wrap items-center gap-1.5">
            <Badge
              tone={
                swStatus === "active"
                  ? "success"
                  : swStatus === "unsupported"
                  ? "warning"
                  : "neutral"
              }
            >
              서비스 워커:{" "}
              {swStatus === "active"
                ? "활성"
                : swStatus === "registering"
                ? "등록 중"
                : swStatus === "unsupported"
                ? "미지원"
                : "미등록"}
            </Badge>
            <Badge
              tone={
                notifPermission === "granted"
                  ? "success"
                  : notifPermission === "denied"
                  ? "danger"
                  : "neutral"
              }
            >
              브라우저 권한:{" "}
              {notifPermission === "granted"
                ? "허용"
                : notifPermission === "denied"
                ? "차단"
                : notifPermission === "unsupported"
                ? "미지원"
                : "미요청"}
            </Badge>
            <Badge tone={isCurrentDeviceRegistered ? "success" : "neutral"}>
              서버 구독: {isCurrentDeviceRegistered ? "등록됨" : "미등록"}
            </Badge>
          </div>

          {!pushSupported ? (
            <p className="rounded-control border border-amber-200 bg-amber-50 p-3 text-xs leading-relaxed text-amber-800">
              이 브라우저는 Web Push를 지원하지 않거나 HTTPS가 아닙니다. Android Chrome에서 HTTPS 도메인으로 접속해 주세요.
            </p>
          ) : (
            <div className="space-y-2.5">
              {notifPermission === "denied" && (
                <div className="flex items-start gap-2 rounded-control border border-rose-200 bg-rose-50 p-3 text-xs leading-relaxed text-rose-700">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" />
                  <div>
                    <p className="font-semibold">브라우저 알림 권한이 차단되어 있습니다</p>
                    <p className="mt-0.5 text-caption text-rose-600">
                      주소창 왼쪽 아이콘 → [권한] → [알림 허용]으로 변경한 뒤 페이지를 새로고침하세요.
                    </p>
                  </div>
                </div>
              )}
              <input
                type="text"
                disabled={pushBusy}
                value={deviceLabel}
                onChange={(e) => setDeviceLabel(e.target.value)}
                placeholder="기기 별칭 (예: 갤럭시 S24)"
                className="ui-input h-10 w-full px-3.5 text-[16px] sm:text-sm"
              />
              <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
                <Button
                  variant="primary"
                  loading={pushBusy}
                  onClick={() => void handleEnablePush()}
                  className="col-span-2 px-4 sm:flex-1"
                >
                  {!pushBusy && <Bell className="h-3.5 w-3.5" />}
                  {pushBusy
                    ? pushStep || "연결 중..."
                    : isCurrentDeviceRegistered
                    ? "기기 정보 갱신"
                    : "이 기기 알림 켜기"}
                </Button>
                {isCurrentDeviceRegistered && (
                  <Button
                    variant="danger"
                    disabled={pushBusy}
                    onClick={() => void handleDisableCurrentPush()}
                  >
                    이 기기 끄기
                  </Button>
                )}
                <Button
                  variant="secondary"
                  disabled={pushBusy}
                  onClick={() => void handleTestPush()}
                  className={`px-4 ${!isCurrentDeviceRegistered ? "col-span-2 sm:col-span-1" : ""}`}
                >
                  <Send className="h-3.5 w-3.5" /> 테스트 알림
                </Button>
              </div>
            </div>
          )}

          {pushMsg && (
            <AlertBanner
              tone={pushMsg.type === "ok" ? "success" : "error"}
              message={pushMsg.text}
              onDismiss={() => setPushMsg(null)}
              className="mt-3"
            />
          )}

          <div className="mt-4">
            {initialLoading ? (
              <div className="animate-pulse space-y-2 rounded-control border border-slate-200/80 p-3.5">
                <div className="h-3.5 w-1/3 rounded bg-slate-200/80" />
                <div className="h-3 w-3/4 rounded bg-slate-100" />
              </div>
            ) : pushConfig && pushConfig.subscriptions.length > 0 ? (
              <div className="overflow-hidden rounded-control border border-slate-200/80">
                <div className="border-b border-slate-100 bg-slate-50/80 px-3.5 py-2 text-caption font-semibold tabular-nums text-slate-500">
                  등록된 기기 ({pushConfig.subscriptions.length})
                </div>
                <div className="divide-y divide-slate-100">
                  {pushConfig.subscriptions.map((sub) => (
                    <div
                      key={sub.id}
                      className="flex items-center justify-between gap-2 bg-surface px-3.5 py-2.5 text-xs"
                    >
                      <div className="min-w-0">
                        <p className="flex min-w-0 items-center gap-2 font-medium text-slate-900">
                          <span className="truncate">{sub.device_label}</span>
                          {currentEndpoint === sub.endpoint && (
                            <span className="shrink-0 text-2xs font-semibold text-emerald-600">
                              현재 기기
                            </span>
                          )}
                        </p>
                        <p className="truncate font-mono text-2xs text-slate-400">
                          {sub.endpoint_preview}
                        </p>
                        <p className="mt-0.5 font-mono text-2xs tabular-nums text-slate-500">
                          마지막 수신: {sub.last_used_at ? sub.last_used_at.replace("T", " ") : "기록 없음"}
                        </p>
                      </div>
                      <button
                        type="button"
                        disabled={deletingDeviceIds.has(sub.id)}
                        onClick={() =>
                          void handleUnsubscribeDevice(sub.id, sub.device_label, sub.endpoint)
                        }
                        className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-slate-400 transition hover:bg-rose-50 hover:text-rose-600 disabled:cursor-not-allowed disabled:opacity-45"
                        title="기기 해제"
                      >
                        {deletingDeviceIds.has(sub.id) ? (
                          <Loader2 className="h-4 w-4 animate-spin" />
                        ) : (
                          <Trash2 className="h-4 w-4" />
                        )}
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <EmptyState
                compact
                icon={<Smartphone className="h-5 w-5" />}
                title="등록된 알림 기기가 없습니다"
                description="상단 [이 기기 알림 켜기] 버튼으로 안드로이드 푸시를 연결하세요."
              />
            )}
          </div>

          {/* Push Style (Vibration, Silent, Privacy) */}
          <div className="mt-5 border-t border-slate-100 pt-5">
            <div className="mb-3 flex items-center justify-between gap-3">
              <div>
                <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
                  <Bell className="h-4 w-4 text-slate-600" />
                  <span>진동 · 알림 스타일</span>
                </div>
                <p className="mt-0.5 text-caption text-slate-400">변경 시 자동 저장</p>
              </div>
              {styleSaving ? (
                <span className="text-caption text-slate-400">저장 중...</span>
              ) : styleSaved ? (
                <span className="inline-flex items-center gap-0.5 text-caption font-medium text-emerald-600">
                  <Check className="h-3 w-3" /> 자동 저장됨
                </span>
              ) : null}
            </div>

            <div className="space-y-3 rounded-control border border-slate-200/80 bg-slate-50/70 p-3.5">
              <div>
                <p className="mb-2 text-xs font-medium text-slate-700">진동 패턴 (Android)</p>
                <div className="grid grid-cols-3 gap-1.5 sm:grid-cols-5">
                  {(
                    [
                      { value: "default", label: "기본 (2회)" },
                      { value: "short", label: "짧게 1회" },
                      { value: "strong", label: "강하게" },
                      { value: "high_only", label: "긴급만" },
                      { value: "off", label: "진동 끄기" },
                    ] as const
                  ).map((opt) => {
                    const active = vibrateMode === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        disabled={styleSaving || pushSilent}
                        onClick={() => {
                          previewVibration(opt.value);
                          void persistPushStyle({
                            vibrate_mode: opt.value,
                            silent: pushSilent,
                            privacy_mode: pushPrivacy,
                          });
                        }}
                        className={`h-9 rounded-lg border px-2 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-45 ${
                          active
                            ? "border-slate-900 bg-slate-900 font-semibold text-white shadow-sm"
                            : "border-slate-200 bg-white text-slate-700 hover:bg-slate-100"
                        }`}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="flex items-center justify-between gap-3 border-t border-slate-200/70 pt-2.5">
                <div className="min-w-0">
                  <p className="text-xs font-medium text-slate-800">무음 알림</p>
                  <p className="text-2xs text-slate-500">소리·진동 없이 알림창에만 조용히 표시</p>
                </div>
                <ToggleSwitch
                  checked={pushSilent}
                  disabled={styleSaving}
                  onChange={(next) =>
                    void persistPushStyle({
                      vibrate_mode: vibrateMode,
                      silent: next,
                      privacy_mode: pushPrivacy,
                    })
                  }
                  label="무음 알림"
                />
              </div>

              <div className="flex items-center justify-between gap-3 border-t border-slate-200/70 pt-2.5">
                <div className="min-w-0">
                  <p className="text-xs font-medium text-slate-800">프라이버시 모드</p>
                  <p className="text-2xs text-slate-500">잠금화면·알림창에 본문 미리보기 숨김</p>
                </div>
                <ToggleSwitch
                  checked={pushPrivacy}
                  disabled={styleSaving}
                  onChange={(next) =>
                    void persistPushStyle({
                      vibrate_mode: vibrateMode,
                      silent: pushSilent,
                      privacy_mode: next,
                    })
                  }
                  label="프라이버시 모드"
                />
              </div>
            </div>
          </div>

          {/* DND Schedule (Auto-saves immediately on change) */}
          <div className="mt-5 border-t border-slate-100 pt-5">
            <div className="mb-3 flex items-center justify-between gap-3">
              <div>
                <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
                  <Moon className="h-4 w-4 text-slate-600" />
                  <span>방해금지 시간 (KST)</span>
                </div>
                <p className="mt-0.5 text-caption text-slate-400">변경 시 자동 저장</p>
              </div>
              <div className="flex items-center gap-2">
                {dndSaving ? (
                  <span className="text-caption text-slate-400">저장 중...</span>
                ) : dndSaved ? (
                  <span className="inline-flex items-center gap-0.5 text-caption font-medium text-emerald-600">
                    <Check className="h-3 w-3" /> 자동 저장됨
                  </span>
                ) : (
                  <span className="text-xs text-slate-500">
                    {dndEnabled ? "사용 중" : "꺼짐"}
                  </span>
                )}
                <ToggleSwitch
                  checked={dndEnabled}
                  disabled={dndSaving}
                  onChange={(next) =>
                    void persistDnd({
                      dnd_enabled: next,
                      dnd_start: dndStart,
                      dnd_end: dndEnd,
                      dnd_bypass_high: dndBypassHigh,
                    })
                  }
                  label="방해금지 시간 사용"
                />
              </div>
            </div>

            <div
              className={`space-y-3 rounded-control border border-slate-200/80 bg-slate-50/70 p-3.5 transition-opacity duration-200 ${
                dndEnabled ? "opacity-100" : "pointer-events-none select-none opacity-45"
              }`}
            >
              <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2 text-xs">
                <input
                  type="time"
                  value={dndStart}
                  onChange={(e) => {
                    const nextStart = e.target.value;
                    if (!nextStart) return;
                    scheduleDndTimeSave(nextStart, dndEnd);
                  }}
                  className="ui-input h-10 min-w-0 rounded-lg px-2.5 font-mono text-[16px] tabular-nums sm:h-9 sm:text-xs"
                />
                <span className="text-slate-400">~</span>
                <input
                  type="time"
                  value={dndEnd}
                  onChange={(e) => {
                    const nextEnd = e.target.value;
                    if (!nextEnd) return;
                    scheduleDndTimeSave(dndStart, nextEnd);
                  }}
                  className="ui-input h-10 min-w-0 rounded-lg px-2.5 font-mono text-[16px] tabular-nums sm:h-9 sm:text-xs"
                />
              </div>

              <div className="flex items-center justify-between gap-3 pt-1">
                <span className="text-xs text-slate-700">긴급(high) 알림은 예외 허용</span>
                <ToggleSwitch
                  checked={dndBypassHigh}
                  onChange={(next) =>
                    void persistDnd({
                      dnd_enabled: dndEnabled,
                      dnd_start: dndStart,
                      dnd_end: dndEnd,
                      dnd_bypass_high: next,
                    })
                  }
                  label="긴급 알림 예외 허용"
                  disabled={!dndEnabled || dndSaving}
                />
              </div>

              {dndEnabled && (
                <p className="border-t border-slate-200/80 pt-2 text-caption tabular-nums text-slate-500">
                  매일 <span className="font-mono font-semibold text-slate-700">{dndStart}</span> ~{" "}
                  {dndStart > dndEnd ? "다음날 " : ""}
                  <span className="font-mono font-semibold text-slate-700">{dndEnd}</span> 무음 ·{" "}
                  {dndBypassHigh ? "긴급 알림 예외" : "모든 알림 무음"}
                </p>
              )}
            </div>
          </div>
        </Card>

          {/* 1-2. Recent Web Push Delivery Logs */}
          <Card as="section" className="min-w-0 overflow-hidden">
            <CardHeader
              icon={<Send className="h-4 w-4" />}
              title="최근 푸시 전송 로그"
              subtitle="최근 20건의 웹 푸시 발송 결과 (최대 100건 자동 보관)"
              action={
                <div className="flex items-center gap-1.5">
                  <Button
                    variant="secondary"
                    size="xs"
                    disabled={pushLogsBusy}
                    onClick={() => void handleRefreshPushLogs()}
                  >
                    <RefreshCw className={`h-3 w-3 ${pushLogsBusy ? "animate-spin" : ""}`} />
                    새로고침
                  </Button>
                  {pushLogs.length > 0 && (
                    <Button
                      variant="ghost"
                      size="xs"
                      disabled={pushLogsBusy}
                      onClick={() => void handleClearPushLogs()}
                    >
                      비우기
                    </Button>
                  )}
                </div>
              }
            />
            {pushLogs.length === 0 ? (
              <p className="px-5 py-6 text-center text-xs text-slate-500">
                아직 기록된 푸시 전송 로그가 없습니다. [테스트 알림]을 눌러 연결 상태를 확인해 보세요.
              </p>
            ) : (
              <div className="max-h-80 overflow-x-auto overflow-y-auto">
                <table className="w-full min-w-[540px] border-collapse text-left text-xs">
                  <thead className="sticky top-0 z-10 bg-slate-50 text-slate-600">
                    <tr className="border-b border-slate-200">
                      <th className="whitespace-nowrap px-3.5 py-2 font-semibold">시각</th>
                      <th className="whitespace-nowrap px-3 py-2 font-semibold">결과</th>
                      <th className="whitespace-nowrap px-3 py-2 font-semibold">제목</th>
                      <th className="whitespace-nowrap px-3 py-2 font-semibold">기기</th>
                      <th className="whitespace-nowrap px-3.5 py-2 font-semibold">상세</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {pushLogs.map((log) => (
                      <tr key={log.id} className="transition-colors hover:bg-slate-50/70">
                        <td className="whitespace-nowrap px-3.5 py-2 font-mono text-2xs tabular-nums text-slate-500">
                          {log.created_at.slice(5, 19).replace("T", " ")}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2">
                          {log.status === "sent" ? (
                            <Badge tone="success">
                              성공{log.http_status ? ` (${log.http_status})` : ""}
                            </Badge>
                          ) : log.status === "failed" ? (
                            <Badge tone="danger">
                              실패{log.http_status ? ` (${log.http_status})` : ""}
                            </Badge>
                          ) : log.status === "skipped_dnd" ? (
                            <Badge tone="warning">방해금지</Badge>
                          ) : (
                            <Badge tone="neutral">기기 없음</Badge>
                          )}
                        </td>
                        <td
                          className="max-w-[180px] truncate px-3 py-2 font-medium text-slate-900"
                          title={log.title}
                        >
                          {log.title}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2 text-slate-600">
                          {log.device_label || "-"}
                        </td>
                        <td
                          className={`whitespace-nowrap px-3.5 py-2 font-mono text-[11px] ${
                            log.status === "failed" ? "text-rose-700" : "text-slate-500"
                          }`}
                          title={log.error_text || undefined}
                        >
                          {log.error_text || "-"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          {/* 1-3. Storage Cleanup (30-day retention) */}
          <Card as="section" padded className="min-w-0">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="flex items-center gap-2.5">
                  <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-slate-100 text-slate-700">
                    <Database className="h-4 w-4" />
                  </span>
                  <h2 className="ui-section-title">저장소 정리</h2>
                </div>
                <p className="mt-1.5 text-xs text-slate-500">
                  30일 이상 지난 읽은·보관 알림을 일괄 삭제합니다. 고정됨·안 읽은 알림은 보호됩니다.
                </p>
              </div>
              <Button
                variant="danger-outline"
                loading={cleaningUp}
                onClick={() => void handleCleanupOldMessages()}
                className="w-full shrink-0 sm:w-auto"
              >
                {!cleaningUp && <Trash2 className="h-3.5 w-3.5" />}
                {cleaningUp ? "정리 중..." : "30일 지난 읽은 알림 정리"}
              </Button>
            </div>
          </Card>
        </div>

        {/* Right Column (General): Sidebar Display + Topic Rules + Auto Rules */}
        <div className="min-w-0 space-y-4 md:space-y-6">
          {/* 2. Sidebar Count Display Option (Desktop only; mobile has no left sidebar) */}
          <Card as="section" padded className="hidden min-w-0 md:block">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="ui-section-title">사이드바 알림 개수 표시</h2>
                <p className="mt-1 text-xs text-slate-500">
                  좌측 메뉴와 토픽 목록 옆에 표시할 숫자 기준을 선택합니다.
                </p>
              </div>
              <SegmentedTabs
                size="sm"
                value={sidebarCountMode}
                onChange={(next) => {
                  onSidebarCountModeChange(next);
                  onNotify(
                    "사이드바 표시 변경됨",
                    next === "total"
                      ? "좌측 사이드바에 전체 알림 수를 표시합니다."
                      : "좌측 사이드바에 안 읽은 알림 수를 표시합니다."
                  );
                }}
                options={[
                  { value: "unread", label: "안 읽음 수" },
                  { value: "total", label: "전체 알림 수" },
                ]}
              />
            </div>
          </Card>

          {/* 3. Topic Notification Rules */}
          <Card as="section" className="min-w-0 overflow-hidden">
            <CardHeader
              icon={<Bell className="h-4 w-4" />}
              title="토픽별 알람 규칙"
              subtitle="토픽별 안드로이드 푸시 알림 수신 여부를 전환합니다"
            />
            {topicActionErr && (
              <AlertBanner tone="error" message={topicActionErr} className="mx-5 mt-3" />
            )}
            {(() => {
              const visibleTopics = topics.filter((t) => !deletedTopicIds.has(t.id));
              if (initialLoading && visibleTopics.length === 0) {
                return (
                  <div className="animate-pulse space-y-3 p-5">
                    {[0, 1, 2].map((idx) => (
                      <div key={idx} className="h-8 w-full rounded-lg bg-slate-100" />
                    ))}
                  </div>
                );
              }
              if (visibleTopics.length === 0) {
                return (
                  <EmptyState
                    compact
                    icon={<Bell className="h-5 w-5" />}
                    title="표시할 토픽이 없습니다"
                    description="알림함에서 새 토픽을 추가할 수 있습니다."
                    className="border-0 bg-transparent py-8"
                  />
                );
              }
              return (
                <div className="divide-y divide-slate-100">
                  {visibleTopics.map((t) => {
                    const isProtected = t.slug === "agy" || t.slug === "general";
                    const topicBusy = busyTopicIds.has(t.id);
                    return (
                      <div
                        key={t.id}
                        className="flex items-center justify-between gap-3 px-4 py-2.5 text-xs md:px-5 md:py-3.5"
                      >
                        <button
                          type="button"
                          onClick={() => handleOpenTopicEdit(t)}
                          className="group flex min-w-0 flex-1 items-center gap-3 rounded-lg py-0.5 text-left transition hover:opacity-85"
                          title="터치하여 토픽 이름·색상 변경"
                        >
                          <span
                            className="h-3 w-3 shrink-0 rounded-full ring-2 ring-slate-200/80"
                            style={{ backgroundColor: t.color }}
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <p className="truncate text-body-sm font-semibold text-slate-900">
                                {t.name}
                              </p>
                              <Pencil className="h-3 w-3 shrink-0 text-slate-400 opacity-70 transition group-hover:text-slate-700 group-hover:opacity-100" />
                            </div>
                            <p className="truncate font-mono text-2xs tabular-nums text-slate-500">
                              {t.slug} · 총 {t.total_count}건
                              {t.unread_count > 0 ? ` · 안 읽음 ${t.unread_count}` : ""}
                            </p>
                          </div>
                        </button>

                        <div className="flex shrink-0 items-center gap-3">
                          <ToggleSwitch
                            checked={topicOverrides[t.id] ?? t.notify_enabled}
                            disabled={topicBusy}
                            onChange={() => void handleToggleTopicNotify(t)}
                            label={`${t.name} 알람 전환`}
                          />
                          {isProtected ? (
                            <span
                              className="flex h-10 w-10 items-center justify-center rounded-xl text-slate-400"
                              title="기본 시스템 토픽 (삭제 불가)"
                            >
                              <Lock className="h-3.5 w-3.5" />
                            </span>
                          ) : (
                            <button
                              type="button"
                              disabled={topicBusy}
                              onClick={() => void handleDeleteTopic(t)}
                              className="flex h-10 w-10 items-center justify-center rounded-xl text-slate-400 transition hover:bg-rose-50 hover:text-rose-600 disabled:cursor-not-allowed disabled:opacity-45"
                              title="토픽 삭제"
                            >
                              {topicBusy ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Trash2 className="h-3.5 w-3.5" />
                              )}
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              );
            })()}
          </Card>

          {/* 7. Auto Rules (keyword mute / auto-read / auto-archive) */}
          <Card as="section" padded className="min-w-0">
            <div className="flex items-center gap-2.5">
              <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-violet-50 text-violet-700">
                <Filter className="h-4 w-4" />
              </span>
              <h2 className="ui-section-title">자동 규칙 (키워드)</h2>
            </div>
            <p className="mt-1.5 text-xs text-slate-500">
              제목·본문에 키워드가 포함된 새 알림을 수신 시 자동으로 처리합니다. 대소문자는 구분하지 않으며,
              이미 받은 알림에는 소급 적용되지 않습니다.
            </p>

            <form
              onSubmit={(e) => void handleCreateRule(e)}
              className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-[1fr_auto_auto_auto]"
            >
              <input
                type="text"
                value={ruleKeyword}
                onChange={(e) => setRuleKeyword(e.target.value)}
                maxLength={120}
                placeholder="키워드 (예: heartbeat)"
                className="ui-input col-span-2 h-10 w-full px-3 text-[16px] sm:col-span-1 sm:text-xs"
              />
              <select
                value={ruleTopic}
                onChange={(e) => setRuleTopic(e.target.value)}
                aria-label="적용 토픽"
                className="ui-input h-10 min-w-0 px-2 text-[16px] sm:text-xs"
              >
                <option value="">모든 토픽</option>
                {topics.map((t) => (
                  <option key={t.id} value={t.slug}>
                    {t.name}
                  </option>
                ))}
              </select>
              <select
                value={ruleAction}
                onChange={(e) => setRuleAction(e.target.value as MessageRuleAction)}
                aria-label="처리 방식"
                className="ui-input h-10 min-w-0 px-2 text-[16px] sm:text-xs"
              >
                <option value="mute_push">푸시 알림만 끄기</option>
                <option value="auto_read">자동 읽음 처리</option>
                <option value="auto_archive">자동 보관</option>
              </select>
              <Button
                type="submit"
                variant="primary"
                size="lg"
                loading={ruleSaving}
                disabled={!ruleKeyword.trim()}
                className="col-span-2 sm:col-span-1"
              >
                {!ruleSaving && <Plus className="h-3.5 w-3.5" />} 추가
              </Button>
            </form>

            {ruleError && <AlertBanner tone="error" message={ruleError} className="mt-3" />}

            <div className="mt-4">
              {rules.length === 0 ? (
                <p className="rounded-xl border border-dashed border-slate-200 px-4 py-5 text-center text-xs text-slate-500">
                  등록된 규칙이 없습니다. 반복되는 로그성 알림의 키워드를 등록해 보세요.
                </p>
              ) : (
                <ul className="divide-y divide-slate-100 rounded-xl border border-slate-200/80">
                  {rules.map((rule) => (
                    <li key={rule.id} className="flex items-center gap-3 px-3 py-2.5">
                      <div className="min-w-0 flex-1">
                        <p
                          className={`truncate text-body-sm font-semibold ${
                            rule.is_active ? "text-slate-900" : "text-slate-400 line-through"
                          }`}
                          title={rule.keyword}
                        >
                          {rule.keyword}
                        </p>
                        <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-caption text-slate-500">
                          <span>
                            {rule.topic_slug
                              ? topics.find((t) => t.slug === rule.topic_slug)?.name ?? rule.topic_slug
                              : "모든 토픽"}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span>
                            {rule.action === "mute_push"
                              ? "푸시 끄기"
                              : rule.action === "auto_read"
                              ? "자동 읽음"
                              : "자동 보관"}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span className="tabular-nums">적용 {rule.hit_count}회</span>
                        </p>
                      </div>
                      <ToggleSwitch
                        checked={rule.is_active}
                        disabled={busyRuleIds.has(rule.id)}
                        onChange={() => void handleToggleRule(rule)}
                        label={`${rule.keyword} 규칙 ${rule.is_active ? "끄기" : "켜기"}`}
                      />
                      <button
                        type="button"
                        disabled={busyRuleIds.has(rule.id)}
                        onClick={() => void handleDeleteRule(rule)}
                        aria-label={`${rule.keyword} 규칙 삭제`}
                        className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-slate-400 transition hover:bg-rose-50 hover:text-rose-600 disabled:cursor-not-allowed disabled:opacity-45"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </Card>
        </div>
      </div>
      ) : (
      <div className="grid items-start gap-4 md:gap-6 lg:grid-cols-2">
        <div className="min-w-0 space-y-4 md:space-y-6">
          {/* 2. API Keys */}
          <Card as="section" padded className="min-w-0">
          <CardHeader
            bordered={false}
            icon={<KeyRound className="h-4 w-4" />}
            title="API 키 관리 (푸시 & Agy 워커)"
          />

          <form onSubmit={(e) => void handleCreateKey(e)} className="space-y-3">
            <input
              type="text"
              required
              placeholder="키 이름 (예: 서버 모니터링, Agy 브릿지)"
              value={keyName}
              onChange={(e) => setKeyName(e.target.value)}
              className="ui-input h-10 w-full px-3.5 text-[16px] sm:text-sm"
            />

            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setKeyScopePush((v) => !v);
                    setKeyError(null);
                  }}
                  aria-pressed={keyScopePush}
                  className={`inline-flex h-8 items-center gap-1.5 rounded-full border px-3 font-mono text-xs font-medium transition ${
                    keyScopePush
                      ? "border-slate-900 bg-slate-900 text-white"
                      : "border-slate-200/90 bg-surface text-slate-700 hover:border-slate-300"
                  }`}
                >
                  {keyScopePush && <Check className="h-3 w-3" />}
                  push:write
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setKeyScopeWorker((v) => !v);
                    setKeyError(null);
                  }}
                  aria-pressed={keyScopeWorker}
                  className={`inline-flex h-8 items-center gap-1.5 rounded-full border px-3 font-mono text-xs font-medium transition ${
                    keyScopeWorker
                      ? "border-slate-900 bg-slate-900 text-white"
                      : "border-slate-200/90 bg-surface text-slate-700 hover:border-slate-300"
                  }`}
                >
                  {keyScopeWorker && <Check className="h-3 w-3" />}
                  agy:worker
                </button>
              </div>

              <Button
                type="submit"
                variant="primary"
                disabled={!canCreateKey}
                loading={creatingKey}
                className="px-4"
              >
                {!creatingKey && <Plus className="h-3.5 w-3.5" />}
                {creatingKey ? "발급 중..." : "키 발급"}
              </Button>
            </div>
          </form>

          {keyError && <AlertBanner tone="error" message={keyError} className="mt-3" />}

          {createdKey && (
            <div className="mt-4 min-w-0 rounded-xl border border-emerald-200 bg-emerald-50/70 p-4 text-xs">
              <div className="flex items-start justify-between gap-2">
                <p className="font-semibold text-emerald-800">{createdKey.notice}</p>
                <button
                  type="button"
                  onClick={() => setCreatedKey(null)}
                  className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-emerald-200 bg-white px-2 py-1 text-[10.5px] font-medium text-emerald-800 transition hover:bg-emerald-100/60"
                >
                  <X className="h-3 w-3" /> 확인 후 닫기
                </button>
              </div>
              <div className="mt-2 flex min-w-0 items-center gap-2">
                <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap rounded-lg border border-emerald-200 bg-white px-3 py-2 font-mono text-slate-900">
                  {createdKey.raw_key}
                </code>
                <button
                  type="button"
                  onClick={() => void handleCopyKey(createdKey.raw_key)}
                  className="inline-flex h-9 shrink-0 items-center gap-1 rounded-lg border border-slate-200/90 bg-white px-3 font-medium text-slate-800 shadow-sm hover:bg-slate-50"
                >
                  {copiedKey ? (
                    <Check className="h-3.5 w-3.5 text-emerald-600" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                  복사
                </button>
              </div>
              {createdKey.scopes.includes("push:write") && (() => {
                const topicSlug = snippetTopic || "system";
                const sampleBody = "| 항목 | 상태 |\n|---|---|\n| 서버 | 정상 |";
                const snippets: Record<SnippetLang, string> = {
                  curl: `curl -X POST ${origin}/api/push \\\n  -H "Authorization: Bearer ${createdKey.raw_key}" \\\n  -H "Content-Type: application/json" \\\n  -d '${JSON.stringify({ topic: topicSlug, title: "테스트 알림", body: sampleBody })}'`,
                  python: `import requests\n\nres = requests.post(\n    "${origin}/api/push",\n    headers={"Authorization": "Bearer ${createdKey.raw_key}"},\n    json={\n        "topic": "${topicSlug}",\n        "title": "테스트 알림",\n        "body": ${JSON.stringify(sampleBody)},\n    },\n    timeout=15,\n)\nres.raise_for_status()\nprint(res.json())`,
                  powershell: `$body = @{\n    topic = "${topicSlug}"\n    title = "테스트 알림"\n    body  = "서버 정상"\n} | ConvertTo-Json\n\nInvoke-RestMethod -Method Post -Uri "${origin}/api/push" \`\n    -Headers @{ Authorization = "Bearer ${createdKey.raw_key}" } \`\n    -ContentType "application/json; charset=utf-8" \`\n    -Body ([Text.Encoding]::UTF8.GetBytes($body))`,
                };
                const activeSnippet = snippets[snippetLang];
                return (
                  <div className="mt-3">
                    <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[11px] font-medium text-emerald-800">
                        외부 푸시 전송 예제
                      </span>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <select
                          value={topicSlug}
                          onChange={(e) => setSnippetTopic(e.target.value)}
                          aria-label="예제에 사용할 토픽"
                          className="h-7 rounded-md border border-emerald-200 bg-white px-1.5 text-[11px] text-slate-700"
                        >
                          {topics.length === 0 && <option value="system">system</option>}
                          {topics.map((t) => (
                            <option key={t.id} value={t.slug}>
                              {t.name} ({t.slug})
                            </option>
                          ))}
                        </select>
                        <div className="inline-flex overflow-hidden rounded-md border border-emerald-200 bg-white">
                          {(["curl", "python", "powershell"] as SnippetLang[]).map((lang) => (
                            <button
                              key={lang}
                              type="button"
                              onClick={() => setSnippetLang(lang)}
                              className={`h-7 px-2 text-[10.5px] font-medium transition ${
                                snippetLang === lang
                                  ? "bg-slate-900 text-white"
                                  : "text-slate-600 hover:bg-slate-50"
                              }`}
                            >
                              {lang === "curl" ? "cURL" : lang === "python" ? "Python" : "PowerShell"}
                            </button>
                          ))}
                        </div>
                        <button
                          type="button"
                          onClick={() => void handleCopySnippet("curl", activeSnippet)}
                          className="inline-flex h-7 items-center gap-1 rounded-md border border-emerald-200 bg-white px-2 text-[10.5px] font-medium text-slate-700 hover:bg-slate-50"
                        >
                          {copiedSnippet === "curl" ? (
                            <Check className="h-3 w-3 text-emerald-600" />
                          ) : (
                            <Copy className="h-3 w-3" />
                          )}
                          예제 복사
                        </button>
                      </div>
                    </div>
                    <pre className="max-w-full overflow-x-auto rounded-xl border border-slate-200 bg-white p-3 font-mono text-[11px] leading-relaxed text-slate-700">
                      {activeSnippet}
                    </pre>
                  </div>
                );
              })()}
              {createdKey.scopes.includes("agy:worker") && (() => {
                const workerEnvSnippet = `AGY_HUB_URL=${origin}\nAGY_WORKER_TOKEN=${createdKey.raw_key}\nAGY_WORKER_ID=agy-1\nAGY_WORKER_NAME="Agy 1번"`;
                return (
                  <div className="mt-3">
                    <div className="mb-1 flex items-center justify-between">
                      <span className="text-[11px] font-medium text-emerald-800">
                        Agy 워커 설정 스니펫 (.env.agy)
                      </span>
                      <button
                        type="button"
                        onClick={() => void handleCopySnippet("worker", workerEnvSnippet)}
                        className="inline-flex items-center gap-1 rounded-md border border-emerald-200 bg-white px-2 py-0.5 text-[10px] font-medium text-slate-700 hover:bg-slate-50"
                      >
                        {copiedSnippet === "worker" ? (
                          <Check className="h-3 w-3 text-emerald-600" />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                        .env 복사
                      </button>
                    </div>
                    <pre className="max-w-full overflow-x-auto rounded-xl border border-slate-200 bg-white p-3 font-mono text-[11px] leading-relaxed text-slate-700">
                      {workerEnvSnippet}
                    </pre>
                  </div>
                );
              })()}
            </div>
          )}

          <div className="mt-4">
            {initialLoading ? (
              <div className="animate-pulse space-y-2 rounded-control border border-slate-200/80 p-3.5">
                <div className="h-3.5 w-1/2 rounded bg-slate-200/80" />
                <div className="h-3 w-2/3 rounded bg-slate-100" />
              </div>
            ) : keys.length === 0 ? (
              <EmptyState
                compact
                icon={<KeyRound className="h-5 w-5" />}
                title="발급된 API 키가 없습니다"
                description="외부 푸시(push:write) 또는 Agy 워커(agy:worker) 키를 발급해 보세요."
              />
            ) : (
              <div className="divide-y divide-slate-100 overflow-hidden rounded-control border border-slate-200/80">
                {keys.map((k) => (
                  <div
                    key={k.id}
                    className="flex items-center justify-between gap-2 bg-surface px-3.5 py-2.5 text-xs"
                  >
                    <div className="min-w-0">
                      <p className="truncate font-semibold text-slate-900">
                        {k.name}{" "}
                        <span className="ml-1 font-mono font-normal text-slate-400">
                          {k.key_prefix}
                        </span>
                      </p>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5 text-caption text-slate-500">
                        {k.scopes.map((sc) => (
                          <span
                            key={sc}
                            className="rounded-badge bg-slate-100 px-1.5 py-0.5 font-mono text-2xs font-medium text-slate-600"
                          >
                            {sc}
                          </span>
                        ))}
                        <span>
                          · 마지막 사용:{" "}
                          <span className="font-mono tabular-nums">
                            {k.last_used_at?.replace("T", " ") ?? "없음"}
                          </span>
                        </span>
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={deletingKeyIds.has(k.id)}
                      onClick={() => void handleDeleteKey(k.id, k.name)}
                      className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-slate-400 transition hover:bg-rose-50 hover:text-rose-600 disabled:cursor-not-allowed disabled:opacity-45"
                      title="키 폐기"
                    >
                      {deletingKeyIds.has(k.id) ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <Trash2 className="h-4 w-4" />
                      )}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
          </Card>

          {/* 4. PIN Change (2-column balanced layout) */}
          <Card as="section" padded className="min-w-0">
            <CardHeader
              bordered={false}
              icon={<ShieldCheck className="h-4 w-4" />}
              title="PIN 변경"
            />

            <div className="grid gap-4 md:grid-cols-12">
              <form
                onSubmit={(e) => void handleChangePin(e)}
                className="grid gap-2.5 md:col-span-7"
              >
                <input
                  type="password"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  placeholder="현재 PIN"
                  value={currentPin}
                  onChange={(e) => setCurrentPin(e.target.value.replace(/\D/g, ""))}
                  required
                  className="ui-input h-10 px-3.5 text-[16px] sm:text-sm"
                />
                <input
                  type="password"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  placeholder="새 PIN (6~12자리 숫자)"
                  value={newPin}
                  onChange={(e) => setNewPin(e.target.value.replace(/\D/g, ""))}
                  minLength={6}
                  maxLength={12}
                  required
                  className="ui-input h-10 px-3.5 text-[16px] sm:text-sm"
                />
                <input
                  type="password"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  placeholder="새 PIN 확인"
                  value={confirmPin}
                  onChange={(e) => setConfirmPin(e.target.value.replace(/\D/g, ""))}
                  minLength={6}
                  maxLength={12}
                  required
                  className="ui-input h-10 px-3.5 text-[16px] sm:text-sm"
                />
                {newPin.length > 0 && !pinLengthValid ? (
                  <p className="text-caption font-medium text-rose-600">
                    새 PIN은 6~12자리 숫자여야 합니다. (현재 {newPin.length}자리)
                  </p>
                ) : pinMismatch ? (
                  <p className="text-caption font-medium text-rose-600">
                    새 PIN 확인이 일치하지 않습니다.
                  </p>
                ) : pinMatched ? (
                  <p className="inline-flex items-center gap-1 text-caption font-medium text-emerald-600">
                    <Check className="h-3 w-3" /> 새 PIN이 일치합니다.
                  </p>
                ) : null}
                {pinMsg && (
                  <AlertBanner
                    tone={pinMsg.type === "ok" ? "success" : "error"}
                    message={pinMsg.text}
                  />
                )}
                <Button type="submit" variant="primary" loading={pinSaving} disabled={!canSubmitPin}>
                  {pinSaving ? "저장 중..." : "PIN 변경하기"}
                </Button>
              </form>

              <div className="flex flex-col justify-between rounded-control border border-slate-200/80 bg-slate-50/70 p-4 text-xs text-slate-600 md:col-span-5">
                <div>
                  <div className="mb-2 flex items-center gap-1.5 font-semibold text-slate-900">
                    <Info className="h-3.5 w-3.5 text-slate-500" />
                    PIN 보안 정책
                  </div>
                  <ul className="space-y-1.5 text-caption leading-relaxed text-slate-500">
                    <li>• 6~12자리 숫자 (마지막 자리 자동 입장)</li>
                    <li>• Argon2id 해시로 암호화 저장</li>
                    <li>• 5회 오입력 시 15분부터 지수 백오프 잠금</li>
                    <li>• 변경 시 타 기기 세션 자동 만료</li>
                  </ul>
                </div>
                <p className="mt-3 border-t border-slate-200 pt-2.5 font-mono text-2xs text-slate-400">
                  docker compose run --rm set-pin
                </p>
              </div>
            </div>
          </Card>
        </div>

        {/* 5. Auth Audit Log Table */}
        <Card as="section" className="min-w-0 overflow-hidden">
          <CardHeader
            icon={<ShieldCheck className="h-4 w-4" />}
            title="최근 PIN 인증 이력"
            subtitle="최근 25건의 접속 및 실패 감사 로그"
          />
          {initialLoading ? (
            <div className="animate-pulse space-y-3 p-5">
              {[0, 1, 2, 3].map((idx) => (
                <div key={idx} className="h-4 w-full rounded bg-slate-100" />
              ))}
            </div>
          ) : logs.length === 0 ? (
            <EmptyState
              compact
              icon={<ShieldCheck className="h-5 w-5" />}
              title="기록된 인증 이력이 없습니다"
              className="border-0 bg-transparent py-10"
            />
          ) : (
            <>
              <div className="divide-y divide-slate-100 sm:hidden">
                {logs.map((item) => (
                  <div key={item.id} className="space-y-1.5 px-4 py-3 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      {item.success ? (
                        <Badge tone="success">
                          <CheckCircle2 className="h-3 w-3" /> 성공
                        </Badge>
                      ) : (
                        <Badge tone="danger">
                          <XCircle className="h-3 w-3" /> 실패
                        </Badge>
                      )}
                      <span className="font-mono text-caption tabular-nums text-slate-400">
                        {item.created_at.replace("T", " ")}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-caption tabular-nums font-medium text-slate-800">
                        {item.client_ip}
                      </span>
                      <span className="truncate text-caption text-slate-500">{item.note}</span>
                    </div>
                  </div>
                ))}
              </div>
              <div className="hidden overflow-x-auto px-5 py-3 sm:block">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 text-slate-400">
                      <th className="pb-2.5 pr-3 font-medium">시각 (KST)</th>
                      <th className="pb-2.5 pr-3 font-medium">IP</th>
                      <th className="pb-2.5 pr-3 font-medium">결과</th>
                      <th className="pb-2.5 font-medium">비고</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {logs.map((item) => (
                      <tr key={item.id} className="text-slate-700 transition-colors hover:bg-slate-50/60">
                        <td className="whitespace-nowrap py-2.5 pr-3 font-mono text-caption tabular-nums text-slate-500">
                          {item.created_at.replace("T", " ")}
                        </td>
                        <td className="whitespace-nowrap py-2.5 pr-3 font-mono text-caption tabular-nums text-slate-800">
                          {item.client_ip}
                        </td>
                        <td className="whitespace-nowrap py-2.5 pr-3">
                          {item.success ? (
                            <Badge tone="success">
                              <CheckCircle2 className="h-3 w-3" /> 성공
                            </Badge>
                          ) : (
                            <Badge tone="danger">
                              <XCircle className="h-3 w-3" /> 실패
                            </Badge>
                          )}
                        </td>
                        <td className="py-2.5 text-slate-500">{item.note}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </Card>
      </div>
      )}

      {/* Topic Name & Color Edit Modal */}
      <Modal
        open={editingTopic !== null}
        title="토픽 이름 · 색상 변경"
        onClose={() => setEditingTopic(null)}
        disableClose={savingTopicEdit}
        maxWidth="sm"
      >
        <form onSubmit={(e) => void handleSaveTopicEdit(e)} className="space-y-4">
          <div>
            <label className="mb-1 block text-xs font-medium text-slate-700">표시 이름</label>
            <input
              type="text"
              required
              maxLength={40}
              value={editTopicName}
              onChange={(e) => setEditTopicName(e.target.value)}
              placeholder="예: 주식 리포트"
              className="ui-input h-10 w-full px-3.5 text-[16px] sm:text-sm"
            />
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <label className="text-xs font-medium text-slate-700">색상</label>
              <span className="font-mono text-2xs text-slate-500">{editTopicColor}</span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {TOPIC_COLOR_PRESETS.map((hex) => (
                <button
                  key={hex}
                  type="button"
                  onClick={() => setEditTopicColor(hex)}
                  aria-label={`색상 ${hex}`}
                  className={`h-8 w-8 rounded-full transition ${
                    editTopicColor.toLowerCase() === hex
                      ? "ring-2 ring-slate-900 ring-offset-2"
                      : "ring-1 ring-slate-300 hover:scale-105"
                  }`}
                  style={{ backgroundColor: hex }}
                />
              ))}
              <input
                type="color"
                value={editTopicColor}
                onChange={(e) => setEditTopicColor(e.target.value)}
                aria-label="직접 색상 선택"
                className="h-8 w-10 cursor-pointer rounded-lg border border-slate-200 bg-surface p-0.5"
              />
            </div>
          </div>

          {topicEditErr && <AlertBanner tone="error" message={topicEditErr} />}

          <div className="flex justify-end gap-2 pt-1">
            <Button
              variant="secondary"
              disabled={savingTopicEdit}
              onClick={() => setEditingTopic(null)}
            >
              취소
            </Button>
            <Button
              type="submit"
              variant="primary"
              loading={savingTopicEdit}
              disabled={!editTopicName.trim()}
            >
              저장
            </Button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
