// Сайт, открытый в окне приложения SBRezat, может обращаться к приложению: узнать состояние устройства,
// запустить синхронизацию, поменять автозапуск, выйти. В обычном браузере приложения нет, и всё это скрыто.
// Какие команды доступны сайту, решает само приложение (desktop/src-tauri/capabilities/base-site.json).

export type DeviceStatus = {
  signed_in: boolean;
  email: string;
  sessions: number;
  last_sync: string | null;
  syncing: boolean;
  // Приложения старше этой настройки поля не присылают.
  sync_off?: boolean;
  claude: string;
  codex: string;
  autostart: boolean;
};

export type SyncStats = { sent: number; failed: number; masked: number; stopped: string | null };

export type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

type Host = { __TAURI__?: { core?: { invoke?: Invoke } }; __TAURI_INTERNALS__?: { invoke?: Invoke } };

export function desktopInvoke(host: unknown = typeof window === "undefined" ? undefined : window): Invoke | null {
  const candidate = host as Host | undefined;
  return candidate?.__TAURI__?.core?.invoke ?? candidate?.__TAURI_INTERNALS__?.invoke ?? null;
}

const AGENT_TEXT: Record<string, string> = {
  connected: "подключён",
  not_installed: "не установлен на этом компьютере",
  failed: "не удалось подключить",
  "": "не подключён",
};

export const agentText = (state: string) => AGENT_TEXT[state] ?? state;

// Цвет точки рядом с агентом: зелёная — подключён, оранжевая — подключить не удалось, серая — остальное.
export const agentTone = (state: string): "ok" | "warn" | "" => (state === "connected" ? "ok" : state === "failed" ? "warn" : "");

// Итог синхронизации одной строкой. null означает, что отправка уже шла и вторая не запускалась.
export function syncMessage(stats: SyncStats | null): { text: string; error: boolean } {
  if (!stats) return { text: "Синхронизация уже идёт.", error: false };
  if (stats.stopped) return { text: stats.stopped, error: true };
  if (stats.failed > 0) return { text: `Отправлено: ${stats.sent}. Не удалось отправить: ${stats.failed}.`, error: true };
  if (stats.sent > 0) return { text: `Отправлено: ${stats.sent}. Скрыто секретов: ${stats.masked}.`, error: false };
  return { text: "Новых сессий нет.", error: false };
}
