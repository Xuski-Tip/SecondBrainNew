"use client";

import { type FormEvent, useState } from "react";
import { ROLE_LABEL, TABS, useAccess } from "@/lib/access";
import { formatDate, formatDateTime, plural } from "@/lib/format";
import { adminCall } from "@/lib/supabase";
import { useLoad } from "@/lib/useLoad";

type User = {
  id: string;
  email: string;
  display_name: string | null;
  role: string | null;
  hidden_tabs: string[];
  created_at: string;
  last_sign_in_at: string | null;
  records: number;
};

const ROLE_HELP: Record<string, string> = {
  reader: "видит общую базу, но не пишет в неё",
  editor: "читает и пишет в общую базу",
  admin: "всё, что редактор, плюс управление пользователями",
};

export default function AdminPage() {
  const access = useAccess();
  const [version, setVersion] = useState(0);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [role, setRole] = useState("editor");
  const [passwords, setPasswords] = useState<Record<string, string>>({});

  const users = useLoad(async () => (await adminCall<{ users: User[] }>("list")).users, [version]);

  // Выполняет действие, показывает результат и перечитывает список.
  async function run(action: string, payload: Record<string, unknown>, done: string) {
    setBusy(true);
    setMessage(null);
    try {
      await adminCall(action, payload);
      setMessage({ text: done, error: false });
      setVersion((v) => v + 1);
      return true;
    } catch (err) {
      setMessage({ text: err instanceof Error ? err.message : "Не получилось выполнить действие.", error: true });
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function create(event: FormEvent) {
    event.preventDefault();
    if (await run("create", { email: email.trim(), password, role }, `Пользователь ${email.trim()} создан.`)) {
      setEmail("");
      setPassword("");
    }
  }

  function toggleTab(user: User, key: string) {
    const hidden = user.hidden_tabs.includes(key) ? user.hidden_tabs.filter((tab) => tab !== key) : [...user.hidden_tabs, key];
    run("set_tabs", { user_id: user.id, hidden_tabs: hidden }, `Вкладки для ${user.email} обновлены.`);
  }

  async function setUserPassword(event: FormEvent, user: User) {
    event.preventDefault();
    if (await run("set_password", { user_id: user.id, password: passwords[user.id] ?? "" }, `Пароль для ${user.email} изменён.`)) {
      setPasswords((all) => ({ ...all, [user.id]: "" }));
    }
  }

  function remove(user: User) {
    const warning = `Удалить ${user.email}? Его личное хранилище и токены удалятся без возможности восстановления. ` +
      `Записи в общей базе (${user.records}) останутся.`;
    if (window.confirm(warning)) run("delete", { user_id: user.id }, `Пользователь ${user.email} удалён.`);
  }

  return (
    <>
      <h1>Пользователи</h1>
      <p className="lead">
        Здесь вы заводите людей, назначаете роли и решаете, какие разделы каждый видит в меню.
      </p>
      <p className={message?.error ? "note error" : "note"} role="status">{message?.text}</p>

      <h2>Новый пользователь</h2>
      <form onSubmit={create} className="sheet stack" style={{ maxWidth: 560 }}>
        <label>
          Email
          <input type="email" required autoComplete="off" value={email} onChange={(e) => setEmail(e.target.value)} />
        </label>
        <label>
          Временный пароль, от 8 символов
          <input type="text" required minLength={8} maxLength={72} autoComplete="off" value={password}
            onChange={(e) => setPassword(e.target.value)} />
        </label>
        <label>
          Роль
          <select value={role} onChange={(e) => setRole(e.target.value)}>
            {Object.entries(ROLE_LABEL).map(([id, label]) => <option key={id} value={id}>{label} — {ROLE_HELP[id]}</option>)}
          </select>
        </label>
        <p className="muted small" style={{ margin: 0 }}>
          Письмо не отправляется: передайте человеку email и пароль сами. После входа он сменит пароль в разделе
          «Агенты и настройки».
        </p>
        <div><button type="submit" className="primary" disabled={busy}>Создать пользователя</button></div>
      </form>

      <h2>Все пользователи</h2>
      {users.error && <p className="error">{users.error}</p>}
      {users.loading && !users.data && <p className="muted">Загружаю список…</p>}
      <div className="stack">
        {users.data?.map((user) => {
          const self = user.id === access.userId;
          return (
            <section className="plain" key={user.id}>
              <div className="row-title">{user.email}{self && <span className="muted"> — это вы</span>}</div>
              <div className="row-meta">
                <span>создан {formatDate(user.created_at)}</span>
                <span>{user.last_sign_in_at ? `последний вход ${formatDateTime(user.last_sign_in_at)}` : "ещё не входил"}</span>
                <span>{plural(user.records, "запись", "записи", "записей")}</span>
              </div>

              <div className="cols" style={{ marginTop: 14 }}>
                <label>
                  Роль в общей базе
                  <select value={user.role ?? ""} disabled={self || busy}
                    onChange={(e) => run("set_role", { user_id: user.id, role: e.target.value }, `Роль для ${user.email} изменена.`)}>
                    {!user.role && <option value="">нет доступа</option>}
                    {Object.entries(ROLE_LABEL).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
                  </select>
                  {self && <span className="small">Свою роль изменить нельзя, чтобы база не осталась без администратора.</span>}
                </label>

                <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
                  <legend className="muted small" style={{ padding: 0, marginBottom: 4 }}>Видимые разделы</legend>
                  {TABS.map((tab) => (
                    <label key={tab.key} style={{ flexDirection: "row", alignItems: "center", gap: 8, color: "var(--ink)", fontSize: "0.9375rem" }}>
                      <input type="checkbox" style={{ width: "auto" }} disabled={busy}
                        checked={!user.hidden_tabs.includes(tab.key)} onChange={() => toggleTab(user, tab.key)} />
                      {tab.label}
                    </label>
                  ))}
                </fieldset>
              </div>

              <form onSubmit={(e) => setUserPassword(e, user)} className="line" style={{ marginTop: 14, maxWidth: 520 }}>
                <input type="text" required minLength={8} maxLength={72} autoComplete="off" placeholder="Новый пароль, от 8 символов"
                  aria-label={`Новый пароль для ${user.email}`} value={passwords[user.id] ?? ""}
                  onChange={(e) => setPasswords((all) => ({ ...all, [user.id]: e.target.value }))} />
                <button type="submit" disabled={busy}>Задать пароль</button>
                {!self && <button type="button" className="danger" disabled={busy} onClick={() => remove(user)}>Удалить</button>}
              </form>
            </section>
          );
        })}
      </div>

      <p className="muted small" style={{ marginTop: 24 }}>
        Скрытие разделов убирает их из меню и закрывает страницы в этом интерфейсе. Доступ к самим данным задаёт роль:
        агент пользователя по-прежнему может искать по общей базе через свой токен.
      </p>
    </>
  );
}
