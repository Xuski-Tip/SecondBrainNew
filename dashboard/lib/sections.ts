// Разделы общей базы. Номера и названия совпадают с таблицей public.sections (миграция 0014).
export const SECTIONS = [
  { id: 1, name: "Компания" },
  { id: 2, name: "Продукт" },
  { id: 3, name: "Разработка" },
  { id: 4, name: "Маркетинг и креативы" },
  { id: 5, name: "Контент" },
  { id: 6, name: "Презентации" },
  { id: 7, name: "Отчёты и аналитика" },
  { id: 8, name: "Поставщики и партнёры" },
  { id: 9, name: "История ИИ" },
  { id: 10, name: "Входящие" },
] as const;

export const sectionNumber = (id: number) => String(id).padStart(2, "0");
export const sectionName = (id: number) => SECTIONS.find((section) => section.id === id)?.name ?? `Раздел ${id}`;
export const sectionLabel = (id: number) => `${sectionNumber(id)} ${sectionName(id)}`;

// Номер раздела из адреса страницы. Всё, что не похоже на существующий раздел, — null.
export function parseSection(value: string | null | undefined): number | null {
  if (!value || !/^\d{1,2}$/.test(value)) return null;
  const id = Number(value);
  return SECTIONS.some((section) => section.id === id) ? id : null;
}

// Открытый человеку раздел: read подразумевается самим наличием строки, write — право менять чужие записи.
export type Grant = { id: number; write: boolean };

const grant = (id: number, write: boolean): Grant => ({ id, write });

// Заготовки по ролям из ТЗ. Это только начальная расстановка галочек: дальше список правится вручную.
export const PRESETS: Record<string, { label: string; grants: Grant[] }> = {
  employee: { label: "Сотрудник", grants: [grant(2, true), grant(4, true), grant(5, true), grant(6, true)] },
  developer: { label: "Разработчик", grants: [grant(2, false), grant(3, true), grant(9, false)] },
};

const sorted = (grants: Grant[]) => [...grants].sort((a, b) => a.id - b.id);

// Открыть или закрыть раздел. Закрытие снимает и право менять.
export function toggleRead(grants: Grant[], id: number): Grant[] {
  return grants.some((item) => item.id === id)
    ? grants.filter((item) => item.id !== id)
    : sorted([...grants, grant(id, false)]);
}

// Дать или забрать право менять. У закрытого раздела его нет, список не меняется.
export function toggleWrite(grants: Grant[], id: number): Grant[] {
  return grants.map((item) => (item.id === id ? grant(id, !item.write) : item));
}

// Какой заготовке соответствует список; null — расставлено вручную.
export function presetOf(grants: Grant[]): string | null {
  const key = (list: Grant[]) => sorted(list).map((item) => `${item.id}${item.write ? "w" : "r"}`).join(",");
  const current = key(grants);
  return Object.keys(PRESETS).find((name) => key(PRESETS[name].grants) === current) ?? null;
}
