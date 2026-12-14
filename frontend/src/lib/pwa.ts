import { useCallback, useEffect, useState } from "react";

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
}

let deferredPrompt: BeforeInstallPromptEvent | null = null;
const listeners = new Set<() => void>();

function notifyListeners() {
  for (const fn of listeners) {
    fn();
  }
}

if (typeof window !== "undefined") {
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    deferredPrompt = event as BeforeInstallPromptEvent;
    notifyListeners();
  });

  window.addEventListener("appinstalled", () => {
    deferredPrompt = null;
    notifyListeners();
  });
}

function checkIsStandalone(): boolean {
  if (typeof window === "undefined") return false;
  const nav = window.navigator as Navigator & { standalone?: boolean };
  return (
    window.matchMedia("(display-mode: standalone)").matches ||
    nav.standalone === true
  );
}

function checkIsIos(): boolean {
  if (typeof window === "undefined") return false;
  return /iphone|ipad|ipod/i.test(window.navigator.userAgent);
}

export function usePwaInstall() {
  const [canInstall, setCanInstall] = useState(() => Boolean(deferredPrompt));
  const [isStandalone, setIsStandalone] = useState(() => checkIsStandalone());

  useEffect(() => {
    const sync = () => {
      setCanInstall(Boolean(deferredPrompt));
      setIsStandalone(checkIsStandalone());
    };
    listeners.add(sync);

    const mq = window.matchMedia("(display-mode: standalone)");
    mq.addEventListener?.("change", sync);

    return () => {
      listeners.delete(sync);
      mq.removeEventListener?.("change", sync);
    };
  }, []);

  const promptInstall = useCallback(async (): Promise<"accepted" | "dismissed" | "unavailable"> => {
    if (!deferredPrompt) return "unavailable";
    const ev = deferredPrompt;
    deferredPrompt = null;
    notifyListeners();
    await ev.prompt();
    const choice = await ev.userChoice;
    if (choice.outcome === "accepted") {
      setIsStandalone(true);
    }
    return choice.outcome;
  }, []);

  return {
    isStandalone,
    canInstall,
    isIos: checkIsIos(),
    promptInstall,
  };
}
