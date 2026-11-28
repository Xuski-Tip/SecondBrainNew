"use client";

import { formatDate, plural } from "@/lib/format";
import { MCP_URL, tool } from "@/lib/supabase";
import { useLoad } from "@/lib/useLoad";

type Project = { name: string; records: number; last_activity_at: string | null };

// Единственная страница инвестора: какие проекты ему открыты и как спрашивать о них в Claude.
export default function InvestorHome({ records }: { records: boolean }) {
  const projects = useLoad(() => tool<Project[]>("list_projects"), []);

  return (
    <>
      <h1>Ход работы над проектами</h1>
      <p className="lead">
        Спрашивать о проектах удобнее всего прямо в Claude: «как идёт работа над проектом» или «какие сейчас задачи».
        Для этого один раз подключите базу.
      </p>

      <h2>Вам открыты</h2>
      {projects.error && <p className="error">{projects.error}</p>}
      {projects.loading && !projects.data && <p className="muted">Загружаю список…</p>}
      {projects.data?.length === 0 && <p className="muted">Проекты пока не назначены. Напишите тому, кто выдал вам доступ.</p>}
      <ul className="rows">
        {projects.data?.map((project) => (
          <li key={project.name}>
            <div className="static">
              <span className="row-title">{project.name}</span>
              <span className="muted small">
                {plural(project.records, "запись", "записи", "записей")}
                {project.last_activity_at ? ` · последняя работа ${formatDate(project.last_activity_at)}` : ""}
              </span>
            </div>
          </li>
        ))}
      </ul>

      <h2>Как подключить к Claude</h2>
      <ol className="atoms">
        <li>Откройте Claude: сайт claude.ai или приложение.</li>
        <li>Зайдите в настройки, раздел «Коннекторы» (Connectors), и нажмите «Добавить свой коннектор» (Add custom connector).</li>
        <li>Название — любое, например «Проекты». В поле адреса вставьте:</li>
      </ol>
      <code className="block">{MCP_URL}</code>
      <ol className="atoms" start={4} style={{ marginTop: 12 }}>
        <li>Нажмите «Подключить». Откроется эта же страница входа: войдите тем же email и паролем и нажмите «Разрешить».</li>
        <li>В новом чате спросите, например: «Как идёт работа над проектами?»</li>
      </ol>
      <p className="muted small">
        {records
          ? "Claude видит пересказ работы и полный текст записей по вашим проектам: что сделано, какие решения приняты, какие задачи записаны."
          : "Claude видит пересказ работы: что сделано, какие решения приняты, какие задачи записаны. Исходный код и переписка разработчиков вам не показываются."}
      </p>
    </>
  );
}
