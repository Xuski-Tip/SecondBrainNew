"use client";

import { useSearchParams } from "next/navigation";
import { Suspense } from "react";
import AskBox from "@/components/AskBox";
import RecordRow from "@/components/RecordRow";
import { tool } from "@/lib/supabase";
import { useLoad } from "@/lib/useLoad";

type Hit = {
  document_id: string;
  title: string;
  project_name: string | null;
  source: string;
  last_activity_at: string;
  summary: string | null;
  chunk: string;
};

function Results() {
  const query = (useSearchParams().get("q") ?? "").trim();
  const { data, error, loading } = useLoad(
    () => (query ? tool<Hit[]>("search", { query, limit: 20 }) : Promise.resolve([] as Hit[])), [query]);

  return (
    <>
      <h1>Поиск</h1>
      <AskBox key={query} initial={query} compact />
      <p className="lead">
        {query
          ? <>По запросу <strong>«{query}»</strong>. Свежие записи стоят выше: каждые 120 дней вес записи падает вдвое.</>
          : <>Введите ключевые слова: поиск покажет записи и файлы списком. За ответом текстом идите к ассистенту.</>}
      </p>
      {error && <p className="error">{error}</p>}
      {loading && <p className="muted">Ищу…</p>}
      {data && query && (
        <ul className="rows">
          {data.length === 0 && (
            <li className="empty">Ничего не нашлось. Попробуйте другие слова или спросите короче.</li>
          )}
          {data.map((hit) => (
            <RecordRow key={hit.document_id} item={{
              id: hit.document_id, title: hit.title, source: hit.source, at: hit.last_activity_at,
              project: hit.project_name, summary: hit.summary, text: hit.chunk,
            }} />
          ))}
        </ul>
      )}
    </>
  );
}

export default function SearchPage() {
  return (
    <Suspense fallback={<p className="muted">Ищу…</p>}>
      <Results />
    </Suspense>
  );
}
