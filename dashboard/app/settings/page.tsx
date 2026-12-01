"use client";

import { type FormEvent, useState } from "react";
import { agentText, agentTone } from "@/lib/desktop";
import { formatDateTime } from "@/lib/format";
import { MCP_URL, supabase } from "@/lib/supabase";
import { useDevice } from "@/lib/useDevice";
import { unwrap, useLoad } from "@/lib/useLoad";

type Token = { id: string; name: string; created_at: string; last_used_at: string | null };

const COLLECTOR = "second-brain-collector.mjs";

export default function SettingsPage() {
  const [version, setVersion] = useState(0);
  const [name, setName] = useState("");
  const [fresh, setFresh] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const device = useDevice();

  const tokens = useLoad(async () => unwrap(await supabase
    .from("api_tokens").select("id, name, created_at, last_used_at").order("created_at", { ascending: false })) as Token[], [version]);

  async function createToken(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setMessage(null);
    const { data, error } = await supabase.rpc("create_api_token", { p_name: name.trim() });
    if (error || !data) setMessage({ text: "Создать токен не получилось. Возможно, достигнут предел в 20 токенов.", error: true });
    else {
      setFresh(data as string);
      setName("");
      setVersion((v) => v + 1);
    }
    setBusy(false);
  }

  async function revoke(token: Token) {
    if (!window.confirm(`Отозвать токен «${token.name}»? Программа с этим токеном потеряет доступ.`)) return;
    const { error } = await supabase.from("api_tokens").delete().eq("id", token.id);
    if (error) setMessage({ text: "Отозвать токен не получилось.", error: true });
    setVersion((v) => v + 1);
  }

  async function changePassword(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    const { error } = await supabase.auth.updateUser({ password });
    setMessage(error
      ? { text: "Сменить пароль не получилось: он слишком простой или сессия устарела.", error: true }
      : { text: "Пароль изменён.", error: false });
    if (!error) setPassword("");
    setBusy(false);
  }

  return (
    <>
      <h1>Агенты и настройки</h1>
      <p className="lead">
        Токен — это пропуск, по которому программа обращается к базе от вашего имени. Заведите отдельный токен
        на каждое устройство или программу: тогда потерянный можно отозвать, не трогая остальные.
      </p>
      <p className={message?.error ? "note error" : "note"} role="status">{message?.text}</p>

      {device.status?.signed_in && (
        <>
          <h2>Это устройство</h2>
          <p>
            Приложение SBRezat уже сделало всё нужное на этом компьютере: выпустило свои токены, подключило агентов
            и раз в 15 минут отправляет новые сессии. Вручную здесь ничего настраивать не нужно.
          </p>
          {device.status.sync_off && (
            <p className="note error">
              Синхронизация для этой учётной записи выключена администратором: сессии с этого компьютера не отправляются.
              Включить её можно в разделе «Пользователи».
            </p>
          )}
          <ul className="tiles">
            {[{ name: "Claude Code", state: device.status.claude }, { name: "Codex", state: device.status.codex }].map((agent) => (
              <li key={agent.name} className="tile">
                <div>
                  <div className="tile-name">{agent.name}</div>
                  <div className="muted small">{agentText(agent.state)}</div>
                </div>
                <span className={`status ${agentTone(agent.state)}`} aria-hidden="true" />
              </li>
            ))}
          </ul>
          <ul className="rows">
            <li>
              <div className="static">
                <label className="check">
                  <input type="checkbox" checked={device.status.autostart} onChange={(e) => device.setAutostart(e.target.checked)} />
                  Запускать приложение вместе с системой
                </label>
              </div>
            </li>
          </ul>
          <p className="muted small">
            Уже открытые сессии агентов увидят базу после перезапуска. Окно можно закрыть: приложение останется
            в значке рядом с часами и продолжит отправлять сессии.
          </p>
        </>
      )}

      <h2>Токены</h2>
      {tokens.error && <p className="error">{tokens.error}</p>}
      <ul className="rows">
        {tokens.data?.length === 0 && <li className="empty">Токенов пока нет. Создайте первый ниже.</li>}
        {tokens.data?.map((token) => (
          <li key={token.id}>
            <div className="static">
              <div>
                <div className="row-title">{token.name}</div>
                <div className="row-meta">
                  <span>создан {formatDateTime(token.created_at)}</span>
                  <span>{token.last_used_at ? `использован ${formatDateTime(token.last_used_at)}` : "ещё не использовался"}</span>
                </div>
              </div>
              <button type="button" className="danger" onClick={() => revoke(token)}>Отозвать</button>
            </div>
          </li>
        ))}
      </ul>
      <form onSubmit={createToken} className="line" style={{ marginTop: 12 }}>
        <input required maxLength={100} value={name} onChange={(e) => setName(e.target.value)}
          placeholder="Название, например «Claude Code на ноутбуке»" aria-label="Название токена" />
        <button type="submit" className="primary" disabled={busy}>Создать токен</button>
      </form>

      {fresh && (
        <section className="sheet stack" style={{ marginTop: 16 }}>
          <strong>Скопируйте токен сейчас: после ухода со страницы он больше не будет показан.</strong>
          <code className="block">{fresh}</code>
          <span className="muted small">Подключить Claude Code — выполните в терминале:</span>
          <code className="block">{`claude mcp add --transport http --scope user second-brain ${MCP_URL} --header "Authorization: Bearer ${fresh}"`}</code>
          <span className="muted small">Для других агентов: адрес сервера MCP и заголовок Authorization: Bearer с этим токеном.</span>
          <code className="block">{MCP_URL}</code>
        </section>
      )}

      {!device.status && (
        <>
      <h2>Приложение SBRezat</h2>
      <p>
        Приложение делает всё на этой странице само: выпускает токены, подключает Claude Code и Codex и раз в 15 минут
        отправляет сессии. После установки достаточно войти в него тем же email и паролем.
      </p>
      <p>
        <a href="/downloads/SBRezat-Setup.exe" download>Скачать для Windows</a>
        {" · "}
        <a href="/downloads/SBRezat.dmg" download>Скачать для macOS</a>
      </p>
      <p className="muted small">
        Сборки не подписаны. Windows при первом запуске покажет «Неизвестный издатель»: нажмите «Подробнее», затем
        «Выполнить в любом случае». На macOS откройте приложение правой кнопкой мыши и выберите «Открыть».
      </p>

      <h2>Сборщик для командной строки</h2>
      <p className="muted small">Запасной способ для тех, кто не ставит приложение. Вместе с приложением его включать не нужно.</p>
      <p>
        Сборщик раз в 15 минут отправляет в общую базу новые сессии Claude Code и Codex с вашего компьютера.
        Ключи и пароли он скрывает до отправки. Нужен Node.js 18 или новее.
      </p>
      <ol className="atoms">
        <li><a href={`/${COLLECTOR}`} download>Скачайте сборщик</a> и откройте терминал в папке с ним.</li>
        <li>Создайте для него отдельный токен выше и сохраните: <code>node {COLLECTOR} setup</code></li>
        <li>Посмотрите, что уйдёт, ничего не отправляя: <code>node {COLLECTOR} sync --dry-run</code></li>
        <li>Включите отправку каждые 15 минут: <code>node {COLLECTOR} install</code></li>
        <li>
          По желанию, для Windows: значок рядом с часами с кнопкой «Синхронизировать сейчас» —{" "}
          <code>node {COLLECTOR} tray</code>
        </li>
      </ol>
      <p className="muted small">
        Отправляются все проекты, и их видит вся команда. Чтобы исключить проект, впишите часть его имени в список
        exclude в файле .second-brain/config.json в домашней папке. Выключить сборщик: <code>node {COLLECTOR} uninstall</code>.
      </p>
        </>
      )}

      <h2>Пароль</h2>
      <form onSubmit={changePassword} className="line" style={{ maxWidth: 520 }}>
        <input type="password" autoComplete="new-password" required minLength={8} value={password}
          onChange={(e) => setPassword(e.target.value)} placeholder="Новый пароль, от 8 символов" aria-label="Новый пароль" />
        <button type="submit" disabled={busy}>Сменить пароль</button>
      </form>
    </>
  );
}
