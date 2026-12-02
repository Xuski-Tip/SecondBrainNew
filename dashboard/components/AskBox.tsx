"use client";

import { useRouter } from "next/navigation";
import { type FormEvent, type KeyboardEvent, useState } from "react";
import { Icon } from "./Icon";

type Props = {
  initial?: string;
  compact?: boolean;
  placeholder?: string;
  label?: string;
  disabled?: boolean;
  // Без обработчика поле ведёт на страницу поиска; с ним — отдаёт текст и очищается.
  onSubmit?: (text: string) => void;
};

// Поле вопроса: на главной большое, в диалоге и на странице поиска — в одну строку.
export default function AskBox({ initial = "", compact = false, placeholder = "Что найти в базе?", label = "Поиск по базе", disabled = false, onSubmit }: Props) {
  const [query, setQuery] = useState(initial);
  const router = useRouter();
  const value = query.trim();

  function go() {
    if (!value || disabled) return;
    if (onSubmit) {
      onSubmit(value);
      setQuery("");
    } else router.push(`/search?q=${encodeURIComponent(value)}`);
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
        placeholder={placeholder}
        aria-label={label}
        maxLength={onSubmit ? 2000 : 1000}
      />
      <button type="submit" className="send" aria-label={onSubmit ? "Спросить" : "Найти"} disabled={!value || disabled}>
        <Icon name="up" />
      </button>
    </form>
  );
}
