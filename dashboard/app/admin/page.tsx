"use client";

import { type FormEvent, useState } from "react";
import { INVESTOR, INVESTOR_LABEL, ROLE_LABEL, TABS, useAccess } from "@/lib/access";
import { formatDate, formatDateTime, plural } from "@/lib/format";
import { type Grant, PRESETS, SECTIONS, presetOf, sectionLabel, toggleRead, toggleWrite } from "@/lib/sections";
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
  investor: boolean;
  project_ids: string[];
  sync_enabled: boolean;
  sections: Grant[];
};

type Project = { id: string; name: string; records: number };

const ROLE_HELP: Record<string, string> = {
  reader: "читает открытые ему разделы, ничего не меняет",
  editor: "читает открытые разделы, сохраняет заметки и сессии",
  admin: "видит все разделы и управляет пользователями",
  [INVESTOR]: "видит через Claude только отмеченные проекты, но по ним всё: пересказ и записи",
};

const LEVELS: Record<string, string> = { ...ROLE_LABEL, [INVESTOR]: INVESTOR_LABEL };

export default function AdminPage() {
  const access = useAccess();
  const [version, setVersion] = useState(0);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [role, setRole] = useState("editor");
  const [sync, setSync] = useState(true);
  const [preset, setPreset] = useState("employee");
  const [passwords, setPasswords] = useState<Record<string, string>>({});

  const loaded = useLoad(() => adminCall<{ users: User[]; projects: Project[] }>("list"), [version]);
  const users = { ...loaded, data: loaded.data?.users };
  const projects = loaded.data?.projects ?? [];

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
    // Инвестор сессий не отправляет вовсе, поэтому выключатель к нему не относится.
    const sections = role === "reader" || role === "editor" ? PRESETS[preset]?.grants ?? [] : [];
    const payload = { email: email.trim(), password, role, sync: role === INVESTOR ? true : sync, sections };
    if (await run("create", payload, `Пользователь ${email.trim()} создан.`)) {
      setEmail("");
      setPassword("");
      setSync(true);
    }
  }

  function toggleTab(user: User, key: string) {
    const hidden = user.hidden_tabs.includes(key) ? user.hidden_tabs.filter((tab) => tab !== key) : [...user.hidden_tabs, key];
    run("set_tabs", { user_id: user.id, hidden_tabs: hidden }, `Вкладки для ${user.email} обновлены.`);
  }

  function setSections(user: User, sections: Grant[]) {
    run("set_sections", { user_id: user.id, sections }, `Разделы для ${user.email} обновлены.`);
  }

  function toggleSync(user: User) {
    const enabled = !user.sync_enabled;
    run("set_sync", { user_id: user.id, enabled },
      `Синхронизация для ${user.email} ${enabled ? "включена" : "выключена: новые сессии в базу не попадут"}.`);
  }

  function toggleProject(user: User, id: string) {
    const ids = user.project_ids.includes(id) ? user.project_ids.filter((item) => item !== id) : [...user.project_ids, id];
    run("set_projects", { user_id: user.id, project_ids: ids }, `Проекты для ${user.email} обновлены.`);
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
        Здесь вы заводите людей, назначаете роли и решаете, какие разделы базы открыты каждому.
      </p>
      <p className={message?.error ? "note error" : "note"} role="status">{message?.text}</p>

      <h2>Новый пользователь</h2>
      <form onSubmit={create} className="sheet stack" style={{ maxWidth: 560 }}>
        <label>
          Email
          <input type="email" required autoComplete="off" value={email} onChange={(e) => setEmail(e.target.value)} />
        </label>
        <label>
          Пароль, от 8 символов
          <input type="text" required minLength={8} maxLength={72} autoComplete="off" value={password}
            onChange={(e) => setPassword(e.target.value)} />
        </label>
        <label>
          Роль
          <select value={role} onChange={(e) => setRole(e.target.value)}>
            {Object.entries(LEVELS).map(([id, label]) => <option key={id} value={id}>{label} — {ROLE_HELP[id]}</option>)}
          </select>
        </label>
        {(role === "reader" || role === "editor") && (
          <label>
            Разделы базы
            <select value={preset} onChange={(e) => setPreset(e.target.value)}>
              {Object.entries(PRESETS).map(([id, item]) => (
                <option key={id} value={id}>{item.label} — {item.grants.map((grant) => sectionLabel(grant.id)).join(", ")}</option>
              ))}
              <option value="">Пока без разделов</option>
            </select>
          </label>
        )}
        {role !== INVESTOR && (
          <label className="check">
            <input type="checkbox" checked={sync} onChange={(e) => setSync(e.target.checked)} />
            Отправлять сессии этого человека в базу
          </label>
        )}
        <p className="muted small" style={{ margin: 0 }}>
          Письмо не отправляется: передайте человеку email и пароль сами. Сменить пароль позже можно здесь же,
          в карточке пользователя.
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
                  Уровень доступа
                  <select value={user.investor ? INVESTOR : user.role ?? ""} disabled={self || busy}
                    onChange={(e) => run("set_role", { user_id: user.id, role: e.target.value }, `Уровень доступа для ${user.email} изменён.`)}>
                    {!user.role && !user.investor && <option value="">нет доступа</option>}
                    {Object.entries(LEVELS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
                  </select>
                  {self && <span className="small">Свою роль изменить нельзя, чтобы база не осталась без администратора.</span>}
                </label>

                {user.investor ? (
                  <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
                    <legend className="muted small" style={{ padding: 0, marginBottom: 4 }}>
                      Открытые проекты{user.project_ids.length === 0 && " — пока ни одного, человек ничего не увидит"}
                    </legend>
                    <div className="checks">
                      {projects.map((project) => (
                        <label key={project.id} className="check small">
                          <input type="checkbox" disabled={busy}
                            checked={user.project_ids.includes(project.id)} onChange={() => toggleProject(user, project.id)} />
                          {project.name}
                        </label>
                      ))}
                    </div>
                  </fieldset>
                ) : (
                  <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
                    <legend className="muted small" style={{ padding: 0, marginBottom: 4 }}>Вкладки меню</legend>
                    {TABS.map((tab) => (
                      <label key={tab.key} style={{ flexDirection: "row", alignItems: "center", gap: 8, color: "var(--ink)", fontSize: "0.9375rem" }}>
                        <input type="checkbox" style={{ width: "auto" }} disabled={busy}
                          checked={!user.hidden_tabs.includes(tab.key)} onChange={() => toggleTab(user, tab.key)} />
                        {tab.label}
                      </label>
                    ))}
                  </fieldset>
                )}
              </div>

              {!user.investor && user.role === "admin" && (
                <p className="muted small" style={{ margin: "14px 0 0" }}>Администратору открыты все разделы базы.</p>
              )}
              {!user.investor && user.role && user.role !== "admin" && (
                <fieldset className="grants">
                  <legend>
                    Разделы базы{user.sections.length === 0 && " — ни одного, человек видит только собственные записи"}
                  </legend>
                  <div className="seg">
                    {Object.entries(PRESETS).map(([id, item]) => (
                      <button key={id} type="button" disabled={busy} aria-pressed={presetOf(user.sections) === id}
                        onClick={() => setSections(user, item.grants)}>{item.label}</button>
                    ))}
                  </div>
                  <div className="grant-grid">
                    {SECTIONS.map((section) => {
                      const grant = user.sections.find((item) => item.id === section.id);
                      return (
                        <div className="grant" key={section.id}>
                          <label className="check">
                            <input type="checkbox" disabled={busy} checked={Boolean(grant)}
                              onChange={() => setSections(user, toggleRead(user.sections, section.id))} />
                            {sectionLabel(section.id)}
                          </label>
                          <label className="check minor">
                            <input type="checkbox" disabled={busy || !grant || user.role === "reader"} checked={Boolean(grant?.write)}
                              aria-label={`${sectionLabel(section.id)}: может менять`}
                              onChange={() => setSections(user, toggleWrite(user.sections, section.id))} />
                            может менять
                          </label>
                        </div>
                      );
                    })}
                  </div>
                </fieldset>
              )}

              {!user.investor && (
                <label className="check" style={{ marginTop: 14 }}>
                  <input type="checkbox" disabled={busy} checked={user.sync_enabled} onChange={() => toggleSync(user)} />
                  Отправлять сессии в базу
                  {!user.sync_enabled && <span className="muted small"> — выключено, сессии этого человека не принимаются</span>}
                </label>
              )}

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

      <h2>Разделы базы</h2>
      <p>
        Общая база поделена на десять разделов. Человек видит записи только из открытых ему разделов — на сайте,
        в поиске и через своего агента. Собственные записи он видит всегда, в каком бы разделе они ни лежали.
      </p>
      <p className="muted small">
        Кнопки «Сотрудник» и «Разработчик» расставляют галочки по заготовке, дальше список можно править вручную.
        «Может менять» разрешает исправлять и удалять чужие записи раздела; у читателя этого права нет вовсе.
        Сессии агентов попадают в «09 История ИИ», заметки — в «10 Входящие»; перенести запись в другой раздел
        можно на её странице.
      </p>

      <h2>Синхронизация</h2>
      <p>
        Приложение SBRezat раз в 15 минут отправляет в базу рабочие сессии человека целиком. Снимите галочку
        «Отправлять сессии в базу», и база перестанет принимать его сессии: сервер откажет, а приложение не станет
        их отправлять. Читать базу и спрашивать её через агента человек сможет, как и раньше.
      </p>
      <p className="muted small">
        Выключатель действует сразу и на всех компьютерах человека. Уже сохранённые записи он не удаляет, и заметки,
        которые агент сохраняет по просьбе человека, по-прежнему попадают в базу. Сделанное при снятой галочке
        в базу не попадёт и после её возврата: отправляться будут новые сессии и те прежние, что человек продолжил, —
        продолжившаяся сессия уходит целиком.
      </p>

      <h2>Инвесторы</h2>
      <p>
        Инвестор не видит сайт и общую базу. Он подключает базу к своему Claude и спрашивает обычным языком,
        как идёт работа и какие есть задачи. Отмеченный проект открывается ему целиком: пересказ работы, решения,
        задачи, исправления и полный текст записей. Остальные проекты он не видит совсем.
      </p>
      <p>
        Запись — это рабочая сессия целиком, с перепиской и фрагментами кода. Ключи и пароли в записях скрыты ещё при сборе,
        остальное инвестор увидит как есть. Отметка проекта действует сразу; чтобы Claude увидел новый проект,
        инвестору достаточно спросить заново.
      </p>
      <p className="muted small">
        Создайте пользователя с уровнем «Инвестор», отметьте ему проекты и передайте адрес сайта, email и пароль.
        Инструкцию по подключению он увидит сам после входа на сайт.
      </p>

      <p className="muted small" style={{ marginTop: 24 }}>
        Скрытие вкладок меню убирает их только из этого интерфейса. Доступ к самим данным задают разделы базы:
        их проверяет сервер, в том числе для агента, который ходит в базу по токену.
      </p>
    </>
  );
}
