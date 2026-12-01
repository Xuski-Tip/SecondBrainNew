// Вкладка Google Drive. Сайт показывает общий диск компании и меняет его через эту функцию.
//
// В Google люди не входят: все обращения идут от сервисного аккаунта, которому открыт общий диск.
// Поэтому права проверяются здесь, при каждом обращении и по тем же разделам, что и записи базы:
// папка верхнего уровня на диске — это раздел. Для любого файла функция поднимается по папкам вверх,
// находит раздел и сверяется со списком разделов человека (public.files_access).
//
// Секрет: GDRIVE_SA_KEY (JSON-ключ сервисного аккаунта). Какой диск подключён, хранится в базе.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import {
  type Access, allowed, allowedOrigin, attachment, cleanMime, cleanName, cleanSize, exportFormat, FOLDER_MIME,
  isDriveId, isGoogleNative, itemKind, MAX_DOWNLOAD_BYTES, parseDriveLink, sectionFolderName,
} from "../_shared/files.ts";
import { DRIVE_SCOPE, serviceAccountEmail, serviceAccountToken } from "../_shared/google.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
if (!SUPABASE_URL || !SERVICE_KEY) {
  throw new Error("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not configured");
}
const db = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
const SA_KEY = (Deno.env.get("GDRIVE_SA_KEY") ?? "").trim();

const API = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
const FIELDS = "id,name,mimeType,parents,trashed,driveId,size,modifiedTime,webViewLink";
const RATE_LIMIT_PER_MIN = 120;
const MAX_DEPTH = 40;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info",
  "Access-Control-Expose-Headers": "content-disposition",
  "Access-Control-Max-Age": "86400",
};

function reply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...CORS } });
}

class Refused extends Error {
  constructor(message: string, public status = 400, public code = "refused") {
    super(message);
  }
}

const NOT_FOUND = () => new Refused("Такого файла нет или у вас нет к нему доступа.", 404);
const NO_WRITE = () => new Refused("В этом разделе вам нельзя менять файлы.", 403);

const hits = new Map<string, { count: number; resetAt: number }>();
function rateLimited(key: string): boolean {
  const now = Date.now();
  const entry = hits.get(key);
  if (!entry || entry.resetAt < now) {
    if (hits.size > 5_000) hits.clear();
    hits.set(key, { count: 1, resetAt: now + 60_000 });
    return false;
  }
  entry.count += 1;
  return entry.count > RATE_LIMIT_PER_MIN;
}

async function rpc<T>(fn: string, params: Record<string, unknown> = {}): Promise<T> {
  const { data, error } = await db.rpc(fn, params);
  if (error) {
    console.error(`rpc ${fn} failed:`, error.message);
    throw new Error("database error");
  }
  return data as T;
}

// ---------------------------------------------------------------------------
// Google Drive
// ---------------------------------------------------------------------------

type Meta = {
  id: string; name: string; mimeType: string; parents?: string[]; trashed?: boolean; driveId?: string;
  size?: string; modifiedTime?: string; webViewLink?: string;
};

class DriveError extends Error {
  constructor(public status: number, detail: string) {
    super(`drive HTTP ${status}: ${detail.replace(/\s+/g, " ").slice(0, 300)}`);
  }
}

async function google(url: string, init: RequestInit = {}): Promise<Response> {
  const token = await serviceAccountToken(SA_KEY, DRIVE_SCOPE);
  const res = await fetch(url, {
    ...init,
    headers: { ...(init.headers ?? {}), Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new DriveError(res.status, await res.text().catch(() => ""));
  return res;
}

const fileUrl = (id: string, query: Record<string, string> = {}) =>
  `${API}/files/${encodeURIComponent(id)}?${new URLSearchParams({ supportsAllDrives: "true", ...query })}`;

async function getMeta(id: string): Promise<Meta> {
  try {
    return await (await google(fileUrl(id, { fields: FIELDS }))).json() as Meta;
  } catch (err) {
    if (err instanceof DriveError && err.status === 404) throw NOT_FOUND();
    throw err;
  }
}

let driveCache: { id: string | null; until: number } | null = null;
async function sharedDriveId(): Promise<string> {
  if (!SA_KEY) throw new Refused("Google Drive ещё не подключён.", 503, "not_configured");
  if (!driveCache || driveCache.until < Date.now()) {
    driveCache = { id: await rpc<string | null>("drive_setting_get", { p_key: "shared_drive_id" }), until: Date.now() + 30_000 };
  }
  if (!driveCache.id) throw new Refused("Google Drive ещё не подключён.", 503, "not_configured");
  return driveCache.id;
}

// Папки-предки меняются редко, поэтому минуту помним, кто чей родитель: без этого каждое открытие
// глубокой папки стоило бы по обращению к Google на каждый уровень.
const ancestors = new Map<string, { name: string; parent: string | null; until: number }>();

type Located = { meta: Meta; sectionId: number | null; trail: { id: string; name: string }[] };

// Находит файл на подключённом диске и раздел, в котором он лежит. trail — путь от раздела до самого файла.
async function locate(id: string, driveId: string, access: Access): Promise<Located> {
  const sectionOf = new Map(access.sections.filter((s) => s.folder_id).map((s) => [s.folder_id as string, s.id]));
  const meta = await getMeta(id);
  // Сервисному аккаунту могут быть открыты и другие папки; вкладка работает только с подключённым диском.
  if (meta.driveId !== driveId || meta.trashed) throw NOT_FOUND();

  const trail = [{ id: meta.id, name: meta.name }];
  let sectionId = sectionOf.get(meta.id) ?? null;
  let parent = meta.parents?.[0] ?? null;
  for (let depth = 0; sectionId === null && parent && parent !== driveId; depth += 1) {
    if (depth > MAX_DEPTH) throw NOT_FOUND();
    let node = ancestors.get(parent);
    if (!node || node.until < Date.now()) {
      const up = await getMeta(parent);
      if (up.driveId !== driveId || up.trashed) throw NOT_FOUND();
      node = { name: up.name, parent: up.parents?.[0] ?? null, until: Date.now() + 60_000 };
      if (ancestors.size > 5_000) ancestors.clear();
      ancestors.set(parent, node);
    }
    trail.unshift({ id: parent, name: node.name });
    sectionId = sectionOf.get(parent) ?? null;
    parent = node.parent;
  }
  return { meta, sectionId, trail };
}

function item(meta: Meta, sectionId: number | null = null) {
  return {
    id: meta.id,
    name: meta.name,
    kind: itemKind(meta.mimeType),
    mime: meta.mimeType,
    size: meta.size ? Number(meta.size) : null,
    modified: meta.modifiedTime ?? null,
    link: meta.webViewLink ?? null,
    section_id: sectionId,
  };
}

async function listChildren(parent: string, driveId: string, pageToken: string | null) {
  const query = new URLSearchParams({
    q: `'${parent}' in parents and trashed = false`,
    corpora: "drive",
    driveId,
    includeItemsFromAllDrives: "true",
    supportsAllDrives: "true",
    orderBy: "folder,name_natural",
    pageSize: "200",
    fields: `nextPageToken,files(${FIELDS})`,
    ...(pageToken ? { pageToken } : {}),
  });
  const page = await (await google(`${API}/files?${query}`)).json() as { files?: Meta[]; nextPageToken?: string };
  return { files: page.files ?? [], next: page.nextPageToken ?? null };
}

async function createFolder(name: string, parent: string): Promise<Meta> {
  const res = await google(`${API}/files?${new URLSearchParams({ supportsAllDrives: "true", fields: FIELDS })}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parent] }),
  });
  return await res.json() as Meta;
}

async function folderAlive(id: string, driveId: string): Promise<boolean> {
  try {
    const meta = await (await google(fileUrl(id, { fields: "id,trashed,driveId,mimeType" }))).json() as Meta;
    return meta.trashed !== true && meta.driveId === driveId && meta.mimeType === FOLDER_MIME;
  } catch (err) {
    if (err instanceof DriveError && err.status === 404) return false;
    throw err;
  }
}

// Заводит на диске папки разделов, которых ещё нет. Делается только при заходе администратора:
// два одновременных захода обычных пользователей иначе создали бы папки-двойники.
async function ensureSectionFolders(access: Access, driveId: string): Promise<void> {
  const top = await listChildren(driveId, driveId, null);
  for (const section of access.sections) {
    if (section.folder_id && await folderAlive(section.folder_id, driveId)) continue;
    const name = sectionFolderName(section.id, section.name);
    // Папку с таким именем мог создать человек прямо в Google или прошлый заход: берём её, а не плодим вторую.
    const existing = top.files.find((file) => file.mimeType === FOLDER_MIME && file.name === name);
    const folder = existing ?? await createFolder(name, driveId);
    await rpc("files_section_folder_set", { p_section_id: section.id, p_folder_id: folder.id });
    section.folder_id = folder.id;
  }
}

// ---------------------------------------------------------------------------
// Действия
// ---------------------------------------------------------------------------

function driveId(body: Record<string, unknown>, key: string, required: true): string;
function driveId(body: Record<string, unknown>, key: string, required?: false): string | null;
function driveId(body: Record<string, unknown>, key: string, required = false): string | null {
  const value = body[key];
  if (value === undefined || value === null || value === "") {
    if (required) throw new Refused("Некорректный запрос.");
    return null;
  }
  if (!isDriveId(value)) throw new Refused("Некорректный запрос.");
  return value;
}

function nameOf(body: Record<string, unknown>): string {
  const name = cleanName(body.name);
  if (!name) throw new Refused("Имя должно быть от 1 до 255 знаков, без косой черты.");
  return name;
}

async function log(userId: string, action: string, fileId: string, name: string, sectionId: number | null) {
  // Журнал не должен ломать само действие: оно уже выполнено в Google.
  await rpc("files_log_add", { p_user_id: userId, p_action: action, p_file_id: fileId, p_name: name, p_section_id: sectionId })
    .catch(() => undefined);
}

async function handle(action: string, body: Record<string, unknown>, userId: string, origin: string | null): Promise<unknown> {
  const access = await rpc<Access>("files_access", { p_user_id: userId });
  if (access.role === null) throw new Refused("Диск доступен только участникам общей базы.", 403);
  const isAdmin = access.role === "admin";

  // Подключение диска — единственное, что работает до того, как диск задан.
  if (action === "setup") {
    if (!isAdmin) throw new Refused("Это доступно только администратору.", 403);
    const current = SA_KEY ? await rpc<string | null>("drive_setting_get", { p_key: "shared_drive_id" }) : null;
    let name: string | null = null;
    if (current) {
      name = await google(`${API}/drives/${encodeURIComponent(current)}?fields=name`)
        .then((res) => res.json()).then((drive) => String(drive.name ?? "")).catch(() => null);
    }
    return { service_account: serviceAccountEmail(SA_KEY), connected: Boolean(current), drive_name: name };
  }

  if (action === "connect") {
    if (!isAdmin) throw new Refused("Это доступно только администратору.", 403);
    if (!SA_KEY) throw new Refused("На сервере не задан ключ сервисного аккаунта.", 503, "not_configured");
    const id = parseDriveLink(body.drive);
    if (!id) throw new Refused("Вставьте ссылку на общий диск: она начинается с https://drive.google.com/drive/folders/");
    let drive: { name?: string; capabilities?: Record<string, boolean> };
    try {
      drive = await (await google(`${API}/drives/${encodeURIComponent(id)}?fields=name,capabilities`)).json();
    } catch (err) {
      if (err instanceof DriveError && [403, 404].includes(err.status)) {
        throw new Refused("Сервисный аккаунт не видит этот диск. Это должен быть общий диск, а аккаунт — его участник.", 400);
      }
      throw err;
    }
    const can = drive.capabilities ?? {};
    if (!can.canAddChildren || !can.canTrashChildren || !can.canRename) {
      throw new Refused("У сервисного аккаунта на этом диске мало прав. Дайте ему роль «Менеджер контента».", 400);
    }
    await rpc("files_drive_set", { p_drive_id: id });
    driveCache = null;
    ancestors.clear();
    await log(userId, "connect", id, drive.name ?? "", null);
    return { ok: true, drive_name: drive.name ?? "" };
  }

  const drive = await sharedDriveId();

  switch (action) {
    case "list": {
      const folderId = driveId(body, "folder_id");
      const pageToken = typeof body.page_token === "string" && body.page_token.length <= 2_000 ? body.page_token : null;

      if (!folderId) {
        if (!isAdmin) {
          // Обычный человек видит в корне только папки открытых ему разделов.
          const items = access.sections.filter((s) => s.read && s.folder_id).map((s) => ({
            id: s.folder_id as string, name: sectionFolderName(s.id, s.name), kind: "folder", mime: FOLDER_MIME,
            size: null, modified: null, link: null, section_id: s.id,
          }));
          return { trail: [], items, can_write: false, next_page_token: null };
        }
        if (!pageToken) await ensureSectionFolders(access, drive);
        const sectionOf = new Map(access.sections.filter((s) => s.folder_id).map((s) => [s.folder_id as string, s.id]));
        const page = await listChildren(drive, drive, pageToken);
        return {
          trail: [],
          items: page.files.map((file) => item(file, sectionOf.get(file.id) ?? null)),
          can_write: true,
          next_page_token: page.next,
        };
      }

      const where = await locate(folderId, drive, access);
      if (where.meta.mimeType !== FOLDER_MIME || !allowed(access, where.sectionId, "read")) throw NOT_FOUND();
      const page = await listChildren(folderId, drive, pageToken);
      return {
        trail: where.trail,
        items: page.files.map((file) => item(file, where.sectionId)),
        can_write: allowed(access, where.sectionId, "write"),
        next_page_token: page.next,
      };
    }

    case "create_folder": {
      const name = nameOf(body);
      const parentId = driveId(body, "parent_id");
      let sectionId: number | null = null;
      if (parentId) {
        const where = await locate(parentId, drive, access);
        if (where.meta.mimeType !== FOLDER_MIME || !allowed(access, where.sectionId, "read")) throw NOT_FOUND();
        sectionId = where.sectionId;
      }
      if (!allowed(access, sectionId, "write")) throw NO_WRITE();
      const folder = await createFolder(name, parentId ?? drive);
      await log(userId, "create_folder", folder.id, name, sectionId);
      return { item: item(folder, sectionId) };
    }

    // Файл идёт из браузера прямо в Google. Здесь только открывается заявка на загрузку: её адрес сам служит
    // пропуском ровно на один файл в одну папку, а ключ сервисного аккаунта из функции не выходит.
    case "upload_start": {
      const name = nameOf(body);
      const size = cleanSize(body.size);
      if (size === null) throw new Refused("Файл слишком большой: предел 5 ГБ.");
      const site = allowedOrigin(origin);
      if (!site) throw new Refused("Загрузка возможна только со страницы сайта.", 403);
      const where = await locate(driveId(body, "parent_id", true), drive, access);
      if (where.meta.mimeType !== FOLDER_MIME || !allowed(access, where.sectionId, "read")) throw NOT_FOUND();
      if (!allowed(access, where.sectionId, "write")) throw NO_WRITE();
      const mime = cleanMime(body.mime_type);
      const res = await google(`${UPLOAD}?${new URLSearchParams({ uploadType: "resumable", supportsAllDrives: "true", fields: "id,name" })}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json; charset=UTF-8",
          "X-Upload-Content-Type": mime,
          "X-Upload-Content-Length": String(size),
          Origin: site,
        },
        body: JSON.stringify({ name, parents: [where.meta.id] }),
      });
      const url = res.headers.get("Location") ?? "";
      if (!url.startsWith("https://www.googleapis.com/upload/drive/")) throw new Error("no upload session");
      await log(userId, "upload", where.meta.id, name, where.sectionId);
      return { upload_url: url, mime };
    }

    case "rename":
    case "trash": {
      const where = await locate(driveId(body, "file_id", true), drive, access);
      if (!allowed(access, where.sectionId, "read")) throw NOT_FOUND();
      if (!allowed(access, where.sectionId, "write")) throw NO_WRITE();
      // Папка раздела — это сам раздел: её имя и место задаёт база, а не вкладка.
      if (access.sections.some((s) => s.folder_id === where.meta.id)) {
        throw new Refused("Папку раздела нельзя переименовать или удалить.", 400);
      }
      const patch = action === "rename" ? { name: nameOf(body) } : { trashed: true };
      await google(fileUrl(where.meta.id, { fields: "id" }), {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      ancestors.delete(where.meta.id);
      await log(userId, action, where.meta.id, action === "rename" ? (patch as { name: string }).name : where.meta.name, where.sectionId);
      return { ok: true };
    }

    default:
      throw new Refused("Неизвестное действие.");
  }
}

// Отдаёт содержимое файла. Документы Google выгружаются в PDF или XLSX: как есть они не скачиваются.
async function download(body: Record<string, unknown>, userId: string): Promise<Response> {
  const access = await rpc<Access>("files_access", { p_user_id: userId });
  if (access.role === null) throw new Refused("Диск доступен только участникам общей базы.", 403);
  const drive = await sharedDriveId();
  const where = await locate(driveId(body, "file_id", true), drive, access);
  if (where.meta.mimeType === FOLDER_MIME || !allowed(access, where.sectionId, "read")) throw NOT_FOUND();

  let url: string;
  let name = where.meta.name;
  let mime = where.meta.mimeType;
  if (isGoogleNative(mime)) {
    const format = exportFormat(mime);
    if (!format) throw new Refused("Этот тип файла открывается только в самом Google Drive.", 400);
    url = `${API}/files/${encodeURIComponent(where.meta.id)}/export?${new URLSearchParams({ mimeType: format.mime })}`;
    name = `${name}.${format.ext}`;
    mime = format.mime;
  } else {
    if (Number(where.meta.size ?? 0) > MAX_DOWNLOAD_BYTES) {
      throw new Refused("Файл больше 200 МБ: скачайте его в самом Google Drive.", 413);
    }
    url = fileUrl(where.meta.id, { alt: "media" });
  }

  let res: Response;
  try {
    res = await google(url);
  } catch (err) {
    if (err instanceof DriveError && err.status === 403 && isGoogleNative(where.meta.mimeType)) {
      throw new Refused("Документ слишком большой для выгрузки: откройте его в самом Google Drive.", 413);
    }
    throw err;
  }
  await log(userId, "download", where.meta.id, where.meta.name, where.sectionId);
  // Тип содержимого отдаётся как «просто файл»: что из этого безопасно показать в браузере, решает сайт.
  return new Response(res.body, {
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": attachment(name),
      "X-Content-Type-Options": "nosniff",
      "X-File-Type": mime.replace(/[^\w.+/-]/g, ""),
      ...CORS,
      "Access-Control-Expose-Headers": "content-disposition, x-file-type",
    },
  });
}

// Проверка связи с диском без участия человека: её вызывает планировщик базы со своим секретом.
async function health(): Promise<unknown> {
  const email = serviceAccountEmail(SA_KEY);
  const id = SA_KEY ? await rpc<string | null>("drive_setting_get", { p_key: "shared_drive_id" }) : null;
  if (!email || !id) return { key: Boolean(email), service_account: email, connected: false };
  try {
    const drive = await (await google(`${API}/drives/${encodeURIComponent(id)}?fields=name,capabilities`)).json();
    const can = drive.capabilities ?? {};
    return {
      key: true, service_account: email, connected: true, drive_name: drive.name,
      can_add: can.canAddChildren === true, can_rename: can.canRename === true, can_trash: can.canTrashChildren === true,
    };
  } catch (err) {
    return { key: true, service_account: email, connected: true, error: (err as Error).message };
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST, OPTIONS", ...CORS } });

  const secret = req.headers.get("x-cron-secret");
  if (secret !== null) {
    if (!/^[0-9a-f]{64}$/.test(secret)) return reply({ error: "unauthorized" }, 401);
    const { data: ok, error } = await db.rpc("cards_check_secret", { p_secret: secret });
    if (error || !ok) return reply({ error: "unauthorized" }, 401);
    return reply(await health());
  }

  const auth = req.headers.get("Authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token) || token.length > 4096) return reply({ error: "Войдите заново." }, 401);
  const { data: session, error: sessionError } = await db.auth.getUser(token);
  const userId = session?.user?.id;
  if (sessionError || !userId) return reply({ error: "Войдите заново." }, 401);
  if (rateLimited(userId)) return reply({ error: "Слишком много запросов, подождите минуту." }, 429);

  try {
    const raw = await req.text();
    if (raw.length > 10_000) return reply({ error: "Запрос слишком большой." }, 413);
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(raw);
    } catch {
      throw new Refused("Некорректный запрос.");
    }
    if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.action !== "string") {
      throw new Refused("Некорректный запрос.");
    }
    if (body.action === "download") return await download(body, userId);
    return reply(await handle(body.action, body, userId, req.headers.get("Origin")));
  } catch (err) {
    if (err instanceof Refused) return reply({ error: err.message, code: err.code }, err.status);
    if (err instanceof DriveError) {
      console.error("drive call failed:", err.message);
      if (err.status === 404) return reply({ error: "Такого файла нет или у вас нет к нему доступа." }, 404);
      if (err.status === 403) return reply({ error: "Google не разрешил это действие сервисному аккаунту." }, 502);
      if (err.status === 429) return reply({ error: "Google временно ограничил запросы, попробуйте через минуту." }, 503);
      return reply({ error: "Google Drive сейчас не отвечает. Попробуйте позже." }, 502);
    }
    console.error("files failed:", (err as Error).message);
    return reply({ error: "Не получилось выполнить действие. Попробуйте позже." }, 500);
  }
});
