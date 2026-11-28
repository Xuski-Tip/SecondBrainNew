"use client";

import { createContext, useContext } from "react";

// Вкладки, которые администратор может скрыть у пользователя.
// «Агенты и настройки» скрыть нельзя: там пароль и токены самого пользователя.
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

export function tabOf(pathname: string): string | null {
  if (pathname === "/") return "overview";
  const tab = TABS.find((item) => item.href !== "/" && pathname.startsWith(item.href));
  return tab?.key ?? null;
}
