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

// ---------------------------------------------------------------------------
// Как достать из файла текст для поиска
// ---------------------------------------------------------------------------

const GOOGLE_DOC = "application/vnd.google-apps.document";
const GOOGLE_SHEET = "application/vnd.google-apps.spreadsheet";
const GOOGLE_SLIDES = "application/vnd.google-apps.presentation";
const MB = 1024 * 1024;

// export  — документ Google: текст отдаёт сам Google;
// media   — обычный текстовый файл: читается как есть;
// convert — Word, Excel, PowerPoint, PDF и картинки: Google делает временную копию в своём формате
//           (сканы и картинки при этом распознаются), из неё берётся текст, копия удаляется;
// skip    — текста не достать, reason объясняет это человеку во вкладке.
export type ExtractPlan =
  | { kind: "export"; as: string }
  | { kind: "media" }
  | { kind: "convert"; to: string; as: string; ocr: boolean }
  | { kind: "skip"; reason: string };

const ext = (name: string) => /\.([A-Za-z0-9]{1,8})$/.exec(name)?.[1].toLowerCase() ?? "";

export function extractPlan(mimeType: string, name: string, size: number | null): ExtractPlan {
  const mime = mimeType.toLowerCase();
  const kind = ext(name);
  const bytes = size ?? 0;
  const tooBig = (limit: number) => ({ kind: "skip" as const, reason: `файл больше ${limit} МБ, для поиска не читается` });

  if (mime === GOOGLE_DOC || mime === GOOGLE_SLIDES) return { kind: "export", as: "text/plain" };
  if (mime === GOOGLE_SHEET) return { kind: "export", as: "text/csv" };
  if (isGoogleNative(mime)) return { kind: "skip", reason: "этот тип файла Google для поиска не читается" };

  if (mime === "application/pdf" || kind === "pdf") {
    return bytes > 30 * MB ? tooBig(30) : { kind: "convert", to: GOOGLE_DOC, as: "text/plain", ocr: true };
  }
  if (["doc", "docx", "rtf", "odt"].includes(kind) || mime.includes("wordprocessingml") || mime === "application/msword") {
    return bytes > 50 * MB ? tooBig(50) : { kind: "convert", to: GOOGLE_DOC, as: "text/plain", ocr: false };
  }
  if (["xls", "xlsx", "ods"].includes(kind) || mime.includes("spreadsheetml") || mime === "application/vnd.ms-excel") {
    return bytes > 50 * MB ? tooBig(50) : { kind: "convert", to: GOOGLE_SHEET, as: "text/csv", ocr: false };
  }
  if (["ppt", "pptx", "odp"].includes(kind) || mime.includes("presentationml") || mime === "application/vnd.ms-powerpoint") {
    return bytes > 50 * MB ? tooBig(50) : { kind: "convert", to: GOOGLE_SLIDES, as: "text/plain", ocr: false };
  }
  if (["image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp"].includes(mime)) {
    return bytes > 10 * MB ? tooBig(10) : { kind: "convert", to: GOOGLE_DOC, as: "text/plain", ocr: true };
  }
  const textual = mime.startsWith("text/") || ["application/json", "application/x-yaml", "application/xml"].includes(mime)
    || ["md", "markdown", "txt", "csv", "tsv", "json", "yaml", "yml", "log"].includes(kind);
  if (textual) return bytes > 5 * MB ? tooBig(5) : { kind: "media" };

  return { kind: "skip", reason: "этот формат для поиска пока не читается" };
}

// Текст после выгрузки из Google: без служебного знака в начале, без пустых «страниц» из подчёркиваний
// и без длинных пустот, которые оставляет распознавание сканов.
export function tidyText(raw: string, maxChars = 400_000): string {
  return raw
    .replace(/^﻿/, "")
    .replace(/\r\n?/g, "\n")
    .replace(/^[ \t]*_{8,}[ \t]*$/gm, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, maxChars);
}
