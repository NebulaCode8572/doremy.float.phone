"use client";

import { useEffect } from "react";

export function PWARegistrar() {
  useEffect(() => {
    if (process.env.NODE_ENV !== "production") return;
    if (!("serviceWorker" in navigator)) return;

    let cancelled = false;
    const register = () => {
      if (cancelled) return;
      navigator.serviceWorker.register("/sw.js", {
        scope: "/",
        // 不允许浏览器用 HTTP 缓存里的旧 sw.js 判断是否有新版本。
        updateViaCache: "none",
      }).then((registration) => {
        // 注册后主动检查一次；页面回到前台/网络恢复时也会再次检查。
        void registration.update().catch(() => undefined);
        const refreshWorker = () => {
          if (document.visibilityState === "visible" && navigator.onLine) {
            void registration.update().catch(() => undefined);
          }
        };
        window.addEventListener("focus", refreshWorker);
        window.addEventListener("online", refreshWorker);
        document.addEventListener("visibilitychange", refreshWorker);
      }).catch((error) => {
        console.warn("[PWA] Service worker registration failed:", error);
      });
    };

    if (document.readyState === "complete") {
      register();
      return () => {
        cancelled = true;
      };
    }

    window.addEventListener("load", register, { once: true });
    return () => {
      cancelled = true;
      window.removeEventListener("load", register);
    };
  }, []);

  return null;
}
