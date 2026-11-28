"use client";

import { createContext, useContext } from "react";

// Вкладки, которые администратор может скрыть у пользователя.
export const TABS = [
  { key: "overview", href: "/", label: "Обзор" },
  { key: "graph", href: "/graph", label: "Граф" },
  { key: "projects", href: "/projects", label: "Проекты" },
  { key: "records", href: "/records", label: "Записи" },
  { key: "new", href: "/new", label: "Новая заметка" },
] as const;

export const ROLE_LABEL: Record<string, string> = {
  reader: "Читатель",
  editor: "Редактор",
  admin: "Администратор",
};

export type Access = { userId: string; role: string | null; isAdmin: boolean; hidden: string[] };

export const AccessContext = createContext<Access>({ userId: "", role: null, isAdmin: false, hidden: [] });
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

export function tabOf(pathname: string): string | null {
  if (pathname === "/") return "overview";
  const tab = TABS.find((item) => item.href !== "/" && pathname.startsWith(item.href));
  return tab?.key ?? null;
}
