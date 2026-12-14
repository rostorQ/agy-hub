const AUTO_CONFIRM_KEY = "agy_hub_auto_confirm_until";
const AUTO_CONFIRM_DURATION_MS = 5 * 60 * 1000;

export interface ConfirmOptions {
  title?: string;
  message: string;
  confirmLabel?: string;
  danger?: boolean;
  /** Default true: skip modal if 5-minute auto-confirm is active, and show the 5-min button */
  allowAutoConfirm?: boolean;
}

export interface ConfirmRequest extends ConfirmOptions {
  resolve: (accepted: boolean) => void;
}

type Listener = (req: ConfirmRequest | null) => void;

const listeners = new Set<Listener>();
let currentRequest: ConfirmRequest | null = null;
const queue: ConfirmRequest[] = [];

function notify() {
  for (const fn of listeners) {
    fn(currentRequest);
  }
}

export function getAutoConfirmUntil(): number {
  try {
    const raw = window.sessionStorage.getItem(AUTO_CONFIRM_KEY);
    const ts = raw ? Number(raw) : 0;
    return Number.isFinite(ts) ? ts : 0;
  } catch {
    return 0;
  }
}

export function isAutoConfirmActive(): boolean {
  return Date.now() < getAutoConfirmUntil();
}

export function enableAutoConfirmForFiveMinutes(): void {
  try {
    window.sessionStorage.setItem(
      AUTO_CONFIRM_KEY,
      String(Date.now() + AUTO_CONFIRM_DURATION_MS)
    );
  } catch {
    // Ignore private mode / storage quota
  }
}

export function subscribeConfirmDialog(fn: Listener): () => void {
  listeners.add(fn);
  fn(currentRequest);
  return () => {
    listeners.delete(fn);
  };
}

export function resolveCurrentConfirm(accepted: boolean, autoFiveMin = false): void {
  if (accepted && autoFiveMin) {
    enableAutoConfirmForFiveMinutes();
  }
  const active = currentRequest;
  currentRequest = queue.shift() ?? null;
  notify();
  if (active) {
    active.resolve(accepted);
  }
  // If user enabled 5-minute auto-confirm, auto-resolve any queued confirm requests too
  if (accepted && autoFiveMin) {
    while (currentRequest && currentRequest.allowAutoConfirm !== false) {
      const next = currentRequest;
      currentRequest = queue.shift() ?? null;
      notify();
      next.resolve(true);
    }
  }
}

export function confirmAction(options: ConfirmOptions): Promise<boolean> {
  const allowAuto = options.allowAutoConfirm !== false;
  if (allowAuto && isAutoConfirmActive()) {
    return Promise.resolve(true);
  }
  return new Promise<boolean>((resolve) => {
    const req: ConfirmRequest = {
      title: options.title ?? "삭제 확인",
      message: options.message,
      confirmLabel: options.confirmLabel ?? "확인",
      danger: options.danger ?? true,
      allowAutoConfirm: allowAuto,
      resolve,
    };
    if (!currentRequest) {
      currentRequest = req;
      notify();
    } else {
      queue.push(req);
    }
  });
}
