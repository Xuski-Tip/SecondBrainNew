"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import RecordRow from "@/components/RecordRow";
import { KIND_LABEL, formatDate, plural } from "@/lib/format";
import { tool } from "@/lib/supabase";
import { useLoad } from "@/lib/useLoad";

type Atom = { content: string; at: string };
type Context = {
  records_total: number;
  recent_records: { document_id: string; title: string; summary: string | null; source: string; last_activity_at: string }[];
  decisions: Atom[];
  tasks: Atom[];
  fixes: Atom[];
};

function AtomList({ kind, items }: { kind: string; items: Atom[] }) {
  return (
    <section className="plain">
      <h3 style={{ marginTop: 0 }}>{KIND_LABEL[kind]}</h3>
      {items.length === 0 ? (
        <p className="muted small">Пока ничего не извлечено.</p>
      ) : (
        <ul className="atoms">
          {items.map((atom, i) => (
            <li key={i}>
              {atom.content} <span className="muted small">{formatDate(atom.at)}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export default function ProjectPage() {
  const params = useParams<{ name: string }>();
  const name = decodeURIComponent(params.name);
  const { data, error, loading } = useLoad(() => tool<Context>("project_context", { project: name, limit: 30 }), [name]);

  return (
    <>
      <p className="small"><Link href="/projects">Все проекты</Link></p>
      <h1>{name}</h1>
      {error && <p className="error">{error}</p>}
      {loading && <p className="muted">Загружаю проект…</p>}
      {data && (
        <>
          <p className="lead">
            {plural(data.records_total, "запись", "записи", "записей")}. Ниже — свежие знания из них, затем сами записи.
          </p>
          <div className="cols">
            <AtomList kind="decision" items={data.decisions} />
            <AtomList kind="task" items={data.tasks} />
            <AtomList kind="fix" items={data.fixes} />
          </div>
          <h2>Последние записи</h2>
          <ul className="rows">
            {data.recent_records.length === 0 && <li className="empty">Записей по этому проекту нет.</li>}
            {data.recent_records.map((record) => (
              <RecordRow key={record.document_id} item={{
                id: record.document_id, title: record.title, source: record.source,
                at: record.last_activity_at, summary: record.summary,
              }} />
            ))}
          </ul>
        </>
      )}
    </>
  );
}
