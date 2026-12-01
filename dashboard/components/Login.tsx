"use client";

import { usePathname } from "next/navigation";
import { type FormEvent, useEffect, useState } from "react";
import { desktopInvoke } from "@/lib/desktop";
import { Mark } from "./Icon";
import { supabase } from "@/lib/supabase";

function errorText(error: { code?: string; status?: number }): string {
  if (error.code === "invalid_credentials") return "Неверный email или пароль.";
  if (error.code === "email_not_confirmed") return "Сначала подтвердите email по ссылке из письма.";
  if (error.code === "over_email_send_rate_limit" || error.status === 429) return "Слишком много попыток, попробуйте позже.";
  return "Войти не получилось. Проверьте данные и попробуйте ещё раз.";
}

export default function Login() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  // В окне приложения ссылки на его же установщик не нужны.
  const [inApp, setInApp] = useState(false);
  useEffect(() => setInApp(desktopInvoke() !== null), []);
  // Человек пришёл из Claude подключать базу: после входа он попадёт на страницу разрешения.
  const connecting = usePathname().startsWith("/oauth/consent");

  async function signIn(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setMessage(null);
    const { error } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
    if (error) setMessage({ text: errorText(error), error: true });
    setBusy(false);
  }

  async function sendLink() {
    if (!email.trim()) {
      setMessage({ text: "Укажите email.", error: true });
      return;
    }
    setBusy(true);
    setMessage(null);
    const { error } = await supabase.auth.signInWithOtp({
      email: email.trim(),
      options: { shouldCreateUser: false, emailRedirectTo: window.location.origin },
    });
    setMessage(error
      ? { text: errorText(error), error: true }
      : { text: "Если такой пользователь есть, ссылка для входа отправлена на почту.", error: false });
    setBusy(false);
  }

  return (
    <main className="login">
      <h1 className="login-brand"><Mark size={28} />SBRezat</h1>
      <p className="muted">
        {connecting
          ? "Войдите, чтобы подключить базу к Claude. Используйте email и пароль, которые вам выдали."
          : "Общая память команды. Учётную запись выдаёт администратор."}
      </p>
      <form onSubmit={signIn} className="sheet stack">
        <label>
          Email
          <input type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
        </label>
        <label>
          Пароль
          <input type="password" autoComplete="current-password" required minLength={8} value={password}
            onChange={(e) => setPassword(e.target.value)} />
        </label>
        <button type="submit" className="primary" disabled={busy}>Войти</button>
        {!connecting && (
          <button type="button" className="quiet" disabled={busy} onClick={sendLink}>Войти по ссылке из письма</button>
        )}
        <p className={message?.error ? "note error" : "note"} role="status">{message?.text}</p>
      </form>
      {!inApp && !connecting && <p className="muted small" style={{ marginTop: 16 }}>
        Удобнее через приложение SBRezat: оно само подключает Claude Code и Codex и отправляет сессии.{" "}
        <a href="/downloads/SBRezat-Setup.exe" download>Скачать для Windows</a>
        {" · "}
        <a href="/downloads/SBRezat.dmg" download>для macOS</a>
      </p>}
    </main>
  );
}
