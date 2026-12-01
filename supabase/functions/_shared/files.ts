// Правила вкладки Google Drive, не зависящие от сети: проверка входных данных и решение о доступе.

export const FOLDER_MIME = "application/vnd.google-apps.folder";
export const MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024;
export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024 * 1024;

// Раздел базы глазами одного пользователя (public.files_access).
export type SectionAccess = { id: number; name: string; folder_id: string | null; read: boolean; write: boolean };
export type Access = { role: string | null; sections: SectionAccess[] };

// Можно ли человеку читать или менять то, что лежит в разделе. Вне разделов (sectionId = null) — только администратору:
// папка, которую кто-то создал в корне диска мимо разделов, ничьим списком разделов не покрыта.
export function allowed(access: Access, sectionId: number | null, need: "read" | "write"): boolean {
  if (access.role === null) return false;
  if (access.role === "admin") return true;
  if (sectionId === null) return false;
  const section = access.sections.find((item) => item.id === sectionId);
  return Boolean(section && section[need]);
}

// Идентификатор файла, папки или диска Google: буквы, цифры, дефис и подчёркивание.
export const isDriveId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{8,128}$/.test(value);

// Идентификатор общего диска из ссылки на него или сам идентификатор. null — не похоже ни на то, ни на другое.
export function parseDriveLink(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (isDriveId(text)) return text;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.hostname !== "drive.google.com") return null;
  const id = /\/folders\/([A-Za-z0-9_-]+)/.exec(url.pathname)?.[1];
  return isDriveId(id) ? id : null;
}

// Имя файла или папки: без управляющих символов и косых черт, не длиннее 255 знаков.
export function cleanName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.trim();
  if (name.length === 0 || name.length > 255 || name === "." || name === "..") return null;
  // deno-lint-ignore no-control-regex
  if (/[\u0000-\u001f\u007f/\\]/.test(name)) return null;
  return name;
}

// Тип содержимого от браузера. Всё непонятное считается «просто файлом».
export function cleanMime(value: unknown): string {
  return typeof value === "string" && /^[\w.+-]{1,60}\/[\w.+-]{1,60}$/.test(value) ? value.toLowerCase() : "application/octet-stream";
}

export function cleanSize(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_UPLOAD_BYTES ? value : null;
}

export const sectionFolderName = (id: number, name: string) => `${String(id).padStart(2, "0")} ${name}`;

// Документы Google не скачиваются как есть: их выгружают в обычный формат.
const EXPORTS: Record<string, { mime: string; ext: string }> = {
  "application/vnd.google-apps.document": { mime: "application/pdf", ext: "pdf" },
  "application/vnd.google-apps.presentation": { mime: "application/pdf", ext: "pdf" },
  "application/vnd.google-apps.drawing": { mime: "application/pdf", ext: "pdf" },
  "application/vnd.google-apps.spreadsheet": {
    mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ext: "xlsx",
  },
};

export const isGoogleNative = (mimeType: string) => mimeType.startsWith("application/vnd.google-apps.");
export const exportFormat = (mimeType: string) => EXPORTS[mimeType] ?? null;

export function itemKind(mimeType: string): "folder" | "google" | "file" {
  if (mimeType === FOLDER_MIME) return "folder";
  return isGoogleNative(mimeType) ? "google" : "file";
}

// Сайты, с которых разрешена прямая загрузка файла в Google: рабочий адрес, его пробные сборки и локальная разработка.
// Адрес попадает в заявку на загрузку, и Google примет файл только со страницы с этим адресом.
const ORIGINS = [
  /^https:\/\/second-brain-tau-three\.vercel\.app$/,
  /^https:\/\/second-brain-[a-z0-9-]{1,80}-xuskitips-projects\.vercel\.app$/,
  /^http:\/\/localhost:3210$/,
];
export function allowedOrigin(origin: string | null): string | null {
  return origin !== null && ORIGINS.some((pattern) => pattern.test(origin)) ? origin : null;
}

// Значение заголовка Content-Disposition с именем на любом языке (RFC 5987).
export function attachment(name: string): string {
  const fallback = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;
}
