"use client";

import Graph, { type GraphData } from "@/components/Graph";
import { plural } from "@/lib/format";
import { supabase } from "@/lib/supabase";
import { unwrap, useLoad } from "@/lib/useLoad";

export default function GraphPage() {
  const { data, error, loading } = useLoad(
    async () => unwrap(await supabase.rpc("dashboard_graph", { p_limit: 300 })) as GraphData, []);

  return (
    <>
      <h1>Граф</h1>
      <p className="lead">
        Записи собраны вокруг своих проектов. Ключевые слова из карточек связывают записи между собой,
        в том числе из разных проектов.
      </p>
      {error && <p className="error">{error}</p>}
      {loading && <p className="muted">Строю граф…</p>}
      {data && data.records.length === 0 && <p className="muted">Граф появится вместе с первыми записями.</p>}
      {data && data.records.length > 0 && (
        <>
          <p className="muted small">
            На графе {plural(data.records.length, "последняя запись", "последние записи", "последних записей")} и{" "}
            {plural(data.projects.length, "проект", "проекта", "проектов")}.
          </p>
          <Graph data={data} />
        </>
      )}
    </>
  );
}
