"use client";

import { useRouter } from "next/navigation";
import { type FormEvent, type KeyboardEvent, useState } from "react";
import { Icon } from "./Icon";

// Поле вопроса: на главной большое, на странице поиска — в одну строку.
export default function AskBox({ initial = "", compact = false }: { initial?: string; compact?: boolean }) {
  const [query, setQuery] = useState(initial);
  const router = useRouter();
  const value = query.trim();

  function go() {
    if (value) router.push(`/search?q=${encodeURIComponent(value)}`);
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    go();
  }

  // Enter отправляет, Shift+Enter переносит строку. Пока идёт набор через IME, Enter не трогаем.
  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    go();
  }

  return (
    <form className={compact ? "ask compact" : "ask"} role="search" onSubmit={submit}>
      <textarea
        rows={compact ? 1 : 3}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={onKeyDown}
        placeholder="Что найти в базе?"
        aria-label="Поиск по базе"
        maxLength={1000}
      />
      <button type="submit" className="send" aria-label="Найти" disabled={!value}>
        <Icon name="up" />
      </button>
    </form>
  );
}
