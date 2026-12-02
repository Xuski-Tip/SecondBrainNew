// Вкладка Google Drive. Сайт показывает диск компании и меняет его через эту функцию.
//
// В Google люди не входят: все обращения идут от имени системы. Поэтому права проверяются здесь,
// при каждом обращении и по тем же разделам, что и записи базы: папка верхнего уровня на диске — это раздел.
// Для любого файла функция поднимается по папкам до корня хранилища, находит раздел и сверяется
// со списком разделов человека (public.files_access). Файл, не лежащий под корнем, для вкладки не существует.
//
// Хранить файлы можно двумя способами (public.files_root_set):
//   shared   — общий диск Google Workspace, вход сервисного аккаунта. Секрет: GDRIVE_SA_KEY.
//   personal — папка в обычном Google Drive, вход от имени владельца диска с правом drive.file
//              (система видит только созданное ею самой). Секреты: GDRIVE_CLIENT_ID, GDRIVE_CLIENT_SECRET,
//              GDRIVE_REFRESH_TOKEN — те же, что у выгрузки записей.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import {
  type Access, allowed, allowedOrigin, attachment, cleanMime, cleanName, cleanSize, exportFormat, FOLDER_MIME,
  isDriveId, isGoogleNative, itemKind, MAX_DOWNLOAD_BYTES, parseDriveLink, sectionFolderName,
} from "../_shared/files.ts";
import { embeddingsReady } from "../_shared/embed.ts";
import { DRIVE_SCOPE, GoogleAuthError, ownerToken, serviceAccountEmail, serviceAccountToken } from "../_shared/google.ts";
import { tidyText } from "../_shared/files.ts";
import { extract, type IndexContext, runIndex, workFolder } from "./indexer.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
if (!SUPABASE_URL || !SERVICE_KEY) {
  throw new Error("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not configured");
}
const db = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });

const env = (name: string) => (Deno.env.get(name) ?? "").trim();
const SA_KEY = env("GDRIVE_SA_KEY");
const CLIENT_ID = env("GDRIVE_CLIENT_ID");
const CLIENT_SECRET = env("GDRIVE_CLIENT_SECRET");
const REFRESH_TOKEN = env("GDRIVE_REFRESH_TOKEN");
const OWNER_READY = Boolean(CLIENT_ID && CLIENT_SECRET && REFRESH_TOKEN);

const API = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
const FIELDS = "id,name,mimeType,parents,trashed,driveId,size,modifiedTime,webViewLink";
const PERSONAL_ROOT_NAME = "SBRezat — файлы";
const SITE = "https://second-brain-tau-three.vercel.app";
const RATE_LIMIT_PER_MIN = 120;
const MAX_DEPTH = 40;

type Mode = "shared" | "personal";
// Корень хранилища: общий диск целиком или одна папка обычного диска.
type Root = { mode: Mode; id: string };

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
const NOT_CONNECTED = () => new Refused("Google Drive ещё не подключён.", 503, "not_configured");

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

const ready = (mode: Mode) => (mode === "shared" ? Boolean(SA_KEY) : OWNER_READY);

async function google(mode: Mode, url: string, init: RequestInit = {}): Promise<Response> {
  const token = mode === "shared"
    ? await serviceAccountToken(SA_KEY, DRIVE_SCOPE)
    : await ownerToken(CLIENT_ID, CLIENT_SECRET, REFRESH_TOKEN);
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

async function getMeta(mode: Mode, id: string): Promise<Meta> {
  try {
    return await (await google(mode, fileUrl(id, { fields: FIELDS }))).json() as Meta;
  } catch (err) {
    if (err instanceof DriveError && err.status === 404) throw NOT_FOUND();
    throw err;
  }
}

let rootCache: { root: Root | null; until: number } | null = null;
async function loadRoot(): Promise<Root | null> {
  if (!rootCache || rootCache.until < Date.now()) {
    const mode = await rpc<string | null>("drive_setting_get", { p_key: "files_mode" });
    const id = await rpc<string | null>("drive_setting_get", { p_key: "files_root_id" });
    const valid = (mode === "shared" || mode === "personal") && isDriveId(id) && ready(mode);
    rootCache = { root: valid ? { mode: mode as Mode, id: id as string } : null, until: Date.now() + 30_000 };
  }
  return rootCache.root;
}

async function requireRoot(): Promise<Root> {
  const root = await loadRoot();
  if (!root) throw NOT_CONNECTED();
  return root;
}

async function saveRoot(root: Root): Promise<void> {
  await rpc("files_root_set", { p_mode: root.mode, p_root_id: root.id });
  rootCache = null;
  ancestors.clear();
}

// Папки-предки меняются редко, поэтому минуту помним, кто чей родитель: без этого каждое открытие
// глубокой папки стоило бы по обращению к Google на каждый уровень.
const ancestors = new Map<string, { name: string; parent: string | null; until: number }>();

type Located = { meta: Meta; sectionId: number | null; trail: { id: string; name: string }[] };

// Находит файл в хранилище и раздел, в котором он лежит. trail — путь от верхней папки до самого файла.
// Подъём идёт до самого корня: так проверяется, что файл действительно лежит в хранилище,
// а не просто виден учётной записи, от имени которой работает функция.
async function locate(id: string, root: Root, access: Access): Promise<Located> {
  if (id === root.id) throw NOT_FOUND();
  const sectionOf = new Map(access.sections.filter((s) => s.folder_id).map((s) => [s.folder_id as string, s.id]));
  const meta = await getMeta(root.mode, id);
  if (meta.trashed || (root.mode === "shared" && meta.driveId !== root.id)) throw NOT_FOUND();

  const trail = [{ id: meta.id, name: meta.name }];
  let sectionId = sectionOf.get(meta.id) ?? null;
  let parent = meta.parents?.[0] ?? null;
  for (let depth = 0; parent !== root.id; depth += 1) {
    if (!parent || depth > MAX_DEPTH) throw NOT_FOUND();
    let node = ancestors.get(parent);
    if (!node || node.until < Date.now()) {
      const up = await getMeta(root.mode, parent);
      if (up.trashed || (root.mode === "shared" && up.driveId !== root.id)) throw NOT_FOUND();
      node = { name: up.name, parent: up.parents?.[0] ?? null, until: Date.now() + 60_000 };
      if (ancestors.size > 5_000) ancestors.clear();
      ancestors.set(parent, node);
    }
    trail.unshift({ id: parent, name: node.name });
    if (sectionId === null) sectionId = sectionOf.get(parent) ?? null;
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

async function listChildren(root: Root, parent: string, pageToken: string | null) {
  const query = new URLSearchParams({
    q: `'${parent}' in parents and trashed = false`,
    supportsAllDrives: "true",
    orderBy: "folder,name_natural",
    pageSize: "200",
    fields: `nextPageToken,files(${FIELDS})`,
    ...(root.mode === "shared" ? { corpora: "drive", driveId: root.id, includeItemsFromAllDrives: "true" } : {}),
    ...(pageToken ? { pageToken } : {}),
  });
  const page = await (await google(root.mode, `${API}/files?${query}`)).json() as { files?: Meta[]; nextPageToken?: string };
  return { files: page.files ?? [], next: page.nextPageToken ?? null };
}

// parent = null — корень личного диска владельца; так создаётся только корневая папка хранилища.
async function createFolder(mode: Mode, name: string, parent: string | null): Promise<Meta> {
  const res = await google(mode, `${API}/files?${new URLSearchParams({ supportsAllDrives: "true", fields: FIELDS })}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, mimeType: FOLDER_MIME, ...(parent ? { parents: [parent] } : {}) }),
  });
  return await res.json() as Meta;
}

async function folderAlive(mode: Mode, id: string): Promise<Meta | null> {
  try {
    const meta = await (await google(mode, fileUrl(id, { fields: FIELDS }))).json() as Meta;
    return meta.trashed !== true && meta.mimeType === FOLDER_MIME ? meta : null;
  } catch (err) {
    if (err instanceof DriveError && err.status === 404) return null;
    throw err;
  }
}

// Заводит в корне папки разделов, которых ещё нет. Делается только при заходе администратора:
// два одновременных захода обычных пользователей иначе создали бы папки-двойники.
async function ensureSectionFolders(access: Access, root: Root): Promise<void> {
  const top = await listChildren(root, root.id, null);
  for (const section of access.sections) {
    if (section.folder_id && top.files.some((file) => file.id === section.folder_id)) continue;
    if (section.folder_id && await folderAlive(root.mode, section.folder_id)) continue;
    const name = sectionFolderName(section.id, section.name);
    // Папку с таким именем мог создать прошлый заход: берём её, а не плодим вторую.
    const existing = top.files.find((file) => file.mimeType === FOLDER_MIME && file.name === name);
    const folder = existing ?? await createFolder(root.mode, name, root.id);
    await rpc("files_section_folder_set", { p_section_id: section.id, p_folder_id: folder.id });
    section.folder_id = folder.id;
  }
}

// Открывает заявку на загрузку одного файла в одну папку. Её адрес сам служит пропуском,
// поэтому файл идёт из браузера прямо в Google, а ключи системы из функции не выходят.
async function uploadSession(mode: Mode, parent: string, name: string, mime: string, size: number, site: string): Promise<string> {
  const res = await google(mode, `${UPLOAD}?${new URLSearchParams({ uploadType: "resumable", supportsAllDrives: "true", fields: "id,name" })}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json; charset=UTF-8",
      "X-Upload-Content-Type": mime,
      "X-Upload-Content-Length": String(size),
      Origin: site,
    },
    body: JSON.stringify({ name, parents: [parent] }),
  });
  const url = res.headers.get("Location") ?? "";
  if (!url.startsWith("https://www.googleapis.com/upload/drive/")) throw new Error("no upload session");
  return url;
}

// Переводит хранение в обычный Google Drive: файлы лягут в папку, которую система создаёт сама.
async function connectPersonal(): Promise<{ root_name: string }> {
  if (!OWNER_READY) throw new Refused("На сервере не задан вход в Google от имени владельца диска.", 503, "not_configured");
  const mode = await rpc<string | null>("drive_setting_get", { p_key: "files_mode" });
  const saved = await rpc<string | null>("drive_setting_get", { p_key: "files_root_id" });
  // Прежнюю папку берём, только если она и была папкой обычного диска и до сих пор жива.
  const kept = mode === "personal" && isDriveId(saved) ? await folderAlive("personal", saved) : null;
  const folder = kept ?? await createFolder("personal", PERSONAL_ROOT_NAME, null);
  await saveRoot({ mode: "personal", id: folder.id });
  return { root_name: folder.name };
}

// ---------------------------------------------------------------------------
// Действия
// ---------------------------------------------------------------------------

function idOf(body: Record<string, unknown>, key: string, required: true): string;
function idOf(body: Record<string, unknown>, key: string, required?: false): string | null;
function idOf(body: Record<string, unknown>, key: string, required = false): string | null {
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

async function log(userId: string | null, action: string, fileId: string, name: string, sectionId: number | null) {
  // Журнал не должен ломать само действие: оно уже выполнено в Google.
  await rpc("files_log_add", { p_user_id: userId, p_action: action, p_file_id: fileId, p_name: name, p_section_id: sectionId })
    .catch(() => undefined);
}

async function rootName(root: Root): Promise<string | null> {
  const url = root.mode === "shared" ? `${API}/drives/${encodeURIComponent(root.id)}?fields=name` : fileUrl(root.id, { fields: "name" });
  return await google(root.mode, url).then((res) => res.json()).then((body) => String(body.name ?? "")).catch(() => null);
}

async function handle(action: string, body: Record<string, unknown>, userId: string, origin: string | null): Promise<unknown> {
  const access = await rpc<Access>("files_access", { p_user_id: userId });
  if (access.role === null) throw new Refused("Диск доступен только участникам общей базы.", 403);
  const isAdmin = access.role === "admin";

  // Подключение хранилища — единственное, что работает до того, как оно задано.
  if (["setup", "connect", "connect_personal"].includes(action) && !isAdmin) {
    throw new Refused("Это доступно только администратору.", 403);
  }

  if (action === "setup") {
    const root = await loadRoot();
    return {
      mode: root?.mode ?? null,
      root_name: root ? await rootName(root) : null,
      service_account: serviceAccountEmail(SA_KEY),
      personal_available: OWNER_READY,
    };
  }

  if (action === "connect_personal") {
    const result = await connectPersonal();
    await log(userId, "connect", "personal", result.root_name, null);
    return { ok: true, ...result };
  }

  if (action === "connect") {
    if (!SA_KEY) throw new Refused("На сервере не задан ключ сервисного аккаунта.", 503, "not_configured");
    const id = parseDriveLink(body.drive);
    if (!id) throw new Refused("Вставьте ссылку на общий диск: она начинается с https://drive.google.com/drive/folders/");
    let drive: { name?: string; capabilities?: Record<string, boolean> };
    try {
      drive = await (await google("shared", `${API}/drives/${encodeURIComponent(id)}?fields=name,capabilities`)).json();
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
    await saveRoot({ mode: "shared", id });
    await log(userId, "connect", id, drive.name ?? "", null);
    return { ok: true, root_name: drive.name ?? "" };
  }

  const root = await requireRoot();

  switch (action) {
    case "list": {
      const folderId = idOf(body, "folder_id");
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
        if (!pageToken) await ensureSectionFolders(access, root);
        const sectionOf = new Map(access.sections.filter((s) => s.folder_id).map((s) => [s.folder_id as string, s.id]));
        const page = await listChildren(root, root.id, pageToken);
        return {
          trail: [],
          items: page.files.map((file) => item(file, sectionOf.get(file.id) ?? null)),
          can_write: true,
          next_page_token: page.next,
        };
      }

      const where = await locate(folderId, root, access);
      if (where.meta.mimeType !== FOLDER_MIME || !allowed(access, where.sectionId, "read")) throw NOT_FOUND();
      const page = await listChildren(root, folderId, pageToken);
      // Попал ли файл в поиск. Вне разделов файлы не разбираются, там отметки нет.
      const indexed = where.sectionId === null ? new Map<string, IndexRow>() : await indexState(page.files);
      return {
        trail: where.trail,
        items: page.files.map((file) => ({ ...item(file, where.sectionId), search: searchState(file, indexed, where.sectionId) })),
        can_write: allowed(access, where.sectionId, "write"),
        next_page_token: page.next,
      };
    }

    case "create_folder": {
      const name = nameOf(body);
      const parentId = idOf(body, "parent_id");
      let sectionId: number | null = null;
      if (parentId) {
        const where = await locate(parentId, root, access);
        if (where.meta.mimeType !== FOLDER_MIME || !allowed(access, where.sectionId, "read")) throw NOT_FOUND();
        sectionId = where.sectionId;
      }
      if (!allowed(access, sectionId, "write")) throw NO_WRITE();
      const folder = await createFolder(root.mode, name, parentId ?? root.id);
      await log(userId, "create_folder", folder.id, name, sectionId);
      return { item: item(folder, sectionId) };
    }

    case "upload_start": {
      const name = nameOf(body);
      const size = cleanSize(body.size);
      if (size === null) throw new Refused("Файл слишком большой: предел 5 ГБ.");
      const site = allowedOrigin(origin);
      if (!site) throw new Refused("Загрузка возможна только со страницы сайта.", 403);
      const where = await locate(idOf(body, "parent_id", true), root, access);
      if (where.meta.mimeType !== FOLDER_MIME || !allowed(access, where.sectionId, "read")) throw NOT_FOUND();
      if (!allowed(access, where.sectionId, "write")) throw NO_WRITE();
      const mime = cleanMime(body.mime_type);
      const url = await uploadSession(root.mode, where.meta.id, name, mime, size, site);
      await log(userId, "upload", where.meta.id, name, where.sectionId);
      return { upload_url: url, mime };
    }

    case "rename":
    case "trash": {
      const where = await locate(idOf(body, "file_id", true), root, access);
      if (!allowed(access, where.sectionId, "read")) throw NOT_FOUND();
      if (!allowed(access, where.sectionId, "write")) throw NO_WRITE();
      // Папка раздела — это сам раздел: её имя и место задаёт база, а не вкладка.
      if (access.sections.some((s) => s.folder_id === where.meta.id)) {
        throw new Refused("Папку раздела нельзя переименовать или удалить.", 400);
      }
      const patch = action === "rename" ? { name: nameOf(body) } : { trashed: true };
      await google(root.mode, fileUrl(where.meta.id, { fields: "id" }), {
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

type IndexRow = { file_id: string; status: string; note: string | null; modified: string };

async function indexState(files: Meta[]): Promise<Map<string, IndexRow>> {
  const ids = files.filter((file) => file.mimeType !== FOLDER_MIME).map((file) => file.id);
  if (ids.length === 0) return new Map();
  // Отметка — подсказка, а не доступ: если её не удалось получить, список всё равно показывается.
  const rows = await rpc<IndexRow[]>("files_index_status", { p_file_ids: ids }).catch(() => [] as IndexRow[]);
  return new Map(rows.map((row) => [row.file_id, row]));
}

// indexed — текст файла находится поиском; pending — ещё не разобран или изменился после разбора;
// skipped — текста из такого файла не достать (note говорит почему); failed — прочитать не удалось.
function searchState(file: Meta, indexed: Map<string, IndexRow>, sectionId: number | null) {
  if (file.mimeType === FOLDER_MIME || sectionId === null) return null;
  const row = indexed.get(file.id);
  if (!row || row.modified !== file.modifiedTime) return { status: "pending", note: null };
  return { status: row.status, note: row.status === "skipped" ? row.note : null };
}

// Отдаёт содержимое файла. Документы Google выгружаются в PDF или XLSX: как есть они не скачиваются.
async function download(body: Record<string, unknown>, userId: string): Promise<Response> {
  const access = await rpc<Access>("files_access", { p_user_id: userId });
  if (access.role === null) throw new Refused("Диск доступен только участникам общей базы.", 403);
  const root = await requireRoot();
  const where = await locate(idOf(body, "file_id", true), root, access);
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
    res = await google(root.mode, url);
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

// ---------------------------------------------------------------------------
// Служебные обращения: их делает база со своим секретом, человек в них не участвует
// ---------------------------------------------------------------------------

async function health(): Promise<unknown> {
  const base = {
    sa_key: Boolean(serviceAccountEmail(SA_KEY)), service_account: serviceAccountEmail(SA_KEY), owner_login: OWNER_READY,
    embeddings: embeddingsReady,
  };
  const root = await loadRoot();
  if (!root) return { ...base, mode: null };
  try {
    if (root.mode === "shared") {
      const drive = await (await google("shared", `${API}/drives/${encodeURIComponent(root.id)}?fields=name,capabilities`)).json();
      const can = drive.capabilities ?? {};
      return {
        ...base, mode: root.mode, root_name: drive.name,
        can_add: can.canAddChildren === true, can_rename: can.canRename === true, can_trash: can.canTrashChildren === true,
      };
    }
    const folder = await folderAlive("personal", root.id);
    const about = await (await google("personal", `${API}/about?fields=storageQuota`)).json();
    const quota = about.storageQuota ?? {};
    return {
      ...base, mode: root.mode, root_name: folder?.name ?? null, root_alive: folder !== null,
      quota_gb: quota.limit ? Math.round(Number(quota.limit) / 1024 ** 3) : null,
      used_gb: quota.usage ? Math.round(Number(quota.usage) / 1024 ** 2) / 1024 : null,
    };
  } catch (err) {
    return { ...base, mode: root.mode, error: err instanceof GoogleAuthError ? "google access revoked or expired" : (err as Error).message };
  }
}

// Проходит весь путь на настоящем диске: папка, загрузка по заявке, чтение, переименование, корзина.
// Всё делается во временной папке, которая в конце уходит в корзину.
async function selftest(): Promise<unknown> {
  const root = await requireRoot();
  const steps: Record<string, unknown> = { mode: root.mode };
  const folder = await createFolder(root.mode, `selftest ${new Date().toISOString()}`, root.id);
  steps.create_folder = true;
  try {
    const text = "проверка загрузки SBRezat";
    const bytes = new TextEncoder().encode(text);
    const session = await uploadSession(root.mode, folder.id, "проверка.txt", "text/plain", bytes.length, SITE);
    // Так же файл отправит браузер: без ключа, только по адресу заявки и со своим адресом сайта.
    const put = await fetch(session, { method: "PUT", headers: { "Content-Type": "text/plain", Origin: SITE }, body: bytes });
    steps.upload_status = put.status;
    steps.upload_cors = put.headers.get("access-control-allow-origin");
    const uploaded = await put.json().catch(() => ({})) as { id?: string };
    const listed = await listChildren(root, folder.id, null);
    steps.listed = listed.files.map((file) => file.name);
    if (uploaded.id) {
      const content = await (await google(root.mode, fileUrl(uploaded.id, { alt: "media" }))).text();
      steps.download_matches = content === text;
      await google(root.mode, fileUrl(uploaded.id, { fields: "id" }), {
        method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "переименован.txt" }),
      });
      steps.rename = (await getMeta(root.mode, uploaded.id)).name;
    }
  } finally {
    await google(root.mode, fileUrl(folder.id, { fields: "id" }), {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ trashed: true }),
    }).then(() => { steps.trash = true; }).catch((err) => { steps.trash = (err as Error).message; });
  }
  return steps;
}

function indexContext(root: Root, budgetMs: number): IndexContext {
  return {
    mode: root.mode,
    rootId: root.id,
    google: (url, init) => google(root.mode, url, init),
    rpc,
    deadline: Date.now() + budgetMs,
  };
}

// Проверка извлечения текста на настоящем Google: присланные образцы кладутся во временную папку,
// из каждого достаётся текст тем же путём, что у разборщика, после чего папка уходит в корзину.
// В базу при этом ничего не пишется.
async function extractSelftest(body: Record<string, unknown>): Promise<unknown> {
  const root = await requireRoot();
  const ctx = indexContext(root, 100_000);
  const samples = Array.isArray(body.samples) ? body.samples.slice(0, 8) : [];
  const folder = await createFolder(root.mode, `selftest ${new Date().toISOString()}`, root.id);
  const out: Record<string, unknown>[] = [];
  try {
    for (const sample of samples as Record<string, unknown>[]) {
      const name = cleanName(sample.name) ?? "образец";
      const mime = cleanMime(sample.mime);
      const started = Date.now();
      try {
        const bytes = Uint8Array.from(atob(String(sample.base64 ?? "")), (c) => c.charCodeAt(0));
        const session = await uploadSession(root.mode, folder.id, name, mime, bytes.length, SITE);
        const put = await fetch(session, { method: "PUT", headers: { "Content-Type": mime }, body: bytes });
        const uploaded = await put.json() as { id: string };
        const meta = await getMeta(root.mode, uploaded.id);
        const result = await extract(ctx, {
          id: meta.id, name: meta.name, mimeType: meta.mimeType, size: meta.size, modifiedTime: meta.modifiedTime ?? "", sectionId: 10,
        }, () => workFolder(ctx));
        out.push("text" in result
          ? { name, ms: Date.now() - started, chars: tidyText(result.text).length, text: tidyText(result.text).slice(0, 160) }
          : { name, ms: Date.now() - started, skip: result.skip });
      } catch (err) {
        out.push({ name, ms: Date.now() - started, error: (err as Error).message.slice(0, 200) });
      }
    }
  } finally {
    await google(root.mode, fileUrl(folder.id, { fields: "id" }), {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ trashed: true }),
    }).catch(() => undefined);
  }
  return { samples: out };
}

// Сквозная проверка разборщика: файл кладётся во «Входящие», разбирается, находится поиском,
// уходит в корзину и после следующего прохода пропадает из поиска. После проверки в базе ничего не остаётся.
async function indexSelftest(): Promise<unknown> {
  const root = await requireRoot();
  const sections = await rpc<{ id: number; folder_id: string }[]>("files_sections");
  const inbox = sections.find((section) => section.id === 10);
  if (!inbox) return { error: "section folders are not created yet" };
  // Слово, которого нет больше нигде: по нему видно, что нашёлся именно этот файл.
  const word = `zqcheck${Date.now()}`;
  const bytes = new TextEncoder().encode(`Самопроверка разборщика ${word}. Файл создан системой и сразу удаляется.`);
  const session = await uploadSession(root.mode, inbox.folder_id, `самопроверка ${word}.txt`, "text/plain", bytes.length, SITE);
  const file = await (await fetch(session, { method: "PUT", headers: { "Content-Type": "text/plain" }, body: bytes })).json() as { id: string };
  const out: Record<string, unknown> = {};
  const docs = async () => (await db.from("documents").select("id, section_id, title").eq("source", "gdrive").eq("source_ref", file.id)).data ?? [];
  const search = async () => {
    const { data: admin } = await db.from("space_members").select("user_id")
      .eq("space_id", "00000000-0000-0000-0000-000000000001").eq("role", "admin").limit(1).single();
    const hits = await rpc<{ title: string }[]>("agent_search", {
      p_user_id: admin?.user_id, p_query: word, p_embedding: null, p_space_id: null, p_limit: 5, p_project: null,
    });
    return hits.map((hit) => hit.title);
  };
  try {
    out.first_pass = await runIndex(indexContext(root, 60_000), 8);
    out.status = await rpc("files_index_status", { p_file_ids: [file.id] });
    out.document = await docs();
    out.search_hits = await search();
  } finally {
    await google(root.mode, fileUrl(file.id, { fields: "id" }), {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ trashed: true }),
    }).catch((err) => { out.trash_error = (err as Error).message; });
  }
  out.second_pass = await runIndex(indexContext(root, 30_000), 8);
  out.documents_left = (await docs()).length;
  out.search_hits_after = await search();
  return out;
}

async function service(body: Record<string, unknown>): Promise<unknown> {
  switch (body.action) {
    case "index": {
      const root = await loadRoot();
      // Диск не подключён — разбирать нечего, но отпечатки смысла для сессий всё равно досчитываются.
      if (!root) return { connected: false };
      return await runIndex(indexContext(root, 95_000), 8);
    }
    case "extract_selftest":
      return await extractSelftest(body);
    case "index_selftest":
      return await indexSelftest();
    case "connect_personal": {
      const result = await connectPersonal();
      await log(null, "connect", "personal", result.root_name, null);
      return { ok: true, ...result };
    }
    case "selftest":
      return await selftest();
    default:
      return await health();
  }
}

function failure(err: unknown): Response {
  if (err instanceof Refused) return reply({ error: err.message, code: err.code }, err.status);
  if (err instanceof GoogleAuthError) {
    console.error("google access lost");
    return reply({ error: "Доступ к Google Drive истёк. Администратору нужно подтвердить его заново.", code: "google_auth" }, 503);
  }
  if (err instanceof DriveError) {
    console.error("drive call failed:", err.message);
    if (err.status === 404) return reply({ error: "Такого файла нет или у вас нет к нему доступа." }, 404);
    if (err.status === 403 && /storageQuota/i.test(err.message)) return reply({ error: "На диске закончилось место." }, 507);
    if (err.status === 403) return reply({ error: "Google не разрешил это действие." }, 502);
    if (err.status === 429) return reply({ error: "Google временно ограничил запросы, попробуйте через минуту." }, 503);
    return reply({ error: "Google Drive сейчас не отвечает. Попробуйте позже." }, 502);
  }
  console.error("files failed:", (err as Error).message);
  return reply({ error: "Не получилось выполнить действие. Попробуйте позже." }, 500);
}

async function readBody(req: Request, limit = 10_000): Promise<Record<string, unknown>> {
  const raw = await req.text();
  if (raw.length > limit) throw new Refused("Запрос слишком большой.", 413);
  let body: unknown;
  try {
    body = JSON.parse(raw || "{}");
  } catch {
    throw new Refused("Некорректный запрос.");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Refused("Некорректный запрос.");
  return body as Record<string, unknown>;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST, OPTIONS", ...CORS } });

  const secret = req.headers.get("x-cron-secret");
  if (secret !== null) {
    if (!/^[0-9a-f]{64}$/.test(secret)) return reply({ error: "unauthorized" }, 401);
    const { data: ok, error } = await db.rpc("cards_check_secret", { p_secret: secret });
    if (error || !ok) return reply({ error: "unauthorized" }, 401);
    try {
      // Служебный запрос может нести небольшие образцы файлов для самопроверки.
      return reply(await service(await readBody(req, 2_000_000)));
    } catch (err) {
      return failure(err);
    }
  }

  const auth = req.headers.get("Authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token) || token.length > 4096) return reply({ error: "Войдите заново." }, 401);
  const { data: session, error: sessionError } = await db.auth.getUser(token);
  const userId = session?.user?.id;
  if (sessionError || !userId) return reply({ error: "Войдите заново." }, 401);
  if (rateLimited(userId)) return reply({ error: "Слишком много запросов, подождите минуту." }, 429);

  try {
    const body = await readBody(req);
    if (typeof body.action !== "string") throw new Refused("Некорректный запрос.");
    if (body.action === "download") return await download(body, userId);
    return reply(await handle(body.action, body, userId, req.headers.get("Origin")));
  } catch (err) {
    return failure(err);
  }
});
