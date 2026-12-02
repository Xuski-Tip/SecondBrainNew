"use client";

import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useState } from "react";
import { useAccess } from "@/lib/access";
import { KIND_LABEL, formatDateTime, sourceColor, sourceLabel } from "@/lib/format";
import { SECTIONS, sectionLabel } from "@/lib/sections";
import { openFile } from "@/lib/filesApi";
import { adminCall, supabase } from "@/lib/supabase";
import { useLoad } from "@/lib/useLoad";

type Card = { summary: string; questions: string[]; keywords: string[]; model: string | null };
type Doc = {
  id: string;
  title: string;
  content: string;
  source: string;
  source_ref: string | null;
  card_status: string;
  last_activity_at: string | null;
  updated_at: string;
  section_id: number | null;
  metadata: { branch?: string; machine?: string } | null;
  projects: { name: string } | null;
  spaces: { name: string } | null;
  cards: Card | Card[] | null;
  atoms: { kind: string; content: string }[];
};

const CARD_STATUS: Record<string, string> = {
  pending: "Карточка ещё не написана: запись ждёт в очереди на пересказ.",
  processing: "Карточка пишется прямо сейчас.",
  failed: "Написать карточку не удалось после трёх попыток.",
  skipped: "Запись короткая, карточка для неё не составляется.",
};

export default function RecordPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const [actionError, setActionError] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [moving, setMoving] = useState(false);
  const [version, setVersion] = useState(0);
  const access = useAccess();

  const { data, error, loading } = useLoad(async () => {
    const result = await supabase
      .from("documents")
      .select("id, title, content, source, source_ref, card_status, last_activity_at, updated_at, section_id, metadata, projects(name), spaces(name), cards(summary, questions, keywords, model), atoms(kind, content)")
      .eq("id", id)
      .maybeSingle();
    if (result.error) throw new Error("Не удалось загрузить запись. Обновите страницу.");
    if (!result.data) throw new Error("Такой записи нет или у вас нет к ней доступа.");
    return result.data as unknown as Doc;
  }, [id, version]);

  // Запись из файла с диска: сам файл открывается так же, как во вкладке Google Drive.
  async function openSource() {
    if (!data?.source_ref) return;
    setActionError("");
    try {
      await openFile(data.source_ref, data.title);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Открыть файл не получилось.");
    }
  }

  // Перенос в другой раздел меняет и то, кто запись видит, поэтому доступен только администратору.
  async function move(sectionId: number) {
    if (!data || sectionId === data.section_id) return;
    setMoving(true);
    setActionError("");
    try {
      await adminCall("move_record", { document_id: data.id, section_id: sectionId });
      setVersion((v) => v + 1);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Перенести не получилось.");
    } finally {
      setMoving(false);
    }
  }

  async function remove() {
    if (!data || !window.confirm(`Удалить «${data.title}»? Отменить это нельзя.`)) return;
    setDeleting(true);
    setActionError("");
    const result = await supabase.from("documents").delete().eq("id", data.id).select("id");
    if (result.error || !result.data?.length) {
      setActionError("Удалить не получилось: нет прав или запись уже удалена.");
      setDeleting(false);
      return;
    }
    router.push("/records");
  }

  if (error) return <p className="error">{error}</p>;
  if (loading || !data) return <p className="muted">Загружаю запись…</p>;

  const card = Array.isArray(data.cards) ? data.cards[0] ?? null : data.cards;
  const isNote = data.source === "manual" || data.source === "agent";

  return (
    <>
      <p className="small"><Link href="/records">Все записи</Link></p>
      <h1>{data.title}</h1>
      <div className="row-meta" style={{ marginBottom: 20, fontSize: "0.9rem" }}>
        <span><span className="dot" style={{ background: sourceColor(data.source) }} />{sourceLabel(data.source)}</span>
        {data.projects && <Link href={`/projects/${encodeURIComponent(data.projects.name)}`}>{data.projects.name}</Link>}
        {data.spaces && <span>{data.spaces.name}</span>}
        {data.section_id !== null && (
          <Link href={`/records?section=${data.section_id}`}>{sectionLabel(data.section_id)}</Link>
        )}
        <span>{formatDateTime(data.last_activity_at ?? data.updated_at)}</span>
        {data.metadata?.branch && <span>ветка {data.metadata.branch}</span>}
      </div>

      {card ? (
        <section className="sheet">
          <p style={{ fontSize: "1.0625rem" }}>{card.summary}</p>
          {card.keywords.length > 0 && <ul className="tags">{card.keywords.map((word) => <li key={word}>{word}</li>)}</ul>}
          {card.questions.length > 0 && (
            <>
              <h3>На какие вопросы отвечает</h3>
              <ul className="atoms">{card.questions.map((question) => <li key={question}>{question}</li>)}</ul>
            </>
          )}
        </section>
      ) : (
        <p className="muted">{CARD_STATUS[data.card_status] ?? ""}</p>
      )}

      {data.atoms.length > 0 && (
        <div className="cols" style={{ marginTop: 20 }}>
          {(["decision", "task", "fix"] as const).map((kind) => {
            const items = data.atoms.filter((atom) => atom.kind === kind);
            if (items.length === 0) return null;
            return (
              <section className="plain" key={kind}>
                <h3 style={{ marginTop: 0 }}>{KIND_LABEL[kind]}</h3>
                <ul className="atoms">{items.map((atom, i) => <li key={i}>{atom.content}</li>)}</ul>
              </section>
            );
          })}
        </div>
      )}

      {data.source === "gdrive" && data.source_ref && (
        <p style={{ marginTop: 20 }}>
          Это текст файла с диска, прочитанный для поиска.{" "}
          <button type="button" className="quiet" onClick={openSource}>Открыть сам файл</button>
        </p>
      )}

      <h2>Полный текст</h2>
      <section className="plain"><pre className="fulltext">{data.content}</pre></section>

      {access.isAdmin && data.section_id !== null && (
        <label style={{ marginTop: 20, maxWidth: 360 }}>
          Раздел. Перенос меняет, кто видит запись
          <select value={data.section_id} disabled={moving} onChange={(e) => move(Number(e.target.value))}>
            {SECTIONS.map((section) => <option key={section.id} value={section.id}>{sectionLabel(section.id)}</option>)}
          </select>
        </label>
      )}

      <div className="line" style={{ marginTop: 20 }}>
        {isNote && <Link href={`/new?edit=${data.id}`}>Изменить заметку</Link>}
        <button type="button" className="danger" disabled={deleting} onClick={remove}>Удалить запись</button>
      </div>
      <p className="note error" role="status">{actionError}</p>
    </>
  );
}
