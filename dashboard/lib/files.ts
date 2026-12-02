// Вкладка Google Drive: то, что не зависит от сети.

export type DriveItem = {
  id: string;
  name: string;
  kind: "folder" | "google" | "file";
  mime: string;
  size: number | null;
  modified: string | null;
  link: string | null;
  section_id: number | null;
  // Попал ли текст файла в поиск; у папок и вне разделов отметки нет.
  search?: { status: string; note: string | null } | null;
};

export type Listing = {
  trail: { id: string; name: string }[];
  items: DriveItem[];
  can_write: boolean;
  next_page_token: string | null;
};

const UNITS = ["Б", "КБ", "МБ", "ГБ"];

// «1,5 МБ». Для папок и документов Google размера нет.
export function formatSize(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes) || bytes < 0) return "";
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const text = unit === 0 || value >= 100 ? String(Math.round(value)) : value.toFixed(1).replace(".", ",").replace(/,0$/, "");
  return `${text} ${UNITS[unit]}`;
}

// Что можно показать прямо в браузере. Страница с файлом открывается от имени нашего сайта, поэтому
// сюда входят только типы, которые не исполняются: PDF, растровые картинки и простой текст.
// HTML и SVG сюда не попадут никогда — их открытие дало бы чужому файлу права нашей страницы.
const PREVIEW = ["application/pdf", "image/png", "image/jpeg", "image/gif", "image/webp", "text/plain"];
export function previewType(mime: string | null | undefined): string | null {
  const type = (mime ?? "").toLowerCase().split(";")[0].trim();
  return PREVIEW.includes(type) ? type : null;
}

// Имя файла из заголовка Content-Disposition. Берётся форма с кодировкой (filename*), она передаёт любые буквы.
export function downloadName(header: string | null, fallback: string): string {
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(header ?? "")?.[1];
  if (!encoded) return fallback;
  try {
    return decodeURIComponent(encoded) || fallback;
  } catch {
    return fallback;
  }
}

// Подпись типа для строки списка.
export function kindLabel(item: Pick<DriveItem, "kind" | "mime" | "name">): string {
  if (item.kind === "folder") return "Папка";
  if (item.mime === "application/vnd.google-apps.document") return "Документ Google";
  if (item.mime === "application/vnd.google-apps.spreadsheet") return "Таблица Google";
  if (item.mime === "application/vnd.google-apps.presentation") return "Презентация Google";
  if (item.kind === "google") return "Файл Google";
  const ext = /\.([A-Za-z0-9]{1,8})$/.exec(item.name)?.[1];
  return ext ? ext.toUpperCase() : "Файл";
}

// Отметка в строке файла: находится ли его текст поиском.
export function searchLabel(search: DriveItem["search"]): string {
  if (!search) return "";
  if (search.status === "indexed") return "в поиске";
  if (search.status === "pending") return "ждёт разбора для поиска";
  if (search.status === "failed") return "прочитать для поиска не удалось";
  return search.note || "для поиска не читается";
}
