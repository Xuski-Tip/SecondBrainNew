"use client";

import { useEffect, useState } from "react";
import { isClaudeHost, returnHost } from "@/lib/connector";
import { supabase } from "@/lib/supabase";

type Request = { id: string; client: string; host: string; email: string };

// Сюда Supabase приводит человека, когда Claude (или другая программа) просит доступ к базе от его имени.
// Вход к этому моменту уже выполнен: страницу показывает оболочка сайта только вошедшему.
export default function ConsentPage() {
  const [request, setRequest] = useState<Request | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Уходим со страницы только по проверенному адресу.
  function leave(redirect: string) {
    if (returnHost(redirect)) window.location.assign(redirect);
    else setError("Программа указала небезопасный адрес возврата. Доступ не выдан.");
  }

  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get("authorization_id");
    if (!id || id.length > 200) {
      setError("Ссылка неполная. Начните подключение заново из настроек Claude.");
      return;
    }
    let alive = true;
    supabase.auth.oauth.getAuthorizationDetails(id).then(({ data, error: failure }) => {
      if (!alive) return;
      if (failure || !data) {
        setError("Запрос на подключение устарел или уже использован. Начните подключение заново из настроек Claude.");
        return;
      }
      // Доступ этой программе уже разрешён раньше: спрашивать второй раз незачем.
      if (!("authorization_id" in data)) {
        leave(data.redirect_url);
        return;
      }
      const host = returnHost(data.redirect_uri);
      if (!host) {
        setError("Программа указала небезопасный адрес возврата. Доступ не выдан.");
        return;
      }
      setRequest({ id, client: data.client.name || "Неизвестная программа", host, email: data.user.email });
    });
    return () => {
      alive = false;
    };
  }, []);

  async function decide(approve: boolean) {
    if (!request) return;
    setBusy(true);
    const { data, error: failure } = approve
      ? await supabase.auth.oauth.approveAuthorization(request.id)
      : await supabase.auth.oauth.denyAuthorization(request.id);
    if (failure || !data) {
      setError("Не получилось завершить подключение. Начните его заново из настроек Claude.");
      setBusy(false);
      return;
    }
    leave(data.redirect_url);
  }

  if (error) {
    return (
      <>
        <h1>Подключение не удалось</h1>
        <p className="error">{error}</p>
      </>
    );
  }
  if (!request) return <p className="muted">Проверяю запрос на подключение…</p>;

  return (
    <>
      <h1>Разрешить доступ к базе?</h1>
      <div className="sheet stack">
        <p style={{ margin: 0 }}>
          Программа <strong>{request.client}</strong> просит доступ к базе от имени <strong>{request.email}</strong>.
        </p>
        <p style={{ margin: 0 }}>
          Она сможет читать то же, что доступно вашей учётной записи. Пароль ей не передаётся, а доступ можно отозвать.
        </p>
        <p className="muted small" style={{ margin: 0 }}>После ответа вы вернётесь на <strong>{request.host}</strong>.</p>
        {!isClaudeHost(request.host) && (
          <p className="error small" style={{ margin: 0 }}>
            Это не адрес Claude. Разрешайте, только если вы сами только что подключали эту программу.
          </p>
        )}
        <div className="line">
          <button type="button" className="primary" disabled={busy} onClick={() => decide(true)}>Разрешить</button>
          <button type="button" disabled={busy} onClick={() => decide(false)}>Отклонить</button>
        </div>
      </div>
    </>
  );
}
