"use client";

import Link from "next/link";
import { ago, plural } from "@/lib/format";
import { tool } from "@/lib/supabase";
import { useLoad } from "@/lib/useLoad";

type Project = { name: string; key: string; records: number; last_activity_at: string };

export default function ProjectsPage() {
  const { data, error, loading } = useLoad(() => tool<Project[]>("list_projects"), []);

  return (
    <>
      <h1>Проекты</h1>
      <p className="lead">
        Проект — это папка, в которой шла работа с агентом: все разговоры в одной папке собираются в один проект.
        Чаты, начатые без папки, проектом не считаются: они лежат в <Link href="/records">записях</Link>,
        а на карте собраны у звезды «Без проекта».
      </p>
      {error && <p className="error">{error}</p>}
      {loading && <p className="muted">Загружаю проекты…</p>}
      {data && (
        <ul className="rows">
          {data.length === 0 && <li className="empty">Проектов пока нет: они появятся, когда кто-то поработает с агентом в своей рабочей папке.</li>}
          {data.map((project) => (
            <li key={project.key}>
              <Link href={`/projects/${encodeURIComponent(project.name)}`} className="rowlink">
                <div className="row-title">{project.name}</div>
                <div className="row-meta">
                  <span>{plural(project.records, "запись", "записи", "записей")}</span>
                  <span>последняя активность {ago(project.last_activity_at)}</span>
                  {!project.key.startsWith("local/") && <span>{project.key}</span>}
                </div>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
