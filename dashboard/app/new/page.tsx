"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { type FormEvent, Suspense, useEffect, useState } from "react";
import { supabase, tool } from "@/lib/supabase";
import { useLoad } from "@/lib/useLoad";

type Space = { id: string; name: string; kind: string; role: string };

function NoteForm() {
  const editId = useSearchParams().get("edit");
  const router = useRouter();
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [spaceId, setSpaceId] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const spaces = useLoad(async () => (await tool<Space[]>("list_spaces")).filter((space) => space.role !== "reader"), []);
  const existing = useLoad(async () => {
    if (!editId) return null;
    const result = await supabase.from("documents").select("title, content, space_id").eq("id", editId).maybeSingle();
    if (result.error || !result.data) throw new Error("Заметка не найдена или у вас нет к ней доступа.");
    return result.data as { title: string; content: string; space_id: string };
  }, [editId]);

  useEffect(() => {
    if (existing.data) {
      setTitle(existing.data.title);
      setContent(existing.data.content);
      setSpaceId(existing.data.space_id);
    }
  }, [existing.data]);
  useEffect(() => {
    // Общая база идёт в списке первой и выбирается по умолчанию.
    if (!editId && !spaceId && spaces.data?.length) setSpaceId(spaces.data[0].id);
  }, [editId, spaceId, spaces.data]);

  async function save(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError("");
    try {
      const args: Record<string, unknown> = { title: title.trim(), content };
      if (editId) args.document_id = editId;
      else args.space_id = spaceId;
      const saved = await tool<{ document_id: string }>("save_note", args);
      router.push(`/records/${saved.document_id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Сохранить не получилось.");
      setSaving(false);
    }
  }

  const loadError = spaces.error || existing.error;
  const chosen = spaces.data?.find((space) => space.id === spaceId);

  return (
    <>
      <h1>{editId ? "Изменить заметку" : "Новая заметка"}</h1>
      <p className="lead">
        Заметка сразу попадает в поиск. Если она длинная, через несколько минут к ней добавится карточка с пересказом.
      </p>
      {loadError && <p className="error">{loadError}</p>}
      <form onSubmit={save} className="stack" style={{ maxWidth: 760 }}>
        <label>
          Заголовок
          <input required maxLength={500} value={title} onChange={(e) => setTitle(e.target.value)} />
        </label>
        <label>
          Хранилище
          <select value={spaceId} onChange={(e) => setSpaceId(e.target.value)} disabled={Boolean(editId)} required>
            {(spaces.data ?? []).map((space) => <option key={space.id} value={space.id}>{space.name}</option>)}
          </select>
        </label>
        {chosen && (
          <p className="muted small" style={{ margin: 0 }}>
            {chosen.kind === "shared" ? "Эту заметку увидит вся команда." : "Эту заметку увидите только вы."}
          </p>
        )}
        <label>
          Текст
          <textarea required maxLength={400000} rows={16} value={content} onChange={(e) => setContent(e.target.value)} />
        </label>
        <div className="line">
          <button type="submit" className="primary" disabled={saving || !spaceId}>Сохранить заметку</button>
          <button type="button" onClick={() => router.back()}>Отмена</button>
        </div>
        <p className="note error" role="status">{error}</p>
      </form>
    </>
  );
}

export default function NewNotePage() {
  return (
    <Suspense fallback={<p className="muted">Загружаю…</p>}>
      <NoteForm />
    </Suspense>
  );
}
