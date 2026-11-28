"use client";

import { ago, plural } from "@/lib/format";
import { useDevice } from "@/lib/useDevice";

// Блок в боковой колонке: виден только в приложении SBRezat и только пока оно подключено к базе.
export default function DeviceBar() {
  const { status, busy, note, sync } = useDevice();
  if (!status?.signed_in) return null;
  const working = busy || status.syncing;

  return (
    <section className="device" aria-label="Это устройство">
      <span className="device-title">Это устройство</span>
      <span className="small">{plural(status.sessions, "сессия", "сессии", "сессий")} в базе</span>
      <span className="muted small">
        {status.last_sync ? `Синхронизация: ${ago(status.last_sync)}` : "Синхронизаций ещё не было"}
      </span>
      <button type="button" onClick={sync} disabled={working}>
        {working ? "Синхронизация идёт…" : "Синхронизировать сейчас"}
      </button>
      {note && <span className={note.error ? "small error" : "muted small"} role="status">{note.text}</span>}
    </section>
  );
}
