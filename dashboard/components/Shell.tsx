"use client";

import type { Session } from "@supabase/supabase-js";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { type ReactNode, Suspense, useEffect, useState } from "react";
import { type Access, AccessContext, firstOpen, isAdminOnly, TABS, tabOf } from "@/lib/access";
import { desktopInvoke } from "@/lib/desktop";
import { SECTIONS } from "@/lib/sections";
import { SHARED_SPACE_ID, supabase } from "@/lib/supabase";
import DeviceBar from "./DeviceBar";
import { Icon, Mark } from "./Icon";
import InvestorHome from "./InvestorHome";
import Login from "./Login";
import SectionNav from "./SectionNav";

export default function Shell({ children }: { children: ReactNode }) {
  // undefined — ещё не знаем, есть ли сессия; null — её нет.
  const [session, setSession] = useState<Session | null | undefined>(undefined);
  const [access, setAccess] = useState<Access | null>(null);
  const pathname = usePathname();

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
      supabase.from("profiles").select("hidden_tabs, investor").eq("id", userId).maybeSingle(),
      supabase.from("section_access").select("section_id").eq("user_id", userId),
    ]).then(([member, profile, grants]) => {
      if (!alive) return;
      const role = (member.data?.role as string | undefined) ?? null;
      const open = (grants.data ?? []).map((row) => row.section_id as number);
      setAccess({
        userId,
        role,
        isAdmin: role === "admin",
        hidden: (profile.data?.hidden_tabs as string[] | undefined) ?? [],
        investor: profile.data?.investor === true,
        sections: role === "admin" ? SECTIONS.map((section) => section.id) : open.sort((a, b) => a - b),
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
        <div className="brand" style={{ padding: 0, marginBottom: 28 }}><Mark />SBRezat</div>
        <InvestorHome />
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

  const visible = TABS.filter((tab) => !access.hidden.includes(tab.key));
  const manage = access.isAdmin
    ? [
        { key: "settings", href: "/settings", label: "Агенты и настройки" },
        { key: "admin", href: "/admin", label: "Пользователи" },
      ]
    : [];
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
          <Link href="/" className="brand"><Mark />SBRezat</Link>
          <nav aria-label="Разделы">
            {canSearch && (
              <>
                <Link href="/" aria-current={isActive("/") ? "page" : undefined}><Icon name="spark" />Ассистент</Link>
                <Link href="/search" aria-current={isActive("/search") ? "page" : undefined}><Icon name="search" />Поиск</Link>
              </>
            )}
            {visible.map((item) => (
              <Link key={item.href} href={item.href} aria-current={isActive(item.href) ? "page" : undefined}>
                <Icon name={item.key} />{item.label}
              </Link>
            ))}
            {canSearch && access.sections.length > 0 && (
              <Suspense fallback={null}><SectionNav sections={access.sections} /></Suspense>
            )}
            <span className="gap" aria-hidden="true" />
            <Link href="/connect" aria-current={isActive("/connect") ? "page" : undefined}><Icon name="link" />Подключить Claude</Link>
            {manage.map((item) => (
              <Link key={item.href} href={item.href} aria-current={isActive(item.href) ? "page" : undefined}>
                <Icon name={item.key} />{item.label}
              </Link>
            ))}
          </nav>
          <DeviceBar />
          <div className="side-foot">
            <span className="muted small ellipsis" title={session.user.email ?? ""}>{session.user.email}</span>
            <button type="button" className="icon-only" onClick={signOut} aria-label="Выйти" title="Выйти">
              <Icon name="out" />
            </button>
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
