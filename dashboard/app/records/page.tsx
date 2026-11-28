"use client";

import { useState } from "react";
import RecordRow, { type RecordItem } from "@/components/RecordRow";
import { SOURCES } from "@/lib/format";
import { supabase } from "@/lib/supabase";
import { unwrap, useLoad } from "@/lib/useLoad";

const PAGE = 30;

type Row = {
  id: string;
  title: string;
  source: string;
  last_activity_at: string | null;
  updated_at: string;
  projects: { name: string } | null;
  cards: { summary: string } | { summary: string }[] | null;
};

const first = <T,>(value: T | T[] | null): T | null => (Array.isArray(value) ? value[0] ?? null : value);

export default function RecordsPage() {
  const [source, setSource] = useState("");
  const [page, setPage] = useState(0);

  const { data, error, loading } = useLoad(async () => {
    let query = supabase
      .from("documents")
      .select("id, title, source, last_activity_at, updated_at, projects(name), cards(summary)", { count: "exact" })
      .order("updated_at", { ascending: false })
      .range(page * PAGE, page * PAGE + PAGE - 1);
    if (source) query = query.eq("source", source);
    const result = await query;
    return { rows: unwrap(result) as unknown as Row[], total: result.count ?? 0 };
  }, [source, page]);

  const items: RecordItem[] = (data?.rows ?? []).map((row) => ({
    id: row.id,
    title: row.title,
    source: row.source,
    at: row.last_activity_at ?? row.updated_at,
    project: first(row.projects)?.name,
    summary: first(row.cards)?.summary,
  }));
  const pages = data ? Math.max(1, Math.ceil(data.total / PAGE)) : 1;

  return (
    <>
      <h1>Записи</h1>
      <p className="lead">Всё, что попало в базу: сессии агентов и заметки. Сначала недавно обновлённые.</p>
      <div className="line" style={{ marginBottom: 16, maxWidth: 320 }}>
        <select aria-label="Источник" value={source} onChange={(e) => { setSource(e.target.value); setPage(0); }}>
          <option value="">Все источники</option>
          {Object.entries(SOURCES).map(([id, info]) => <option key={id} value={id}>{info.label}</option>)}
        </select>
      </div>
      {error && <p className="error">{error}</p>}
      {loading && !data && <p className="muted">Загружаю записи…</p>}
      {data && (
        <>
          <ul className="rows">
            {items.length === 0 && <li className="empty">Записей с таким отбором нет.</li>}
            {items.map((item) => <RecordRow key={item.id} item={item} />)}
          </ul>
          {pages > 1 && (
            <div className="line" style={{ marginTop: 16 }}>
              <button type="button" disabled={page === 0 || loading} onClick={() => setPage(page - 1)}>Назад</button>
              <span className="muted small">Страница {page + 1} из {pages}</span>
              <button type="button" disabled={page + 1 >= pages || loading} onClick={() => setPage(page + 1)}>Дальше</button>
            </div>
          )}
        </>
      )}
    </>
  );
}
