"use client";

import { useCallback, useEffect, useState } from "react";
import { type DeviceStatus, desktopInvoke, type SyncStats, syncMessage } from "./desktop";

const REFRESH_MS = 30_000;

// Состояние приложения SBRezat на этом компьютере. В обычном браузере status остаётся null.
export function useDevice() {
  const [status, setStatus] = useState<DeviceStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; error: boolean } | null>(null);

  const refresh = useCallback(async () => {
    const invoke = desktopInvoke();
    if (!invoke) return;
    try {
      setStatus(await invoke<DeviceStatus>("get_status"));
    } catch {
      // Приложение не ответило: оставляем прежнее состояние, следующая попытка — по расписанию.
    }
  }, []);

  useEffect(() => {
    refresh();
    // Фоновая отправка идёт раз в 15 минут; подписи обновляются сами, без перезагрузки страницы.
    const timer = window.setInterval(refresh, REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const sync = useCallback(async () => {
    const invoke = desktopInvoke();
    if (!invoke) return;
    setBusy(true);
    setNote(null);
    try {
      setNote(syncMessage(await invoke<SyncStats | null>("sync_now")));
    } catch (error) {
      setNote({ text: typeof error === "string" ? error : "Синхронизация не удалась.", error: true });
    }
    setBusy(false);
    refresh();
  }, [refresh]);

  const setAutostart = useCallback(async (enabled: boolean) => {
    const invoke = desktopInvoke();
    if (!invoke) return;
    try {
      setStatus(await invoke<DeviceStatus>("set_autostart", { enabled }));
    } catch {
      setNote({ text: "Изменить автозапуск не получилось.", error: true });
    }
  }, []);

  return { status, busy, note, sync, setAutostart };
}
