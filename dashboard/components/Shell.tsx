"use client";

import type { Session } from "@supabase/supabase-js";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { type FormEvent, type ReactNode, useEffect, useState } from "react";
import { type Access, AccessContext, firstOpen, isAdminOnly, TABS, tabOf } from "@/lib/access";
import { desktopInvoke } from "@/lib/desktop";
import { SHARED_SPACE_ID, supabase } from "@/lib/supabase";
import DeviceBar from "./DeviceBar";
import InvestorHome from "./InvestorHome";
import Login from "./Login";

export default function Shell({ children }: { children: ReactNode }) {
  // undefined — ещё не знаем, есть ли сессия; null — её нет.
  const [session, setSession] = useState<Session | null | undefined>(undefined);
  const [access, setAccess] = useState<Access | null>(null);
  const [query, setQuery] = useState("");
  const pathname = usePathname();
  const router = useRouter();

  useEffect(() => {
    const { data } = supabase.auth.onAuthStateChange((_event, next) => setSession(next));
    return () => data.subscription.unsubscribe();
  }, []);

  const userId = session?.user.id;
  useEffect(() => {
    if (!userId) {
      setAccess(null);
      return;
    }
    let alive = true;
    // Роль и скрытые вкладки. Если загрузить не удалось, показываем всё, кроме управления:
    // скрытие вкладок — удобство интерфейса, а права на данные проверяет сервер.
    Promise.all([
      supabase.from("space_members").select("role").eq("space_id", SHARED_SPACE_ID).eq("user_id", userId).maybeSingle(),
      supabase.from("profiles").select("hidden_tabs, investor, investor_records").eq("id", userId).maybeSingle(),
    ]).then(([member, profile]) => {
      if (!alive) return;
      const role = (member.data?.role as string | undefined) ?? null;
      setAccess({
        userId,
        role,
        isAdmin: role === "admin",
        hidden: (profile.data?.hidden_tabs as string[] | undefined) ?? [],
        investor: profile.data?.investor === true,
        investorRecords: profile.data?.investor === true && profile.data?.investor_records === true,
      });
    });
    return () => {
      alive = false;
    };
  }, [userId]);

  if (session === undefined) return null;
  if (session === null) return <Login />;
  // Страница разрешения доступа для коннектора: без меню, одинаковая для команды и инвесторов.
  if (pathname.startsWith("/oauth/consent")) return <main className="login">{children}</main>;
  if (!access) return null;
  // У инвестора разделов сайта нет: только список его проектов и инструкция по подключению к Claude.
  if (access.investor) {
    return (
      <main className="main" style={{ margin: "0 auto", maxWidth: 760 }}>
        <InvestorHome records={access.investorRecords} />
        <p className="muted small" style={{ marginTop: 32 }}>
          {session.user.email}{" · "}
          <button type="button" className="quiet" onClick={() => supabase.auth.signOut()}>Выйти</button>
        </p>
      </main>
    );
  }

  async function signOut() {
    const invoke = desktopInvoke();
    // В приложении выход отключает и само устройство, поэтому сначала спрашиваем.
    const question = "Выйти из учётной записи? Сессии с этого компьютера перестанут отправляться, а Claude Code и Codex потеряют доступ к базе.";
    if (invoke && !window.confirm(question)) return;
    await supabase.auth.signOut();
    // Приложение убирает свои токены и возвращает окно на форму входа.
    if (invoke) await invoke("sign_out").catch(() => undefined);
  }

  function search(event: FormEvent) {
    event.preventDefault();
    const value = query.trim();
    if (value) router.push(`/search?q=${encodeURIComponent(value)}`);
  }

  const visible = TABS.filter((tab) => !access.hidden.includes(tab.key));
  const nav = [
    ...visible,
    ...(access.isAdmin
      ? [
          { key: "settings", href: "/settings", label: "Агенты и настройки" },
          { key: "admin", href: "/admin", label: "Пользователи" },
        ]
      : []),
  ];
  const isActive = (href: string) => (href === "/" ? pathname === "/" : pathname.startsWith(href));
  const currentTab = tabOf(pathname);
  // Поиск открывает записи, поэтому скрывается вместе с ними.
  const canSearch = !access.hidden.includes("records");
  const blocked = (currentTab !== null && access.hidden.includes(currentTab)) || (pathname.startsWith("/search") && !canSearch);
  const adminOnly = isAdminOnly(pathname) && !access.isAdmin;
  const fallback = firstOpen(access);

  return (
    <AccessContext.Provider value={access}>
      <div className="shell">
        <aside className="side">
          <Link href={fallback ?? "/"} className="brand">Второй мозг</Link>
          {canSearch && (
            <form onSubmit={search} role="search">
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Поиск по базе"
                aria-label="Поиск по базе"
                maxLength={1000}
              />
            </form>
          )}
          <nav aria-label="Разделы">
            {nav.map((item) => (
              <Link key={item.href} href={item.href} aria-current={isActive(item.href) ? "page" : undefined}>
                {item.label}
              </Link>
            ))}
          </nav>
          <DeviceBar />
          <div className="side-foot">
            <span className="muted small ellipsis" title={session.user.email ?? ""}>{session.user.email}</span>
            <button type="button" className="quiet" onClick={signOut}>Выйти</button>
          </div>
        </aside>
        <main className="main">
          {blocked || adminOnly ? (
            <>
              <h1>Раздел недоступен</h1>
              <p className="lead">
                {adminOnly ? "Этот раздел открыт только администратору." : "Администратор скрыл этот раздел для вашей учётной записи."}{" "}
                {fallback && <Link href={fallback}>Перейти к доступному разделу</Link>}
              </p>
            </>
          ) : children}
        </main>
      </div>
    </AccessContext.Provider>
  );
}
