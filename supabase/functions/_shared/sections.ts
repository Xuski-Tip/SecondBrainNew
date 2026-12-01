// Разделы общей базы. Номера совпадают с таблицей public.sections (миграция 0014).
export const SECTION_IDS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

export type SectionGrant = { id: number; write: boolean };

const isSectionId = (value: unknown): value is number => typeof value === "number" && SECTION_IDS.includes(value);

// Разбирает список открытых разделов из запроса. Возвращает null, если в списке есть хоть что-то неожиданное:
// права выдаются только по полностью понятному запросу. Повтор раздела сливается, право записи при этом
// остаётся только если оно указано во всех повторах — сомнение решается в пользу меньших прав.
export function parseSections(value: unknown): SectionGrant[] | null {
  if (!Array.isArray(value) || value.length > 100) return null;
  const grants = new Map<number, boolean>();
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const { id, write } = item as Record<string, unknown>;
    if (!isSectionId(id) || typeof write !== "boolean") return null;
    grants.set(id, grants.has(id) ? grants.get(id)! && write : write);
  }
  return [...grants].sort((a, b) => a[0] - b[0]).map(([id, write]) => ({ id, write }));
}

export function parseSectionId(value: unknown): number | null {
  return isSectionId(value) ? value : null;
}
