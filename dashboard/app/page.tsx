"use client";

import Link from "next/link";
import Timeline, { type WeekRow } from "@/components/Timeline";
import { SOURCES, ago, formatNumber, plural, sourceLabel } from "@/lib/format";
import { supabase } from "@/lib/supabase";
import { unwrap, useLoad } from "@/lib/useLoad";

type Overview = {
  records: number;
  active_7d: number;
  by_source: Record<string, number>;
  projects: number;
  projects_30d: number;
  atoms: Record<string, number>;
  cards_done: number;
  cards_skipped: number;
  cards_queue: number;
  cards_failed: number;
  last_sync: string | null;
  weekly: WeekRow[];
};

export default function OverviewPage() {
  const { data, error, loading } = useLoad(async () => unwrap(await supabase.rpc("dashboard_overview")) as Overview, []);

  if (error) return <p className="error">{error}</p>;
  if (loading || !data) return <p className="muted">Загружаю сводку…</p>;

  if (data.records === 0) {
    return (
      <>
        <h1>База пока пустая</h1>
        <p className="lead">
          Записи появятся, когда кто-то из команды запустит сборщик сессий или сохранит заметку.
          Сборщик и инструкция к нему лежат в разделе <Link href="/settings">«Агенты и настройки»</Link>.
        </p>
      </>
    );
  }

  const knowledge = Object.values(data.atoms).reduce((sum, n) => sum + n, 0);
  // Короткие заметки карточку не получают, поэтому доля считается среди тех, кому она положена.
  const cardable = data.cards_done + data.cards_queue + data.cards_failed;
  const percent = cardable ? Math.round((data.cards_done / cardable) * 100) : 100;
  const sources = Object.entries(data.by_source)
    .sort((a, b) => (SOURCES[a[0]]?.slot ?? 99) - (SOURCES[b[0]]?.slot ?? 99))
    .map(([source, n]) => `${sourceLabel(source)} ${formatNumber(n)}`)
    .join(", ");

  return (
    <>
      <h1>Что лежит в базе</h1>
      <p className="lead">
        Последняя запись пришла <strong>{ago(data.last_sync)}</strong>.{" "}
        {data.cards_queue > 0
          ? <>В очереди на пересказ {plural(data.cards_queue, "запись", "записи", "записей")}.</>
          : <>Всё, что пришло, уже пересказано.</>}
      </p>

      <dl className="figures">
        <div className="figure">
          <dt>Записей</dt>
          <dd>{formatNumber(data.records)}</dd>
          <p>{formatNumber(data.active_7d)} с активностью за 7 дней. {sources}.</p>
        </div>
        <div className="figure">
          <dt>Проектов</dt>
          <dd>{formatNumber(data.projects)}</dd>
          <p>{formatNumber(data.projects_30d)} живых за 30 дней.</p>
        </div>
        <div className="figure">
          <dt>Знаний</dt>
          <dd>{formatNumber(knowledge)}</dd>
          <p>
            {plural(data.atoms.decision ?? 0, "решение", "решения", "решений")},{" "}
            {plural(data.atoms.task ?? 0, "задача", "задачи", "задач")},{" "}
            {plural(data.atoms.fix ?? 0, "исправление", "исправления", "исправлений")}.
          </p>
        </div>
        <div className="figure">
          <dt>Карточки</dt>
          <dd>{percent}%</dd>
          <p>
            {data.cards_queue > 0 ? `В очереди: ${formatNumber(data.cards_queue)}.` : "Очередь пересказа пуста."}
            {data.cards_failed > 0 && <span className="error"> Не удалось: {formatNumber(data.cards_failed)}.</span>}
          </p>
          <div className="meter" role="img" aria-label={`Пересказано ${percent}% записей`}>
            <span style={{ width: `${percent}%` }} />
          </div>
        </div>
      </dl>

      <div style={{ marginTop: 24 }}>
        <Timeline rows={data.weekly} />
      </div>
    </>
  );
}
