import { subscribePush } from "./api";

export function isPushSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window
  );
}

export function getNotificationPermission(): NotificationPermission | "unsupported" {
  if (typeof window === "undefined" || !("Notification" in window)) {
    return "unsupported";
  }
  return Notification.permission;
}

export function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i += 1) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

let swControllerListenerBound = false;

export async function registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (!("serviceWorker" in navigator)) return null;
  const hadController = Boolean(navigator.serviceWorker.controller);
  if (hadController && !swControllerListenerBound) {
    swControllerListenerBound = true;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      window.location.reload();
    });
  }
  const reg = await navigator.serviceWorker.register("/sw.js", {
    scope: "/",
    updateViaCache: "none",
  });
  void reg.update().catch(() => {});
  return reg;
}

export async function getServiceWorkerStatus(): Promise<
  "active" | "registering" | "none" | "unsupported"
> {
  if (typeof window === "undefined" || !("serviceWorker" in navigator)) {
    return "unsupported";
  }
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    if (!reg) return "none";
    if (reg.active) return "active";
    if (reg.installing || reg.waiting) return "registering";
    return "none";
  } catch {
    return "none";
  }
}

export async function unsubscribeCurrentBrowserPush(): Promise<boolean> {
  if (!isPushSupported()) return false;
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    if (!reg) return false;
    const sub = await reg.pushManager.getSubscription();
    if (!sub) return false;
    return await sub.unsubscribe();
  } catch {
    return false;
  }
}

export async function getCurrentPushEndpoint(): Promise<string | null> {
  if (!isPushSupported()) return null;
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    if (!reg) return null;
    const sub = await reg.pushManager.getSubscription();
    return sub ? sub.endpoint : null;
  } catch {
    return null;
  }
}

function arrayBuffersEqual(a: ArrayBuffer | null | undefined, b: Uint8Array): boolean {
  if (!a || a.byteLength !== b.byteLength) return false;
  const viewA = new Uint8Array(a);
  for (let i = 0; i < b.byteLength; i += 1) {
    if (viewA[i] !== b[i]) return false;
  }
  return true;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, timeoutMessage: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      reject(new Error(timeoutMessage));
    }, timeoutMs);

    promise
      .then((val) => {
        window.clearTimeout(timer);
        resolve(val);
      })
      .catch((err) => {
        window.clearTimeout(timer);
        reject(err);
      });
  });
}

function requestNotificationPermissionSafe(): Promise<NotificationPermission> {
  return new Promise<NotificationPermission>((resolve, reject) => {
    try {
      const maybePromise = Notification.requestPermission((legacyResult) => {
        resolve(legacyResult);
      });
      if (maybePromise && typeof maybePromise.then === "function") {
        maybePromise.then(resolve, reject);
      }
    } catch (err) {
      reject(err);
    }
  });
}

async function waitForServiceWorkerReady(timeoutMs = 10_000): Promise<ServiceWorkerRegistration> {
  return withTimeout(
    navigator.serviceWorker.ready,
    timeoutMs,
    "서비스 워커 활성화 시간이 초과되었습니다. 페이지를 새로고침하거나 HTTPS 인증서 상태를 확인해 주세요."
  );
}

function formatPushSubscribeError(err: unknown): Error {
  if (err instanceof Error) {
    const name = err.name || "";
    const msg = err.message || "";
    if (name === "NotAllowedError") {
      return new Error(
        "알림 권한이 허용되지 않았습니다. 브라우저 사이트 설정 및 휴대폰 앱 알림 설정을 확인해 주세요."
      );
    }
    if (name === "SecurityError") {
      return new Error(
        "보안(HTTPS) 환경에서만 푸시 알림을 켤 수 있습니다. 신뢰된 HTTPS 인증서로 접속했는지 확인해 주세요."
      );
    }
    if (name === "AbortError" || /push service error/i.test(msg)) {
      return new Error(
        `브라우저 푸시 서비스(FCM) 연결에 실패했습니다. Brave의 경우 '푸시 메시징용 Google 서비스'를 켜고, VPN·광고차단·사설 인증서 여부를 확인해 주세요. (${msg || name})`
      );
    }
    if (name === "NotSupportedError") {
      return new Error(
        "현재 브라우저/모드에서는 Web Push를 지원하지 않습니다. iOS는 홈 화면에 추가한 PWA 앱에서 실행해야 합니다."
      );
    }
    if (name === "InvalidStateError") {
      return new Error(
        `기존 푸시 구독 상태와 충돌했습니다. 페이지를 새로고침한 뒤 다시 시도해 주세요. (${msg})`
      );
    }
    return err;
  }
  return new Error("푸시 알림 구독에 실패했습니다.");
}

export async function subscribeCurrentDevice(
  vapidPublicKey: string,
  deviceLabel: string,
  onProgress?: (step: string) => void
): Promise<string> {
  if (typeof window !== "undefined" && !window.isSecureContext) {
    throw new Error(
      "HTTPS 보안 연결이 아닙니다. 브라우저 정책상 HTTP 주소에서는 기기 푸시 알림을 켤 수 없습니다."
    );
  }
  if (!isPushSupported()) {
    throw new Error(
      "이 브라우저는 Web Push 알림을 지원하지 않습니다. Android Chrome 또는 iOS 홈 화면 추가(PWA)에서 HTTPS로 접속해 주세요."
    );
  }
  if (!vapidPublicKey || !vapidPublicKey.trim()) {
    throw new Error("서버의 VAPID 공개키를 불러오지 못했습니다. 페이지를 새로고침해 주세요.");
  }

  onProgress?.("권한 확인 중...");
  let permission = Notification.permission;
  if (permission === "denied") {
    throw new Error(
      "브라우저 알림 권한이 차단되어 있습니다. 안드로이드 [앱 정보 → 알림 허용] 또는 Chrome 사이트 설정에서 알림을 허용해 주세요."
    );
  }
  if (permission !== "granted") {
    permission = await withTimeout(
      requestNotificationPermissionSafe(),
      20_000,
      "알림 권한 팝업 응답 시간이 초과되었습니다. 주소창 또는 안드로이드 앱 설정에서 알림을 직접 허용해 주세요."
    );
  }
  if (permission !== "granted") {
    throw new Error(
      "브라우저 알림 권한이 허용되지 않았습니다. 사이트 설정 또는 안드로이드 앱 알림 설정에서 허용해 주세요."
    );
  }

  try {
    onProgress?.("서비스 워커 준비 중...");
    const registered = await withTimeout(
      registerServiceWorker(),
      10_000,
      "서비스 워커 등록 시간이 초과되었습니다. 네트워크와 HTTPS 인증서를 확인해 주세요."
    );
    if (registered?.waiting) {
      registered.waiting.postMessage({ type: "SKIP_WAITING" });
    }
    const reg = await waitForServiceWorkerReady(10_000);

    if (!reg.pushManager) {
      throw new Error("이 브라우저의 서비스 워커가 PushManager를 지원하지 않습니다.");
    }

    const appServerKey = urlBase64ToUint8Array(vapidPublicKey.trim());
    const keyBuffer = appServerKey.buffer.slice(
      appServerKey.byteOffset,
      appServerKey.byteOffset + appServerKey.byteLength
    ) as ArrayBuffer;

    onProgress?.("푸시 구독 생성 중...");
    let subscription = await withTimeout(
      reg.pushManager.getSubscription(),
      10_000,
      "기존 푸시 구독 조회 시간이 초과되었습니다."
    );
    if (
      subscription &&
      subscription.options?.applicationServerKey &&
      !arrayBuffersEqual(subscription.options.applicationServerKey, appServerKey)
    ) {
      await subscription.unsubscribe().catch(() => false);
      subscription = null;
    }

    if (!subscription) {
      const doSubscribe = () =>
        withTimeout(
          reg.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: keyBuffer,
          }),
          15_000,
          "브라우저 푸시 서버(FCM) 응답이 지연되고 있습니다. Brave의 '푸시 메시징용 Google 서비스' 설정, VPN/광고차단, 또는 Google Play 서비스 상태를 확인해 주세요."
        );
      try {
        subscription = await doSubscribe();
      } catch (subErr) {
        if (subErr instanceof Error && subErr.name === "InvalidStateError") {
          const stale = await reg.pushManager.getSubscription();
          if (stale) {
            await stale.unsubscribe().catch(() => false);
          }
          subscription = await doSubscribe();
        } else {
          throw subErr;
        }
      }
    }

    const json = subscription.toJSON();
    if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) {
      throw new Error("브라우저 푸시 구독 키를 가져오지 못했습니다.");
    }

    onProgress?.("서버에 기기 등록 중...");
    await subscribePush({
      endpoint: json.endpoint,
      keys: {
        p256dh: json.keys.p256dh,
        auth: json.keys.auth,
      },
      device_label: deviceLabel,
    });

    return json.endpoint;
  } catch (err) {
    throw formatPushSubscribeError(err);
  }
}
