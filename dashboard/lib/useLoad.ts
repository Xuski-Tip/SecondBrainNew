"use client";

import { type DependencyList, useEffect, useState } from "react";

export type Loaded<T> = { data?: T; error?: string; loading: boolean };

// Загружает данные при появлении компонента и при смене зависимостей.
// Ответ устаревшего запроса отбрасывается.
export function useLoad<T>(load: () => Promise<T>, deps: DependencyList): Loaded<T> {
  const [state, setState] = useState<Loaded<T>>({ loading: true });
  useEffect(() => {
    let alive = true;
    setState((previous) => ({ ...previous, loading: true, error: undefined }));
    load().then(
      (data) => alive && setState({ data, loading: false }),
      (err: unknown) => alive && setState({ error: err instanceof Error ? err.message : "Не удалось загрузить данные.", loading: false }),
    );
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return state;
}

// Разворачивает ответ supabase-js: ошибка становится исключением с понятным текстом.
export function unwrap<T>(result: { data: T | null; error: { message: string } | null }): T {
  if (result.error || result.data === null) throw new Error("Не удалось загрузить данные. Обновите страницу.");
  return result.data;
}
