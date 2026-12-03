"use client";

import Cosmos from "@/components/Cosmos";
import type { GraphData } from "@/lib/cosmos";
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
        База как космос: каждый проект — звезда, каждая запись — планета на орбите вокруг своего проекта.
        Общие ключевые слова соединяют планеты, в том числе из разных систем.
      </p>
      {error && <p className="error">{error}</p>}
      {loading && <p className="muted">Собираю карту…</p>}
      {data && data.records.length === 0 && <p className="muted">Карта появится вместе с первыми записями.</p>}
      {data && data.records.length > 0 && (
        <>
          <p className="muted small">
            На карте {plural(data.records.length, "последняя запись", "последние записи", "последних записей")} и{" "}
            {plural(data.projects.length, "проект", "проекта", "проектов")}.
          </p>
          <Cosmos data={data} />
        </>
      )}
    </>
  );
}
