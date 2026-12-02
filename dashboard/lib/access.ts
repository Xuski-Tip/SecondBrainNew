"use client";

import { createContext, useContext } from "react";

// Вкладки, которые администратор может скрыть у пользователя.
export const TABS = [
  { key: "overview", href: "/overview", label: "Обзор" },
  { key: "graph", href: "/graph", label: "Граф" },
  { key: "projects", href: "/projects", label: "Проекты" },
  { key: "records", href: "/records", label: "Записи" },
  { key: "drive", href: "/drive", label: "Google Drive" },
  { key: "new", href: "/new", label: "Новая заметка" },
] as const;

// Уровень «инвестор» задаётся отдельно от ролей общей базы: он в неё не входит.
export const INVESTOR = "investor";
export const INVESTOR_LABEL = "Инвестор";

export const ROLE_LABEL: Record<string, string> = {
  reader: "Читатель",
  editor: "Редактор",
  admin: "Администратор",
};

// investor: человек видит только назначенные проекты и только через Claude; разделов сайта у него нет.
// sections: номера открытых разделов общей базы; у администратора — все. Это список для меню:
// сами записи закрытых разделов не отдаёт сервер.
export type Access = {
  userId: string; role: string | null; isAdmin: boolean; hidden: string[]; investor: boolean; sections: number[];
};

export const AccessContext = createContext<Access>({
  userId: "", role: null, isAdmin: false, hidden: [], investor: false, sections: [],
});
export const useAccess = () => useContext(AccessContext);

// Разделы только для администратора: пользователи, а также токены и подключение агентов.
// Участнику их знать не нужно: всё это за него делает приложение.
const ADMIN_ONLY = ["/admin", "/settings"];
export const isAdminOnly = (pathname: string) => ADMIN_ONLY.some((href) => pathname === href || pathname.startsWith(`${href}/`));

// Куда отправить человека, если раздел для него закрыт. null — открытых разделов нет.
export function firstOpen(access: Pick<Access, "isAdmin" | "hidden">): string | null {
  const tab = TABS.find((item) => !access.hidden.includes(item.key));
  return tab?.href ?? (access.isAdmin ? "/settings" : null);
}

// Главная страница с полем поиска в список скрываемых не входит: она открыта всегда,
// а само поле на ней скрывается вместе с записями.
export function tabOf(pathname: string): string | null {
  const tab = TABS.find((item) => pathname === item.href || pathname.startsWith(`${item.href}/`));
  return tab?.key ?? null;
}
