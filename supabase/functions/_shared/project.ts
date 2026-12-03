// Что считается проектом записи.
//
// Приложение и сборщик присылают ключ проекта двух видов: адрес git-репозитория («github.com/acme/shop»)
// или «local/<имя папки>», когда репозитория у папки нет. Второй вид проектом не считается: это домашняя папка,
// случайная рабочая папка или чат вообще без папки, и каждая такая сессия плодила бы «проект» из одной записи.
// Правило стоит на сервере, а не в приложении, поэтому действует сразу для всех установленных версий.
export function realProject(key: string | null, name: string | null): { key: string; name: string } | null {
  const value = (key ?? "").trim().toLowerCase();
  if (!value || value.startsWith("local/")) return null;
  return { key: value, name: (name ?? "").trim() || value };
}
